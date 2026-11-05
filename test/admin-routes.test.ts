// Cloud worker signed routes: /admin/reset (ADR-038, audit W1-25 replay guard) and /governor/export (Phase 4).
// Signing scheme: src/lib/hmac.ts (audience-bound HMAC, +-10 min window, audit F-A3-03).
import { beforeEach, describe, expect, it, vi } from "vitest";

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
const SRC = "../src/index.ts";
const worker = (
  (await import(/* @vite-ignore */ SRC)) as {
    default: { fetch(request: Request, env: never, ctx: never): Promise<Response> };
  }
).default;
const { signedHeaders, hmacHex } = await import("../src/lib/hmac.ts");

const SECRET = "fixture-only-not-a-secret";
const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined } as never;

let used: Set<string>;
let resets: string[];
let resetResult: { ok: boolean };
let sql: { q: string; binds: unknown[] }[];
let tableRows: Record<string, unknown>[];

function env(extra: Record<string, unknown> = {}) {
  const stub = {
    consumeOnce: async (id: string) => {
      if (used.has(id)) return false;
      used.add(id);
      return true;
    },
    resetAccount: async (acct: string, by: string) => {
      resets.push(`${acct}:${by}`);
      return resetResult;
    },
  };
  return {
    INGEST_HMAC_SECRET: SECRET,
    CORTEX_DO_NAME: "CORTEX-54-PRIMARY",
    CORTEX: { idFromName: (n: string) => n, get: () => stub },
    DB: {
      prepare: (q: string) => ({
        bind: (...binds: unknown[]) => ({
          all: async () => {
            sql.push({ q, binds });
            return { results: tableRows };
          },
        }),
      }),
    },
    ...extra,
  } as never;
}

beforeEach(() => {
  used = new Set();
  resets = [];
  resetResult = { ok: true };
  sql = [];
  tableRows = [];
});

async function send(route: string, body: string, headers?: Record<string, string>, e = env()) {
  const h = headers ?? (await signedHeaders(SECRET, route, body));
  return worker.fetch(
    new Request(`https://cortex.test${route}`, { method: "POST", headers: h, body }),
    e,
    ctx,
  );
}

describe("POST /admin/reset", () => {
  const body = JSON.stringify({ account: "PAPER" });

  it("accepts a valid signed request and resets the named account", async () => {
    const res = await send("/admin/reset", body);
    expect(res.status).toBe(200);
    expect(resets).toEqual(["PAPER:operator:admin-reset"]);
  });

  it("rejects a forged signature", async () => {
    const h = await signedHeaders(SECRET, "/admin/reset", body);
    h["x-cortex-signature"] = `sha256=${"0".repeat(64)}`;
    expect((await send("/admin/reset", body, h)).status).toBe(401);
    const wrongSecret = await signedHeaders("other-secret", "/admin/reset", body);
    expect((await send("/admin/reset", body, wrongSecret)).status).toBe(401);
    expect(resets).toEqual([]);
  });

  it("rejects unsigned requests and a tampered body", async () => {
    expect((await send("/admin/reset", body, { "content-type": "application/json" })).status).toBe(401);
    const h = await signedHeaders(SECRET, "/admin/reset", body);
    expect((await send("/admin/reset", JSON.stringify({ account: "LIVE" }), h)).status).toBe(401);
    expect(resets).toEqual([]);
  });

  it("rejects a signature minted for another route (audience binding, F-A3-03)", async () => {
    const h = await signedHeaders(SECRET, "/governor/export", body);
    expect((await send("/admin/reset", body, h)).status).toBe(401);
    // legacy (no audience header) signatures are accepted only on /ingest/batch
    const ts = String(Math.floor(Date.now() / 1000));
    const legacy = {
      "x-cortex-timestamp": ts,
      "x-cortex-signature": `sha256=${await hmacHex(SECRET, `${ts}.${body}`)}`,
    };
    expect((await send("/admin/reset", body, legacy)).status).toBe(401);
    expect(resets).toEqual([]);
  });

  it("rejects timestamps outside the 10 minute window", async () => {
    const old = await signedHeaders(SECRET, "/admin/reset", body, Date.now() - 11 * 60_000);
    expect((await send("/admin/reset", body, old)).status).toBe(401);
  });

  it("rejects a replayed request with 409 (audit W1-25)", async () => {
    const h = await signedHeaders(SECRET, "/admin/reset", body);
    expect((await send("/admin/reset", body, h)).status).toBe(200);
    const again = await send("/admin/reset", body, h);
    expect(again.status).toBe(409);
    expect(resets).toHaveLength(1);
  });

  it("validates the account and the body", async () => {
    expect((await send("/admin/reset", JSON.stringify({ account: "LAB" }))).status).toBe(400);
    expect((await send("/admin/reset", "not json")).status).toBe(400);
    expect((await send("/admin/reset", JSON.stringify({ account: "P", pad: "x".repeat(600) }))).status).toBe(
      413,
    );
    expect(resets).toEqual([]);
  });

  it("answers 409 when the brain refuses the reset, and 503 with no secret configured", async () => {
    resetResult = { ok: false };
    expect((await send("/admin/reset", JSON.stringify({ account: "LIVE" }))).status).toBe(409);
    const none = await send("/admin/reset", body, undefined, env({ INGEST_HMAC_SECRET: undefined }));
    expect(none.status).toBe(503);
  });
});

