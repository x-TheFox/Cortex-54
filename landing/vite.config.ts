import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { CONSTITUTION, CONSTITUTION_SHA256, DOCTRINE, DOCTRINE_SHA256 } from "../src/generated/config.ts";
import {
  CHECKOUT_URL,
  EDITION,
  ENTERPRISE,
  FOUNDER_SEATS,
  ORDERS_URL,
  PLANS,
  TIERS,
  TRIAL_DAYS,
} from "./checkout.ts";
import { faqHtml, jsonLd } from "./seo.ts";

const root = fileURLToPath(new URL(".", import.meta.url));

/**
 * The landing page (ADR-084). Static, vanilla TypeScript. Every rule and limit it prints comes from config/ through
 * src/generated/config.ts at build time, so the page cannot drift from what the brain enforces. A `%%TOKEN%%` left in
 * the HTML fails the build.
 */

const pct = (x: number) => `${+(x * 100).toFixed(2)}%`;
const usd = (x: number) => `$${x.toFixed(2)}`;
const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const TITLES: Record<string, string> = {
  U1: "No contract, no order.",
  U2: "Models never size.",
  U3: "Hard caps. Cash only.",
  U4: "Every position has an exit.",
  U5: "The kill switch is sacred.",
  U6: "Fail closed.",
  U7: "The journal can't be rewritten.",
  U8: "Changing itself needs your approval.",
};
const ROMAN = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII"];

function constitutionHtml(): string {
  const inverse = CONSTITUTION.allowed.inverse_etfs_1x.join(", ");
  return CONSTITUTION.untouchables
    .map((u, i) => {
      const rule = u.rule
        .replace(/ \(ADR-\d+\)/g, "")
        .replace("the 1x inverse ETFs listed in allowed.inverse_etfs_1x", `the 1x inverse ETFs (${inverse})`);
      return `<li class="article" data-reveal>
  <span class="article-num" aria-hidden="true">${ROMAN[i]}</span>
  <div class="article-body">
    <h3 class="article-title"><span class="sr-only">Article ${i + 1}: </span>${esc(TITLES[u.id] ?? u.name)}</h3>
    <p class="article-text">${esc(rule)}</p>
    <code class="article-id">${esc(u.id)} · ${esc(u.name)}</code>
  </div>
</li>`;
    })
    .join("\n");
}

const money = (x: number) => `$${x.toLocaleString("en-US")}`;

/** The rung ladder (docs/RISK_DOCTRINE.md §3): every limit is a share of equity, tightening as equity grows. */
function rungRows(): string {
  const names = ["R1", "R2", "R3", "R4", "R5"] as const;
  return names
    .map((n) => {
      const r = DOCTRINE.rungs[n];
      const range =
        r.equity_max === null
          ? `${money(r.equity_min)} and up · no ceiling`
          : r.equity_min === 0
            ? `under ${money(r.equity_max)}`
            : `${money(r.equity_min)} – ${money(r.equity_max)}`;
      return `<tr><th scope="row">${n}</th><td>${range}</td><td>${pct(r.per_trade_risk)}</td><td>${pct(
        r.max_position_notional,
      )}</td><td>${r.max_positions}</td><td>${pct(r.total_heat)}</td></tr>`;
    })
    .join("\n");
}

/**
 * SAV-MKT-002 / LEGAL_STRATEGY.md: the only performance numbers on the site. They come from landing/results.json, which
 * scripts/build-results.py builds from committed replay records (each with its file hash), never typed by hand. Every
 * period shows the drop next to the return and buy-and-hold beside both, under a hypothetical-performance disclosure.
 */
