import type { ActivateResponse } from "../../../src/license/format.ts";

/** Shared by the licence and account endpoints (ADR-086, ADR-093). */

/** The slice of Workers KV the device sign-in uses (so tests can pass a Map-backed fake). */
export interface DeviceStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, o?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}
export interface Env {
  WHOP_API_KEY: string;
  /** Ed25519 private key, PKCS#8 PEM (the publisher licence key, scripts/license.ts keygen) */
  LICENSE_SIGNING_KEY: string;
  /** optional: the key for device credentials (audit LIC-05); defaults to a key derived from the signing key */
  DEVICE_CREDENTIAL_SECRET?: string;
  /** only memberships of these products count (comma-separated prod_ ids); empty = any product of the account */
  WHOP_PRODUCT_IDS?: string;
  /** only memberships on these plans unlock trading (comma-separated plan_ ids); empty = any plan. The free demo plan
   * is a Whop membership too, so production lists only the paid (monthly, yearly) plans. */
  WHOP_PAID_PLAN_IDS?: string;
  /** ADR-126: plans whose purchase unlocks the Growth / Enterprise tier (comma-separated plan_ ids); any other paid plan
   * is Standard */
  WHOP_GROWTH_PLAN_IDS?: string;
  WHOP_ENTERPRISE_PLAN_IDS?: string;
  /** ADR-126: founding cohort, `standard:plan_m|plan_y,growth:plan_m|plan_y`, and the seats per tier (default 50) */
  FOUNDER_PLANS?: string;
  FOUNDER_SEATS?: string;
  WHOP_API_BASE?: string;
  /** ADR-093: Sign in with Whop (OAuth app id, public PKCE client) and where the account pages live */
  WHOP_OAUTH_CLIENT_ID?: string;
  WHOP_ACCOUNT_ID?: string;
  SITE_ORIGIN?: string;
  /** ADR-093: short-lived device sign-in codes (KV, TTL'd) */
  DEVICES?: DeviceStore;
  /** Workers rate-limiting binding (optional; wrangler.jsonc) */
  RL?: { limit(o: { key: string }): Promise<{ success: boolean }> };
}

export const TOKEN_DAYS = 14;
export const REFRESH_HOURS = 24;
export const VALID = new Set(["active", "trialing", "completed", "past_due"]); // past_due: Whop's retry grace period

export type Fetch = (u: string, i?: RequestInit) => Promise<Response>;

export interface Membership {
  id: string;
  status: string;
  product_id?: string;
  product?: { id: string; title: string };
  /** Whop's current field for the plan (variant) bought; plan_id/plan are older shapes */
  variant_id?: string;
  plan_id?: string;
  plan?: { id: string } | null;
  license_key?: string | null;
  cancel_at_period_end?: boolean;
  manage_url?: string | null;
  metadata?: Record<string, unknown>;
  user_id?: string | null;
  current_period_end?: string | null;
  expires_at?: string | null;
}

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
    },
  });

export const fail = (code: string, message: string, status = 400) =>
  json({ ok: false, code, message } satisfies ActivateResponse, status);