describe("POST /governor/export", () => {
  const q = (o: Record<string, unknown>) => JSON.stringify(o);

  it("returns rows and a next cursor for a whitelisted table", async () => {
    tableRows = [
      { _rid: 5, id: "a" },
      { _rid: 9, id: "b" },
    ];
    const res = await send("/governor/export", q({ table: "journal", after: 4, limit: 50 }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rows: tableRows, next: 9 });
    expect(sql[0]?.q).toContain("FROM journal WHERE rowid > ?");
    expect(sql[0]?.binds).toEqual([4, 50]);
  });

  it("caps the page at 200 rows and floors it at 1; defaults to 100", async () => {
    await send("/governor/export", q({ table: "fills", limit: 100000 }));
    await send("/governor/export", q({ table: "fills", limit: 0 }));
    await send("/governor/export", q({ table: "fills", limit: -5 }));
    await send("/governor/export", q({ table: "fills" }));
    expect(sql.map((s) => s.binds[1])).toEqual([200, 1, 1, 100]);
  });

  it("ignores a non-integer cursor (treated as 0) and reports next=null when empty", async () => {
    const res = await send("/governor/export", q({ table: "journal", after: "1; DROP TABLE journal" }));
    expect(sql[0]?.binds[0]).toBe(0);
    expect(((await res.json()) as { next: unknown }).next).toBeNull();
  });

  it("refuses tables outside the whitelist (no SQL built from the name)", async () => {
    for (const table of ["sqlite_master", "journal; DROP TABLE x", "beliefs", ""]) {
      expect((await send("/governor/export", q({ table }))).status).toBe(400);
    }
    expect(sql).toEqual([]);
  });

  it("rejects bad auth: forged, wrong audience, replay-free but unsigned, no secret", async () => {
    const body = q({ table: "journal" });
    const forged = await signedHeaders(SECRET, "/governor/export", body);
    forged["x-cortex-signature"] = `sha256=${"a".repeat(64)}`;
    expect((await send("/governor/export", body, forged)).status).toBe(401);
    const wrongAud = await signedHeaders(SECRET, "/admin/reset", body);
    expect((await send("/governor/export", body, wrongAud)).status).toBe(401);
    expect((await send("/governor/export", body, { "content-type": "application/json" })).status).toBe(401);
    const noSecret = await send("/governor/export", body, undefined, env({ INGEST_HMAC_SECRET: undefined }));
    expect(noSecret.status).toBe(503);
    expect(sql).toEqual([]);
  });

  it("rejects oversized and malformed bodies", async () => {
    expect((await send("/governor/export", q({ table: "journal", pad: "x".repeat(2100) }))).status).toBe(413);
    expect((await send("/governor/export", "{nope")).status).toBe(400);
  });
});
