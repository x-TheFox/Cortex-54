import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";
import { AlpacaClient, AlpacaMarketData } from "../src/broker/AlpacaClient.ts";
import type { BrokerApi, MarketDataApi } from "../src/broker/types.ts";
import { type ClefApi, WorkersAiClef } from "../src/clef/ClefClient.ts";
import { type ClairicApi, WorkersAiClairic } from "../src/clef/clairic.ts";
import { CloudflareRestAi, ModelChain, ShimClairic, ShimClef } from "../src/clef/portable.ts";
import type { Doctrine } from "../src/contracts/doctrine.ts";
import { applyPreset, presetAllowed, STANDARD } from "../src/contracts/presets.ts";
import { Brain, type PulseReport } from "../src/cortex/Brain.ts";
import { HOT_SCHEMA, HOT_SCHEMA_VERSION } from "../src/cortex/hot-schema.ts";
import { type Readiness, readiness } from "../src/cortex/readiness.ts";
import { getKV, setKV } from "../src/cortex/store.ts";
import { healChains } from "../src/court/catalog.ts";
import type { LlmProvider, LlmRouter } from "../src/court/llm.ts";
import { buildPool, costUsd, type PoolReport, poolRouter } from "../src/court/pool.ts";
import { buildProviders } from "../src/court/providers.ts";
import { replaySteps } from "../src/court/replay.ts";
import {
  type ChannelKey,
  type DiscordMessage,
  DiscordNotifier,
  type Notifier,
  parseChannels,
} from "../src/discord/notifier.ts";
import {
  CALIBRATION,
  CONSTITUTION,
  CONSTITUTION_SHA256,
  DOCTRINE,
  DOCTRINE_SHA256,
  SCAR_TISSUE,
} from "../src/generated/config.ts";
import { DEFAULT_HUB_URL, hubFromEnv } from "../src/hub/client.ts";
import { TERMS_VERSION } from "../src/legal/version.ts";
import { verifyRoute } from "../src/lib/hmac.ts";
import type { AccountId } from "../src/lib/ids.ts";
import type { Tier } from "../src/license/format.ts";
import { InboxNotifier, readFeed } from "../src/notify/inbox.ts";
import { ntfyUrl, PushNotifier } from "../src/notify/push.ts";
import { handleWeb, loginLink, type WebBrain, type WebSettings } from "../src/web/api.ts";
import { pill, pillAuthorized, swiftbar } from "../src/web/pill.ts";
import { snapshotDb } from "./backup.ts";
import { healed, loadBench, loadCatalog, refreshCatalog } from "./catalog.ts";
import { type LocalConfig, loadConfig } from "./config.ts";
import { diskState, freeBytes } from "./disk.ts";
import { runtimeChecks } from "./health.ts";
import { readEffectiveLicense } from "./integrity.ts";
import { LocalJobs } from "./jobs.ts";
import { entriesBlocked, licensedTier } from "./license.ts";
import { loadLocalScar, mergeScar } from "./memory.ts";
import { PowerGuard } from "./power.ts";
import { loadLocalCalibration } from "./proposals.ts";
import { APP_VERSION } from "./report.ts";
import { SimBroker } from "./simbroker.ts";
import { fileD1, fileSql, type LocalD1 } from "./store.ts";

/**
 * cortexd: the whole Savant brain on one machine (ADR-064). Same Brain, same doctrine and constitution, same
 * journal schema; the Durable Object's alarm becomes a timer, D1 becomes a SQLite file, GitHub Actions become local
 * subprocesses, and the router becomes a small HTTP server bound to localhost. Two modes:
 *   demo  – a keyless simulated broker on live public crypto prices (nothing to sign up for);
 *   paper – the user's own Alpaca paper account (Savant needs it exclusively: don't share it with a cloud brain).
 * A live account can be connected too (ADR-083); it stays at Stop 0 until the user ratifies LIVE autonomy (U8).
 */

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
  ".json": "application/json",
};
const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};
const EXPORT_TABLES = new Set([
  "journal",
  "decision_contracts",
  "fills",
  "orders_log",
  "rejections",
  "rejection_grades",
  "triage_log",
  "llm_calls",
  "postmortems",
  "options_shadow",
]);

/** Prints to the console (and the daemon log); Discord and phone pushes are added when their keys exist. */
export class ConsoleNotifier implements Notifier {
  readonly recent: { at: number; channel: ChannelKey; text: string }[] = [];
  constructor(private readonly quiet = false) {}
  async post(channel: ChannelKey, msg: DiscordMessage): Promise<string | null> {
    const e = msg.embeds?.at(-1) ?? msg.embeds?.[0];
    const text = (e?.title ?? msg.content ?? "").replace(/\*\*/g, "").slice(0, 200);
    this.recent.push({ at: Date.now(), channel, text });
    if (this.recent.length > 200) this.recent.shift();
    if (!this.quiet && channel !== "command_center") console.log(`[${channel}] ${text}`);
    return null;
  }
  async edit(): Promise<boolean> {
    return false;
  }
}

