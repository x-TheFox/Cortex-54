/**
 * Rules register (first half): rules that live in config and repository shape — doctrine may only tighten the
 * constitution, the free-tier platform choices, schedules, pins, purity and bundle size. Each test title starts with
 * its rule id.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { DecisionContractSchema } from "../../src/contracts/decision-contract.ts";
import { type Doctrine, doctrineViolations } from "../../src/contracts/doctrine.ts";
import { DISPATCH_JOBS } from "../../src/cortex/dispatch.ts";
import { GeminiProvider, LlmRouter } from "../../src/court/llm.ts";
import { contract } from "../fixtures/validator.ts";
import { constitution as c, shippedDoctrine as d } from "../helpers.ts";

const read = (p: string) => readFileSync(p, "utf8");
const stripJsonc = (s: string) => s.replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/.*$/gm, "");
const files = (dir: string, re = /\.tsx?$/): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return f === "node_modules" || f === "generated" ? [] : files(p, re);
    return re.test(f) ? [p] : [];
  });
const loosened = (mutate: (x: Doctrine) => void): string[] => {
  const x = structuredClone(d);
  mutate(x);
  return doctrineViolations(x, c);
};
const h = c.hard_limits;

describe("doctrine may only tighten the constitution (RULE-003 / 069)", () => {
  it("RULE-003: the shipped doctrine is inside the constitution", () => {
    expect(doctrineViolations(d, c)).toEqual([]);
  });

  it.each<[string, (x: Doctrine) => void, RegExp]>([
    [
      "looser RED drawdown",
      (x) => {
        x.breakers.red_drawdown = h.red_breaker_max_drawdown_pct + 0.01;
      },
      /red_drawdown/,
    ],
    [
      "looser RED daily loss",
      (x) => {
        x.breakers.red_daily_loss = h.max_daily_loss_pct + 0.01;
      },
      /red_daily_loss/,
    ],
    [
      "more positions",
      (x) => {
        x.rungs.R2.max_positions = h.max_concurrent_positions + 1;
      },
      /R2\.max_positions/,
    ],
    [
      "higher hard-stop fraction",
      (x) => {
        x.budgets.hard_stop_fraction = h.free_tier_hard_stop_fraction + 0.05;
      },
      /hard_stop_fraction/,
    ],
    [
      "shorter PAPER unlock",
      (x) => {
        x.breakers.paper_auto_unlock_hours = h.paper_red_auto_unlock_min_hours - 1;
      },
      /paper_auto_unlock_hours/,
    ],
    [
      "closer ATR stop",
      (x) => {
        x.sizing.min_stop_atr_multiple = h.min_stop_atr_multiple - 0.1;
      },
      /min_stop_atr_multiple/,
    ],
    [
      "more heat",
      (x) => {
        x.rungs.R3.total_heat = h.max_total_heat_pct + 0.01;
      },
      /R3\.total_heat/,
    ],
    [
      "bigger positions",
      (x) => {
        x.rungs.R4.max_position_notional = h.max_position_notional_pct + 0.01;
      },
      /R4\.max_position_notional/,
    ],
    [
      "more per-trade risk",
      (x) => {
        x.rungs.R5.per_trade_risk = h.max_per_trade_risk_pct + 0.001;
      },
      /R5\.per_trade_risk/,
    ],
  ])("RULE-003: %s fails the build", (_, mutate, re) => {
    expect(loosened(mutate).some((v) => re.test(v))).toBe(true);
  });

  it("RULE-069: cash only — LIVE may not trade an arena the constitution forbids it, and the build script exits on any violation", () => {
    const v = loosened((x) => {
      const s = x.strategies.find((y) => y.arena === "OPTIONS");
      if (s) s.accounts = ["PAPER", "LIVE"];
    });
    expect(v.some((m) => /OPTIONS on LIVE/.test(m))).toBe(true);
    const script = read("scripts/build-config.ts");
    expect(script).toMatch(/doctrineViolations\(doctrine, constitution\)/);
    expect(script).toMatch(/process\.exit\(1\)/);
  });
});

describe("constitution is git-only (RULE-065)", () => {
  it("RULE-065: no runtime code (worker, brain, local daemon, web) writes the constitution", () => {
    const runtime = [...files("src"), ...files("local"), ...files("workers"), ...files("web/src")];
    const offenders = runtime.filter((f) => {
      const s = read(f);
      return /constitution/i.test(s) && /(writeFile|writeFileSync|appendFile)[^;\n]*constitution/i.test(s);
    });
    expect(offenders).toEqual([]);
    // the brain only ever sees the parsed, build-time constant
    expect(read("src/cortex/AgentCortexDO.ts")).toMatch(/c: CONSTITUTION,/);
  });
});

describe("no always-on sockets (RULE-085 / 096 / 161)", () => {
  it("RULE-085: nothing in the workers opens an outbound WebSocket or TCP socket; the brain polls on alarms", () => {
    const offenders = [...files("src"), ...files("workers")].filter((f) =>
      /new WebSocket\(|cloudflare:sockets|\bconnect\(\s*\{?\s*hostname/.test(read(f)),
    );
    expect(offenders).toEqual([]);
    expect(read("src/cortex/AgentCortexDO.ts")).toMatch(/storage\.setAlarm\(/);
  });

  it("RULE-096: the DO has no WebSocket hibernation handlers (outbound sockets can't hibernate)", () => {
    const s = read("src/cortex/AgentCortexDO.ts");
    expect(s).not.toMatch(/webSocketMessage|acceptWebSocket|WebSocketPair/);
    expect(s).toMatch(/override async alarm\(\)/);
  });

  it("RULE-161: cadence is 60 s exposed and 300 s flat, both well inside the reaction cap", () => {
    expect(d.cadence.pulse_seconds_exposed).toBe(60);
    expect(d.cadence.pulse_seconds_flat).toBe(300);
  });
});

describe("free-tier platform (RULE-160 / 164 / 168 / 099 / 121 / 180)", () => {
  const wrangler = stripJsonc(read("wrangler.jsonc"));

  it("RULE-160: no paid-only bindings (Containers, R2, Zero Trust/Access, Vectorize, Workflows)", () => {
    for (const key of ["r2_buckets", "containers", "vectorize", "workflows", "browser", "hyperdrive"])
      expect(wrangler).not.toMatch(new RegExp(`"${key}"\\s*:`));
    expect(wrangler).not.toMatch(/cloudflareaccess|access\.cloudflare/i);
  });

  it("RULE-164: the brain is a plain Durable Object from cloudflare:workers, not the Agents SDK", () => {
    const s = read("src/cortex/AgentCortexDO.ts");
    expect(s).toMatch(/import \{ DurableObject \} from "cloudflare:workers"/);
    expect(s).toMatch(/class AgentCortexDO extends DurableObject</);
    const pkg = JSON.parse(read("package.json")) as Record<string, Record<string, string> | undefined>;
    expect({ ...pkg.dependencies, ...pkg.devDependencies }).not.toHaveProperty("agents");
    expect(files("src").filter((f) => /from "agents/.test(read(f)))).toEqual([]);
  });

  it("RULE-168: the order state machine lives only in the Brain, and no Workflow class runs trading", () => {
    const writers = [...files("src"), ...files("local")].filter((f) =>
      /(INSERT( OR \w+)? INTO|UPDATE) orders\b/.test(read(f)),
    );
    expect(writers).toEqual(["src/cortex/Brain.ts"]);
    const workflows = files("src").filter((f) => /extends WorkflowEntrypoint/.test(read(f)));
    expect(workflows.length).toBeLessThanOrEqual(1);
  });

  it("RULE-121: the cortex Worker bundle is under 2 MB gzip (RULE-099: well under the 3 MB Free limit)", async () => {
    const out = await build({
      entryPoints: ["src/index.ts"],
      bundle: true,
      format: "esm",
      platform: "neutral",
      write: false,
      minify: true,
      external: ["cloudflare:*", "node:*"],
      mainFields: ["module", "main"],
      conditions: ["workerd", "worker", "browser"],
      logLevel: "silent",
    });
    const gz = gzipSync(out.outputFiles[0]?.contents ?? new Uint8Array()).length;
    expect(gz).toBeGreaterThan(10_000); // sanity: it really bundled the worker
    expect(gz).toBeLessThan(2 * 1024 * 1024);
  }, 30_000);

  it("RULE-180: no in-Worker image rendering (satori/resvg); charts are QuickChart URLs", async () => {
    const pkg = read("package.json");
    expect(pkg).not.toMatch(/satori|resvg/);
    const { equityChartUrl } = await import("../../src/cortex/cards.ts");
    const url = equityChartUrl([
      [0, 54],
      [3_600_000, 54.5],
    ]);
    expect(url ?? "").toMatch(/^https:\/\/quickchart\.io\/chart\?/);
  });
});

describe("schedules (RULE-087 / 208 / 209 / 224)", () => {
  const sentinel = stripJsonc(read("workers/sentinel/wrangler.jsonc"));

  it("RULE-087: the sentinel is its own deploy on a per-minute cron, with a GitHub backup tick every 30 min", () => {
    expect(sentinel).toMatch(/"name"\s*:\s*"[^"]*sentinel[^"]*"/);
    expect(sentinel).toMatch(/"crons"\s*:\s*\[\s*"\* \* \* \* \*"\s*\]/);
    expect(read(".github/workflows/watchdog.yml")).toMatch(/cron:\s*"\*\/30 \* \* \* \*"/);
  });

  it("RULE-208: cortex runs */5 (alarm self-heal) and the sentinel alerts after 8 stale minutes", () => {
    expect(stripJsonc(read("wrangler.jsonc"))).toMatch(/"crons"\s*:\s*\[\s*"\*\/5 \* \* \* \*"\s*\]/);
    expect(sentinel).toMatch(/"STALE_ALERT_MINUTES"\s*:\s*"8"/);
  });

  it("RULE-209: watchdog.yml stays as an independent 30-minute backup", () => {
    const y = read(".github/workflows/watchdog.yml");
    expect(y).toMatch(/schedule:/);
    expect(y).toMatch(/\*\/30 \* \* \* \*/);
  });

  it("RULE-224: the Governor runs daily at 06:23 UTC (Mon–Sat) and weekly on Sunday, in the workflow and the dispatcher", () => {
    const y = read(".github/workflows/governor.yml");
    expect(y).toMatch(/cron:\s*"23 6 \* \* 1-6"/);
    expect(y).toMatch(/cron:\s*"23 6 \* \* 0"/);
    const gov = DISPATCH_JOBS.filter((j) => j.workflow === "governor.yml");
    expect(gov.map((j) => [j.cron, j.inputs?.weekly])).toEqual([
      ["23 6 * * 1-6", "false"],
      ["23 6 * * 0", "true"],
    ]);
  });
});

