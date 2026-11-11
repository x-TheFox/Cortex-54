import { afterEach, describe, expect, it, vi } from "vitest";
import { publisherKeygen } from "../../local/license.ts";
import { handleWeb, loginLink, type WebBrain, type WebEnv } from "../../src/web/api.ts";
import { LOGIN_TTL_MS, SESSION_TTL_MS, signToken } from "../../src/web/session.ts";
import { TOKEN_DAYS } from "../../workers/license/src/common.ts";
import { handle } from "../../workers/license/src/index.ts";

const SECRET = `web-${crypto.randomUUID()}`; // generated per run (no fixed secret in the repo)

afterEach(() => {
  vi.useRealTimers();
});

function brain(): WebBrain {
  const used = new Set<string>();
  return {
    status: async () => ({ ok: true }),
    feed: async () => [],
    memory: async () => ({}),
    equity: async () => ({}),
    forecast: async (s) => ({ s }),
    consumeOnce: async (id) => {
      if (used.has(id)) return false;
      used.add(id);
      return true;
    },
    isRevoked: async (id) => used.has(id),
    pause: () => "paused",
    resume: () => "resumed",
    setDial: () => "dial",
    unlock: () => "unlocked",
    promoteRung: () => "promoted",
    flatten: async () => "flattened",
    court: async (s) => s,
    why: (s) => s,
    roast: async (s) => s,
    book: async () => "book",
    universe: () => "universe",
  };
}
const req = (path: string, init: RequestInit = {}) => new Request(`https://cortex.test${path}`, init);
const env: WebEnv = { WEB_SESSION_SECRET: SECRET, OPERATOR_DISCORD_ID: "42" };

describe("web sessions (RULE-250, RULE-251, RULE-397, RULE-435, F-090)", () => {
  it("RULE-250: a login link works at 9:59 and is refused at 10:01; it is single use", async () => {
    expect(LOGIN_TTL_MS).toBe(10 * 60_000);
    const t0 = Date.UTC(2026, 9, 22, 12);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);
    const link = (await loginLink(env, "https://cortex.test")) as string;
    const t = link.split("#login=")[1] as string;
    const login = (b: WebBrain) =>
      handleWeb(req("/api/login", { method: "POST", body: JSON.stringify({ t }) }), env, b);
    vi.setSystemTime(t0 + 10 * 60_000 + 60_000);
    expect((await login(brain())).status).toBe(401);
    vi.setSystemTime(t0 + 9 * 60_000 + 59_000);
    const b = brain();
    expect((await login(b)).status).toBe(200);
    expect((await login(b)).status).toBe(401);
    // a token signed with another secret is refused
    const forged = await signToken(`other-${crypto.randomUUID()}`, { k: "login", exp: t0 + 60_000, n: "x" });
    expect(
      (
        await handleWeb(
          req("/api/login", { method: "POST", body: JSON.stringify({ t: forged }) }),
          env,
          brain(),
        )
      ).status,
    ).toBe(401);
  });

  it("RULE-251: the cloud session cookie is HttpOnly, Secure, SameSite=Strict, 12 h; mutations need x-cortex-web: 1", async () => {
    expect(SESSION_TTL_MS).toBe(12 * 3_600_000);
    const b = brain();
    const t = ((await loginLink(env, "https://x")) as string).split("#login=")[1] as string;
    const r = await handleWeb(req("/api/login", { method: "POST", body: JSON.stringify({ t }) }), env, b);
    const c = r.headers.get("set-cookie") ?? "";
    expect(c).toMatch(/; HttpOnly;/);
    expect(c).toMatch(/ Secure;/);
    expect(c).toMatch(/SameSite=Strict/);
    expect(c).toMatch(/Max-Age=43200$/);
    const cookie = c.split(";")[0] as string;
    const cmd = (h: Record<string, string>) =>
      handleWeb(
        req("/api/command", {
          method: "POST",
          headers: { cookie, ...h },
          body: JSON.stringify({ name: "pause", account: "PAPER" }),
        }),
        env,
        b,
      );
    expect((await cmd({})).status).toBe(400);
    expect((await cmd({ "x-cortex-web": "0" })).status).toBe(400);
    expect((await cmd({ "x-cortex-web": "1" })).status).toBe(200);
  });

  it("RULE-397 / F-090: local sessions last 30 days (Max-Age 2,592,000 s)", async () => {
    const local: WebEnv = { ...env, SESSION_TTL_MS: 30 * 86_400_000 };
    const t = ((await loginLink(local, "https://x")) as string).split("#login=")[1] as string;
    const r = await handleWeb(
      req("/api/login", { method: "POST", body: JSON.stringify({ t }) }),
      local,
      brain(),
    );
    expect(r.headers.get("set-cookie")).toMatch(/Max-Age=2592000$/);
    const runtime = (await import("node:fs")).readFileSync("local/runtime.ts", "utf8");
    expect(runtime).toMatch(/SESSION_TTL_MS: 30 \* 86_400_000/);
  });

  it("RULE-435 / F-090: from a Wi-Fi device, destructive commands need a sign-in under 10 min old", async () => {
    const lan: WebEnv = { ...env, SESSION_TTL_MS: 30 * 86_400_000, REMOTE_DEVICE: true };
    const tok = async (agoMs: number) =>
      `c54s=${await signToken(SECRET, { k: "session", exp: Date.now() + 30 * 86_400_000 - agoMs, n: crypto.randomUUID() })}`;
    const cmd = async (cookie: string, body: Record<string, unknown>, e = lan) =>
      (
        await handleWeb(
          req("/api/command", {
            method: "POST",
            headers: { cookie, "x-cortex-web": "1" },
            body: JSON.stringify(body),
          }),
          e,
          brain(),
        )
      ).status;
    const old = await tok(11 * 60_000);
    const fresh = await tok(9 * 60_000);
    expect(await cmd(old, { name: "flatten", account: "PAPER", confirm: "FLATTEN" })).toBe(403);
    expect(await cmd(old, { name: "kill" })).toBe(403);
    expect(await cmd(fresh, { name: "flatten", account: "PAPER", confirm: "FLATTEN" })).toBe(200);
    expect(await cmd(old, { name: "pause", account: "PAPER" })).toBe(200); // pause stays one tap
    // the same old session on the computer itself is fine
    expect(
      await cmd(
        old,
        { name: "flatten", account: "PAPER", confirm: "FLATTEN" },
        { ...lan, REMOTE_DEVICE: false },
      ),
    ).toBe(200);
  });
});

