import {
  ActivateRequestSchema,
  type ActivateResponse,
  LICENSE_KIND,
  type License,
  type LicenseBody,
  licenseBody,
} from "../../../src/license/format.ts";
import { accountRoutes } from "./account.ts";
import {
  boundMachine,
  checkDeviceCredential,
  type Env,
  type Fetch,
  fail,
  json,
  type Membership,
  REFRESH_HOURS,
  refusal,
  revokedOf,
  TOKEN_DAYS,
  tierFor,
  VALID,
  whop,
} from "./common.ts";
import { seatsRoute, syncFounderStock } from "./seats.ts";

/**
 * Savant licence server (ADR-086). The one place a Whop API key lives: the desktop app never holds it.
 *
 *   POST /v1/activate {key, machine, app?}  → checks the Whop licence key, binds it to this machine (first use),
 *                                             returns a v2 licence token signed with the publisher key
 *   POST /v1/release  {key, machine}        → frees the binding (moving to a new computer), only from the bound machine
 *   GET  /v1/health                         → {ok}
 *   GET  /v1/seats                          → founder seats left per tier (ADR-126; the site's price switch)
 *
 * Tokens last 14 days and the app refreshes them daily, so a refund or cancellation reaches the app within a day while
 * it is online, and a customer can work offline for up to two weeks. Binding follows Whop's documented pattern
 * (membership metadata `hwid`); customers can also reset it themselves from their Whop orders.
 */

/** PEM (PKCS#8) → CryptoKey for Ed25519 signing. */
async function signingKey(pem: string): Promise<CryptoKey> {
  const b64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey("pkcs8", der, { name: "Ed25519" }, false, ["sign"]);
}

export async function signToken(body: LicenseBody, pem: string): Promise<License> {
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "Ed25519" },
      await signingKey(pem),
      new TextEncoder().encode(licenseBody(body)),
    ),
  );
  let s = "";
  for (const b of sig) s += String.fromCharCode(b);
  return { ...body, sig: btoa(s) } as License;
}

async function lookup(env: Env, f: Fetch, key: string): Promise<Membership | Response> {
  const r = await whop(env, f, "GET", `/memberships/${encodeURIComponent(key)}`);
  if (r.status === 404)
    return fail("unknown_key", "That licence key wasn't found. Copy it again from your Whop orders.", 404);
  if (!r.ok)
    return fail("upstream", "The licence check is unavailable right now. Try again in a few minutes.", 502);
  const m = (await r.json()) as Membership;
  return refusal(env, m) ?? m;
}

/**
 * W3-X-005: browsers may call the licence server only from the site (and local development). The site reaches it
 * through its own /api path and the app calls it from Node with no Origin, so nobody legitimate needs "*".
 */
export function allowedOrigin(origin: string | null): string | null {
  if (!origin) return null;
  if (origin === "https://getsavant.pro" || origin === "https://www.getsavant.pro") return origin;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(origin) ? origin : null;
}

export async function handle(
  request: Request,
  env: Env,
  f: Fetch = (u, i) => fetch(u, i),
): Promise<Response> {
  const origin = allowedOrigin(request.headers.get("origin"));
  const res = await route(request, env, f);
  const out = new Response(res.body, res);
  out.headers.delete("access-control-allow-origin");
  if (origin) {
    out.headers.set("access-control-allow-origin", origin);
    out.headers.append("vary", "origin");
  }
  return out;
}