describe("pins (RULE-184 / 210)", () => {
  it("RULE-184: TypeScript ^5.9.3 and Vitest ^4.1", () => {
    const pkg = JSON.parse(read("package.json")) as { devDependencies: Record<string, string> };
    expect(pkg.devDependencies.typescript).toMatch(/^\^5\.(9\.([3-9]|\d{2,})|[1-9]\d)/);
    expect(pkg.devDependencies.vitest).toMatch(/^\^4\.([1-9])/);
  });

  it("RULE-210: research.yml checks out the upstream skills at a pinned 40-hex SHA", () => {
    const y = read(".github/workflows/research.yml");
    expect(y).toMatch(/UPSTREAM_SHA:\s*[0-9a-f]{40}\s*$/m);
    expect(y).toMatch(/checkout --quiet "\$\{UPSTREAM_SHA\}"/);
  });
});

describe("determinism and prompts (RULE-131 / 132)", () => {
  it("RULE-131: risk, sizing, fee and indicator code has no clock, randomness or I/O", () => {
    const pure = [...files("src/risk"), "src/strategy/indicators.ts"];
    const offenders = pure.filter((f) =>
      /Date\.now\(|new Date\(\s*\)|Math\.random\(|\bfetch\(|performance\.now\(/.test(read(f)),
    );
    expect(offenders).toEqual([]);
  });

  it("RULE-132: every prompt version is a versioned name@N constant, unique, and contracts must record one per model", async () => {
    const versions = files("src")
      .flatMap((f) => [...read(f).matchAll(/export const (\w+_PROMPT_VERSION) = "([^"]+)"/g)])
      .map((m) => [m[1] as string, m[2] as string] as const);
    expect(versions.length).toBeGreaterThanOrEqual(8);
    for (const [, v] of versions) expect(v).toMatch(/^[a-z0-9-]+@\d+$/);
    expect(new Set(versions.map(([, v]) => v)).size).toBe(versions.length);
    const prompts = await import("../../src/court/prompts.ts");
    expect(prompts.BULL_PROMPT_VERSION).toMatch(/^bull@/);
    expect(prompts.BEAR_PROMPT_VERSION).toMatch(/^bear@/);
    const noVersion = structuredClone(contract) as { models_used: Record<string, unknown>[] };
    delete noVersion.models_used[0]?.prompt_version;
    expect(DecisionContractSchema.safeParse(noVersion).success).toBe(false);
  });
});

describe("court timeouts (RULE-216)", () => {
  it("RULE-216: provider calls get at most 60 s and the provider aborts the request at that deadline", async () => {
    expect(d.llm_routing.timeout_ms).toBeLessThanOrEqual(60_000);
    expect(d.llm_routing.panel.timeout_ms).toBeLessThanOrEqual(60_000);
    const seen: number[] = [];
    const router = new LlmRouter(
      {
        gemini: {
          async complete(_m, _r, timeoutMs) {
            seen.push(timeoutMs);
            return { text: '{"ok":true}', inputTokens: 1, outputTokens: 1 };
          },
        },
      },
      d,
      () => 0,
    );
    await router.run(
      [{ provider: "gemini", model: "m" }],
      { system: "s", user: "u", maxOutputTokens: 10, schema: {} },
      (x) => x,
      [],
      () => {},
    );
    expect(seen).toEqual([d.llm_routing.timeout_ms]);
    let signal: AbortSignal | undefined;
    const g = new GeminiProvider("test-key", async (_u, init) => {
      signal = init?.signal ?? undefined;
      return new Response(JSON.stringify({ steps: [{ type: "model_output", content: [{ text: "{}" }] }] }));
    });
    await g.complete("m", { system: "s", user: "u", maxOutputTokens: 10, schema: {} }, 60_000);
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});

describe("watchlist universe (RULE-221)", () => {
  const strat = (id: string) => d.strategies.find((s) => s.id === id);

  it("RULE-221: the crypto universe is the 13 liquid Alpaca pairs", () => {
    const u = strat("CRYPTO_CATALYST_COURT_V1")?.universe ?? [];
    expect(u).toHaveLength(13);
    expect(new Set(u).size).toBe(13);
    for (const s of u) expect(s).toMatch(/^[A-Z]+\/USD$/);
  });

  // the 12 are the `equities_catalyst` watchlist; the court strategy's own universe adds ETFs and crypto-linked shares
  it("RULE-221: equities_catalyst watches 12 mega-cap equities", () => {
    const w = (d as unknown as { watchlists: Record<string, string[]> }).watchlists.equities_catalyst ?? [];
    expect(w).toHaveLength(12);
    expect(new Set(w).size).toBe(12);
  });
});