describe("licence server (RULE-429, RULE-440)", () => {
  const keys = publisherKeygen();
  const member = (periodDays: number) => ({
    id: "mem_abc123",
    status: "active",
    product_id: "prod_savant",
    product: { id: "prod_savant", title: "Savant" },
    user_id: "user_1",
    current_period_end: new Date(Date.now() + periodDays * 86_400_000).toISOString(),
    metadata: {},
  });
  const whop = (m: Record<string, unknown>) => async (_u: string, i?: RequestInit) => {
    if (i?.method === "PATCH") {
      m.metadata = { ...(m.metadata as object), ...JSON.parse(String(i.body)).metadata };
    }
    return Response.json(m);
  };
  const env = (extra: Record<string, unknown> = {}) => ({
    WHOP_API_KEY: "test",
    LICENSE_SIGNING_KEY: keys.privateKeyPem,
    WHOP_PRODUCT_IDS: "prod_savant",
    ...extra,
  });
  const activate = async (periodDays: number) => {
    const r = await handle(
      new Request("https://lic.example/v1/activate", {
        method: "POST",
        body: JSON.stringify({ key: ["KEY", "1234", "5678"].join("-"), machine: "a".repeat(40) }),
      }),
      env() as never,
      whop(member(periodDays)),
    );
    return ((await r.json()) as { license: { expires_at: string } }).license;
  };

  it("RULE-429: a licence token lives 14 days, never past the paid period + 1 day", async () => {
    expect(TOKEN_DAYS).toBe(14);
    const long = await activate(60);
    const ttl = Date.parse(long.expires_at) - Date.now();
    expect(ttl).toBeGreaterThan(14 * 86_400_000 - 60_000);
    expect(ttl).toBeLessThanOrEqual(14 * 86_400_000 + 1000);
    const short = await activate(3);
    const t2 = Date.parse(short.expires_at) - Date.now();
    expect(t2).toBeGreaterThan(4 * 86_400_000 - 60_000);
    expect(t2).toBeLessThanOrEqual(4 * 86_400_000 + 1000);
  });

  it("RULE-440: device sign-in codes are stored in KV for 15 minutes", async () => {
    const puts: { key: string; ttl: number | undefined }[] = [];
    const m = new Map<string, string>();
    const kv = {
      get: async (k: string) => m.get(k) ?? null,
      put: async (k: string, v: string, o?: { expirationTtl?: number }) => {
        puts.push({ key: k, ttl: o?.expirationTtl });
        m.set(k, v);
      },
      delete: async (k: string) => void m.delete(k),
    };
    const r = await handle(
      new Request("https://lic.example/v1/device/start", {
        method: "POST",
        body: JSON.stringify({ machine: "a".repeat(40), name: "Mac" }),
      }),
      env({ DEVICES: kv, SITE_ORIGIN: "https://getsavant.pro", WHOP_OAUTH_CLIENT_ID: "app_x" }) as never,
      async () => Response.json({}),
    );
    const body = (await r.json()) as { expires_in: number };
    expect(body.expires_in).toBe(900);
    const codes = puts.filter((p) => p.key.startsWith("code:") || p.key.startsWith("secret:"));
    expect(codes.length).toBe(2);
    for (const p of codes) expect(p.ttl).toBe(900);
  });
});