/** Fan out to several notifiers (console + Discord + ntfy). */
class Multi implements Notifier {
  constructor(private readonly all: Notifier[]) {}
  async post(c: ChannelKey, m: DiscordMessage): Promise<string | null> {
    const ids = await Promise.all(this.all.map((n) => n.post(c, m).catch(() => null)));
    return ids.find((x) => x !== null) ?? null;
  }
  async edit(c: ChannelKey, id: string, m: DiscordMessage): Promise<boolean> {
    return (await Promise.all(this.all.map((n) => n.edit(c, id, m).catch(() => false)))).some(Boolean);
  }
}

/** News needs keys; in keyless demo mode intake just sees no news instead of failing every pulse. */
function keylessNews(m: MarketDataApi): MarketDataApi {
  return {
    news: async () => [],
    cryptoQuotes: (s) => m.cryptoQuotes(s),
    stockQuotes: async () => ({}),
    cryptoDailyBars: (s, d, n) => m.cryptoDailyBars(s, d, n),
    stockDailyBars: async () => ({}),
    ...(m.hourlyBars
      ? {
          hourlyBars: (s: string, since: number) =>
            s.includes("/")
              ? (m.hourlyBars as NonNullable<MarketDataApi["hourlyBars"]>)(s, since)
              : Promise.resolve([]),
        }
      : {}),
  };
}

export interface LocalOptions {
  home: string;
  root: string; // repo / app resources root (config, migrations, public, research)
  cfg: LocalConfig;
  now?: () => number;
  /** tests: inject fakes instead of real network clients */
  /** ADR-071: the settings page's backend (the CLI provides it, with a reload that applies saved settings) */
  settings?: WebSettings;
  /** ADR-099: the model catalog healed the chains; the CLI restarts the court with them */
  onModelsChanged?: () => void;
  overrides?: {
    broker?: BrokerApi;
    /** tests: a fake live broker (never a real one) */
    liveBroker?: BrokerApi;
    market?: MarketDataApi;
    clef?: ClefApi | null;
    quiet?: boolean;
    http?: (u: string, i?: RequestInit) => Promise<Response>;
  };
}

/** ADR-097: "unlimited" hearings, as a number the brain's daily counter can compare against. */
export const UNLIMITED_HEARINGS = 1_000_000;

/** ADR-097: does this install run unlimited court hearings? (explicit switch, else: the pool has a paid model) */
export function courtUnlimited(cfg: LocalConfig, pool: PoolReport): boolean {
  if (cfg.court.unlimited !== undefined) return cfg.court.unlimited;
  return pool.entries.some((e) => e.tier === "paid" || e.tier === "local");
}

/** Audit AGT-04: a pulse running this long is treated as stuck (3× the exposed cadence, at least 3 minutes). */
export const STALL_MS = Math.max(3 * DOCTRINE.cadence.pulse_seconds_exposed * 1000, 180_000);

export class LocalCortex {
  readonly brain: Brain;
  readonly sql: ReturnType<typeof fileSql>;
  readonly d1: LocalD1;
  readonly jobs: LocalJobs;
  readonly console: ConsoleNotifier;
  private server: Server | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  lastReport: PulseReport | null = null;

