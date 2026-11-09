// Rules register (first half): the Durable Object host arms its own heart (RULE-195). The DO is constructed in Node
// with cloudflare:workers mocked and its storage backed by node:sqlite.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { memorySql } from "../sim/sqlite.ts";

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
const { AgentCortexDO } = (await import(/* @vite-ignore */ SRC)) as {
  AgentCortexDO: new (
    ctx: unknown,
    env: unknown,
  ) => { health(): Promise<{ next_alarm_at: number | null }>; ensureAlarm(): Promise<number> };
};

function fakeCtx() {
  const mem = memorySql();
  let alarm: number | null = null;
  const pending: Promise<unknown>[] = [];
  const ctx = {
    storage: {
      sql: {
        exec(q: string, ...b: never[]) {
          const rows = mem.exec(q, ...b);
          return { toArray: () => rows, rowsRead: rows.length, rowsWritten: 0 };
        },
      },
      getAlarm: async () => alarm,
      setAlarm: async (at: number) => {
        alarm = at;
      },
      deleteAlarm: async () => {
        alarm = null;
      },
    },
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => {
      const p = fn();
      pending.push(p);
      return p;
    },
  };
  return {
    ctx,
    alarm: () => alarm,
    clear: () => {
      alarm = null;
    },
    ready: () => Promise.all(pending),
  };
}
const env = {
  CORTEX_DO_NAME: "CORTEX-54-PRIMARY",
  FLAGS: { get: async () => null },
  DB: { prepare: () => ({ first: async () => null, bind: () => ({ first: async () => null }) }) },
};

describe("self-arming alarm (RULE-195)", () => {
  it("RULE-195: the constructor arms an alarm when none is set", async () => {
    const f = fakeCtx();
    new AgentCortexDO(f.ctx, env);
    await f.ready();
    expect(f.alarm()).not.toBeNull();
  });

  it("RULE-195: a lost alarm is re-armed by the health/self-heal path (ensureAlarm, called by /health and the cron)", async () => {
    const f = fakeCtx();
    const dobj = new AgentCortexDO(f.ctx, env);
    await f.ready();
    f.clear(); // the alarm was lost
    expect((await dobj.health()).next_alarm_at).toBeNull();
    const at = await dobj.ensureAlarm();
    expect(f.alarm()).toBe(at);
    expect((await dobj.health()).next_alarm_at).toBe(at);
    // and the router's GET /health calls it on every hit
    const router = readFileSync("src/index.ts", "utf8");
    const health = router.slice(router.indexOf('url.pathname === "/health"'));
    expect(health.slice(0, 300)).toMatch(/\.ensureAlarm\(\)/);
  });
});
