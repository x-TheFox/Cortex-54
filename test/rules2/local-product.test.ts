import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { type HubDb, handleHub } from "../../hub/src/handler.ts";
import { AlpacaMarketData } from "../../src/broker/AlpacaClient.ts";
import { buildPool, parsePool } from "../../src/court/pool.ts";
import { buildProviders } from "../../src/court/providers.ts";
import { canonical, type FeedRow, generateAgentKey, signPayload } from "../../src/hub/protocol.ts";
import { rowHash } from "../../src/journal/Journal.ts";
import { TERMS_VERSION } from "../../src/legal/version.ts";
import { doctrine } from "../helpers.ts";
import { FakeBroker, FakeMarketData, Market } from "../sim/FakeBroker.ts";

// A licensed build: the publisher key is fixed at module load (local/license.ts BUILT_IN_PUBKEY), so set it before
// the runtime and licence modules are imported below.
const PUB = (() => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicKeyB64: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
})();
process.env.CORTEX_LICENSE_PUBKEY_BUILTIN = PUB.publicKeyB64;
const L = await import("../../local/license.ts");
const R = await import("../../local/runtime.ts");
const C = await import("../../local/config.ts");
const { makeBackup } = await import("../../local/backup.ts");
const { shouldAutoKeychain } = await import("../../local/keychain.ts");
const { jobFor, LocalJobs } = await import("../../local/jobs.ts");

const tmp = () => mkdtempSync(join(tmpdir(), "savant-rules2-"));
type KillFlag = false | true | { accounts: string[]; reason?: string };

function cortex(o: { mode: "paper" | "demo"; terms?: string | null; liveKey?: boolean; license?: boolean }) {
  const home = tmp();
  const now = Date.parse("2026-11-05T15:00:00Z");
  const m = new Market(() => now);
  m.set("BTC/USD", 100, 100.05);
  const cfg = {
    ...C.newConfig(o.mode),
    research: { enabled: false, max_parallel: 1 },
    ...(o.liveKey ? { keys: { ALPACA_LIVE_KEY_ID: "AKTESTLIVE", ALPACA_LIVE_SECRET: "fixture-live" } } : {}),
    ...(o.terms ? { terms: { version: o.terms, accepted_at: now } } : {}),
  } as ReturnType<typeof C.newConfig>;
  C.saveConfig(cfg, home);
  if (o.license) {
    const lic = L.issueLicense(PUB.privateKeyPem, {
      id: "lic-000009",
      licensee: "Ada",
      plan: "pro",
      days: 30,
    });
    writeFileSync(join(home, "license.json"), JSON.stringify(lic));
  }
  const c = new R.LocalCortex({
    home,
    root: process.cwd(),
    cfg,
    now: () => now,
    overrides: {
      market: new FakeMarketData(m),
      clef: null,
      quiet: true,
      broker: new FakeBroker(m, 54, () => now),
      ...(o.liveKey ? { liveBroker: new FakeBroker(m, 54, () => now) } : {}),
    },
  });
  const flag = () =>
    (c.brain as unknown as { deps: { readKillFlag: () => Promise<KillFlag> } }).deps.readKillFlag();
  return { c, home, flag };
}