type Res = {
  annual: number;
  total: number;
  max_drop: number;
  worst_day?: number;
  trades?: number;
  win_rate?: number | null;
  profit_factor?: number | null;
  sharpe?: number | null;
};
type Period = {
  id: string;
  label: string;
  short: boolean;
  savant_1k: Res;
  benchmarks: (Res & { label: string })[];
};
const RESULTS = JSON.parse(readFileSync(new URL("./results.json", import.meta.url), "utf8")) as {
  periods: Period[];
};
const sp = (x: number) => `${x >= 0 ? "+" : "−"}${Math.abs(x * 100).toFixed(1)}%`;
const drop = (x: number) => `−${(x * 100).toFixed(1)}%`;
function resultRows(): string {
  return RESULTS.periods
    .map((p) => {
      const ret = (r: Res) =>
        p.short ? `${sp(r.total)} <small>in the period</small>` : `${sp(r.annual)} <small>a year</small>`;
      const s = p.savant_1k;
      const bench = p.benchmarks
        .map((b) => `<td>${ret(b)}<br><small>worst drop ${drop(b.max_drop)}</small></td>`)
        .join("");
      // JP-P4.2: win rate, profit factor and Sharpe beside the return, from the same run record
      const stats = [
        s.win_rate != null ? `${Math.round(s.win_rate * 100)}% of trades won` : null,
        s.profit_factor != null ? `profit factor ${s.profit_factor.toFixed(2)}` : null,
        s.sharpe != null ? `Sharpe ${s.sharpe.toFixed(2)}` : null,
      ]
        .filter(Boolean)
        .join(" · ");
      return `<tr><th scope="row">${esc(p.label)}</th><td><b>${ret(s)}</b><br><small>worst drop ${drop(
        s.max_drop,
      )} · worst day ${sp(s.worst_day ?? 0)} · ${s.trades ?? 0} trades${stats ? `<br>${stats}` : ""}</small></td>${bench}</tr>`;
    })
    .join("\n");
}
/** The plain reading of the table, every number from results.json: how deep the engine fell against holding the
 * market, and how the most recent period went. */
function resultEdge(): string {
  const pc = (x: number) => `${(x * 100).toFixed(1)}%`;
  const long = RESULTS.periods.find((x) => !x.short) ?? RESULTS.periods[0];
  const recent = RESULTS.periods.find((x) => x.short);
  if (!long) return "";
  const [btc, spy] = long.benchmarks;
  const parts = [
    `In ${esc(long.label)}, its worst drop was ${pc(long.savant_1k.max_drop)}${btc ? `, against ${pc(btc.max_drop)} for Bitcoin` : ""}${spy ? ` and ${pc(spy.max_drop)} for the S&amp;P 500` : ""}.`,
  ];
  if (recent) {
    const rs = recent.benchmarks[1];
    parts.push(
      `In ${esc(recent.label)}, it gained ${pc(recent.savant_1k.total)}${rs ? ` while the S&amp;P 500 gained ${pc(rs.total)}` : ""}, with a worst drop of ${pc(recent.savant_1k.max_drop)}.`,
    );
  }
  return parts.join(" ");
}
/** ADR-112: the smallest account the crypto breakout trades (doctrine), shown wherever the site talks account size. */
function cryptoMin(): string {
  const mins = DOCTRINE.strategies
    .filter((x) => x.arena === "CRYPTO" && x.status === "ACTIVE")
    .map((x) => (x as { min_equity_usd?: number }).min_equity_usd ?? 0);
  const m = Math.max(0, ...mins);
  if (!m) throw new Error("landing: no crypto minimum in doctrine (ADR-112)");
  return `$${m.toLocaleString("en-US")}`;
}
/** Exhibit B: how many test cases ship with the engine, counted from test/ at build time (rounded down to 50). */
function testCount(): string {
  const dir = fileURLToPath(new URL("../test", import.meta.url));
  let n = 0;
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(`${d}/${e.name}`);
      else if (/\.test\.ts$/.test(e.name))
        n += (readFileSync(`${d}/${e.name}`, "utf8").match(/^\s*(?:it|test)(?:\.each\([^)]*\))?\(/gm) ?? [])
          .length;
    }
  };
  walk(dir);
  return `${Math.floor(n / 50) * 50}+`;
}
/** Yearly vs twelve monthly payments, from the prices in checkout.ts (never typed). */
function yearlySaving(): string {
  const n = (s: string) => Number(s.replace(/[^0-9.]/g, ""));
  const save = 1 - n(PLANS.yearly.price) / (12 * n(PLANS.monthly.price));
  return `About ${Math.round(save * 100)}%`;
}
/**
 * ADR-126: the plan cards, printed from checkout.ts. Each paid card carries both price sets; the page shows the founder
 * set and src/seats.ts switches a card to the general-release set when its founder seats are gone.
 */