  constructor(private readonly o: LocalOptions) {
    const { cfg, home, root } = o;
    const now = o.now ?? (() => Date.now());
    const k = cfg.keys;
    this.sql = fileSql(join(home, "hot.sqlite"));
    for (const s of HOT_SCHEMA) this.sql.exec(s);
    this.sql.exec(
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('hot_schema_version', ?)",
      String(HOT_SCHEMA_VERSION),
    );
    this.d1 = fileD1(join(home, "journal.sqlite"), join(root, "migrations"));
    const alpacaKey =
      k.ALPACA_PAPER_KEY_ID && k.ALPACA_PAPER_SECRET
        ? { keyId: k.ALPACA_PAPER_KEY_ID, secret: k.ALPACA_PAPER_SECRET }
        : null;
    // ADR-083: the user's live account. It connects at Stop 0 (dormant): no order is placed for it until the user
    // ratifies LIVE autonomy twice on a fresh sign-in. Market data prefers the paper key.
    const liveKey =
      k.ALPACA_LIVE_KEY_ID && k.ALPACA_LIVE_SECRET
        ? { keyId: k.ALPACA_LIVE_KEY_ID, secret: k.ALPACA_LIVE_SECRET }
        : null;
    const dataKey = alpacaKey ?? liveKey;
    const noGuard = () => undefined;
    const rawMarket =
      o.overrides?.market ?? new AlpacaMarketData(dataKey ?? { keyId: "", secret: "" }, noGuard);
    const market = dataKey || o.overrides?.market ? rawMarket : keylessNews(rawMarket);
    let broker: BrokerApi;
    if (o.overrides?.broker) broker = o.overrides.broker;
    else if (cfg.mode === "paper") {
      if (!alpacaKey)
        throw new Error("paper mode needs ALPACA_PAPER_KEY_ID and ALPACA_PAPER_SECRET (or use demo mode)");
      broker = new AlpacaClient(
        DOCTRINE.accounts.PAPER?.alpaca_base_url ?? "https://paper-api.alpaca.markets",
        alpacaKey,
        noGuard,
      );
    } else broker = new SimBroker(this.sql, market, cfg.starting_cash, now);
    const live: BrokerApi | null =
      o.overrides?.liveBroker ??
      (liveKey
        ? new AlpacaClient(
            DOCTRINE.accounts.LIVE?.alpaca_base_url ?? "https://api.alpaca.markets",
            liveKey,
            noGuard,
          )
        : null);

    // ADR-072: built-in free providers + the user's endpoints, as one pool in round robin
    // ADR-099: the chains healed from this install's model catalog and benchmark, plus the models the user allowed
    // ADR-113: the user's preset (Standard unless they chose and confirmed another); never past the constitution
    // ADR-126: Growth is its own plan; a paper or live account without it trades Standard (demo can try any profile)
    const chosen = safePreset(
      DOCTRINE,
      cfg.preset,
      cfg.mode === "demo" ? "enterprise" : licensedTier(readEffectiveLicense(home)),
    );
    const base = healed(home, {
      ...chosen,
      universe: { ...chosen.universe, enabled: chosen.universe.enabled && Boolean(alpacaKey) },
    }).d;
    const catalog = loadCatalog(home);
    const raw = buildPool(base, buildProviders(k), cfg.llm, undefined, catalog);
    // a second pass orders the whole pool (endpoints and catalog models too) by benchmark score
    const built = { ...raw, d: healChains(raw.d, catalog, loadBench(home)).d };
    // ADR-075 / ADR-097: the user's court capacity. Unlimited by default once the pool has a paid model (or when the
    // user switches it on); a free-only pool keeps the doctrine's default so its providers' daily quotas last the day.
    const unlimited = courtUnlimited(cfg, built.report);
    const cap = unlimited ? UNLIMITED_HEARINGS : cfg.court.max_per_day;
    const d = cap
      ? {
          ...built.d,
          funnel: {
            ...built.d.funnel,
            tier3: { ...built.d.funnel.tier3, max_sprints_per_day: cap },
            research: {
              ...built.d.funnel.research,
              max_per_day: Math.max(built.d.funnel.research.max_per_day, cap + 4),
            },
          },
        }
      : built.d;
    this.pool = built.report;
    this.pricing = built.pricing;
    const { clef, clairic } = this.clefFor(cfg, built);
    this.console = new ConsoleNotifier(o.overrides?.quiet ?? false);
    const notifiers: Notifier[] = [this.console];
    if (k.DISCORD_BOT_TOKEN)
      notifiers.push(new DiscordNotifier(k.DISCORD_BOT_TOKEN, parseChannels(k.DISCORD_CHANNELS), noGuard));
    let notifier: Notifier = notifiers.length === 1 ? this.console : new Multi(notifiers);
    const push = ntfyUrl(k.NTFY_TOPIC, k.NTFY_URL);
    if (push) notifier = new PushNotifier(notifier, push, noGuard);
    // ADR-071: the app's feed gets every card, whatever else is configured
    notifier = new InboxNotifier(this.sql, notifier, now);
    this.notifier = notifier;

    this.router = built.report.entries.length ? poolRouter(built, cfg.llm.prefs) : null;
    this.jobs = new LocalJobs({ researchDir: join(root, "research"), home, url: this.url(), cfg });
    this.brain = new Brain({
      sql: this.sql,
      d,
      c: CONSTITUTION,
      brokers: { PAPER: broker, ...(live ? { LIVE: live } : {}) },
      market,
      notifier,
      d1: this.d1,
      // the local kill switch; on a licensed build, paper mode without a valid licence holds entries the same way
      // (exits and stops keep working: ADR-077)
      // ADR-087: and until the current terms are accepted, no new entries on a real broker account either
      // F-057: say why, so the record and the FEED don't blame the sentinel for a lapsed licence
      readKillFlag: async () => {
        if (existsSync(join(home, "KILLED"))) return { accounts: ["ALL"], reason: "kill switch" };
        if (diskState(freeBytes(home)) === "hold") return { accounts: ["ALL"], reason: "disk nearly full" };
        if (cfg.mode !== "paper" && !liveKey) return false;
        if (entriesBlocked(readEffectiveLicense(home)))
          return { accounts: ["ALL"], reason: "no valid licence" };
        if (loadConfig(home)?.terms?.version !== TERMS_VERSION)
          return { accounts: ["ALL"], reason: "terms not accepted" };
        return false;
      },
      now,
      clef: o.overrides?.clef !== undefined ? o.overrides.clef : clef,
      clairic,
      llm: this.router,
      calibration: loadLocalCalibration(home) ?? CALIBRATION, // ADR-091: a map the user approved in the app
      scar: mergeScar(SCAR_TISSUE, loadLocalScar(home)), // + memory packs the operator applied (ADR-068)
      dispatcher: cfg.research.enabled ? this.jobs : null,
      http: o.overrides?.http ?? (o.overrides?.market ? null : (u, i) => fetch(u, i)),
      // ADR-095: on only after the user joins in the app; a demo robot's simulated trades are never published
      hub: cfg.mode === "demo" ? null : hubFromEnv({ HUB_URL: DEFAULT_HUB_URL, ...k }),
      // ADR-081: on the user's computer only their own Cloudflare AI allowance is a real limit (if they use it)
      budgetScope: this.clefMode === "cloudflare" ? "workers_ai" : "none",
      adoptAccountSize: true,
      // ADR-096: the app keeps running between pulses, so open court debates in the background
      background: !o.overrides?.market,
    });
    this.broker = broker;
    this.liveBroker = live;
    this.brain.init({
      constitution_sha256: CONSTITUTION_SHA256,
      doctrine_sha256: DOCTRINE_SHA256,
      hot_schema_version: HOT_SCHEMA_VERSION,
      accounts: live ? ["PAPER", "LIVE"] : ["PAPER"],
      host: "local",
      mode: cfg.mode,
    });
    // ADR-123: the first launch after an update says so once, in plain words, with a link to the notes
    this.brain.noteAppVersion(APP_VERSION, `https://dl.getsavant.pro/notes/v${APP_VERSION}`);
  }

