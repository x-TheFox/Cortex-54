/**
 * The bug reporter's redaction pass (ADR-122). Everything a report contains goes through here before the user sees it
 * and before it leaves the computer: keys, licence keys and tokens, webhook URLs, account numbers, money amounts,
 * email and IP addresses, and the user's name in file paths. Over-redacting is fine; leaking is not.
 * Pure: no I/O, so `test/scrub.test.ts` can throw every kind of secret at it.
 */

export interface ScrubContext {
  /** the user's home folder (os.homedir()) */
  home?: string | undefined;
  /** the Savant home ($SAVANT_HOME / ~/.savant) */
  savantHome?: string | undefined;
}

const R = "[redacted]";

/** Secret shapes, most specific first. Each match becomes `[redacted <what>]`. */
const PATTERNS: [string, RegExp][] = [
  ["key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g],
  [
    "webhook",
    /https?:\/\/(?:[a-z0-9-]+\.)*(?:discord(?:app)?\.com|hooks\.slack\.com)\/(?:api\/)?webhooks?\/\S+/gi,
  ],
  ["webhook", /https?:\/\/ntfy\.sh\/\S+/gi],
  ["token", /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi],
  ["token", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g], // JWT
  ["key", /\bsk-ant-[A-Za-z0-9_-]{16,}/g], // Anthropic
  ["key", /\bsk-or-(?:v1-)?[A-Za-z0-9]{16,}/g], // OpenRouter
  ["key", /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}/g], // OpenAI and compatibles
  ["key", /\bAIza[0-9A-Za-z_-]{30,}/g], // Google / Gemini
  ["key", /\bAQ\.[A-Za-z0-9_-]{16,}/g], // Gemini (new format)
  ["key", /\bgsk_[A-Za-z0-9]{16,}/g], // Groq
  ["key", /\bnvapi-[A-Za-z0-9_-]{16,}/g], // NVIDIA
  ["key", /\bhf_[A-Za-z0-9]{16,}/g], // Hugging Face
  ["key", /\bgh[pousr]_[A-Za-z0-9]{20,}/g], // GitHub
  ["key", /\bgithub_pat_[A-Za-z0-9_]{20,}/g],
  ["key", /\bxox[abprs]-[A-Za-z0-9-]{10,}/g], // Slack
  ["key", /\b(?:PK|AK|CK)[A-Z0-9]{16,}\b/g], // Alpaca key ids
  ["key", /\b(?:apik|whsec|whop)_[A-Za-z0-9]{12,}/g], // Whop API keys and webhook secrets
  ["licence", /\b[A-Z0-9]{4,}(?:-[A-Z0-9]{4,}){2,}\b/g], // licence keys like ABCD-1234-EFGH-5678
  ["account", /\b(?:PA|LA)[0-9A-Z]{8,}\b/g], // Alpaca account numbers
  ["email", /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g],
];