export async function whop(
  env: Env,
  f: Fetch,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  return f(`${(env.WHOP_API_BASE ?? "https://api.whop.com/api/v1").replace(/\/$/, "")}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${env.WHOP_API_KEY}`,
      "content-type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

const list = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

/** The plan a membership is on, whichever field Whop sent it in. */
export const planOf = (m: Membership) => m.variant_id ?? m.plan_id ?? m.plan?.id ?? "";

/** Wrong product or a free (demo) plan: the reason, or null when the membership may unlock trading. */
export function refusal(env: Env, m: Membership): Response | null {
  const allowed = list(env.WHOP_PRODUCT_IDS);
  const product = m.product_id ?? m.product?.id ?? "";
  if (allowed.length && !allowed.includes(product))
    return fail("wrong_product", "That key belongs to a different product.", 403);
  const paid = list(env.WHOP_PAID_PLAN_IDS);
  if (paid.length && !paid.includes(planOf(m)))
    return fail(
      "free_plan",
      "That key is for the free demo, which runs without a licence. Start the 7-day trial or a subscription to trade a real account.",
      403,
    );
  return null;
}

// ---- audit LIC-04: computers removed from an account stay removed -------------------------------------------------

/** Machine ids the customer removed (account page, or a move to another computer); never re-bound by first use. */
export const revokedOf = (m: Membership): string[] =>
  Array.isArray(m.metadata?.revoked_hwids)
    ? (m.metadata.revoked_hwids as unknown[]).filter((x): x is string => typeof x === "string")
    : [];

/** Metadata with `hwid` added to the removed list (newest 20 kept) and the binding cleared. */
/** The machine a key is bound to: set, non-empty, and not on the removed list (SAV-LIC-006). */
export function boundMachine(m: Membership): string | null {
  const hw = typeof m.metadata?.hwid === "string" && m.metadata.hwid ? (m.metadata.hwid as string) : null;
  return hw && !revokedOf(m).includes(hw) ? hw : null;
}

export function revokeMachine(m: Membership, hwid: string | null): Record<string, unknown> {
  const list = hwid ? [hwid, ...revokedOf(m).filter((x) => x !== hwid)].slice(0, 20) : revokedOf(m);
  // Whop merges metadata and ignores null, so clear with "" (audit SAV-LIC-006)
  return { ...m.metadata, hwid: "", device_name: "", revoked_hwids: list };
}

// ---- audit LIC-05: device sign-in hands the app a credential bound to its machine, never the licence key ----------

async function hmac(secret: string, msg: string): Promise<string> {
  const k = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const s = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg)));
  return Array.from(s, (b) => b.toString(16).padStart(2, "0")).join("");
}

const legacySecret = (env: Env) => env.DEVICE_CREDENTIAL_SECRET ?? env.LICENSE_SIGNING_KEY;

/**
 * ADR-126: key separation. Each purpose gets its own key, derived with HKDF-SHA256 from the configured secret and a
 * purpose label, so the Ed25519 signing key's bytes are never used directly as an HMAC key and one derived key says
 * nothing about another.
 */
export async function deriveKey(secret: string, purpose: string): Promise<string> {
  const ikm = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "HKDF", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new TextEncoder().encode("savant-licence-server"),
      info: new TextEncoder().encode(purpose),
    },
    ikm,
    256,
  );
  return Array.from(new Uint8Array(bits), (b) => b.toString(16).padStart(2, "0")).join("");
}
const credSecret = (env: Env) => deriveKey(legacySecret(env), "device-credential/v2");

const same = (a: string, b: string) => {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.min(a.length, b.length); i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

/** `dk.<membership>.<mac>`: works only together with the machine id it was issued for. */
export async function deviceCredential(env: Env, membership: string, machine: string): Promise<string> {
  return `dk.${membership}.${(await hmac(await credSecret(env), `${membership}:${machine}`)).slice(0, 40)}`;
}

/** The membership a device credential stands for, or null when it doesn't match this machine. Credentials issued
 * before ADR-126 (keyed on the raw secret) keep working until the app's next sign-in replaces them. */
export async function checkDeviceCredential(env: Env, cred: string, machine: string): Promise<string | null> {
  const m = /^dk\.([A-Za-z0-9_]{4,60})\.([0-9a-f]{40})$/.exec(cred);
  if (!m) return null;
  const msg = `${m[1]}:${machine}`;
  const want = (await hmac(await credSecret(env), msg)).slice(0, 40);
  const old = (await hmac(legacySecret(env), msg)).slice(0, 40);
  const got = m[2] as string;
  return same(want, got) || same(old, got) ? (m[1] as string) : null;
}

/** ADR-126: the tier a membership's plan unlocks. */
export function tierFor(env: Env, m: Membership): "standard" | "growth" | "enterprise" {
  const plan = planOf(m);
  if (list(env.WHOP_ENTERPRISE_PLAN_IDS).includes(plan)) return "enterprise";
  if (list(env.WHOP_GROWTH_PLAN_IDS).includes(plan)) return "growth";
  return "standard";
}