  url(): string {
    return `http://${this.o.cfg.bind === "0.0.0.0" ? "127.0.0.1" : this.o.cfg.bind}:${this.o.cfg.port}`;
  }

  /** see resolveClef */
  clefMode = "off";
  private router: LlmRouter | null = null;
  private broker: BrokerApi | null = null;
  private liveBroker: BrokerApi | null = null;

  /**
   * ADR-081: "make it cash-only" — Alpaca's paper accounts allow margin by default, which the constitution forbids,
   * so the brain holds them in reduce-only. This caps borrowing at 1x and turns shorting off at the broker (it only
   * ever tightens), then reports what the broker now says.
   */
  async makeCashOnly(account: "PAPER" | "LIVE" = "PAPER"): Promise<{ ok: boolean; message: string }> {
    const b = account === "LIVE" ? this.liveBroker : this.broker;
    if (!b?.configure || !b.configuration)
      return { ok: false, message: "Only a paper account has this setting." };
    await b.configure({ max_margin_multiplier: "1", no_shorting: true });
    const [cfg, acct] = await Promise.all([b.configuration(), b.account()]);
    this.sql.exec("DELETE FROM settings WHERE key = ?", `broker_cash_only:${account}`);
    const capped = Number(cfg.max_margin_multiplier) === 1;
    return capped
      ? {
          ok: true,
          message: `Done: borrowing is capped at 1x and shorting is off at Alpaca (the account reports multiplier ${acct.multiplier ?? "?"}). The banner at the top says whether anything else still holds new trades.`,
        }
      : {
          ok: false,
          message:
            "Alpaca didn't keep the change. Reset the paper account in Alpaca's dashboard and try again.",
        };
  }
  private pricing: Record<string, { in: number; out: number; cap?: number }> = {};

  /** ADR-075 cost meter: today's tokens and USD for every priced endpoint. */
  spend(): { provider: string; input: number; output: number; usd: number; cap: number | null }[] {
    const g = this.router?.gate;
    return Object.entries(this.pricing).map(([p, price]) => {
      // the router counts a same-model bear alias with its endpoint
      const { input, output } = g?.tokensToday?.(p) ?? { input: 0, output: 0 };
      return { provider: p, input, output, usd: costUsd(price, input, output), cap: price.cap ?? null };
    });
  }

  /** ADR-076: consistent copies of the databases for a backup, taken while the brain runs. */
  snapshot(): Record<string, Buffer> {
    const out: Record<string, Buffer> = {
      "hot.sqlite": snapshotDb(this.sql.db),
      "journal.sqlite": snapshotDb(this.d1.db),
    };
    const scar = join(this.o.home, "scar-tissue.local.json");
    if (existsSync(scar)) out["scar-tissue.local.json"] = readFileSync(scar);
    return out;
  }

