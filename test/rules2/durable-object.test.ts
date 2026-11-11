// The Durable Object host (src/cortex/AgentCortexDO.ts) in Node: alarm cadence, back-off, lost-alarm journaling, the
// per-invocation meter, and the LAB brain's wiring. cloudflare:workers is mocked like test/admin-routes.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getKV } from "../../src/cortex/store.ts";
import { shippedDoctrine } from "../helpers.ts";
import { memoryD1, memorySql } from "../sim/sqlite.ts";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

// Loaded by a computed path so the Workers-typed source stays out of the Node tsconfig program.
const SRC = "../../src/cortex/AgentCortexDO.ts";
type DoClass = new (
  ctx: unknown,
  env: unknown,
) => Record<string, unknown> & {
  alarm(): Promise<void>;
  ensureAlarm(): Promise<number>;
};
const mod = (await import(/* @vite-ignore */ SRC)) as { AgentCortexDO: DoClass; LabCortexDO: DoClass };

const NOW = Date.UTC(2026, 9, 22, 12);

function host(Cls: DoClass = mod.AgentCortexDO, envExtra: Record<string, unknown> = {}) {
  const mem = memorySql();
  let alarmAt: number | null = null;
  const sets: number[] = [];
  let boot: Promise<unknown> = Promise.resolve();
  const ctx = {
    storage: {
      sql: {
        exec(q: string, ...b: unknown[]) {
          const rows = mem.exec(q, ...(b as never[]));
          return { toArray: () => rows, rowsRead: 0, rowsWritten: 0 };
        },
      },
      getAlarm: async () => alarmAt,
      setAlarm: async (t: number) => {
        alarmAt = t;
        sets.push(t);
      },
    },
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => {
      boot = fn();
      return boot;
    },
  };
  const env = {
    DB: memoryD1(),
    DB_LAB: memoryD1(),
    FLAGS: { get: async () => null, put: async () => undefined, delete: async () => undefined },
    ...envExtra,
  };
  const d = new Cls(ctx, env);
  return {
    d,
    env,
    mem,
    sets,
    clearAlarm: () => {
      alarmAt = null;
    },
    booted: () => boot,
    brain: () => d.brain as Record<string, unknown> & { deps: Record<string, unknown> },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("pulse cadence and back-off (F-003, RULE-305)", () => {
  it("F-003: the DO re-arms at the pulse's own cadence (60 s exposed, 300 s flat)", async () => {
    const h = host();
    await h.booted();
    expect(shippedDoctrine.cadence.pulse_seconds_exposed).toBe(60);
    expect(shippedDoctrine.cadence.pulse_seconds_flat).toBe(300);
    for (const s of [60, 300]) {
      (h.d as unknown as { brain: unknown }).brain = {
        ...h.brain(),
        pulse: async () => ({ nextPulseSeconds: s }),
      };
      h.sets.length = 0;
      await h.d.alarm();
      expect(h.sets).toEqual([NOW + s * 1000]);
    }
  });

  it("RULE-305: a failing pulse re-arms with growing delay (120, 240) capped at the flat cadence (300 s)", async () => {
    const h = host();
    await h.booted();
    const real = h.brain();
    (h.d as unknown as { brain: unknown }).brain = Object.assign(
      Object.create(Object.getPrototypeOf(real)),
      real,
      {
        pulse: async () => {
          throw new Error("broker down");
        },
      },
    );
    const delays: number[] = [];
    for (let i = 0; i < 4; i++) {
      h.sets.length = 0;
      await h.d.alarm();
      delays.push(((h.sets[0] ?? 0) - NOW) / 1000);
    }
    expect(delays).toEqual([120, 240, 300, 300]);
    expect(getKV(h.mem, "pulse_error_streak")).toBe("4");
    // a good pulse resets the streak and the cadence
    (h.d as unknown as { brain: unknown }).brain = Object.assign(
      Object.create(Object.getPrototypeOf(real)),
      real,
      {
        pulse: async () => ({ nextPulseSeconds: 60 }),
      },
    );
    h.sets.length = 0;
    await h.d.alarm();
    expect(h.sets).toEqual([NOW + 60_000]);
    expect(getKV(h.mem, "pulse_error_streak")).toBe("0");
  });
});

describe("lost alarm (RULE-327)", () => {
  it("RULE-327: a missing alarm is restored and journaled ALARM_LOST; an armed one is left alone", async () => {
    const h = host();
    await h.booted();
    expect(await h.d.ensureAlarm()).toBe(h.sets.at(-1));
    expect(getKV(h.mem, "alarm_lost_total")).toBeNull(); // boot armed it: nothing lost
    h.clearAlarm();
    h.sets.length = 0;
    const at = await h.d.ensureAlarm();
    expect(at).toBe(NOW + 1000);
    expect(h.sets).toEqual([NOW + 1000]);
    expect(getKV(h.mem, "alarm_lost_total")).toBe("1");
    const j = h.mem.exec<{ row_json: string }>("SELECT row_json FROM d1_outbox WHERE tbl = 'journal'");
    expect(j.some((r) => JSON.parse(r.row_json).kind === "ALARM_LOST")).toBe(true);
  });

  it("RULE-327: while a pulse runs (the runtime clears the alarm) no loss is recorded", async () => {
    const h = host();
    await h.booted();
    h.clearAlarm();
    (h.d as unknown as { pulsing: boolean }).pulsing = true;
    await h.d.ensureAlarm();
    expect(getKV(h.mem, "alarm_lost_total")).toBeNull();
  });
});

describe("per-invocation meter (RULE-330)", () => {
  it("RULE-330: an RPC arriving mid-pulse keeps the pulse's meter instead of resetting it", async () => {
    const h = host();
    await h.booted();
    const d = h.d as unknown as { meter: { current: unknown }; begin(): void; pulsing: boolean };
    const pulseMeter = d.meter.current;
    d.pulsing = true;
    d.begin();
    expect(d.meter.current).toBe(pulseMeter);
    d.pulsing = false;
    d.begin();
    expect(d.meter.current).not.toBe(pulseMeter);
  });
});

describe("LAB brain wiring (RULE-288, RULE-289)", () => {
  it("RULE-288: the LAB brain journals to the cortex-lab D1, never the PAPER one", async () => {
    const h = host(mod.LabCortexDO);
    await h.booted();
    expect(h.brain().deps.d1).toBe(h.env.DB_LAB);
    expect(h.brain().deps.d1).not.toBe(h.env.DB);
    const primary = host(mod.AgentCortexDO);
    await primary.booted();
    expect(primary.brain().deps.d1).toBe(primary.env.DB);
  });

  it("RULE-289: the LAB brain has no Clef, Clairic, court LLMs or dispatcher", async () => {
    const h = host(mod.LabCortexDO, {
      AI: { run: async () => ({}) },
      GEMINI_API_KEY: "x",
      GH_DISPATCH_TOKEN: "y",
    });
    await h.booted();
    const deps = h.brain().deps;
    expect(deps.clef).toBeNull();
    expect(deps.clairic).toBeNull();
    expect(deps.llm).toBeNull();
    expect(deps.dispatcher).toBeNull();
  });
});

describe("sentinel scope (RULE-290)", () => {
  it("RULE-290: FLATTEN ALL uses only the PAPER and LIVE keys, never LAB's", async () => {
    vi.useRealTimers();
    const used: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const h = new Headers(init?.headers);
        const k = h.get("APCA-API-KEY-ID");
        if (k) used.push(k);
        const url = String(input instanceof Request ? input.url : input);
        if (init?.method === "DELETE") return new Response("[]", { status: 207 });
        if (url.includes("/v2/positions") || url.includes("/v2/orders")) return Response.json([]);
        return new Response("", { status: 204 });
      }),
    );
    const SENT = "../../workers/sentinel/src/index.ts";
    const sentinel = (
      (await import(/* @vite-ignore */ SENT)) as {
        default: { fetch(r: Request, e: never, c: never): Promise<Response> };
      }
    ).default;
    const kv = new Map<string, string>();
    const flags = {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string) => void kv.set(k, v),
      delete: async (k: string) => void kv.delete(k),
    };
    const env = {
      FLAGS: flags,
      SENTINEL_TICK_SECRET: "tick",
      ALPACA_PAPER_KEY_ID: "paper-key",
      ALPACA_PAPER_SECRET: "ps",
      ALPACA_LIVE_KEY_ID: "live-key",
      ALPACA_LIVE_SECRET: "ls",
      ALPACA_LAB_KEY_ID: "lab-key",
      ALPACA_LAB_SECRET: "labs",
    } as never;
    const res = await sentinel.fetch(
      new Request("https://s.test/kill?reason=drill", {
        method: "POST",
        headers: { authorization: "Bearer tick" },
      }),
      env,
      { waitUntil: () => undefined, passThroughOnException: () => undefined } as never,
    );
    expect(res.status).toBe(200);
    expect(new Set(used)).toEqual(new Set(["paper-key", "live-key"]));
    expect(JSON.parse(kv.get("killed") as string).accounts).toEqual(["PAPER", "LIVE"]);
    vi.unstubAllGlobals();
  });
});
