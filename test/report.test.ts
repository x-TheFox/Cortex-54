import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { HubDb } from "../hub/src/handler.ts";
import { handleSupport, REF_RE } from "../hub/src/support.ts";
import {
  buildReport,
  MAX_BUNDLE_BYTES,
  mailtoFor,
  recentErrors,
  sendReport,
  stateFromHome,
} from "../local/report.ts";
import { HOT_SCHEMA } from "../src/cortex/hot-schema.ts";

/** ADR-122: `savant report` / Help → Report a problem, end to end. */
// fixtures are assembled at runtime so secret scanners don't mistake the source for a leak
const KEY = ["AIza", "SyD3x4mPl3F1xTuR3n0tR34lK3yAbCdEf12"].join("");
const ALPACA = "PKF1XTUR30NLYN0TR3AL";

function home(): string {
  const h = mkdtempSync(join(tmpdir(), "savant-report-"));
  mkdirSync(join(h, "logs"));
  writeFileSync(
    join(h, "logs", "daemon.log"),
    [
      "10:00 pulse ok",
      `10:01 ERROR gemini 401 for key ${KEY}`,
      `10:02 warn alpaca ${ALPACA} equity $54.20 at ${h}/hot.sqlite`,
      "10:03 pulse ok",
      "10:04 Error: fetch failed (timeout) jane@example.com",
    ].join("\n"),
  );
  const hot = new DatabaseSync(join(h, "hot.sqlite"));
  for (const s of HOT_SCHEMA) hot.exec(s);
  hot.exec(
    "INSERT INTO accounts (account, rung, autonomy_stop, breaker, locked, mode, broker_equity_cents) VALUES ('PAPER', 'R1', 2, 'YELLOW', 0, 'NORMAL', 5420)",
  );
  hot.exec("INSERT INTO settings (key, value, updated_at) VALUES ('last_pulse_at', '1794240000000', 0)");
  hot.close();
  return h;
}

const state = (h: string) => stateFromHome(h, "paper", { required: true, ok: true });
const checks = [{ label: "Alpaca paper", ok: true, detail: `connected, equity $54.20 (${ALPACA})` }];

describe("bug report bundle (ADR-122)", () => {
  it("reads the robot's state from the home: rung, breaker, last pulse, schema", () => {
    const s = state(home());
    expect(s.accounts).toEqual([
      { account: "PAPER", rung: "R1", breaker: "YELLOW", mode: "NORMAL", locked: false, autonomyStop: 2 },
    ]);
    expect(s.lastPulseAt).toBe(1794240000000);
    expect(typeof s.hotSchemaVersion).toBe("number");
    expect(s.journalHead).toBeNull(); // no journal yet in this home
  });

  it("keeps only the interesting log lines, newest last", () => {
    const lines = recentErrors(join(home(), "logs"));
    expect(lines).toHaveLength(3);
    expect(lines.every((l) => l.startsWith("daemon.log: "))).toBe(true);
    expect(lines.some((l) => l.includes("pulse ok"))).toBe(false);
  });

  it("scrubs everything: no key, account, amount, email or user path survives", () => {
    const h = home();
    const b = buildReport(
      { ...state(h), checks },
      { logDir: join(h, "logs"), savantHome: h, note: `my key ${KEY} broke`, replyTo: "me@example.com" },
    );
    const text = JSON.stringify(b);
    for (const bad of [KEY, ALPACA, "54.20", "jane@example.com", h]) expect(text).not.toContain(bad);
    expect(b.reply_to).toBe("me@example.com"); // typed on purpose, to be answered
    expect(text).toContain("$SAVANT_HOME/hot.sqlite");
    expect(b).toMatchObject({ kind: "savant-bug-report", metadata_only: false, app: { mode: "paper" } });
    expect((b.state as { accounts: unknown[] }).accounts).toEqual([
      { account: "PAPER", rung: "R1", breaker: "YELLOW", mode: "NORMAL", locked: false, autonomy_stop: 2 },
    ]);
  });

  it("metadata only: versions, OS and state; no note, no logs", () => {
    const h = home();
    const b = buildReport(
      { ...state(h), checks },
      { logDir: join(h, "logs"), metadataOnly: true, note: "x" },
    );
    expect(b.metadata_only).toBe(true);
    expect("logs" in b).toBe(false);
    expect("note" in b).toBe(false);
    expect(b.os).toMatchObject({ platform: process.platform, arch: process.arch });
  });

  it("drops the oldest log lines until the bundle fits the hub's limit", () => {
    const h = home();
    const big = Array.from({ length: 400 }, (_, i) => `ERROR ${i} ${"x".repeat(480)}`).join("\n");
    writeFileSync(join(h, "logs", "big.log"), big);
    const b = buildReport({ ...state(h), checks }, { logDir: join(h, "logs") });
    expect(Buffer.byteLength(JSON.stringify(b))).toBeLessThanOrEqual(MAX_BUNDLE_BYTES);
    expect((b.logs as string[]).at(-1)).toContain("ERROR 399");
  });
});

