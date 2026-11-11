import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { HubDb } from "../hub/src/handler.ts";
import { handleSupport, REF_RE, randomRef, SUPPORT_LIMITS, TOPICS } from "../hub/src/support.ts";

/** ADR-122: the support channel on the hub — bug reports and contact messages in one D1 queue. */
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
const NOW = Date.parse("2026-11-09T12:00:00Z");
const post = (
  db: HubDb,
  path: string,
  body: unknown,
  o: { origin?: string; ip?: string; now?: number } = {},
) =>
  handleSupport(
    new Request(`https://hub.test${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(o.origin ? { origin: o.origin } : {}) },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    db,
    o.now ?? NOW,
    o.ip ?? "203.0.113.7",
  ) as Promise<Response>;
const contact = (x: Record<string, unknown> = {}) => ({
  topic: "general",
  email: "buyer@example.com",
  message: "How do I move my licence to a new laptop?",
  ...x,
});
const report = (x: Record<string, unknown> = {}) => ({
  kind: "savant-bug-report",
  app: { version: "0.2.0" },
  os: { platform: "darwin", arch: "arm64", release: "25.1" },
  note: "The cockpit froze after the update.",
  logs: ["line"],
  ...x,
});

describe("support contact (ADR-122)", () => {
  it("stores a message and answers with a reference and a UTC receipt time", async () => {
    const db = hubDb();
    const r = await post(db, "/v1/support/contact", contact(), { origin: "https://getsavant.pro" });
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("https://getsavant.pro");
    const j = (await r.json()) as { ref: string; received_at: string };
    expect(j.ref).toMatch(REF_RE);
    expect(j.received_at).toBe("2026-11-09T12:00:00.000Z");
    const row = db.db.prepare("SELECT * FROM support_contacts").get() as Record<string, unknown>;
    expect(row).toMatchObject({
      ref: j.ref,
      topic: "general",
      status: "open",
      priority: 0,
      email: "buyer@example.com",
    });
    expect(String(row.ip)).not.toContain("203.0.113.7"); // a salted hash, never the address
  });

  it("never stores a credential pasted into a message; the email address and amounts people write stay", async () => {
    const db = hubDb();
    const msg =
      "[SMOKE-TEST] my refund of $49 for me@example.com; key sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE00 and ghp_FAKEFAKEFAKEFAKEFAKEFAKE00 and KEY1-2345-ABCD-6789";
    const r = await post(db, "/v1/support/contact", contact({ message: msg }));
    expect(r.status).toBe(200);
    const row = (await db.first("SELECT message FROM support_contacts ORDER BY created_at DESC LIMIT 1")) as {
      message: string;
    };
    expect(row.message).not.toMatch(/sk-ant-|ghp_|KEY1-2345/);
    expect(row.message).toContain("$49");
    expect(row.message).toContain("me@example.com");
  });

  it("knows the six topics (ADR-126 adds enterprise), and refuses a bad topic, email or message", async () => {
    expect([...TOPICS]).toEqual(["bug", "billing", "withdrawal", "security", "enterprise", "general"]);
    const db = hubDb();
    expect((await post(db, "/v1/support/contact", contact({ topic: "spam" }))).status).toBe(400);
    expect((await post(db, "/v1/support/contact", contact({ email: "not-an-email" }))).status).toBe(400);
    expect((await post(db, "/v1/support/contact", contact({ message: "hi" }))).status).toBe(400);
    const long = "x".repeat(SUPPORT_LIMITS.maxMessage + 1);
    expect((await post(db, "/v1/support/contact", contact({ message: long }))).status).toBe(400);
    expect((await post(db, "/v1/support/contact", "{not json")).status).toBe(400);
    expect(db.db.prepare("SELECT COUNT(*) AS n FROM support_contacts").get()).toEqual({ n: 0 });
  });

  it("puts withdrawals, security reports and paying customers first; never stores a raw licence key", async () => {
    const db = hubDb();
    await post(db, "/v1/support/contact", contact({ topic: "withdrawal" }), { ip: "a" });
    await post(db, "/v1/support/contact", contact({ topic: "security" }), { ip: "b" });
    await post(db, "/v1/support/contact", contact({ topic: "billing", licence: "SAVANT-ABCD-1234-EFGH" }), {
      ip: "c",
    });
    await post(db, "/v1/support/contact", contact({ topic: "general" }), { ip: "d" });
    const rows = db.db
      .prepare("SELECT topic, priority, licence_hash FROM support_contacts ORDER BY rowid")
      .all();
    expect(rows.map((r) => (r as { priority: number }).priority)).toEqual([1, 1, 1, 0]);
    const all = JSON.stringify(db.db.prepare("SELECT * FROM support_contacts").all());
    expect(all).not.toContain("SAVANT-ABCD-1234-EFGH");
    expect((rows[2] as { licence_hash: string }).licence_hash).toMatch(/^[0-9a-f]{64}$/);
    expect((await post(db, "/v1/support/contact", contact({ licence_hash: "zz" }), { ip: "e" })).status).toBe(
      400,
    );
  });

  it("drops a filled honeypot silently: same answer as a real message, nothing stored", async () => {
    const db = hubDb();
    const r = await post(db, "/v1/support/contact", contact({ website: "http://spam.example" }));
    expect(r.status).toBe(200);
    expect(((await r.json()) as { ref: string }).ref).toMatch(REF_RE);
    expect(db.db.prepare("SELECT COUNT(*) AS n FROM support_contacts").get()).toEqual({ n: 0 });
  });

  it("limits each network per hour and says how to reach us anyway", async () => {
    const db = hubDb();
    for (let i = 0; i < SUPPORT_LIMITS.contactsPerIpPerHour; i++)
      expect((await post(db, "/v1/support/contact", contact())).status).toBe(200);
    const r = await post(db, "/v1/support/contact", contact());
    expect(r.status).toBe(429);
    expect(((await r.json()) as { message: string }).message).toContain("sam@getsavant.pro");
    expect((await post(db, "/v1/support/contact", contact(), { now: NOW + 3_600_001 })).status).toBe(200);
    expect((await post(db, "/v1/support/contact", contact(), { ip: "198.51.100.1" })).status).toBe(200);
  });

  it("answers only the site and local origins from a browser", async () => {
    const db = hubDb();
    const r = await post(db, "/v1/support/contact", contact(), { origin: "https://evil.example" });
    expect(r.status).toBe(403);
    expect(
      (await post(db, "/v1/support/contact", contact(), { origin: "http://localhost:5175" })).status,
    ).toBe(200);
    const pre = await handleSupport(
      new Request("https://hub.test/v1/support/contact", {
        method: "OPTIONS",
        headers: { origin: "https://getsavant.pro" },
      }),
      db,
      NOW,
      "x",
    );
    expect(pre?.status).toBe(204);
    expect(pre?.headers.get("access-control-allow-methods")).toContain("POST");
  });
});

describe("support bug reports (ADR-122)", () => {
  it("stores the bundle exactly as sent, with a reference", async () => {
    const db = hubDb();
    const body = report({ reply_to: "me@example.com", metadata_only: true });
    const r = await post(db, "/v1/support/report", body);
    expect(r.status).toBe(200);
    const { ref } = (await r.json()) as { ref: string };
    const row = db.db.prepare("SELECT * FROM support_reports WHERE ref = ?").get(ref) as Record<
      string,
      unknown
    >;
    expect(row).toMatchObject({
      app_version: "0.2.0",
      os: "darwin arm64 25.1",
      metadata_only: 1,
      email: "me@example.com",
    });
    expect(JSON.parse(String(row.bundle))).toEqual(body);
  });

  it("refuses what isn't a Savant report, and anything over the size limit", async () => {
    const db = hubDb();
    expect((await post(db, "/v1/support/report", { kind: "other" })).status).toBe(400);
    const big = report({ logs: ["x".repeat(SUPPORT_LIMITS.maxReportBytes)] });
    expect((await post(db, "/v1/support/report", big)).status).toBe(413);
  });

  it("references are unique across both tables, retrying a collision", async () => {
    const db = hubDb();
    const seq = ["SAV-TKT-AAAAAA", "SAV-TKT-AAAAAA", "SAV-TKT-BBBBBB"];
    const deps = { ref: () => seq.shift() as string };
    const send = (path: string, body: unknown) =>
      handleSupport(
        new Request(`https://hub.test${path}`, { method: "POST", body: JSON.stringify(body) }),
        db,
        NOW,
        "ip",
        deps,
      ) as Promise<Response>;
    expect(((await (await send("/v1/support/report", report())).json()) as { ref: string }).ref).toBe(
      "SAV-TKT-AAAAAA",
    );
    expect(((await (await send("/v1/support/contact", contact())).json()) as { ref: string }).ref).toBe(
      "SAV-TKT-BBBBBB",
    );
    for (let i = 0; i < 200; i++) expect(randomRef()).toMatch(REF_RE);
  });

  it("is not the hub's business for any other path", async () => {
    const r = await handleSupport(new Request("https://hub.test/v1/leaderboard"), hubDb(), NOW, "x");
    expect(r).toBeNull();
  });
});