describe("licence and terms gate the broker accounts (RULE-423, RULE-431, F-067)", () => {
  it("RULE-423: paper mode without a valid licence holds new entries (reason: no valid licence)", async () => {
    const { c, flag } = cortex({ mode: "paper", terms: TERMS_VERSION });
    expect(await flag()).toMatchObject({ accounts: ["ALL"], reason: "no valid licence" });
    await c.stop();
  });

  it("RULE-423: a LIVE account without a licence holds entries too (even in demo mode)", async () => {
    const { c, flag } = cortex({ mode: "demo", terms: TERMS_VERSION, liveKey: true });
    expect(await flag()).toMatchObject({ reason: "no valid licence" });
    await c.stop();
  });

  it("RULE-423: demo without a live account is never held by the licence", async () => {
    const { c, flag } = cortex({ mode: "demo" });
    expect(await flag()).toBe(false);
    await c.stop();
  });

  it("RULE-431 / F-067: with a licence, entries are held until the current terms are accepted; an old version asks again", async () => {
    const none = cortex({ mode: "paper", license: true });
    expect(await none.flag()).toMatchObject({ reason: "terms not accepted" });
    await none.c.stop();
    const old = cortex({ mode: "paper", license: true, terms: "2020-01-01" });
    expect(await old.flag()).toMatchObject({ reason: "terms not accepted" });
    await old.c.stop();
    const ok = cortex({ mode: "paper", license: true, terms: TERMS_VERSION });
    expect(await ok.flag()).toBe(false);
    await ok.c.stop();
  });

  it("RULE-431: settings accept only the current terms version", async () => {
    const h = tmp();
    C.saveConfig(C.newConfig("demo"), h);
    const { LocalSettings } = await import("../../local/settings.ts");
    const s = new LocalSettings({
      home: h,
      cfg: () => C.loadConfig(h) ?? C.newConfig(),
      reload: () => undefined,
      pool: () => null,
      clef: () => ({ ok: false, level: "off", text: "off" }),
    });
    await s.save({ terms: { version: "2020-01-01", accepted_at: 1 } });
    expect(C.loadConfig(h)?.terms ?? null).toBeNull();
    await s.save({ terms: { version: TERMS_VERSION, accepted_at: 1 } });
    expect(C.loadConfig(h)?.terms?.version).toBe(TERMS_VERSION);
  });
});

describe("licence lifetime (RULE-430, RULE-453)", () => {
  it("RULE-430: a 14-day token works offline through day 14 and is refused on day 15", () => {
    const lic = L.issueLicense(PUB.privateKeyPem, {
      id: "lic-000010",
      licensee: "Ada",
      plan: "pro",
      days: 14,
    });
    const issued = Date.parse(lic.issued_at ?? new Date().toISOString());
    expect(L.checkLicense(lic, PUB.publicKeyB64, issued + 14 * 86_400_000 - 60_000)).toMatchObject({
      ok: true,
    });
    expect(L.checkLicense(lic, PUB.publicKeyB64, issued + 15 * 86_400_000)).toMatchObject({ ok: false });
  });

  it("RULE-453: the app asks the licence server every 3 h (at most every 2.5 h); pulse steps are time-boxed", () => {
    expect(L.CHECK_EVERY_MS).toBe(2.5 * 3_600_000);
    expect(readFileSync("local/cli.ts", "utf8")).toContain("setInterval(refresh, 3 * 3_600_000)");
    const brain = readFileSync("src/cortex/Brain.ts", "utf8");
    expect(brain).toContain("export const STEP_MS = { io: 45_000, model: 120_000 } as const;");
    expect(R.STALL_MS).toBe(180_000);
  });
});

describe("local Clef and court capacity (RULE-396, RULE-447)", () => {
  const pool = parsePool(undefined);
  const built = () => buildPool(doctrine, buildProviders({ GROQ_API_KEY: "gsk_fixture" }), pool);

  it("RULE-396: Workers AI when the Cloudflare key is set, else the shim on the pool's best model", () => {
    const base = C.newConfig("demo");
    const cf = R.resolveClef(
      { ...base, keys: { CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_API_TOKEN: "fixture" } },
      built(),
    );
    expect(cf.label).toBe("cloudflare");
    const shim = R.resolveClef(base, built());
    expect(shim.label).toMatch(/^llm:/);
    expect(shim.clef?.constructor.name).toBe("ShimClef");
    expect(R.resolveClef({ ...base, clef: "off" }, built()).label).toBe("off");
  });

  it("RULE-447: unlimited hearings only once the pool has a paid or local model (or the user says so)", () => {
    const cfg = C.newConfig("demo");
    const report = (tiers: string[]) => ({ entries: tiers.map((tier) => ({ tier })) }) as never;
    expect(R.courtUnlimited(cfg, report(["free", "free"]))).toBe(false);
    expect(R.courtUnlimited(cfg, report(["free", "paid"]))).toBe(true);
    expect(R.courtUnlimited(cfg, report(["local"]))).toBe(true);
    expect(R.courtUnlimited({ ...cfg, court: { unlimited: false } }, report(["paid"]))).toBe(false);
    expect(R.courtUnlimited({ ...cfg, court: { unlimited: true } }, report(["free"]))).toBe(true);
  });
});

