import { describe, expect, it } from "vitest";
import { HOT_SCHEMA } from "../../src/cortex/hot-schema.ts";
import { type D1Like, Journal } from "../../src/journal/Journal.ts";
import { memorySql } from "../sim/sqlite.ts";

function rig() {
  const sql = memorySql();
  for (const s of HOT_SCHEMA) sql.exec(s);
  return { sql, j: new Journal(sql) };
}

/** A D1 whose batch fails when any statement carries a poisoned value; counts calls. */
function fakeD1(o: { delayMs?: number; down?: boolean } = {}) {
  const st = { calls: 0, written: 0 };
  const db: D1Like = {
    prepare: (q: string) => ({ bind: (...v: unknown[]) => ({ q, v }) }),
    async batch(stmts: unknown[]) {
      st.calls++;
      if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs));
      if (o.down) throw new Error("D1 unavailable");
      if ((stmts as { v: unknown[] }[]).some((s) => s.v.includes("POISON")))
        throw new Error("D1_ERROR: constraint failed");
      st.written += stmts.length;
      return [];
    },
  };
  return { db, st };
}

describe("D1 outbox (RULE-299, RULE-325, F-025)", () => {
  it("RULE-299: a failing batch is bisected in at most 9 D1 calls; good rows are written", async () => {
    const { sql, j } = rig();
    for (let i = 0; i < 40; i++)
      j.enqueue("batch_results", { job: "x", note: i === 7 || i === 29 ? "POISON" : `ok${i}` }, 0);
    const { db, st } = fakeD1();
    const written = await j.flush(db, 40);
    expect(st.calls).toBeLessThanOrEqual(9);
    expect(written).toBeGreaterThan(0);
    expect(written).toBe(st.written);
    // rows not written (poison + any beyond the call budget) stay queued; nothing quarantined after one strike
    expect(j.pending()).toBe(40 - written);
    expect(j.quarantined()).toBe(0);
    const strikes = sql.exec<{ key: string; value: string }>(
      "SELECT key, value FROM settings WHERE key LIKE 'outbox_fail:%'",
    );
    expect(strikes.length).toBeGreaterThan(0);
    expect(strikes.every((s) => s.value === "1")).toBe(true);
  });

  it("RULE-299: a row is quarantined after its 3rd failed flush and journaled OUTBOX_QUARANTINE", async () => {
    const { sql, j } = rig();
    j.enqueue("batch_results", { job: "x", note: "POISON" }, 0);
    for (let round = 1; round <= 3; round++) {
      j.enqueue("batch_results", { job: "x", note: `good${round}` }, 0); // others succeed, so it earns a strike
      await j.flush(fakeD1().db, 40);
      expect(j.quarantined()).toBe(round < 3 ? 0 : 1);
    }
    const dead = sql.exec<{ row_json: string }>("SELECT row_json FROM d1_outbox_dead");
    expect(dead[0]?.row_json).toContain("POISON");
    const q = sql.exec<{ row_json: string }>("SELECT row_json FROM d1_outbox WHERE tbl = 'journal'");
    expect(q.some((r) => JSON.parse(r.row_json).kind === "OUTBOX_QUARANTINE")).toBe(true);
  });

  it("RULE-299: an outage never quarantines good rows (no strikes when nothing at all was written)", async () => {
    const { sql, j } = rig();
    for (let i = 0; i < 5; i++) j.enqueue("batch_results", { job: "x", note: `ok${i}` }, 0);
    for (let k = 0; k < 4; k++)
      await expect(j.flush(fakeD1({ down: true }).db, 40)).rejects.toThrow(/unavailable/);
    expect(j.pending()).toBe(5);
    expect(j.quarantined()).toBe(0);
    expect(sql.exec("SELECT * FROM settings WHERE key LIKE 'outbox_fail:%'")).toHaveLength(0);
  });

  it("RULE-299: a row that cannot become a statement is quarantined at once", async () => {
    const { sql, j } = rig();
    sql.exec("INSERT INTO d1_outbox (tbl, row_json, created_at) VALUES ('not_a_table', '{}', 0)");
    j.enqueue("batch_results", { job: "x", note: "fine" }, 0);
    expect(await j.flush(fakeD1().db, 40)).toBe(1);
    expect(j.quarantined()).toBe(1);
  });

  it("RULE-325: flushes are single-flight: a second flush during the first sends nothing", async () => {
    const { j } = rig();
    for (let i = 0; i < 3; i++) j.enqueue("batch_results", { job: "x", note: `ok${i}` }, 0);
    const { db, st } = fakeD1({ delayMs: 20 });
    const first = j.flush(db, 40);
    const second = await j.flush(db, 40);
    expect(second).toBe(0);
    expect(await first).toBe(3);
    expect(st.calls).toBe(1);
    expect(st.written).toBe(3);
  });
});
