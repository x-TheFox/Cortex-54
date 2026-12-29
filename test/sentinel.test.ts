// SENTINEL worker (workers/sentinel): watchdog, LIVE daily-loss check, kill flag, authenticated HTTP paths.
// Spec: docs/ARCHITECTURE.md section 12, ADR-012/015/021/022, audit F-A5-03 / F-A5-11 / W1-10.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Loaded by a computed path so the Workers-typed source stays out of the Node tsconfig program.
interface Handler {
  fetch(request: Request, env: never, ctx: never): Promise<Response>;
  scheduled(controller: never, env: never): Promise<void>;
}
const SRC = "../workers/sentinel/src/index.ts";
const sentinel = ((await import(/* @vite-ignore */ SRC)) as { default: Handler }).default;

class FakeKV {
  m = new Map<string, string>();
  async get(k: string) {
    return this.m.get(k) ?? null;
  }
  async put(k: string, v: string) {
    this.m.set(k, v);
  }
  async delete(k: string) {
    this.m.delete(k);
  }
}

interface World {
  /** brain /health body; null => fetch throws */
  health: Record<string, unknown> | null;
  live: { equity: string; last_equity: string };
  positions: Record<string, unknown[]>;
  orders: Record<string, unknown[]>;
  calls: { method: string; url: string }[];
  alerts: string[];
}

const HOOK = "https://discord.test/alarm-hook";
const NOW = Date.UTC(2026, 10, 5, 12, 7, 0); // minute 7: not a 15/30-minute re-alert slot

let w: World;
let flags: FakeKV;
let state: FakeKV;

function baseEnv(extra: Record<string, unknown> = {}) {
  return {
    FLAGS: flags,
    CORTEX_HEALTH_URL: "https://brain.test/health",
    STALE_ALERT_MINUTES: "8", // wrangler.jsonc
    MAX_DAILY_LOSS_PCT: "0.06",
    FLATTEN_ON_BRAIN_DEATH_MINUTES: "60",
    DISCORD_ALARM_WEBHOOK: HOOK,
    SENTINEL_TICK_SECRET: "tick-secret",
    ALPACA_PAPER_KEY_ID: "pk",
    ALPACA_PAPER_SECRET: "ps",
    ALPACA_LIVE_KEY_ID: "lk",
    ALPACA_LIVE_SECRET: "ls",
    ...extra,
  } as never;
}

const ctx = {
  waitUntil: (_p: Promise<unknown>) => undefined,
  passThroughOnException: () => undefined,
} as never;

