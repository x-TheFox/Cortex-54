/**
 * Rate limits on the licence server (workers/license, ADR-086/093).
 *  - /v1/activate and /v1/release: limited per client address (`ip:<cf-connecting-ip>`) AND per licence key
 *    (`key:<key>`); either bucket exhausted -> HTTP 429 `rate_limited` before Whop is ever called.
 *  - /v1/account*, /v1/device/start, /v1/auth/*: limited per address (`acct:<ip>`); /v1/device/poll is deliberately
 *    not limited (account.ts: it runs every few seconds while signing in).
 *  - The production limit is 20 requests / 60 s (workers/license/wrangler.jsonc `ratelimits`).
 *
 * The real limiter is Cloudflare's Workers rate-limiting binding (env.RL), which cannot run in Node. `FakeRL` below
 * implements the same contract (`limit({key}) -> {success}`) as a fixed window with an injectable clock, so these
 * tests prove what the Worker is responsible for: which keys it charges, that it answers 429 and does no upstream
 * work, and that it recovers when the limiter's window rolls over. The window arithmetic itself is the fake's.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { publisherKeygen } from "../local/license.ts";
import { handle } from "../workers/license/src/index.ts";

const keys = publisherKeygen();
const M1 = "a".repeat(40);

class FakeRL {
  readonly seen: string[] = [];
  private readonly hits = new Map<string, { windowStart: number; n: number }>();
  constructor(
    private readonly limit_: number,
    private readonly periodMs: number,
    private readonly now: () => number,
  ) {}
  async limit({ key }: { key: string }) {
    this.seen.push(key);
    const t = this.now();
    let h = this.hits.get(key);
    if (!h || t - h.windowStart >= this.periodMs) {
      h = { windowStart: t, n: 0 };
      this.hits.set(key, h);
    }
    h.n++;
    return { success: h.n <= this.limit_ };
  }
}

function rig(limit = 20, period = 60_000) {
  const clock = { t: 1_000_000 };
  const RL = new FakeRL(limit, period, () => clock.t);
  const upstream: string[] = [];
  const f = async (u: string, i?: RequestInit) => {
    upstream.push(`${i?.method ?? "GET"} ${new URL(u).pathname}`);
    return new Response("{}", { status: 404 }); // unknown key: a cheap, valid answer
  };
  const env = {
    WHOP_API_KEY: "test",
    LICENSE_SIGNING_KEY: keys.privateKeyPem,
    WHOP_PRODUCT_IDS: "prod_savant",
    RL,
  };
  return { clock, RL, env, f, upstream };
}

const req = (path: string, body: unknown, ip = "203.0.113.7", method = "POST") =>
  new Request(`https://lic.example${path}`, {
    method,
    headers: { "cf-connecting-ip": ip },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  });
const activate = (key: string, ip?: string) => req("/v1/activate", { key, machine: M1 }, ip);

describe("licence server rate limits", () => {
  it("is configured: a RL binding of 20 requests per 60 s in wrangler.jsonc", () => {
    const text = readFileSync("workers/license/wrangler.jsonc", "utf8")
      .split("\n")
      .filter((l) => !l.trim().startsWith("//"))
      .join("\n");
    const m =
      /"ratelimits"\s*:\s*\[\s*\{[^}]*"name"\s*:\s*"RL"[\s\S]*?"limit"\s*:\s*(\d+)\s*,\s*"period"\s*:\s*(\d+)/.exec(
        text,
      );
    expect(m, "ratelimits binding named RL").not.toBeNull();
    expect(Number(m?.[1])).toBe(20);
    expect(Number(m?.[2])).toBe(60);
  });

  it("per IP: the 21st activation from one address in a window is 429 rate_limited, even with fresh keys", async () => {
    const r = rig();
    for (let i = 1; i <= 20; i++) {
      const res = await handle(activate(`KEY-NUMBER-${i}`), r.env, r.f);
      expect(res.status, `request ${i}`).toBe(404); // unknown_key from the (fake) Whop: not limited
    }
    const res = await handle(activate("KEY-NUMBER-21"), r.env, r.f);
    expect(res.status).toBe(429);
    expect(((await res.json()) as { code: string }).code).toBe("rate_limited");
  });

  it("per key: hammering one key from many addresses is 429 once the key bucket is exhausted", async () => {
    const r = rig();
    for (let i = 1; i <= 20; i++) {
      const res = await handle(activate("SAME-KEY-1234", `198.51.100.${i}`), r.env, r.f);
      expect(res.status).toBe(404);
    }
    const res = await handle(activate("SAME-KEY-1234", "198.51.100.250"), r.env, r.f);
    expect(res.status).toBe(429);
    // ...but a different key from that same new address is still served
    expect((await handle(activate("OTHER-KEY-5678", "198.51.100.250"), r.env, r.f)).status).toBe(404);
  });

  it("charges both the address and the key bucket, and /v1/release is limited the same way", async () => {
    const r = rig();
    await handle(req("/v1/release", { key: "RELEASE-KEY-1", machine: M1 }, "192.0.2.9"), r.env, r.f);
    expect(r.RL.seen.sort()).toEqual(["ip:192.0.2.9", "key:RELEASE-KEY-1"]);
  });

  it("a limited request does no upstream (Whop) work", async () => {
    const r = rig(1);
    await handle(activate("KEY-ONE-1234"), r.env, r.f);
    const before = r.upstream.length;
    expect((await handle(activate("KEY-ONE-1234"), r.env, r.f)).status).toBe(429);
    expect(r.upstream.length).toBe(before);
  });

  it("the window resets: requests are served again after the period", async () => {
    const r = rig(3, 60_000);
    for (let i = 0; i < 3; i++) expect((await handle(activate("RESET-KEY-12"), r.env, r.f)).status).toBe(404);
    expect((await handle(activate("RESET-KEY-12"), r.env, r.f)).status).toBe(429);
    r.clock.t += 59_000;
    expect((await handle(activate("RESET-KEY-12"), r.env, r.f)).status).toBe(429);
    r.clock.t += 1_001;
    expect((await handle(activate("RESET-KEY-12"), r.env, r.f)).status).toBe(404);
  });

  it("malformed or oversized requests are rejected before any limiter is charged", async () => {
    const r = rig();
    const bad = await handle(req("/v1/activate", { nope: true }), r.env, r.f);
    expect(bad.status).toBe(400);
    expect(r.RL.seen).toEqual([]);
  });

  it("account routes: limited per address with the acct: bucket", async () => {
    const r = rig(2);
    const get = () => handle(req("/v1/account", null, "203.0.113.50", "GET"), r.env, r.f);
    const s1 = (await get()).status;
    const s2 = (await get()).status;
    expect([s1, s2]).not.toContain(429);
    const third = await get();
    expect(third.status).toBe(429);
    expect(((await third.json()) as { code: string }).code).toBe("rate_limited");
    expect(new Set(r.RL.seen)).toEqual(new Set(["acct:203.0.113.50"]));
    // another address is unaffected
    expect((await handle(req("/v1/account", null, "203.0.113.51", "GET"), r.env, r.f)).status).not.toBe(429);
  });

  it("device sign-in polling is exempt (it runs every few seconds), starting one is limited", async () => {
    const r = rig(1);
    for (let i = 0; i < 5; i++) {
      const res = await handle(req("/v1/device/poll", { device_secret: "x".repeat(40) }), r.env, r.f);
      expect(res.status).not.toBe(429);
    }
    expect(r.RL.seen).toEqual([]);
    await handle(req("/v1/device/start", { machine: M1, name: "Mac" }), r.env, r.f);
    const again = await handle(req("/v1/device/start", { machine: M1, name: "Mac" }), r.env, r.f);
    expect(again.status).toBe(429);
  });

  it("the health check is never limited", async () => {
    const r = rig(1);
    for (let i = 0; i < 5; i++) {
      expect((await handle(req("/v1/health", null, "203.0.113.9", "GET"), r.env, r.f)).status).toBe(200);
    }
    expect(r.RL.seen).toEqual([]);
  });
});