/** Query parameters that carry secrets in any URL. */
const SECRET_PARAM =
  /([?&](?:key|api[_-]?key|token|access[_-]?token|secret|sig|signature|auth|password|code)=)[^&\s"'<>]+/gi;

/** Long runs that look random (mixed case and digits): another provider's key we don't know by name. */
const RANDOMISH = /\b[A-Za-z0-9_+/=-]{32,}\b/g;
function looksRandom(s: string): boolean {
  if (/^[0-9a-f]+$/.test(s)) return false; // lowercase hex: a hash (journal heads, file hashes) — those must survive
  if (/^[a-z0-9_-]+$/.test(s) && s.includes("-")) return false; // kebab-case words, e.g. model ids
  const kinds = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((r) => r.test(s)).length;
  return kinds >= 3 || (kinds === 2 && /[0-9]/.test(s) && s.length >= 40);
}

/** Money: "$1,234.56", "1234.56 USD", "equity 54.20". */
const MONEY = /(?:-?\$\s?\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s?(?:USD|usd)\b)/g;
const IPV4 = /\b(?!127\.0\.0\.1\b)(?!0\.0\.0\.0\b)(?:\d{1,3}\.){3}\d{1,3}\b/g;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Redact one piece of text. */
export function scrubText(text: string, ctx: ScrubContext = {}): string {
  let s = text;
  // paths first, longest first, so ~/.savant becomes $SAVANT_HOME and not $HOME/.savant
  if (ctx.savantHome) s = s.replace(new RegExp(esc(ctx.savantHome), "g"), "$SAVANT_HOME");
  if (ctx.home && ctx.home.length > 1) s = s.replace(new RegExp(esc(ctx.home), "g"), "$HOME");
  s = s
    .replace(/\/Users\/[^/\s"']+/g, "$HOME")
    .replace(/\/home\/[^/\s"']+/g, "$HOME")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"']+/g, "$HOME");
  for (const [what, re] of PATTERNS) s = s.replace(re, `[redacted ${what}]`);
  s = s.replace(SECRET_PARAM, `$1${R}`);
  s = s.replace(RANDOMISH, (m) => (looksRandom(m) ? "[redacted key]" : m));
  s = s.replace(MONEY, "[amount]");
  s = s.replace(IPV4, "[ip]");
  return s;
}

/**
 * Credentials only (keys, tokens, webhooks, private keys, secret URL parameters, long random strings), for text a
 * person writes to us: unlike scrubText it keeps email addresses, amounts and paths, which a support message needs.
 * Pure, no Node APIs, so the hub Worker uses it on contact messages before storing them (ADR-122, launch smoke test).
 */
export function scrubSecrets(text: string): string {
  let s = text;
  for (const [what, re] of PATTERNS)
    if (what !== "email" && what !== "account") s = s.replace(re, `[redacted ${what}]`);
  s = s.replace(SECRET_PARAM, `$1${R}`);
  return s.replace(RANDOMISH, (m) => (looksRandom(m) ? "[redacted key]" : m));
}

/** Field names whose value is never sent, whatever it looks like. */
const SECRET_FIELD =
  /(key|secret|token|password|passphrase|webhook|cookie|session|authorization|licen[cs]e_?(?:key|token)?$|signature|pubkey|private)/i;
/** Field names that carry money or account identity: replaced with "[amount]" / "[redacted]". */
const MONEY_FIELD =
  /(equity|cash|balance|buying_?power|portfolio|notional|pnl|profit|loss|_usd$|_cents$|usd$|amount|price|avg_?entry|hwm|value)/i;
const ACCOUNT_FIELD =
  /^(account_?(?:number|id|no)|email|reply_?to|machine(?:_?id)?|fingerprint|ip|host(?:name)?|user(?:name)?)$/i;

/** Redact a whole JSON-able value: secret-named fields dropped to "[redacted]", money fields to "[amount]", text scrubbed. */
export function scrub<T>(value: T, ctx: ScrubContext = {}, keep: ReadonlySet<string> = new Set()): T {
  const walk = (v: unknown, k: string | null): unknown => {
    if (k && !keep.has(k)) {
      const leaf = v === null || typeof v !== "object";
      if (
        leaf &&
        SECRET_FIELD.test(k) &&
        !/(_set|_count|ok|present|configured)$/i.test(k) &&
        typeof v !== "boolean"
      )
        return v === null || v === undefined || v === "" ? v : R;
      if (MONEY_FIELD.test(k) && (typeof v === "number" || (typeof v === "string" && /\d/.test(v))))
        return "[amount]";
      if (ACCOUNT_FIELD.test(k) && typeof v === "string" && v) return R;
    }
    if (typeof v === "string") return scrubText(v, ctx);
    if (Array.isArray(v)) return v.map((x) => walk(x, null));
    if (v && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>).map(([kk, x]) => [kk, walk(x, kk)]),
      );
    return v;
  };
  return walk(value, null) as T;
}