async function route(request: Request, env: Env, f: Fetch): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "OPTIONS")
    return new Response(null, {
      headers: {
        "access-control-allow-methods": "POST, GET",
        "access-control-allow-headers": "content-type, authorization",
      },
    });
  if (url.pathname === "/v1/health") return json({ ok: true, name: "Savant licence server" });
  if (url.pathname === "/v1/seats" && request.method === "GET") return seatsRoute(env, f);
  // ADR-093: the account (Sign in with Whop) and device sign-in endpoints
  if (
    url.pathname.startsWith("/v1/account") ||
    url.pathname.startsWith("/v1/device") ||
    url.pathname.startsWith("/v1/auth")
  )
    return accountRoutes(request, env, f, url);
  if (request.method !== "POST" || !["/v1/activate", "/v1/release"].includes(url.pathname))
    return fail("not_found", "Not found.", 404);
  const raw = await request.text();
  if (raw.length > 2_000) return fail("bad_request", "Request too large.", 413);
  const parsed = ActivateRequestSchema.safeParse(
    (() => {
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    })(),
  );
  if (!parsed.success) return fail("bad_request", "Send a licence key and a machine id.");
  const { key, machine, name, accept } = parsed.data;
  // rate limits: per key (guessing keys is pointless anyway) and per client address
  const ip = request.headers.get("cf-connecting-ip") ?? "?";
  if (env.RL) {
    const [a, b] = await Promise.all([
      env.RL.limit({ key: `ip:${ip}` }),
      env.RL.limit({ key: `key:${key}` }),
    ]);
    if (!a.success || !b.success)
      return fail("rate_limited", "Too many attempts. Wait a minute and try again.", 429);
  }

  // audit LIC-05: an app signed in through getsavant.pro holds a credential bound to its machine, not the key
  let ref = key;
  if (key.startsWith("dk.")) {
    const mem = await checkDeviceCredential(env, key, machine);
    if (!mem)
      return fail("unknown_key", "This sign-in belongs to another computer. Sign in again here.", 404);
    ref = mem;
  }
  const m = await lookup(env, f, ref);
  if (m instanceof Response) return m;
  // SAV-LIC-006: older removals left hwid set (Whop ignored the null); a bound machine on the removed list is removed
  const bound = boundMachine(m);
  // audit LIC-04: a computer the customer removed never re-binds itself; it needs a fresh sign-in
  if (!bound && revokedOf(m).includes(machine) && url.pathname === "/v1/activate")
    return fail(
      "removed_from_account",
      "This computer was removed from your Savant account. Sign in again from Settings → Licence to add it back.",
      403,
    );

  if (url.pathname === "/v1/release") {
    if (bound && bound !== machine)
      return fail("bound_to_another_machine", "Only the computer this key is active on can release it.", 409);
    if (bound) {
      // a computer releasing itself is not "removed": it may activate again later
      const r = await whop(env, f, "PATCH", `/memberships/${m.id}`, {
        metadata: { ...m.metadata, hwid: "", device_name: "" }, // "" clears; Whop ignores null (SAV-LIC-006)
      });
      if (!r.ok)
        return fail("upstream", "Couldn't release the key right now. Try again in a few minutes.", 502);
    }
    return json({ ok: true, message: "Released. You can activate the key on another computer now." });
  }

  if (!VALID.has(m.status))
    return fail(
      "membership_inactive",
      `This licence is ${m.status === "canceled" || m.status === "expired" ? "no longer active" : `not active (${m.status})`}. Renew it on Whop to keep trading; demo mode still works.`,
      403,
    );
  if (bound && bound !== machine)
    return fail(
      "bound_to_another_machine",
      "This key is active on another computer. Release it there (Settings → Licence), or reset it from your Whop orders.",
      409,
    );
  const seen = Date.parse(String(m.metadata?.last_seen ?? ""));
  if (!bound) {
    const r = await whop(env, f, "PATCH", `/memberships/${m.id}`, {
      metadata: {
        ...m.metadata,
        hwid: machine,
        device_name: name ?? m.metadata?.device_name ?? "This computer",
        activated_at: new Date().toISOString(),
        last_seen: new Date().toISOString(),
      },
    });
    if (!r.ok) return fail("upstream", "Couldn't activate right now. Try again in a few minutes.", 502);
  } else if (!Number.isFinite(seen) || Date.now() - seen > 20 * 3_600_000) {
    // the account page shows when each device last checked in (at most one write a day per device)
    await whop(env, f, "PATCH", `/memberships/${m.id}`, {
      metadata: {
        ...m.metadata,
        last_seen: new Date().toISOString(),
        ...(name ? { device_name: name } : {}),
      },
    }).catch(() => undefined);
  }

  const now = Date.now();
  // never past the paid period's end (+ a day of slack for renewal timing), never more than 14 days
  const periodEnd = Date.parse(m.expires_at ?? m.current_period_end ?? "");
  const cap = Number.isFinite(periodEnd) ? periodEnd + 86_400_000 : Number.POSITIVE_INFINITY;
  const expires = Math.min(now + TOKEN_DAYS * 86_400_000, cap);
  const v2 = {
    kind: LICENSE_KIND as typeof LICENSE_KIND,
    v: 2 as const,
    id: m.id,
    licensee: m.user_id ?? "Whop customer",
    plan: (m.status === "trialing" ? "trial" : (m.product?.title ?? "Savant")).slice(0, 40),
    issued_at: new Date(now).toISOString(),
    expires_at: new Date(expires).toISOString(),
    machine,
    source: "whop",
    refresh_after: new Date(now + REFRESH_HOURS * 3_600_000).toISOString(),
  };
  // ADR-126: the tier rides inside the signature, for apps that read v3 (older apps keep getting v2 = Standard)
  const body: LicenseBody = accept?.includes(3) ? { ...v2, v: 3, tier: tierFor(env, m) } : v2;
  const license = await signToken(body, env.LICENSE_SIGNING_KEY);
  return json({
    ok: true,
    license,
    message:
      m.status === "trialing" ? "Trial activated on this computer." : "Licence activated on this computer.",
  } satisfies ActivateResponse);
}

export default {
  fetch: (request: Request, env: Env) =>
    handle(request, env).catch(() => fail("internal", "Something went wrong. Try again in a minute.", 500)),
  // ADR-126: founder plans of one tier share one cap (every 10 minutes; Whop's stock is the hard limit in between)
  scheduled: async (_e: unknown, env: Env) => {
    const r = await syncFounderStock(env, (u, i) => fetch(u, i)).catch((e: unknown) => [
      { tier: "all", left: -1, ok: false, error: String(e).slice(0, 80) },
    ]);
    console.log(JSON.stringify({ founder_stock: r }));
  },
};