describe("backups and keys (RULE-406, RULE-457)", () => {
  it("RULE-406: backups use scrypt N=2^15 → AES-256-GCM and carry keys only when asked", () => {
    const cfg = {
      ...C.newConfig("paper"),
      keys: { ALPACA_PAPER_KEY_ID: "PKFIX", ALPACA_PAPER_SECRET: "fixture-value" },
    };
    const env = JSON.parse(makeBackup({ cfg, includeKeys: false, passphrase: "passphrase-1", files: {} }));
    expect(env.kdf).toMatchObject({ name: "scrypt", n: 2 ** 15, r: 8, p: 1 });
    expect(env.with_keys).toBe(false);
    expect(typeof env.iv).toBe("string");
    expect(typeof env.tag).toBe("string"); // GCM auth tag
    expect(
      JSON.parse(makeBackup({ cfg, includeKeys: true, passphrase: "passphrase-1", files: {} })).with_keys,
    ).toBe(true);
  });

  it("RULE-457: the app moves keys to the keychain once; a recorded choice (either way) sticks", () => {
    expect(shouldAutoKeychain({ secret_store: "file" })).toBe(true);
    expect(shouldAutoKeychain({ secret_store: "file", secret_store_chosen: true })).toBe(false);
    expect(shouldAutoKeychain({ secret_store: "keychain" })).toBe(false);
    const cli = readFileSync("local/cli.ts", "utf8");
    expect(cli).toContain("process.env.CORTEX_PARENT_PID ? autoKeychain(home, first) : first");
    expect(cli).toMatch(/let next: LocalConfig = \{ \.\.\.cfg, secret_store_chosen: true \}/);
  });
});