describe("sending a report (ADR-122)", () => {
  function hubDb(): HubDb & { db: DatabaseSync } {
    const db = new DatabaseSync(":memory:");
    for (const f of readdirSync("hub/migrations")
      .filter((x) => x.endsWith(".sql"))
      .sort())
      db.exec(readFileSync(`hub/migrations/${f}`, "utf8"));
    return {
      db,
      all: async <T>(q: string, ...b: unknown[]) => db.prepare(q).all(...(b as never[])) as T[],
      first: async <T>(q: string, ...b: unknown[]) =>
        (db.prepare(q).get(...(b as never[])) as T | undefined) ?? null,
      run: async (q: string, ...b: unknown[]) => void db.prepare(q).run(...(b as never[])),
    };
  }

  it("lands in the hub's queue scrubbed, with a reference the user can quote", async () => {
    const h = home();
    const db = hubDb();
    const hub = async (url: string, init?: RequestInit) =>
      (await handleSupport(new Request(url, init), db, Date.now(), "198.51.100.9")) as Response;
    const b = buildReport({ ...state(h), checks }, { logDir: join(h, "logs"), savantHome: h, note: "froze" });
    const r = await sendReport(b, "https://hub.getsavant.pro/", h, hub);
    expect(r.ok).toBe(true);
    expect(r.ref).toMatch(REF_RE);
    expect(r.message).toContain(r.ref as string);
    const row = db.db
      .prepare("SELECT bundle, note FROM support_reports WHERE ref = ?")
      .get(r.ref as string) as {
      bundle: string;
      note: string;
    };
    expect(row.note).toBe("froze");
    for (const bad of [KEY, ALPACA, "54.20", h]) expect(row.bundle).not.toContain(bad);
  });

  it("offline: saves the bundle privately and offers a prefilled email", async () => {
    const h = home();
    const b = buildReport({ ...state(h), checks }, { logDir: join(h, "logs"), savantHome: h });
    const r = await sendReport(b, "https://hub.invalid", h, async () => {
      throw new Error("ENOTFOUND");
    });
    expect(r.ok).toBe(false);
    expect(r.savedTo).toMatch(/reports\/savant-report-.*\.json$/);
    expect(statSync(r.savedTo as string).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(r.savedTo as string, "utf8"))).toEqual(b);
    expect(r.mailto).toMatch(/^mailto:sam@getsavant\.pro\?subject=/);
    expect(decodeURIComponent(r.mailto as string)).toContain(r.savedTo as string);
    expect(r.message).toContain("sam@getsavant.pro");
  });

  it("a refusal from the hub (rate limit) also falls back to the email route", async () => {
    const h = home();
    const b = buildReport({ ...state(h), checks }, {});
    const r = await sendReport(b, "https://hub", h, async () =>
      Response.json({ error: "rate_limited", message: "Too many messages." }, { status: 429 }),
    );
    expect(r).toMatchObject({ ok: false, message: "Too many messages." });
    expect(r.savedTo).toBeTruthy();
  });

  it("the email names the version in the subject", () => {
    expect(decodeURIComponent(mailtoFor("/x/y.json", "0.2.0"))).toContain("subject=Savant 0.2.0 bug report");
  });
});
