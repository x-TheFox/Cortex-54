import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { type HubDb, handleHub, LIMITS } from "../hub/src/handler.ts";
import {
  applyPack,
  exportPack,
  loadLocalScar,
  MemoryContent,
  packPreview,
  stagePack,
} from "../local/memory.ts";
import { Brain } from "../src/cortex/Brain.ts";
import { HOT_SCHEMA } from "../src/cortex/hot-schema.ts";
import { NullNotifier } from "../src/discord/notifier.ts";
import { hubFromEnv } from "../src/hub/client.ts";
import {
  agentIdOf,
  canonical,
  type FeedRow,
  generateAgentKey,
  publicKeyOf,
  rowIsConsistent,
  signPayload,
  verifyPayload,
} from "../src/hub/protocol.ts";
import { rowHash } from "../src/journal/Journal.ts";
import { constitution, doctrine } from "./helpers.ts";
import { FakeBroker, FakeMarketData, Market } from "./sim/FakeBroker.ts";
import { memoryD1, memorySql } from "./sim/sqlite.ts";

function hubDb(): HubDb & { db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  // every hub migration, in order, so a new one is always exercised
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

const call = (db: HubDb, now: number) => async (url: string, init?: RequestInit) =>
  handleHub(new Request(url.startsWith("http") ? url : `https://hub.test${url}`, init), db, now);

function chain(
  n: number,
  start = 0,
  prev = "0".repeat(64),
  t0 = 1_000,
  pay: (i: number) => Record<string, unknown> = (i) => ({
    symbol: "BTC/USD",
    pnl_cents: i % 2 ? 40 : -20,
    ret_pct: i % 2 ? 2 : -1,
  }),
  kind = "EXIT",
): FeedRow[] {
  const rows: FeedRow[] = [];
  for (let i = 1; i <= n; i++) {
    const seq = start + i;
    const payload = JSON.stringify(pay(i));
    const sha = rowHash(prev, seq, t0 + seq, kind, payload);
    rows.push({
      seq,
      ts: t0 + seq,
      account: "PAPER",
      kind,
      ref_id: null,
      payload_json: payload,
      prev_row_sha256: prev,
      row_sha256: sha,
    });
    prev = sha;
  }
  return rows;
}

async function batch(
  key: { privateKey: string; publicKey: string },
  rows: FeedRow[],
  now: number,
  name = "alpha",
) {
  const head = { seq: rows.at(-1)?.seq ?? 0, sha: rows.at(-1)?.row_sha256 ?? "0".repeat(64) };
  const body = { v: 1 as const, public_key: key.publicKey, name, sent_at: now, head, rows };
  return canonical({ ...body, sig: await signPayload(key.privateKey, body) });
}

describe("hub protocol (ADR-068)", () => {
  it("Ed25519 keys, ids, canonical signing", async () => {
    const k = await generateAgentKey();
    expect(k.agentId).toMatch(/^[0-9a-f]{16}$/);
    expect(await publicKeyOf(k.privateKey)).toBe(k.publicKey);
    expect(agentIdOf(k.publicKey)).toBe(k.agentId);
    const sig = await signPayload(k.privateKey, { b: 1, a: [2, { d: 1, c: 2 }] });
    expect(await verifyPayload(k.publicKey, { a: [2, { c: 2, d: 1 }], b: 1 }, sig)).toBe(true); // key order irrelevant
    expect(await verifyPayload(k.publicKey, { a: [2, { c: 2, d: 1 }], b: 2 }, sig)).toBe(false);
    expect(chain(3).every(rowIsConsistent)).toBe(true);
  });
});

describe("hub API (ADR-068)", () => {
  it("accepts a signed, hash-consistent feed; rejects bad signatures, tampered rows, rewrites and replays", async () => {
    const db = hubDb();
    const now = 5_000_000;
    const h = call(db, now);
    const k = await generateAgentKey();
    const rows = chain(6);
    const ok = await h("/v1/feed", { method: "POST", body: await batch(k, rows, now) });
    expect(await ok.json()).toMatchObject({ ok: true, agent_id: k.agentId, stored: 6 });
    // someone else's key can't publish as this agent
    const other = await generateAgentKey();
    const forged = JSON.parse(await batch(other, rows, now));
    forged.public_key = k.publicKey;
    expect((await h("/v1/feed", { method: "POST", body: JSON.stringify(forged) })).status).toBe(401);
    // a row whose payload was edited no longer hashes to its sha
    const tampered = structuredClone(rows);
    (tampered[2] as FeedRow).payload_json = JSON.stringify({ symbol: "BTC/USD", pnl_cents: 9999 });
    expect((await h("/v1/feed", { method: "POST", body: await batch(k, tampered, now) })).status).toBe(422);
    // re-signing a rewritten history (different rows at the same seqs) is refused
    const rewritten = chain(6, 0, "1".repeat(64));
    expect((await h("/v1/feed", { method: "POST", body: await batch(k, rewritten, now) })).status).toBe(409);
    // an old batch replayed later is refused
    expect(
      (await call(db, now + 3_600_000)("/v1/feed", { method: "POST", body: await batch(k, rows, now) }))
        .status,
    ).toBe(400);
    // the feed and the leaderboard
    const feed = (await (await h(`/v1/agents/${k.agentId}/feed?after=3&kinds=EXIT`)).json()) as {
      rows: FeedRow[];
    };
    expect(feed.rows.map((r) => r.seq)).toEqual([4, 5, 6]);
    const lb = (await (await h("/v1/leaderboard")).json()) as {
      agents: { agent_id: string; trades: number; pnl_usd: number; win_rate: number }[];
    };
    expect(lb.agents[0]).toMatchObject({ agent_id: k.agentId, trades: 6, pnl_usd: 0.6, win_rate: 0.5 });
    // a history published long after it happened is stored but never counted (no backfilled track records)
    const late = await generateAgentKey();
    const old = chain(6, 0, "0".repeat(64), now - 48 * 3_600_000);
    expect((await h("/v1/feed", { method: "POST", body: await batch(late, old, now) })).status).toBe(200);
    const lb2 = (await (await h("/v1/leaderboard")).json()) as { agents: { agent_id: string }[] };
    expect(lb2.agents.map((a) => a.agent_id)).toEqual([k.agentId]);
    // published rows can't be deleted at the database level either
    expect(() => db.db.exec("DELETE FROM rows")).toThrow(/append-only/);
  });

  it("bounds the open write surface: per-agent row quota, new-agent cap, clean names (audit BL-3)", async () => {
    const db = hubDb();
    const now = 5_000_000;
    const h = call(db, now);
    const k = await generateAgentKey();
    const first = chain(6);
    const ok = await h("/v1/feed", { method: "POST", body: await batch(k, first, now, "**BUY $XYZ** <@1>") });
    expect(ok.status).toBe(200);
    expect(db.db.prepare("SELECT name FROM agents").get()).toEqual({ name: "BUY XYZ 1" });
    const saved = LIMITS.rowsPerAgentPerDay;
    LIMITS.rowsPerAgentPerDay = 8;
    try {
      const more = chain(6, 6, first.at(-1)?.row_sha256);
      expect((await h("/v1/feed", { method: "POST", body: await batch(k, more, now) })).status).toBe(429);
    } finally {
      LIMITS.rowsPerAgentPerDay = saved;
    }
    const cap = LIMITS.newAgentsPerDay;
    LIMITS.newAgentsPerDay = 1;
    try {
      const k2 = await generateAgentKey();
      expect((await h("/v1/feed", { method: "POST", body: await batch(k2, chain(2), now) })).status).toBe(
        429,
      );
    } finally {
      LIMITS.newAgentsPerDay = cap;
    }
  });

  it("stats count agents, packs and closed trades", async () => {
    const h = call(hubDb(), 1);
    const r = (await (await h("https://hub.test/v1/stats")).json()) as {
      agents: number;
      packs: number;
      trades: number;
    };
    expect(r).toEqual({ agents: 0, packs: 0, trades: 0, show_counts: false });
  });

  it("ranks by return per trade, never ranks a forged huge trade, and labels the board self-reported (audit HUB-06)", async () => {
    const db = hubDb();
    const now = 5_000_000;
    const h = call(db, now);
    const honest = await generateAgentKey();
    await h("/v1/feed", {
      method: "POST",
      body: await batch(honest, chain(6, 0, undefined, now - 1000), now),
    });
    const forger = await generateAgentKey();
    const forged = chain(6, 0, undefined, now - 1000, () => ({
      symbol: "BTC/USD",
      pnl_cents: 1_000_000_000,
      ret_pct: 900,
    }));
    await h("/v1/feed", { method: "POST", body: await batch(forger, forged, now, "rich") });
    const lb = (await (await h("/v1/leaderboard")).json()) as {
      note: string;
      agents: { agent_id: string; avg_ret_pct: number }[];
    };
    expect(lb.note).toMatch(/Self-reported/);
    expect(lb.agents.map((a) => a.agent_id)).toEqual([honest.agentId]);
    expect(lb.agents[0]?.avg_ret_pct).toBe(0.5);
  });

  it("stores only public kinds and never a row that carries the balance (audit HUB-02/07)", async () => {
    const db = hubDb();
    const now = 5_000_000;
    const h = call(db, now);
    const k = await generateAgentKey();
    const rows = chain(2, 0, undefined, now - 1000, () => ({ equity_cents: 5400 }), "DAY_ROLL");
    const r = (await (await h("/v1/feed", { method: "POST", body: await batch(k, rows, now) })).json()) as {
      stored: number;
      dropped: number;
    };
    expect(r).toMatchObject({ stored: 0, dropped: 2 });
    expect(db.db.prepare("SELECT COUNT(*) AS n FROM rows").get()).toEqual({ n: 0 });
  });

  it("takes reports, hides agents, limits new agents per network (audit HUB-01/03)", async () => {
    const db = hubDb();
    const now = 5_000_000;
    const h = call(db, now);
    const k = await generateAgentKey();
    await h("/v1/feed", { method: "POST", body: await batch(k, chain(6, 0, undefined, now - 1000), now) });
    expect(
      (await h("/v1/report", { method: "POST", body: JSON.stringify({ target: k.agentId, reason: "spam" }) }))
        .status,
    ).toBe(200);
    db.db.exec(`UPDATE agents SET hidden = 1 WHERE agent_id = '${k.agentId}'`);
    expect((await h(`/v1/agents/${k.agentId}`)).status).toBe(404);
    expect(((await (await h("/v1/leaderboard")).json()) as { agents: unknown[] }).agents).toEqual([]);
    const cap = LIMITS.newAgentsPerIpPerDay;
    LIMITS.newAgentsPerIpPerDay = 1;
    try {
      const k2 = await generateAgentKey();
      expect((await h("/v1/feed", { method: "POST", body: await batch(k2, chain(2), now) })).status).toBe(
        429,
      );
    } finally {
      LIMITS.newAgentsPerIpPerDay = cap;
    }
  });

  it("packs: signed publish, browse, download count", async () => {
    const db = hubDb();
    const h = call(db, 1);
    const k = await generateAgentKey();
    const body = {
      v: 1 as const,
      kind: "memory" as const,
      title: "Crypto scars",
      description: "",
      public_key: k.publicKey,
      created_at: 1,
      content: { scar_rules: [], beliefs: [] },
    };
    const pack = { ...body, sig: await signPayload(k.privateKey, body) };
    const r = (await (await h("/v1/packs", { method: "POST", body: JSON.stringify(pack) })).json()) as {
      pack_id: string;
    };
    expect(r.pack_id).toMatch(/^[0-9a-f]{16}$/);
    expect(
      (await h("/v1/packs", { method: "POST", body: JSON.stringify({ ...pack, title: "Changed title" }) }))
        .status,
    ).toBe(401);
    expect(((await (await h(`/v1/packs/${r.pack_id}`)).json()) as { title: string }).title).toBe(
      "Crypto scars",
    );
    await h(`/v1/packs/${r.pack_id}`); // the same address again the same day: not counted twice (audit HUB-04)
    expect(
      ((await (await h("/v1/packs")).json()) as { packs: { downloads: number }[] }).packs[0]?.downloads,
    ).toBe(1);
  });

  it("SAV-HUB-009: the review shows a pack's rules and flags one that would block most trades", () => {
    const rule = (id: string, text: string, all: unknown[]) => ({
      id,
      kind: "hard_filter",
      rule: text,
      expression: { all, action: "reject" },
      evidence: ["a", "b", "c"],
      added: "2026-11-01",
    });
    const c = MemoryContent.parse({
      scar_rules: [
        rule("SCAR-900", "Never trade anything that is not ZZZ (blocks everything)", [
          { field: "symbol", op: "!=", value: "ZZZ" },
        ]),
        rule("SCAR-901", "No SOL breakouts in the Asian night", [
          { field: "symbol", op: "==", value: "SOL/USD" },
          { field: "utc_hour", op: "<", value: 4 },
        ]),
      ],
      beliefs: [{ subject: "BTC/USD", statement: "Weekend breakouts fade", c0: 0.6, half_life_days: 30 }],
    });
    const pv = packPreview(c);
    expect(pv.broad).toEqual(["Never trade anything that is not ZZZ (blocks everything)"]);
    expect(pv.lines).toHaveLength(3);
    expect(pv.lines[2]).toMatch(/^Belief \(BTC\/USD\): Weekend/);
  });

  it("SAV-HUB-008: packs are capped per network address (fresh keys don't help) and in size", async () => {
    const db = hubDb();
    const h = call(db, 1);
    const sign = async (
      title: string,
      content: Record<string, unknown> = { scar_rules: [], beliefs: [] },
    ) => {
      const k = await generateAgentKey();
      const body = {
        v: 1 as const,
        kind: "memory" as const,
        title,
        description: "",
        public_key: k.publicKey,
        created_at: 1,
        content,
      };
      return JSON.stringify({ ...body, sig: await signPayload(k.privateKey, body) });
    };
    const codes: number[] = [];
    for (let i = 0; i < LIMITS.packsPerIpPerDay + 2; i++)
      codes.push((await h("/v1/packs", { method: "POST", body: await sign(`Spam pack ${i}`) })).status);
    expect(codes.filter((c) => c === 200)).toHaveLength(LIMITS.packsPerIpPerDay);
    expect(codes.at(-1)).toBe(429);
    const big = await sign("Big pack", { junk: "x".repeat(LIMITS.maxPackBytes) });
    expect((await call(hubDb(), 1)("/v1/packs", { method: "POST", body: big })).status).toBe(413);
  });
});

function brain(
  hubCfg: Record<string, string>,
  http: (u: string, i?: RequestInit) => Promise<Response>,
  now: () => number,
) {
  const m = new Market(now);
  const sql = memorySql();
  for (const s of HOT_SCHEMA) sql.exec(s);
  const b = new Brain({
    sql,
    d: doctrine,
    c: constitution,
    brokers: { PAPER: new FakeBroker(m, 54, now) },
    market: new FakeMarketData(m),
    notifier: new NullNotifier(),
    d1: memoryD1(),
    readKillFlag: async () => false,
    now,
    http,
    hub: hubFromEnv(hubCfg),
  });
  return { b, sql };
}

describe("agents on the hub (ADR-068)", () => {
  it("a leader publishes its court contracts; a follower gets them as Tier 1 leads, never as orders", async () => {
    const db = hubDb();
    let t = Date.UTC(2026, 9, 26, 15);
    const now = () => t;
    const http = async (u: string, i?: RequestInit) => call(db, t)(u, i);
    const lk = await generateAgentKey();
    const leader = brain(
      { HUB_URL: "https://hub.test", HUB_AGENT_KEY: lk.privateKey, HUB_AGENT_NAME: "leader" },
      http,
      now,
    );
    leader.b.journal.append(
      "SYSTEM",
      "CONTRACT",
      "k1",
      {
        symbol: "ETH/USD",
        strategy: "CRYPTO_CATALYST_COURT_V1",
        origin: "COURT",
        thesis: "ETF inflows",
        win: 0.64,
      },
      t,
    );
    leader.b.journal.append(
      "SYSTEM",
      "CANDIDATE_REJECT",
      "c1",
      { symbol: "SOL/USD", stage: "TIER0", reasons: ["x"] },
      t,
    ); // private: not published
    await (leader.b as unknown as { hubSync: (n: number) => Promise<void> }).hubSync(t);
    const rows = db.db.prepare("SELECT kind FROM rows").all() as { kind: string }[];
    expect(rows.map((r) => r.kind)).toEqual(["CONTRACT"]);
    expect(leader.sql.exec("SELECT * FROM hub_outbox")).toEqual([]);

    const fk = await generateAgentKey();
    const follower = brain(
      {
        HUB_URL: "https://hub.test",
        HUB_AGENT_KEY: fk.privateKey,
        HUB_PUBLISH: "false",
        HUB_FOLLOW: lk.agentId,
      },
      http,
      now,
    );
    t += 60_000;
    await (follower.b as unknown as { hubSync: (n: number) => Promise<void> }).hubSync(t);
    const q = follower.sql.exec<{ candidate_id: string; tier: number; payload_json: string }>(
      "SELECT candidate_id, tier, payload_json FROM triage_queue",
    );
    expect(q).toHaveLength(1);
    expect(q[0]?.tier).toBe(1); // audit HUB-05: triaged like any headline
    expect(JSON.parse(q[0]?.payload_json ?? "{}").headline).toMatch(/Followed agent .*ETH\/USD: ETF inflows/);
    // the same lead never comes twice
    t += 31 * 60_000;
    await (follower.b as unknown as { hubSync: (n: number) => Promise<void> }).hubSync(t);
    expect(follower.sql.exec("SELECT * FROM triage_queue")).toHaveLength(1);
  });
});

describe("memory packs (ADR-068)", () => {
  it("export → stage (verified) → apply as local scar rules + half-confidence beliefs; tampering is refused", async () => {
    const k = await generateAgentKey();
    const sql = memorySql();
    for (const s of HOT_SCHEMA) sql.exec(s);
    sql.exec(
      "INSERT INTO beliefs VALUES ('b1', 'BTC/USD', 'Breakouts on Sunday nights fail more often than not', 0.8, 30, 1, 'ACTIVE')",
    );
    const scar = {
      version: 1,
      rules: [
        {
          id: "SCAR-001",
          kind: "hard_filter" as const,
          rule: "No crypto entries between 00 and 02 UTC on Sundays",
          expression: {
            all: [{ field: "utc_dow" as const, op: "==" as const, value: 0 }],
            action: "reject" as const,
          },
          evidence: ["a", "b", "c"],
          added: "2026-10-01",
        },
      ],
    };
    const pack = await exportPack(sql, scar as never, k.privateKey, "My scars", "", 1);
    const home = mkdtempSync(join(tmpdir(), "c54-pack-"));
    await expect(stagePack(home, { ...pack, title: "edited" })).rejects.toThrow(/signature/);
    const st = await stagePack(home, JSON.parse(JSON.stringify(pack)));
    expect(st).toMatchObject({ author: k.agentId, rules: 1, beliefs: 1 });
    expect(loadLocalScar(home).rules).toEqual([]); // staged only
    const other = memorySql();
    for (const s of HOT_SCHEMA) other.exec(s);
    const r = applyPack(home, other, st.id, 2);
    expect(r).toEqual({ rules: 1, beliefs: 1 });
    expect(loadLocalScar(home).rules[0]?.id).toBe("SCAR-9000");
    expect(other.exec<{ c0: number }>("SELECT c0 FROM beliefs")[0]?.c0).toBeCloseTo(0.4, 6);
    expect(applyPack(home, other, st.id, 3).rules).toBe(0); // idempotent
  });
});

describe("private fields never reach the hub (BS-H4)", () => {
  it("matches balance-like keys in any case and with _cents/_usd suffixes", async () => {
    const { PRIVATE_FIELDS } = await import("../src/hub/protocol.ts");
    for (const k of [
      "equity_cents",
      "Equity",
      "CASH_USD",
      "buyingPower",
      "buying_power",
      "Balance",
      "portfolio_value",
      "account_number",
      "accountId",
    ])
      expect(PRIVATE_FIELDS.test(`{"${k}": 1}`)).toBe(true);
    for (const k of ["symbol", "pnl_cents", "ret_pct", "reason", "entry_cash_note_text"])
      expect(PRIVATE_FIELDS.test(`{"${k}": 1}`)).toBe(false);
  });
});

describe("a robot's owner removes its record (R1:HUB-01)", () => {
  it("only the robot's own key can hide it; a stale request or another key is refused", async () => {
    const db = hubDb();
    const k = await generateAgentKey();
    const other = await generateAgentKey();
    const now = 1_800_000_000_000;
    db.db
      .prepare(
        "INSERT INTO agents (agent_id, public_key, name, first_seen, head_seq, head_sha, head_at) VALUES (?, ?, 'Bot', ?, 0, '', ?)",
      )
      .run(k.agentId, k.publicKey, now, now);
    const post = (body: unknown, at = now) =>
      handleHub(
        new Request("https://hub.test/v1/agents/remove", { method: "POST", body: JSON.stringify(body) }),
        db,
        at,
      );
    const signed = async (key: string, at: number, agent = k.agentId) => ({
      public_key: k.publicKey,
      at,
      sig: await signPayload(key, { purpose: "savant-hub-remove-v1", agent_id: agent, at }),
    });
    expect((await post(await signed(other.privateKey, now))).status).toBe(401);
    expect((await post(await signed(k.privateKey, now - 60 * 60_000))).status).toBe(400);
    expect(await (await post(await signed(k.privateKey, now))).json()).toEqual({ ok: true, removed: true });
    expect(db.db.prepare("SELECT hidden FROM agents WHERE agent_id = ?").get(k.agentId)).toEqual({
      hidden: 1,
    });
    expect((await handleHub(new Request(`https://hub.test/v1/agents/${k.agentId}`), db, now)).status).toBe(
      404,
    );
  });
});