function planCards(): string {
  const n = (x: string) => Number(x.replace(/[^0-9.]/g, ""));
  const money = (x: number) => `$${x.toLocaleString("en-US", { maximumFractionDigits: x < 100 ? 2 : 0 })}`;
  const off = (now: string, was: string) => Math.round((1 - n(now) / n(was)) * 100);
  const tick = (items: readonly string[]) =>
    `<ul class="plan-list">${items.map((i) => `<li>${i}</li>`).join("")}</ul>`;
  const copy = {
    standard: {
      tag: "Capital preservation for all-weather compounders.",
      body: "The core engine on its steadiest setting. About 1.2% of the account at risk on any trade, a hard stop on every position, and breakers that shrink size as a drawdown grows, so your capital keeps working without you watching a screen.",
      list: [
        "Autonomous paper and live trading through your own Alpaca account",
        "The AI court: every idea argued bull against bear before a dollar moves",
        "Eight constitutional rules no model, setting or update can loosen",
        "Kill switch, drawdown breakers and a stop on every position",
        "Mac, Windows and Linux, with every update included",
        "Community hub, shared memory packs and email support",
      ],
    },
    growth: {
      tag: "Accelerated compounding for high-conviction traders.",
      body: "Everything in Standard, unlocked to the full 2% risk per trade across up to eight positions, so a winning trend is allowed to compound. A drawdown memory halves new positions once the account is 10% below its peak, so the engine protects what it has already built.",
      list: [
        "Everything in Standard",
        "The Growth risk profile: full 2% risk per trade, up to 8 positions",
        "Drawdown memory that de-risks automatically and resets at new highs",
        "Switch between Growth and Standard whenever you like",
        "Priority support with a direct line to the team",
      ],
    },
  } as const;
  const card = (t: (typeof TIERS)[keyof typeof TIERS], main: boolean) => {
    const c = copy[t.id];
    const f = t.founder;
    const r = t.retail;
    const amount = (k: "monthly" | "yearly") => {
      const per = k === "monthly" ? "/mo" : "/yr";
      const eff =
        k === "yearly"
          ? `<span class="plan-eff">${money(n(f.yearly.price) / 12)} a month, billed yearly</span>`
          : `<span class="plan-eff">Billed monthly, cancel any time</span>`;
      return `<div class="plan-price-block" data-period="${k}">
                <p class="plan-price"><span class="plan-amount" data-founder-price="${esc(f[k].price)}" data-retail-price="${esc(r[k].price)}">${f[k].price}</span><span class="plan-per">${per}</span></p>
                <p class="plan-was" data-strike><s>${r[k].price}${per}</s> <span class="plan-save">Founder price · save ${off(f[k].price, r[k].price)}%</span></p>
                ${eff}
              </div>`;
    };
    const buy = (k: "monthly" | "yearly") =>
      `<a class="btn ${main ? "btn-ink" : "btn-line"} plan-buy" data-period="${k}" data-founder-href="${esc(f[k].url)}" data-retail-href="${esc(r[k].url)}" href="${esc(f[k].url)}" data-checkout-plan rel="noopener">Start ${TRIAL_DAYS} days free <span aria-hidden="true">→</span></a>`;
    return `<article class="plan${main ? " plan-main" : ""}" data-reveal data-tier="${t.id}">
              ${main ? '<p class="plan-flag">Most popular</p>' : ""}
              <p class="plan-name">Savant ${t.name} <span data-edition>· Founder price</span></p>
              <p class="plan-tag">${c.tag}</p>
              ${amount("monthly")}
              ${amount("yearly")}
              <div class="plan-seats" data-seats><span class="plan-meter" aria-hidden="true"><span data-seat-fill></span></span><span data-seat-text>First ${FOUNDER_SEATS} seats at this price</span></div>
              ${buy("monthly")}
              ${buy("yearly")}
              <p class="plan-body">${c.body}</p>
              ${tick(c.list)}
            </article>`;
  };
  return [
    card(TIERS.standard, true),
    card(TIERS.growth, false),
    `<article class="plan plan-ent" data-reveal data-tier="enterprise">
              <p class="plan-name">Savant ${ENTERPRISE.name}</p>
              <p class="plan-tag">For funds, family offices and quantitative desks.</p>
              <div class="plan-price-block"><p class="plan-price"><span class="plan-amount">Custom</span></p><span class="plan-eff">${esc(ENTERPRISE.guide)}</span></div>
              <a class="btn btn-line plan-buy" href="${esc(ENTERPRISE.contact)}">Talk to us <span aria-hidden="true">→</span></a>
              <p class="plan-body">Multi-seat deployments, custom risk sizing and air-gapped bare-metal installs, scoped to how your desk works.</p>
              ${tick([
                "Headless daemon for Linux and macOS servers, no desktop required",
                "More slots and risk envelopes set to your mandate, inside the constitution",
                "Private institutional endpoints (FIX, custom WebSockets), built to order",
                "Direct architecture support and a dedicated engineering channel",
                "Custom compliance, hardware security module (HSM) integration and an SLA",
              ])}
              <p class="plan-fine">Institutional connectivity, HSM and SLA work is scoped and quoted per contract.</p>
            </article>`,
  ].join("\n            ");
}
function strategyCounts(): { active: number; lab: number } {
  const ss = DOCTRINE.strategies.filter((x) => x.arena !== "OPTIONS");
  return {
    // rule-based only: the court's strategies trade when it makes a case, and the replays leave them out
    active: ss.filter((x) => x.status === "ACTIVE" && !/_COURT_/.test(x.id)).length,
    lab: ss.filter((x) => x.status === "SHADOW").length,
  };
}