  /** ADR-076: this computer's address on the local network (for phone pairing), or null. */
  lanUrl(): string | null {
    for (const list of Object.values(networkInterfaces()))
      for (const a of list ?? [])
        if (
          a.family === "IPv4" &&
          !a.internal &&
          /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)
        )
          return `http://${a.address}:${this.o.cfg.port}`;
    return null;
  }

  async pairLink(): Promise<string | null> {
    const base = this.lanUrl();
    return base ? loginLink({ WEB_SESSION_SECRET: this.o.cfg.secrets.web_session }, base) : null;
  }

  /** Audit UX-03/05/10: every entry gate in one answer; the wizard, cockpit banner, FEED and tray all use it. */
  readiness(): Readiness {
    const lic = readEffectiveLicense(this.o.home);
    const st = this.brain.status();
    const paper = st.accounts.find((a) => a.account === "PAPER") ?? null;
    return readiness({
      killed: existsSync(join(this.o.home, "KILLED")),
      diskFull: diskState(freeBytes(this.o.home)) === "hold",
      license: lic.required ? (lic.ok ? { required: true, ok: true } : lic) : { required: false, ok: true },
      realAccount: this.o.cfg.mode !== "demo",
      termsAccepted: loadConfig(this.o.home)?.terms?.version === TERMS_VERSION,
      modelsOk: !(this.pool?.notes.some((n) => n.level === "block") ?? false),
      account: paper,
      warmingUp: st.lastPulseAt === null || st.regimes.length === 0,
    });
  }

  /** ADR-076: the one-line problem the tray shows (null when all is well). */
  problem(): string | null {
    const r = this.readiness();
    if (!r.ready && r.level === "amber") return r.headline; // the tray has room for one short line
    const bad = runtimeChecks(this.health() as Parameters<typeof runtimeChecks>[0]).find((c) => !c.ok);
    return bad ? `${bad.name}: ${bad.detail}` : null;
  }

  /** what the settings page shows about the model pool */
  pool: PoolReport | null = null;

  private clefFor(
    cfg: LocalConfig,
    built: ReturnType<typeof buildPool>,
  ): { clef: ClefApi | null; clairic: ClairicApi | null } {
    const r = resolveClef(cfg, built);
    this.clefMode = r.label;
    return { clef: r.clef, clairic: r.clairic };
  }

  /** One pulse (also what the timer runs). */
  async pulse(): Promise<PulseReport> {
    this.pulseStartedAt = Date.now();
    const run = this.brain.pulse().finally(() => {
      this.pulseStartedAt = null;
    });
    this.inflight = run.then(
      () => undefined,
      () => undefined,
    );
    const r = await run;
    this.lastReport = r;
    this.syncPower();
    await this.announceReadiness().catch(() => undefined);
    return r;
  }
  private notifier: Notifier | null = null;

  /** Audit UX-10: a FEED card whenever what holds new trades changes (and one when it clears). */
  private async announceReadiness(): Promise<void> {
    // only blockers the user must fix get a card (and the all-clear after one); self-clearing holds stay in the banner
    const r = this.readiness();
    const key = r.level === "amber" ? r.headline : "clear";
    const prev = getKV(this.sql, "readiness_said") ?? "clear";
    if (prev === key) return;
    setKV(this.sql, "readiness_said", key, Date.now());
    if (key === "clear" && !r.ready) return;
    await this.notifier?.post("alarms", {
      content: r.ready ? `✅ ${r.headline}. ${r.detail}` : `⏸ ${r.headline}. ${r.detail}`,
    });
  }
  private inflight: Promise<void> = Promise.resolve();
  private pulseStartedAt: number | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private guarding = false;

  /**
   * Audit AGT-04: a pulse that runs far past its cadence is stuck on some await. Alarm, and keep the stops working on
   * their own timer until it finishes (every pulse step is also time-boxed inside the brain).
   */
  private catalogTimer: ReturnType<typeof setInterval> | null = null;
  private refreshing = false;

  /** ADR-099: refresh the catalog (and benchmark when due); restart the court on healed chains when they changed. */
  async refreshModels(force = false): Promise<{ changed: boolean; report: unknown } | null> {
    if (this.refreshing) return null;
    this.refreshing = true;
    try {
      const cfg = this.o.cfg;
      const r = await refreshCatalog({
        home: this.o.home,
        d: DOCTRINE,
        keys: cfg.keys,
        pool: cfg.llm,
        providers: buildPool(DOCTRINE, buildProviders(cfg.keys), cfg.llm).providers,
        force,
      });
      if (r.changed) {
        console.log(`[models] chains healed: ${JSON.stringify(r.report)}`);
        this.o.onModelsChanged?.();
      }
      return { changed: r.changed, report: r.report };
    } catch (e) {
      console.error(`[models] catalog refresh failed: ${String(e).slice(0, 200)}`);
      return null;
    } finally {
      this.refreshing = false;
    }
  }

  /** ADR-096: the OS power assertion (keeps the computer awake during hearings, or always). */
  readonly power = new PowerGuard();

  /** Hold or release the power assertion for what is running now. */
  syncPower(): void {
    const mode = this.o.cfg.power.keep_awake;
    this.power.set("Savant is running", mode === "always");
    this.power.set("a court hearing is in session", mode !== "off" && this.brain.hearingsRunning() > 0);
  }

  async watch(now = Date.now()): Promise<"ok" | "stalled"> {
    this.syncPower();
    const started = this.pulseStartedAt;
    if (started === null || now - started < STALL_MS) return "ok";
    await this.brain
      .alarm(
        "pulse-stalled",
        `⚠️ A market check has been running for ${Math.round((now - started) / 60_000)} min. Savant keeps checking your stops on their own until it finishes; no new trades meanwhile.`,
      )
      .catch(() => undefined);
    if (!this.guarding) {
      this.guarding = true;
      await this.brain.protectOnly().catch(() => 0);
      this.guarding = false;
    }
    return "stalled";
  }

  private schedule(seconds: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.tick(), seconds * 1000);
  }

  private async tick(): Promise<void> {
    let next = DOCTRINE.cadence.pulse_seconds_exposed;
    try {
      next = (await this.pulse()).nextPulseSeconds;
      setKV(this.sql, "pulse_error_streak", "0", Date.now());
    } catch (e) {
      const n = Number(getKV(this.sql, "pulse_error_streak") ?? 0) + 1;
      setKV(this.sql, "pulse_error_streak", String(n), Date.now());
      next = Math.min(
        DOCTRINE.cadence.pulse_seconds_exposed * 2 ** Math.min(n, 6),
        DOCTRINE.cadence.pulse_seconds_flat,
      );
      console.error(`[pulse] error (streak ${n}): ${String(e).slice(0, 300)}`);
    } finally {
      this.schedule(next);
    }
  }

  async start(): Promise<void> {
    await new Promise<void>((res, rej) => {
      this.server = createServer((req, resp) => void this.serve(req, resp));
      this.server.once("error", rej);
      // ADR-076: phone access listens on the local network too; otherwise only where config says (localhost)
      this.server.listen(this.o.cfg.port, this.o.cfg.lan.enabled ? "0.0.0.0" : this.o.cfg.bind, () => res());
    });
    this.schedule(1);
    this.watchdog = setInterval(() => void this.watch(), 15_000);
    this.watchdog.unref?.();
    // ADR-099: refresh the model catalog shortly after start and daily; benchmarks run weekly or when it changes
    if (!this.o.overrides) {
      const t = setTimeout(() => void this.refreshModels(), 120_000);
      t.unref?.();
      this.catalogTimer = setInterval(() => void this.refreshModels(), 86_400_000);
      this.catalogTimer.unref?.();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.watchdog) clearInterval(this.watchdog);
    if (this.catalogTimer) clearInterval(this.catalogTimer);
    this.power.stop();
    await this.inflight; // never close the databases under a running pulse
    await new Promise<void>((res) => {
      if (!this.server) return res();
      this.server.close(() => res());
      this.server.closeAllConnections(); // browsers keep connections alive; a reload must not wait for them
    });
    await this.brain.flushJournal().catch(() => undefined);
    try {
      this.sql.db.close();
      this.d1.db.close();
    } catch {
      /* already closed */
    }
  }

  async loginLink(): Promise<string | null> {
    return loginLink({ WEB_SESSION_SECRET: this.o.cfg.secrets.web_session }, this.url());
  }

  health(): Record<string, unknown> {
    const last = getKV(this.sql, "last_pulse_at");
    return {
      name: "Savant local",
      mode: this.o.cfg.mode,
      now: Date.now(),
      last_pulse_at: last === null ? null : Number(last),
      // audit AGT-04: how long the current pulse has been running (null when idle)
      power: { held: this.power.held, why: this.power.why },
      hearings_running: this.brain.hearingsRunning(),
      pulse_running_s:
        this.pulseStartedAt === null ? null : Math.round((Date.now() - this.pulseStartedAt) / 1000),
      constitution_sha256: CONSTITUTION_SHA256,
      doctrine_sha256: DOCTRINE_SHA256,
      hot_schema_version: HOT_SCHEMA_VERSION,
      policy_violations: this.brain.policyViolations(),
      slo: this.brain.slo(),
      jobs: { running: this.jobs.active(), recent: this.jobs.log.slice(-10) },
      license: readEffectiveLicense(this.o.home),
    };
  }

  private webBrain(): WebBrain {
    const b = this.brain;
    return {
      status: async () => ({ ...b.status(), readiness: this.readiness() }),
      feed: async (q) => readFeed(this.sql, q),
      settings: this.o.settings,
      memory: async () => b.memoryView(),
      equity: async (days) => b.equityHistory(Date.now() - Math.min(35, Math.max(1, days)) * 86_400_000),
      forecast: async (s) => b.forecastView(s),
      consumeOnce: async (id) => b.consumeOnce(id),
      isRevoked: async (id) => b.isRevoked(id),
      pause: (a, by) => b.pause(a, by),
      resume: (a, by) => b.resume(a, by),
      setDial: (a, s, by, r) => b.setDial(a, s, by, r),
      unlock: (a, pm, by) => b.unlock(a, pm, by),
      promoteRung: (a, by, r) => b.promoteRung(a, by, r),
      flatten: async (a, by) => {
        // customer wording (SAV-UX-001): the reason shows in the FEED and the alert
        const m = await b.flatten(a, `requested by you (${by.replace(/^web:.*/, "app")})`);
        await b.flushJournal();
        return m;
      },
      court: (s, by) => b.requestCourt(s, by),
      // ADR-098: court replays, and their plain-English layer only when the user switched it on (it costs model calls)
      hearings: async (n) => b.hearingList(n),
      hearing: async (id) => {
        const h = b.hearing(id);
        return h
          ? {
              ...h,
              steps: replaySteps(h.session),
              eli5_enabled: Boolean(loadConfig(this.o.home)?.eli5.enabled),
            }
          : null;
      },
      explainHearing: async (id) =>
        loadConfig(this.o.home)?.eli5.enabled
          ? b.explainHearing(id)
          : {
              ok: false,
              message:
                "Turn on plain-English replays in Settings → AI models first (it uses extra AI calls).",
            },
      why: (s) => b.why(s),
      roast: (s, t, by) => b.requestRoast(s, t, by),
      book: async () => {
        const r = await b.bookReview(true);
        return r
          ? `📒 Book review posted to the feed (REPORTS): ${r.lines.length} position(s), gross $${r.grossUsd}.`
          : "Book review unavailable.";
      },
      universe: () => b.universeView(),
    };
  }

  /** Node http → Fetch Request/Response bridge for the shared handlers. */
  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? "/", this.url());
      const request = new Request(url, {
        method: req.method ?? "GET",
        headers: Object.entries(req.headers).flatMap(([k, v]) =>
          v === undefined ? [] : [[k, Array.isArray(v) ? v.join(",") : v]],
        ) as [string, string][],
        ...(body.length && req.method !== "GET" && req.method !== "HEAD" ? { body } : {}),
      });
      const response = await this.route(request, url, req.socket.remoteAddress ?? "");
      const headers: Record<string, string> = {};
      response.headers.forEach((v, k) => {
        headers[k] = v;
      });
      res.writeHead(response.status, headers);
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (e) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(`error: ${String(e).slice(0, 200)}`);
    }
  }

  async route(request: Request, url: URL, remote = "127.0.0.1"): Promise<Response> {
    const cfg = this.o.cfg;
    // SAV-SEC-003: DNS rebinding. A web page can point its own domain at 127.0.0.1 and then reach this server as
    // "same origin". Real connections always carry a Host header; accept only localhost or an IP literal (a rebound
    // name is never an IP literal). Phone access on the LAN uses the computer's IP, which stays allowed.
    if (!hostAllowed(request.headers.get("host")))
      return new Response("misdirected request", { status: 421 });
    // audit SAV-SEC-004: every port on 127.0.0.1 is the "same site" to a browser, so the SameSite=Strict session cookie
    // rides along from any other local web page. A change must come from a page this server served itself.
    if (
      request.method !== "GET" &&
      request.method !== "HEAD" &&
      !originAllowed(request.headers.get("origin"), request.headers.get("host"))
    )
      return Response.json({ ok: false, message: "Cross-site request refused." }, { status: 403 });
    // ADR-076: a phone on the Wi-Fi can watch and use the controls, but settings and keys change only on this computer
    const local = isLoopback(remote);
    if (cfg.lan.enabled && !local && request.method === "POST" && url.pathname.startsWith("/api/settings/"))
      return Response.json(
        { ok: false, message: "Settings can only be changed on the computer Savant runs on." },
        { status: 403 },
      );
    // audit F-A6-03: key hints, the licensee and licence details stay on this computer
    if (
      cfg.lan.enabled &&
      !local &&
      request.method === "GET" &&
      (url.pathname === "/api/settings" || url.pathname.startsWith("/api/settings/"))
    )
      return Response.json(
        { ok: false, message: "Settings are only shown on the computer Savant runs on." },
        { status: 403 },
      );
    if (request.method === "GET" && url.pathname === "/health") {
      const h = this.health();
      if (local) return Response.json(h);
      const { license: _license, ...rest } = h as typeof h & { license?: unknown };
      return Response.json(rest);
    }
    if (request.method === "GET" && url.pathname === "/pill") {
      if (!pillAuthorized(request.headers.get("authorization"), cfg.secrets.pill_token))
        return new Response("unauthorized", { status: 401 });
      const p = { ...pill(this.brain.status()), problem: this.problem() };
      return url.searchParams.get("format") === "swiftbar"
        ? new Response(swiftbar(p, `${this.url()}/`))
        : Response.json(p);
    }
    if (
      request.method === "POST" &&
      (url.pathname === "/ingest/batch" || url.pathname === "/governor/export")
    ) {
      const body = await request.text();
      const ok = await verifyRoute(cfg.secrets.ingest_hmac, request.headers, url.pathname, body, {
        legacyOk: url.pathname === "/ingest/batch",
      });
      if (!ok) return new Response("bad signature", { status: 401 });
      if (url.pathname === "/ingest/batch") {
        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          return new Response("bad json", { status: 400 });
        }
        const r = await this.brain.ingestBatch(parsed);
        await this.brain.flushJournal();
        return Response.json(r, { status: r.ok ? 200 : 422 });
      }
      let q: { table?: string; after?: number; limit?: number };
      try {
        q = JSON.parse(body) as typeof q;
      } catch {
        return new Response("bad json", { status: 400 });
      }
      if (!EXPORT_TABLES.has(String(q.table))) return new Response("table not allowed", { status: 400 });
      await this.brain.flushJournal();
      const limit = Math.min(200, Math.max(1, Number(q.limit) || 100));
      const rows = (
        await this.d1
          .prepare(`SELECT rowid AS _rid, * FROM ${q.table} WHERE rowid > ? ORDER BY rowid LIMIT ?`)
          .bind(Number(q.after) || 0, limit)
          .all()
      ).results as { _rid: number }[];
      return Response.json({ rows, next: rows.at(-1)?._rid ?? null });
    }
    if (url.pathname.startsWith("/api/"))
      return handleWeb(
        request,
        {
          WEB_SESSION_SECRET: cfg.secrets.web_session,
          OPERATOR_DISCORD_ID: "local",
          DB: this.d1,
          SESSION_TTL_MS: 30 * 86_400_000, // your own computer: stay signed in (local mode is paper-only)
          COOKIE_INSECURE: cfg.lan.enabled, // plain HTTP on the user's Wi-Fi (ADR-076)
          REMOTE_DEVICE: !local,
        },
        this.webBrain(),
      );
    if (request.method === "GET") return this.staticFile(url.pathname);
    return new Response("Not found", { status: 404 });
  }

  private staticFile(path: string): Response {
    const pub = resolve(this.o.root, "public");
    const rel = normalize(decodeURIComponent(path)).replace(/^([/\\])+/, "");
    let file = resolve(pub, rel || "index.html");
    if (file !== pub && !file.startsWith(pub + sep)) return new Response("Not found", { status: 404 });
    if (!existsSync(file) || statSync(file).isDirectory()) file = join(pub, "index.html");
    if (!existsSync(file)) return new Response("web terminal not built (pnpm web:build)", { status: 503 });
    return new Response(readFileSync(file), {
      headers: {
        "content-type": MIME[extname(file)] ?? "application/octet-stream",
        "cache-control": "no-cache",
        ...SECURITY_HEADERS,
      },
    });
  }

  account(): AccountId {
    return "PAPER";
  }
}