describe("local research jobs (RULE-439, RULE-435)", () => {
  const ctx = () => ({
    researchDir: "/r",
    home: tmp(),
    url: "http://127.0.0.1:8754",
    cfg: C.newConfig("paper"),
  });

  it("RULE-439: local job specs carry no GitHub identity and run as local processes", () => {
    for (const [wf, inputs] of [
      ["governor.yml", { weekly: "true" }],
      ["research.yml", { job: "crypto" }],
      ["research.yml", { job: "dossier", symbol: "BTC/USD" }],
    ] as const) {
      const s = jobFor(wf, inputs, ctx());
      expect(s?.cmd).toBe("uv");
      expect(Object.keys(s?.env ?? {}).filter((k) => /GITHUB|^GH_/.test(k))).toEqual([]);
    }
  });

  it("RULE-439: a GitHub token in the parent's environment is not passed to the research subprocess", async () => {
    const prev = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "ghp_fixture_not_real";
    let seen: Record<string, string | undefined> = {};
    const fakeSpawn = ((_cmd: string, _args: string[], o: { env: Record<string, string> }) => {
      seen = o.env;
      return { stdout: null, stderr: null, on: () => undefined, pid: 1 };
    }) as never;
    try {
      const c = ctx();
      const jobs = new LocalJobs(
        { ...c, cfg: { ...c.cfg, research: { enabled: true, max_parallel: 2 } } },
        fakeSpawn,
      );
      await jobs.dispatch("governor.yml", {});
    } finally {
      if (prev === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prev;
    }
    expect(seen.GITHUB_TOKEN).toBeUndefined();
  });
});

describe("Alpaca bars paging (RULE-292)", () => {
  it("RULE-292: multi-symbol daily bars are read 1,000 rows per page and follow next_page_token", async () => {
    const urls: string[] = [];
    const bar = (t: string) => ({ t, o: 1, h: 1, l: 1, c: 1, v: 1 });
    const f = async (u: string) => {
      urls.push(u);
      const page = new URL(u).searchParams.get("page_token");
      return Response.json(
        page === null
          ? { bars: { AAPL: [bar("2026-10-01T00:00:00Z")] }, next_page_token: "p2" }
          : { bars: { MSFT: [bar("2026-10-01T00:00:00Z")] }, next_page_token: null },
      );
    };
    const md = new AlpacaMarketData({ keyId: "k", secret: "s" }, () => undefined, f as never);
    const out = await md.stockDailyBars(["AAPL", "MSFT"], 30, Date.parse("2026-10-22T00:00:00Z"));
    expect(Object.keys(out).sort()).toEqual(["AAPL", "MSFT"]);
    expect(urls).toHaveLength(2);
    expect(urls.every((u) => new URL(u).searchParams.get("limit") === "1000")).toBe(true);
    expect(new URL(urls[1] as string).searchParams.get("page_token")).toBe("p2");
  });
});

describe("hub leaderboard (RULE-386)", () => {
  function hubDb(): HubDb {
    const db = new DatabaseSync(":memory:");
    for (const f of readdirSync("hub/migrations")
      .filter((x) => x.endsWith(".sql"))
      .sort())
      db.exec(readFileSync(`hub/migrations/${f}`, "utf8"));
    return {
      all: async <T>(q: string, ...b: unknown[]) => db.prepare(q).all(...(b as never[])) as T[],
      first: async <T>(q: string, ...b: unknown[]) =>
        (db.prepare(q).get(...(b as never[])) as T | undefined) ?? null,
      run: async (q: string, ...b: unknown[]) => void db.prepare(q).run(...(b as never[])),
    };
  }
  function chain(n: number, t0: number): FeedRow[] {
    const rows: FeedRow[] = [];
    let prev = "0".repeat(64);
    for (let seq = 1; seq <= n; seq++) {
      const payload = JSON.stringify({ symbol: "BTC/USD", pnl_cents: 40, ret_pct: 1 });
      const sha = rowHash(prev, seq, t0 + seq, "EXIT", payload);
      rows.push({
        seq,
        ts: t0 + seq,
        account: "PAPER",
        kind: "EXIT",
        ref_id: null,
        payload_json: payload,
        prev_row_sha256: prev,
        row_sha256: sha,
      });
      prev = sha;
    }
    return rows;
  }
  async function publish(db: HubDb, n: number, now: number, name: string) {
    const key = await generateAgentKey();
    const rows = chain(n, now - 1000);
    const head = { seq: n, sha: rows.at(-1)?.row_sha256 ?? "" };
    const body = { v: 1 as const, public_key: key.publicKey, name, sent_at: now, head, rows };
    const res = await handleHub(
      new Request("https://hub.test/v1/feed", {
        method: "POST",
        body: canonical({ ...body, sig: await signPayload(key.privateKey, body) }),
      }),
      db,
      now,
    );
    expect(res.status).toBe(200);
    return key.agentId;
  }

  it("RULE-386: an agent with 4 closed trades is not ranked; 5 is", async () => {
    const db = hubDb();
    const now = 5_000_000;
    const four = await publish(db, 4, now, "four");
    const five = await publish(db, 5, now, "five");
    const lb = (await (await handleHub(new Request("https://hub.test/v1/leaderboard"), db, now)).json()) as {
      agents: { agent_id: string }[];
    };
    expect(lb.agents.map((a) => a.agent_id)).toEqual([five]);
    expect(lb.agents.map((a) => a.agent_id)).not.toContain(four);
  });
});

describe("intervention record of a local flatten (RULE-260)", () => {
  it("RULE-260: the local app's flatten reason is 'requested by you (app)' (see the Governor xfail in research/tests)", () => {
    expect(readFileSync("local/runtime.ts", "utf8")).toContain(
      'b.flatten(a, `requested by you (${by.replace(/^web:.*/, "app")})`)',
    );
    expect(readFileSync("src/cortex/AgentCortexDO.ts", "utf8")).toContain(
      "this.brain.flatten(account, `operator ${by}`)",
    );
  });
});
