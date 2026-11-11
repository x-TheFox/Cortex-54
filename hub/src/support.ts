import { scrubSecrets } from "../../local/scrub.ts";
import { sha256Hex } from "../../src/lib/sha256.ts";
import type { HubDb } from "./handler.ts";

/**
 * The support channel (ADR-122). The repository is private and Discord is gone, so buyers reach the publisher here:
 *
 *   POST /v1/support/report    a redacted bug-report bundle from the app (`savant report`, Report a problem)
 *   POST /v1/support/contact   a message from getsavant.pro/contact or the app's Contact us sheet
 *
 * Both return `{ ref: "SAV-TKT-XXXXXX", received_at: <ISO UTC> }`. The operator reads the queue with
 * `pnpm support:inbox` (wrangler d1, no admin HTTP endpoint). Bodies are bounded, each network address is limited per
 * hour (stored as a salted hash, never the address), and a filled-in honeypot is accepted and silently dropped.
 */

export const SUPPORT_LIMITS = {
  /** the app trims its bundle to fit; anything larger is refused */
  maxReportBytes: 256 * 1024,
  maxContactBytes: 16 * 1024,
  reportsPerIpPerHour: 6,
  contactsPerIpPerHour: 5,
  maxMessage: 5_000,
  minMessage: 10,
  maxEmail: 254,
  maxNote: 2_000,
};

export const TOPICS = ["bug", "billing", "withdrawal", "security", "enterprise", "general"] as const;
export type Topic = (typeof TOPICS)[number];
/** What each topic is called on the form (same order everywhere: site, app, receipts). */
export const TOPIC_LABELS: Record<Topic, string> = {
  bug: "Bug report",
  billing: "Billing & licence",
  withdrawal: "EU/consumer withdrawal",
  security: "Security vulnerability",
  enterprise: "Enterprise or prop desk",
  general: "General question",
};

/** Origins allowed to call the support endpoints from a browser (the app's daemon calls server-side, no Origin). */
export function supportOriginAllowed(origin: string | null): boolean {
  if (origin === null) return true;
  if (origin === "https://getsavant.pro") return true;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(origin);
}

export function supportCors(origin: string | null): Record<string, string> {
  return origin && supportOriginAllowed(origin)
    ? {
        "access-control-allow-origin": origin,
        "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "content-type",
        "access-control-max-age": "86400",
        vary: "origin",
      }
    : { vary: "origin" };
}

/** Crockford base32: no I, L, O or U, so a reference read aloud or typed by hand can't be confused. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const REF_RE = /^SAV-TKT-[0-9A-HJKMNP-TV-Z]{4,6}$/;

export function randomRef(len = 6): string {
  const b = new Uint8Array(len);
  crypto.getRandomValues(b);
  return `SAV-TKT-${[...b].map((x) => ALPHABET[x % 32]).join("")}`;
}

const EMAIL_RE =
  /^[^\s@<>()[\]\\,;:"]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?(?:\.[A-Za-z0-9-]{1,63})+$/;
export const validEmail = (e: string) => e.length <= SUPPORT_LIMITS.maxEmail && EMAIL_RE.test(e);

/** Control characters out (newlines and tabs kept), length bounded. */
const clean = (v: unknown, max: number): string =>
  typeof v === "string"
    ? [...v.slice(0, max)]
        .map((c) => {
          const n = c.charCodeAt(0);
          return n < 32 && c !== "\n" && c !== "\t" ? " " : c;
        })
        .join("")
        .trim()
    : "";

export interface SupportDeps {
  /** a fresh candidate reference (tests force collisions) */
  ref?: () => string;
}

const DAY_HOUR = 3_600_000;