export const isLoopback = (a: string) => /^(127\.|::1$|::ffff:127\.)/.test(a);

/** SAV-SEC-003: Host header check against DNS rebinding (null = no header, an in-process call). */
/** No Origin (curl, the CLI, the desktop shell's own calls) is allowed; a browser's Origin must name this server. */
export function originAllowed(origin: string | null, host: string | null): boolean {
  if (!origin) return true;
  try {
    return new URL(origin).host === (host ?? "").toLowerCase();
  } catch {
    return false;
  }
}

export function hostAllowed(host: string | null): boolean {
  if (host === null) return true;
  const name = host
    .replace(/:\d+$/, "")
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
  return name === "localhost" || /^\d{1,3}(\.\d{1,3}){3}$/.test(name) || name.includes(":");
}

export interface ClefChoice {
  clef: ClefApi | null;
  clairic: ClairicApi | null;
  /** "cloudflare" (recommended) | "llm:<provider>/<model>" (stand-in, slightly weaker) | "off" */
  label: string;
}

/**
 * Clef + Clairic for local mode (ADR-063, operator 2026-10-26). Cloudflare Workers AI with the user's own account is
 * the real thing. Without it, the user's own LLM answers the same structured formats (ShimClef / ShimClairic): it
 * works, but a general chat model is less calibrated than Clef, so performance drops a little.
 */