beforeEach(() => {
  flags = new FakeKV();
  state = new FakeKV();
  w = {
    health: { last_pulse_at: NOW - 60_000 },
    live: { equity: "54", last_equity: "54" },
    positions: { PAPER: [], LIVE: [] },
    orders: { PAPER: [], LIVE: [] },
    calls: [],
    alerts: [],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? "GET";
      w.calls.push({ method, url });
      if (url === HOOK) {
        w.alerts.push((JSON.parse(String(init?.body)) as { content: string }).content);
        return new Response("", { status: 204 });
      }
      if (url.startsWith("https://brain.test/health")) {
        if (!w.health) throw new Error("down");
        return Response.json(w.health);
      }
      const acct = url.startsWith("https://api.alpaca.markets") ? "LIVE" : "PAPER";
      const path = url.replace(/^https:\/\/[^/]+/, "");
      if (path === "/v2/account") return Response.json(w.live);
      if (method === "DELETE") return new Response("[]", { status: 207 });
      if (path.startsWith("/v2/positions")) return Response.json(w.positions[acct]);
      if (path.startsWith("/v2/orders")) return Response.json(w.orders[acct]);
      return new Response("nope", { status: 404 });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const tick = (env: never, now = NOW) => sentinel.scheduled({ scheduledTime: now } as never, env);
const flattened = (acct: "LIVE" | "PAPER") =>
  w.calls.some(
    (c) =>
      c.method === "DELETE" &&
      c.url.includes(acct === "LIVE" ? "//api.alpaca" : "paper-api") &&
      c.url.includes("/v2/positions"),
  );
const post = (path: string, headers: Record<string, string> = {}) =>
  new Request(`https://sentinel.test${path}`, { method: "POST", headers });
const bearer = (s: string) => ({ authorization: `Bearer ${s}` });

describe("heartbeat watchdog (ARCHITECTURE s12: older than STALE_ALERT_MINUTES (8) alerts)", () => {
  it("does not alert at 7.9 minutes", async () => {
    w.health = { last_pulse_at: NOW - 7.9 * 60_000 };
    await tick(baseEnv());
    expect(w.alerts).toEqual([]);
  });

  it("alerts once the heartbeat is 8+ minutes old", async () => {
    w.health = { last_pulse_at: NOW - 8.2 * 60_000 };
    await tick(baseEnv());
    expect(w.alerts.some((a) => a.includes("heartbeat missing"))).toBe(true);
  });

  // SAV-OPS-005 (fixed): an unreachable brain has infinite age and used to miss the one-minute alert window
  it("alerts when the health fetch fails (brain unreachable) (SAV-OPS-005 fixed)", async () => {
    w.health = null;
    await tick(baseEnv());
    expect(w.alerts.some((a) => a.includes("heartbeat missing"))).toBe(true);
  });

  // SAV-OPS-005 (fixed): same infinite-age case for a brain that never pulsed
  it("alerts when the brain has never pulsed (last_pulse_at null) (SAV-OPS-005 fixed)", async () => {
    w.health = { last_pulse_at: null };
    await tick(baseEnv());
    expect(w.alerts.some((a) => a.includes("heartbeat missing"))).toBe(true);
  });

  it("alerts on a not-armed brain alarm (audit W1-14) only in the 30-minute slot", async () => {
    w.health = { last_pulse_at: NOW - 60_000, next_alarm_at: null };
    await tick(baseEnv(), NOW); // minute 7
    expect(w.alerts).toEqual([]);
    await tick(baseEnv(), Date.UTC(2026, 10, 5, 12, 30, 0));
    expect(w.alerts.some((a) => a.includes("not armed"))).toBe(true);
  });

  it("brain silent 60+ min with LIVE positions flattens LIVE and sets the kill flag (fail closed)", async () => {
    w.health = { last_pulse_at: NOW - 61 * 60_000 };
    w.positions.LIVE = [{ symbol: "BTC/USD" }];
    await tick(baseEnv());
    expect(flattened("LIVE")).toBe(true);
    expect(await flags.get("killed")).toContain('"accounts":["LIVE"]');
  });

  it("one failed health check with LIVE positions alerts but does not flatten", async () => {
    w.health = null;
    w.positions.LIVE = [{ symbol: "SPY" }];
    await tick(baseEnv());
    expect(w.alerts.length).toBeGreaterThan(0);
    expect(flattened("LIVE")).toBe(false);
    expect(flags.m.has("killed")).toBe(false);
  });

  it("a brain unreachable for 60 minutes flattens LIVE", async () => {
    w.health = null;
    w.positions.LIVE = [{ symbol: "SPY" }];
    await tick(baseEnv());
    await tick(baseEnv(), NOW + 59 * 60_000);
    expect(flattened("LIVE")).toBe(false);
    await tick(baseEnv(), NOW + 60 * 60_000);
    expect(flattened("LIVE")).toBe(true);
  });

  it("a recovery in between restarts the unreachable clock", async () => {
    w.positions.LIVE = [{ symbol: "SPY" }];
    w.health = null;
    await tick(baseEnv());
    w.health = { last_pulse_at: NOW + 30 * 60_000 };
    await tick(baseEnv(), NOW + 31 * 60_000);
    w.health = null;
    await tick(baseEnv(), NOW + 61 * 60_000);
    expect(flattened("LIVE")).toBe(false);
  });

  it("brain silent 60+ min with LIVE flat does not kill", async () => {
    w.health = { last_pulse_at: NOW - 61 * 60_000 };
    await tick(baseEnv());
    expect(await flags.get("killed")).toBeNull();
  });
});

describe("LIVE daily-loss check (MAX_DAILY_LOSS_PCT 0.06, independent of the brain)", () => {
  it("below the limit: no kill", async () => {
    w.live = { equity: "51", last_equity: "54" }; // 5.56%
    await tick(baseEnv());
    expect(await flags.get("killed")).toBeNull();
    expect(flattened("LIVE")).toBe(false);
  });

  it("at/over the limit: flattens LIVE only and sets the kill flag", async () => {
    w.live = { equity: "50.76", last_equity: "54" }; // exactly 6%
    await tick(baseEnv());
    expect(flattened("LIVE")).toBe(true);
    expect(flattened("PAPER")).toBe(false);
    const rec = JSON.parse((await flags.get("killed")) as string);
    expect(rec.accounts).toEqual(["LIVE"]);
    expect(rec.by).toBe("sentinel");
    expect(w.alerts.some((a) => a.includes("SENTINEL KILL"))).toBe(true);
  });

  it("is skipped when LIVE keys are not configured", async () => {
    w.live = { equity: "10", last_equity: "54" };
    await tick(baseEnv({ ALPACA_LIVE_KEY_ID: undefined, ALPACA_LIVE_SECRET: undefined }));
    expect(await flags.get("killed")).toBeNull();
  });
});

describe("kill flag + authenticated HTTP paths (ADR-022, audit F-A5-11)", () => {
  it("POST /kill with the bearer secret flattens PAPER and LIVE and writes KV `killed`", async () => {
    const res = await sentinel.fetch(post("/kill?reason=drill", bearer("tick-secret")), baseEnv(), ctx);
    expect(res.status).toBe(200);
    expect(flattened("LIVE") && flattened("PAPER")).toBe(true);
    const rec = JSON.parse((await flags.get("killed")) as string);
    expect(rec).toMatchObject({ by: "http", reason: "drill", accounts: ["PAPER", "LIVE"] });
  });

  it("mirrors the kill into the sentinel-only STATE namespace when bound", async () => {
    await sentinel.fetch(post("/kill", bearer("tick-secret")), baseEnv({ STATE: state }), ctx);
    expect(await state.get("killed")).toBe(await flags.get("killed"));
  });

  for (const path of ["/kill", "/tick", "/rearm?reason=long+enough+reason"]) {
    it(`${path} rejects missing, wrong and forged credentials and has no effect`, async () => {
      await flags.put("killed", '{"by":"x"}');
      for (const headers of [{}, bearer("wrong"), bearer(""), { authorization: "tick-secret" }]) {
        const res = await sentinel.fetch(post(path, headers), baseEnv(), ctx);
        expect(res.status).toBe(401);
      }
      expect(await flags.get("killed")).toBe('{"by":"x"}');
      expect(w.calls.filter((c) => c.method === "DELETE")).toEqual([]);
    });
  }

  it("rejects everything when no secret is configured (empty secret is not a valid bearer)", async () => {
    const env = baseEnv({ SENTINEL_TICK_SECRET: undefined });
    const res = await sentinel.fetch(post("/kill", { authorization: "Bearer undefined" }), env, ctx);
    expect(res.status).toBe(401);
    expect((await sentinel.fetch(post("/kill", { authorization: "Bearer " }), env, ctx)).status).toBe(401);
  });

  it("/rearm clears the kill flag everywhere and posts the reason (needs 10+ chars)", async () => {
    const env = baseEnv({ STATE: state });
    await sentinel.fetch(post("/kill", bearer("tick-secret")), env, ctx);
    const short = await sentinel.fetch(post("/rearm?reason=short", bearer("tick-secret")), env, ctx);
    expect(short.status).toBe(400);
    expect(await flags.get("killed")).not.toBeNull();
    const ok = await sentinel.fetch(post("/rearm?reason=drill+complete+ok", bearer("tick-secret")), env, ctx);
    expect(ok.status).toBe(200);
    expect(await flags.get("killed")).toBeNull();
    expect(await state.get("killed")).toBeNull();
    expect(w.alerts.some((a) => a.includes("re-armed via http: drill complete ok"))).toBe(true);
  });

  it("/rearm uses SENTINEL_REARM_SECRET when set; the tick secret no longer works there", async () => {
    const env = baseEnv({ SENTINEL_REARM_SECRET: "rearm-secret" });
    await flags.put("killed", "{}");
    const q = "/rearm?reason=a+proper+reason";
    expect((await sentinel.fetch(post(q, bearer("tick-secret")), env, ctx)).status).toBe(401);
    expect((await sentinel.fetch(post(q, bearer("rearm-secret")), env, ctx)).status).toBe(200);
    expect(await flags.get("killed")).toBeNull();
    // and the rearm secret cannot kill
    expect((await sentinel.fetch(post("/kill", bearer("rearm-secret")), env, ctx)).status).toBe(401);
  });

  it("GET on the protected paths is not served as a command", async () => {
    const res = await sentinel.fetch(new Request("https://sentinel.test/kill"), baseEnv(), ctx);
    expect(res.status).toBe(200);
    expect(await flags.get("killed")).toBeNull();
  });
});

describe("kill flag integrity (audit F-A5-03, W1-10)", () => {
  it("restores the shared flag from STATE if something else deleted it, and alerts", async () => {
    const env = baseEnv({ STATE: state });
    await state.put("killed", JSON.stringify({ at: 1, by: "x", reason: "r", accounts: [] }));
    await tick(env);
    expect(await flags.get("killed")).toContain('"by":"x"');
    expect(w.alerts.some((a) => a.includes("restored"))).toBe(true);
  });

  // SAV-OPS-003: the deployed sentinel binds only FLAGS; its own copy must still exist and still restore the flag
  it("without STATE bound, keeps its own copy in FLAGS and restores a deleted kill flag", async () => {
    const env = baseEnv();
    await sentinel.fetch(post("/kill", bearer("tick-secret")), env, ctx);
    expect(await flags.get("sentinel_killed")).toBe(await flags.get("killed"));
    await flags.delete("killed"); // something other than the sentinel's re-arm cleared it
    await tick(env);
    expect(await flags.get("killed")).not.toBeNull();
    expect(w.alerts.some((a) => a.includes("restored"))).toBe(true);
  });

  it("while killed: re-flattens remaining exposure, counting attempts, up to 5", async () => {
    await flags.put("killed", JSON.stringify({ at: 1, by: "x", reason: "r", accounts: ["LIVE"] }));
    w.positions.LIVE = [{ symbol: "BTC/USD" }];
    await tick(baseEnv());
    expect(flattened("LIVE")).toBe(true);
    expect(JSON.parse((await flags.get("killed")) as string).attempts).toBe(1);
    expect(w.alerts.some((a) => a.includes("flatten retry 1/5"))).toBe(true);
  });

  it("while killed: a broker error is not read as a flat account", async () => {
    await flags.put("killed", JSON.stringify({ at: 1, by: "x", reason: "r", accounts: ["LIVE"] }));
    const broker = fetch;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) =>
      String(input).includes("/v2/positions") && (init?.method ?? "GET") === "GET"
        ? new Response("unauthorized", { status: 401 })
        : broker(input, init),
    );
    await tick(baseEnv());
    expect(flattened("LIVE")).toBe(true);
    expect(w.alerts.some((a) => a.includes("HTTP 401"))).toBe(true);
  });

  it("while killed the daily-loss check does not fire a second kill", async () => {
    await flags.put("killed", JSON.stringify({ at: 1, accounts: ["LIVE"] }));
    w.live = { equity: "10", last_equity: "54" };
    await tick(baseEnv());
    expect(w.alerts.some((a) => a.includes("daily loss"))).toBe(false);
  });
});

describe("Discord interactions are signature-checked (ADR-012)", () => {
  it("a forged / unsigned /discord/interactions request is rejected and kills nothing", async () => {
    const keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const pub = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("hex");
    const env = baseEnv({ DISCORD_PUBLIC_KEY: pub, OPERATOR_DISCORD_ID: "42", DISCORD_APP_ID: "app" });
    const body = JSON.stringify({ type: 2, token: "t", user: { id: "42" }, data: { name: "kill" } });
    const unsigned = new Request("https://sentinel.test/discord/interactions", { method: "POST", body });
    expect((await sentinel.fetch(unsigned, env, ctx)).status).toBe(401);
    const ts = String(Math.floor(Date.now() / 1000));
    const forged = new Request("https://sentinel.test/discord/interactions", {
      method: "POST",
      body,
      headers: { "x-signature-ed25519": "00".repeat(64), "x-signature-timestamp": ts },
    });
    expect((await sentinel.fetch(forged, env, ctx)).status).toBe(401);
    expect(await flags.get("killed")).toBeNull();
  });

  it("a correctly signed /rearm from a non-operator is refused; from the operator it clears the flag", async () => {
    const keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const pub = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("hex");
    const env = baseEnv({ DISCORD_PUBLIC_KEY: pub, OPERATOR_DISCORD_ID: "42" });
    const send = async (uid: string) => {
      const body = JSON.stringify({ type: 2, user: { id: uid }, data: { name: "rearm" } });
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = Buffer.from(
        await crypto.subtle.sign({ name: "Ed25519" }, keys.privateKey, new TextEncoder().encode(ts + body)),
      ).toString("hex");
      return sentinel.fetch(
        new Request("https://sentinel.test/discord/interactions", {
          method: "POST",
          body,
          headers: { "x-signature-ed25519": sig, "x-signature-timestamp": ts },
        }),
        env,
        ctx,
      );
    };
    await flags.put("killed", "{}");
    const denied = (await (await send("7")).json()) as { data: { content: string } };
    expect(denied.data.content).toContain("Operator only");
    expect(await flags.get("killed")).toBe("{}");
    await send("42");
    expect(await flags.get("killed")).toBeNull();
  });
});
