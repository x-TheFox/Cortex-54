import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { HubDb } from "../hub/src/handler.ts";
import { handleSupport } from "../hub/src/support.ts";
import { closeItem, dumpItem, type Exec, formatItem, listItems } from "../scripts/support-inbox.ts";

/** ADR-122: the operator reads what buyers sent, newest first, and can dump a report for replay. */
function setup() {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync("hub/migrations")
    .filter((x) => x.endsWith(".sql"))
    .sort())
    db.exec(readFileSync(`hub/migrations/${f}`, "utf8"));
  const hub: HubDb = {
    all: async <T>(q: string, ...b: unknown[]) => db.prepare(q).all(...(b as never[])) as T[],
    first: async <T>(q: string, ...b: unknown[]) =>
      (db.prepare(q).get(...(b as never[])) as T | undefined) ?? null,
    run: async (q: string, ...b: unknown[]) => void db.prepare(q).run(...(b as never[])),
  };
  const exec: Exec = (sql) =>
    /^\s*select/i.test(sql) ? (db.prepare(sql).all() as Record<string, unknown>[]) : (db.exec(sql), []);
  const send = async (path: string, body: unknown, at: number, ip: string) =>
    (await (
      (await handleSupport(
        new Request(`https://hub.test${path}`, { method: "POST", body: JSON.stringify(body) }),
        hub,
        at,
        ip,
      )) as Response
    ).json()) as { ref: string };
  return { exec, send };
}

describe("support inbox (ADR-122)", () => {
  it("lists both queues newest first, marks withdrawals, and closes and dumps by reference", async () => {
    const { exec, send } = setup();
    const t = Date.parse("2026-11-09T10:00:00Z");
    const a = await send(
      "/v1/support/contact",
      { topic: "general", email: "a@example.com", message: "First question here." },
      t,
      "1",
    );
    const b = await send(
      "/v1/support/report",
      { kind: "savant-bug-report", app: { version: "0.2.0" }, note: "froze on start", logs: ["x"] },
      t + 60_000,
      "2",
    );
    const c = await send(
      "/v1/support/contact",
      { topic: "withdrawal", email: "c@example.com", message: "I withdraw from my contract." },
      t + 120_000,
      "3",
    );
    const items = listItems(exec);
    expect(items.map((x) => x.ref)).toEqual([c.ref, b.ref, a.ref]);
    const lines = items.map(formatItem);
    expect(lines[0]).toMatch(/^!! .*EU WITHDRAWAL/);
    expect(lines[1]).toContain("v0.2.0 · froze on start");
    expect(lines.join("\n")).not.toMatch(/\b1\b.*ip|savant-support/);

    const dir = mkdtempSync(join(tmpdir(), "inbox-"));
    const file = dumpItem(exec, b.ref, dir) as string;
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      kind: "savant-bug-report",
      note: "froze on start",
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);

    expect(closeItem(exec, a.ref)).toBe(true);
    expect(listItems(exec).map((x) => x.ref)).toEqual([c.ref, b.ref]);
    expect(listItems(exec, true)).toHaveLength(3);
    expect(() => closeItem(exec, "x'; DROP TABLE support_reports; --")).toThrow(/not a reference/);
  });
});