export function resolveClef(cfg: LocalConfig, built: ReturnType<typeof buildPool>): ClefChoice {
  const k = cfg.keys;
  if (cfg.clef === "off") return { clef: null, clairic: null, label: "off" };
  if (cfg.clef !== "llm" && k.CLOUDFLARE_ACCOUNT_ID && k.CLOUDFLARE_API_TOKEN) {
    const cf = new CloudflareRestAi(k.CLOUDFLARE_ACCOUNT_ID, k.CLOUDFLARE_API_TOKEN);
    return { clef: new WorkersAiClef(cf), clairic: new WorkersAiClairic(cf), label: "cloudflare" };
  }
  if (cfg.clef === "cloudflare") return { clef: null, clairic: null, label: "off" };
  // the stand-in: a paid or local model if the user has one, else the free model with the largest daily quota.
  // Audit AGT-05: Tier 1 wants up to ~150 calls a day; Gemini Flash's free tier allows 20, so it goes last.
  const entries = built.report.entries;
  const quota = (e: (typeof entries)[number]) =>
    e.tier === "paid"
      ? 0
      : e.tier === "local"
        ? 1
        : e.provider === "groq" && /gpt-oss-20b/.test(e.model)
          ? 2
          : e.provider === "groq"
            ? 3
            : e.provider === "nim"
              ? 4
              : e.provider === "gemini"
                ? 9
                : 5;
  // SAV-ENG-009: the best three by quota, distinct models, so a rate limit on one doesn't drop the news item
  const ranked = [...entries].sort((a, b) => quota(a) - quota(b));
  const links: { provider: LlmProvider; model: string }[] = [];
  for (const e of ranked) {
    const p = built.providers[e.provider];
    if (p && !links.some((l) => l.model === e.model)) links.push({ provider: p, model: e.model });
    if (links.length === 3) break;
  }
  const pick = ranked[0];
  if (pick && links.length)
    return {
      clef: new ShimClef(new ModelChain(links), pick.model),
      clairic: new ShimClairic(new ModelChain(links), pick.model),
      label: `llm:${pick.source}/${pick.model}${links.length > 1 ? ` (+${links.length - 1} fallback)` : ""}`,
    };
  return { clef: null, clairic: null, label: "off" };
}