export async function handleSupport(
  req: Request,
  db: HubDb,
  now: number,
  ipKey: string,
  deps: SupportDeps = {},
): Promise<Response | null> {
  const url = new URL(req.url);
  const p = url.pathname.replace(/\/+$/, "");
  if (!p.startsWith("/v1/support")) return null;
  const origin = req.headers.get("origin");
  const cors = supportCors(origin);
  const json = (b: unknown, status = 200) =>
    Response.json(b, { status, headers: { ...cors, "cache-control": "no-store" } });
  if (req.method === "OPTIONS")
    return new Response(null, { status: supportOriginAllowed(origin) ? 204 : 403, headers: cors });
  if (!supportOriginAllowed(origin)) return json({ error: "origin not allowed" }, 403);
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const kind = p === "/v1/support/report" ? "report" : p === "/v1/support/contact" ? "contact" : null;
  if (!kind) return json({ error: "not found" }, 404);

  const max = kind === "report" ? SUPPORT_LIMITS.maxReportBytes : SUPPORT_LIMITS.maxContactBytes;
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > max) return json({ error: "too large" }, 413);
  const text = await req.text();
  if (new TextEncoder().encode(text).length > max) return json({ error: "too large" }, 413);
  let body: Record<string, unknown>;
  try {
    const v = JSON.parse(text) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    body = v as Record<string, unknown>;
  } catch {
    return json({ error: "bad json" }, 400);
  }

  const ip = sha256Hex(`savant-support:${ipKey}`).slice(0, 16);
  const table = kind === "report" ? "support_reports" : "support_contacts";
  const perHour =
    kind === "report" ? SUPPORT_LIMITS.reportsPerIpPerHour : SUPPORT_LIMITS.contactsPerIpPerHour;
  const recent = await db.first<{ n: number }>(
    `SELECT COUNT(*) AS n FROM ${table} WHERE ip = ? AND created_at > ?`,
    ip,
    now - DAY_HOUR,
  );
  if ((recent?.n ?? 0) >= perHour)
    return json(
      {
        error: "rate_limited",
        message:
          "Too many messages from this network in the last hour. Try again later, or email sam@getsavant.pro.",
      },
      429,
    );

  const receivedAt = new Date(now).toISOString();
  // Honeypot: a field people never see. Bots fill it; we answer exactly like a real submission and store nothing.
  if (clean(body.website, 200) !== "")
    return json({ ref: deps.ref?.() ?? randomRef(), received_at: receivedAt });

  const ref = await freshRef(db, deps.ref ?? (() => randomRef()));
  if (!ref) return json({ error: "busy", message: "Try again in a moment." }, 503);

  if (kind === "contact") {
    const topic = clean(body.topic, 20) as Topic;
    if (!TOPICS.includes(topic)) return json({ error: "bad_topic", message: "Pick a topic." }, 400);
    const email = clean(body.email, SUPPORT_LIMITS.maxEmail + 1);
    if (!validEmail(email))
      return json({ error: "bad_email", message: "Give an email address we can reply to." }, 400);
    // people paste keys into support messages; never store one (the email and amounts they wrote stay)
    const message = scrubSecrets(clean(body.message, SUPPORT_LIMITS.maxMessage + 1));
    if (message.length > SUPPORT_LIMITS.maxMessage)
      return json(
        { error: "too_long", message: `Keep it under ${SUPPORT_LIMITS.maxMessage} characters.` },
        400,
      );
    if (message.length < SUPPORT_LIMITS.minMessage)
      return json({ error: "too_short", message: "Tell us a little more." }, 400);
    const licenceHash = await licenceHashOf(body);
    if (licenceHash === "bad")
      return json({ error: "bad_licence", message: "That order or licence key doesn't look right." }, 400);
    // Priority. The hub can't check licences: they live with Whop behind the licence server, and the hub holds no
    // Whop key that reads memberships (its key only reads revenue totals for the impact pledge). So a well-formed
    // licence hash marks a buyer and goes first; the operator matches it to an order when replying. A fake hash only
    // moves a message up the queue, it unlocks nothing. Withdrawals (a legal deadline) and security reports also go first.
    const priority =
      licenceHash || topic === "withdrawal" || topic === "security" || topic === "enterprise" ? 1 : 0; // ADR-126
    await db.run(
      `INSERT INTO support_contacts (ref, created_at, status, topic, priority, email, message, licence_hash, source, ip)
       VALUES (?, ?, 'open', ?, ?, ?, ?, ?, ?, ?)`,
      ref,
      now,
      topic,
      priority,
      email,
      message,
      licenceHash,
      body.source === "app" ? "app" : "web",
      ip,
    );
    return json({ ref, received_at: receivedAt, topic });
  }

  // a bug report: the bundle as the app built and showed it; a few fields lifted out for the inbox listing
  if (body.kind !== "savant-bug-report")
    return json({ error: "bad_report", message: "Not a Savant bug report." }, 400);
  const email = clean(body.reply_to, SUPPORT_LIMITS.maxEmail + 1);
  if (email && !validEmail(email))
    return json({ error: "bad_email", message: "That reply address isn't valid." }, 400);
  const app = (body.app ?? {}) as Record<string, unknown>;
  const os = (body.os ?? {}) as Record<string, unknown>;
  const licenceHash = await licenceHashOf(body);
  await db.run(
    `INSERT INTO support_reports (ref, created_at, status, topic, priority, email, app_version, os, metadata_only, note, bundle, ip)
     VALUES (?, ?, 'open', 'bug', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ref,
    now,
    licenceHash && licenceHash !== "bad" ? 1 : 0,
    email || null,
    clean(app.version, 40) || null,
    [clean(os.platform, 20), clean(os.arch, 20), clean(os.release, 40)].filter(Boolean).join(" ") || null,
    body.metadata_only === true ? 1 : 0,
    clean(body.note, SUPPORT_LIMITS.maxNote),
    text,
    ip,
  );
  return json({ ref, received_at: receivedAt });
}

/** A reference not used yet in either table (Crockford base32, 6 characters: ~1 billion of them). */
async function freshRef(db: HubDb, gen: () => string): Promise<string | null> {
  for (let i = 0; i < 8; i++) {
    const ref = gen();
    if (!REF_RE.test(ref)) continue;
    const a = await db.first("SELECT ref FROM support_reports WHERE ref = ?", ref);
    const b = await db.first("SELECT ref FROM support_contacts WHERE ref = ?", ref);
    if (!a && !b) return ref;
  }
  return null;
}

/**
 * The licence as a SHA-256 hash, or null when none was given, or "bad". The site hashes in the browser and sends
 * `licence_hash`; a raw `licence` is hashed here at once and never stored.
 */
async function licenceHashOf(body: Record<string, unknown>): Promise<string | null | "bad"> {
  const h = typeof body.licence_hash === "string" ? body.licence_hash.trim().toLowerCase() : "";
  if (h) return /^[0-9a-f]{64}$/.test(h) ? h : "bad";
  const raw = typeof body.licence === "string" ? body.licence.trim() : "";
  if (!raw) return null;
  if (raw.length < 6 || raw.length > 200 || /\s/.test(raw)) return "bad";
  return sha256Hex(raw);
}