function checkout(): { href: string; note: string } {
  const url = CHECKOUT_URL.trim();
  if (url && !/^https:\/\//.test(url)) throw new Error("landing: CHECKOUT_URL must be an https:// link");
  if (/github\.com/i.test(url)) throw new Error("landing: checkout must not point at the source repository");
  return url
    ? { href: esc(url), note: "" }
    : {
        href: "#get",
        note: '<p class="checkout-note" data-checkout-note>Checkout opens soon. The interactive demo works today.</p>',
      };
}

function tokens(): Record<string, string> {
  const r1 = DOCTRINE.rungs.R1;
  const start = DOCTRINE.accounts.PAPER.starting_equity_usd;
  const b = DOCTRINE.breakers;
  const hl = CONSTITUTION.hard_limits;
  const f = DOCTRINE.funnel;
  const co = checkout();
  return {
    CHECKOUT_HREF: co.href,
    CHECKOUT_NOTE: co.note,
    PRICE_MONTHLY: PLANS.monthly.price,
    PRICE_YEARLY: PLANS.yearly.price,
    EDITION,
    CHECKOUT_MONTHLY: esc(PLANS.monthly.url),
    CHECKOUT_YEARLY: esc(PLANS.yearly.url),
    CHECKOUT_DEMO: esc(PLANS.demo.url),
    TRIAL_DAYS: String(TRIAL_DAYS),
    CRYPTO_MIN: cryptoMin(),
    TEST_COUNT: testCount(),
    YEARLY_SAVING: yearlySaving(),
    PLAN_CARDS: planCards(),
    FOUNDER_SEATS: String(FOUNDER_SEATS),
    ORDERS_URL: esc(ORDERS_URL),
    RUNG_ROWS: rungRows(),
    CONSTITUTION_ARTICLES: constitutionHtml(),
    CONST_SHA: CONSTITUTION_SHA256.slice(0, 12),
    DOCT_SHA: DOCTRINE_SHA256.slice(0, 12),
    START_USD: `$${start}`,
    R1_RISK_PCT: pct(r1.per_trade_risk),
    R1_RISK_USD: usd(start * r1.per_trade_risk),
    R1_NOTIONAL_PCT: pct(r1.max_position_notional),
    R1_NOTIONAL_USD: usd(start * r1.max_position_notional),
    R1_HEAT_PCT: pct(r1.total_heat),
    R1_MAX_POS: String(r1.max_positions),
    HL_RISK: pct(hl.max_per_trade_risk_pct),
    HL_NOTIONAL: pct(hl.max_position_notional_pct),
    HL_DAILY: pct(hl.max_daily_loss_pct),
    HL_DD: pct(hl.red_breaker_max_drawdown_pct),
    HL_ORDERS: String(hl.max_orders_per_day_per_account),
    HL_STALE: `${hl.max_quote_staleness_seconds} s`,
    HL_BUDGET: pct(hl.free_tier_hard_stop_fraction),
    B_YELLOW: pct(b.yellow_drawdown),
    B_ORANGE: pct(b.orange_drawdown),
    B_RED: pct(b.red_drawdown),
    B_RED_DAILY: pct(b.red_daily_loss),
    B_STOPOUTS: String(b.red_consecutive_stopouts_24h),
    B_YELLOW_X: `×${b.multipliers.YELLOW.toFixed(1)}`,
    B_GREEN_X: `×${b.multipliers.GREEN.toFixed(1)}`,
    B_PAPER_UNLOCK: `${b.paper_auto_unlock_hours} h`,
    T0_INTAKE: String(DOCTRINE.universe.max_open_intake_per_day),
    T1_BAR: String(f.tier1.escalate_threshold),
    T1_ESC: String(f.tier1.min_escalate_score),
    T1_PER_PULSE: String(f.tier1.max_batches_per_pulse),
    T2_BAR: String(f.tier2.pass_threshold),
    T2_PER_DAY: String(f.tier2.max_per_day),
    T2_QUALITY: String(f.tier3.min_structural_score),
    T3_PER_DAY: String(f.tier3.max_sprints_per_day),
    CAL_N: String(f.calibration.min_outcomes_before_trusting),
    MIN_STOP_ATR: `${DOCTRINE.sizing.min_stop_atr_multiple}`,
    HURDLE: `${DOCTRINE.fees.hurdle_multiple}`,
    RESULT_ROWS: resultRows(),
    RESULT_EDGE: resultEdge(),
    STRATS_ACTIVE: String(strategyCounts().active),
    STRATS_LAB: String(strategyCounts().lab),
    // ADR-101: structured data and the visible FAQ it describes
    JSON_LD: jsonLd(),
    FAQ_HTML: faqHtml(),
  };
}

/** The results switch (scripts/build-landing.ts; on unless SAVANT_RESULTS=off): off strips the exhibit. */
export const RESULTS_ON = process.env.SAVANT_RESULTS !== "off";
export function resultsSwitch(html: string, on = RESULTS_ON): string {
  return on
    ? html.replace(/<!-- results:(?:start|end) -->\n?/g, "")
    : html.replace(/<!-- results:start -->[\s\S]*?<!-- results:end -->\n?/g, "");
}

function fromConfig(): Plugin {
  return {
    name: "cortex-config-tokens",
    transformIndexHtml(html) {
      const t = tokens();
      const out = resultsSwitch(html).replace(/%%([A-Z0-9_]+)%%/g, (m, k: string) => t[k] ?? m);
      const left = out.match(/%%[A-Z0-9_]+%%/g);
      if (left) throw new Error(`landing: unknown config tokens ${left.join(", ")}`);
      return out;
    },
  };
}

/** Strict CSP as a meta tag in the built page only (the dev server injects inline HMR code). */
/** JP-P6: preload the headline font (Newsreader, latin) so the hero headline doesn't wait on slow networks. */
function preloadHeadlineFont(): Plugin {
  return {
    name: "preload-headline-font",
    apply: "build",
    transformIndexHtml(html, ctx) {
      const file = Object.keys(ctx.bundle ?? {}).find((f) =>
        /newsreader-latin-wght-normal.*\.woff2$/.test(f),
      );
      if (!file) return html;
      return html.replace(
        "</head>",
        `    <link rel="preload" as="font" type="font/woff2" href="/${file}" crossorigin>\n  </head>`,
      );
    },
  };
}

function csp(): Plugin {
  const policy = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "frame-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
  return {
    name: "cortex-landing-csp",
    apply: "build",
    transformIndexHtml(html) {
      return html.replace(
        "<!--CSP-->",
        `<meta http-equiv="Content-Security-Policy" content="${policy}" />\n    <meta name="referrer" content="no-referrer" />`,
      );
    },
  };
}

const HUB_PROXY = {
  // HUB_PROXY=http://127.0.0.1:8791 points the pages at a local hub (wrangler dev) instead of production
  target: process.env.HUB_PROXY || "https://hub.getsavant.pro",
  changeOrigin: true,
  rewrite: (p: string) => p.replace(/^\/hub/, ""),
};

export default defineConfig({
  root,
  base: "./",
  plugins: [fromConfig(), csp(), preloadHeadlineFont()],
  // /hub mirrors the vercel.json rewrite to the community hub (ADR-095), so the community pages work locally too
  server: { port: 5175, strictPort: true, proxy: { "/hub": HUB_PROXY } },
  // AUDIT FX-03: SAVANT_API_PROXY=http://127.0.0.1:8791 sends /api to a local licence server (production: vercel.json)
  preview: {
    port: Number(process.env.PREVIEW_PORT) || 5176,
    strictPort: true,
    proxy: {
      "/hub": HUB_PROXY,
      ...(process.env.SAVANT_API_PROXY
        ? {
            "/api": { target: process.env.SAVANT_API_PROXY, rewrite: (p: string) => p.replace(/^\/api/, "") },
          }
        : {}),
    },
  },
  build: {
    outDir: fileURLToPath(new URL("../landing-dist", import.meta.url)),
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        welcome: fileURLToPath(new URL("./welcome/index.html", import.meta.url)),
        notfound: fileURLToPath(new URL("./404.html", import.meta.url)),
        account: fileURLToPath(new URL("./account/index.html", import.meta.url)),
        activate: fileURLToPath(new URL("./activate/index.html", import.meta.url)),
        community: fileURLToPath(new URL("./community/index.html", import.meta.url)),
        communityAgent: fileURLToPath(new URL("./community/agent/index.html", import.meta.url)),
        impact: fileURLToPath(new URL("./impact/index.html", import.meta.url)),
        contact: fileURLToPath(new URL("./contact/index.html", import.meta.url)),
      },
    },
    emptyOutDir: true,
    sourcemap: false,
    target: "es2022",
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
  },
});