/** What the user is told about Clef in setup, doctor and the settings page. */
export function clefNotice(label: string): { ok: boolean; level: "ok" | "degraded" | "off"; text: string } {
  if (label === "cloudflare")
    return { ok: true, level: "ok", text: "Clef + Clairic on your Cloudflare Workers AI (recommended)." };
  if (label.startsWith("llm:"))
    return {
      ok: true,
      level: "degraded",
      text: `Your own model (${label.slice(4)}) is standing in for Clef and Clairic. It works, but performance is marginally lower than with Cloudflare AI: a general model is less calibrated at sorting news and less exact at pulling numbers out of announcements. Add a free Cloudflare AI key to fix that.`,
    };
  return {
    ok: false,
    level: "off",
    text: "Clef is off: no Cloudflare AI key and no LLM. News triage, structure, the judge and catalyst facts are skipped; rule strategies still trade.",
  };
}

/** ADR-113: apply the confirmed preset; an unknown or unconfirmed one falls back to Standard (never throws at boot). */
export function safePreset(
  d: Doctrine,
  p: { name: string; accepted_at: number | null } | undefined,
  tier: Tier = "enterprise",
): Doctrine {
  if (!p || p.name === STANDARD || p.accepted_at === null) return d;
  if (!presetAllowed(p.name, tier)) return d;
  try {
    return applyPreset(d, p.name);
  } catch {
    return d;
  }
}
