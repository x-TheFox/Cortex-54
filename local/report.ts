/**
 * The bug reporter (ADR-122): `savant report` and the app's Help → Report a problem. It builds one diagnostic bundle,
 * runs it through the scrubber (local/scrub.ts), shows it to the user exactly as it will be sent, and posts it to the
 * hub, which answers with a reference like SAV-TKT-8F2A2Q. When the hub can't be reached the bundle is saved in the
 * Savant home and a prefilled email to sam@getsavant.pro is offered instead.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, release } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HOT_SCHEMA_VERSION } from "../src/cortex/hot-schema.ts";
import { CONSTITUTION_SHA256 } from "../src/generated/config.ts";
import { scrub, scrubText } from "./scrub.ts";

export const SUPPORT_EMAIL = "sam@getsavant.pro";
/** the hub refuses more than 256 KB; stay under it with room for the JSON around the logs */
export const MAX_BUNDLE_BYTES = 240 * 1024;
export const LOG_LINES = 100;
/** lines worth sending: errors, warnings and failures (the daemon logs everything else too) */
const INTERESTING =
  /\b(error|err|warn|warning|fail(?:ed|ure)?|exception|fatal|panic|refused|timeout|timed out|denied|invalid|unhandled|✗|⚠)\b/i;

export interface ReportState {
  appVersion: string;
  mode: string;
  hotSchemaVersion: number | string;
  constitutionSha: string;
  /** brain.status(): rung, breaker, mode per account; the journal head */
  accounts: {
    account: string;
    rung: string;
    breaker: string;
    mode: string;
    locked: boolean;
    autonomyStop: number;
  }[];
  journalHead: { seq: number; sha: string } | null;
  /** savant doctor / Settings → Health checks */
  checks: { name?: string; label?: string; ok?: boolean; level?: string; detail?: string; text?: string }[];
  lastPulseAt: number | null;
  licence: { required: boolean; ok: boolean } | null;
}

export interface ReportOptions {
  metadataOnly?: boolean;
  note?: string;
  replyTo?: string;
}

export type Bundle = Record<string, unknown> & { kind: "savant-bug-report" };

/** The app's version (baked in at build; "dev" from source). */
export const APP_VERSION = process.env.SAVANT_VERSION_BUILTIN || process.env.CORTEX_VERSION || "dev";

/**
 * What a report says about the robot, read straight from the Savant home's databases (read-only), so `savant report`
 * works whether or not the app is running.
 */
export function stateFromHome(
  home: string,
  mode: string,
  licence: { required: boolean; ok: boolean } | null,
): Omit<ReportState, "checks"> {
  const open = (f: string) => {
    const p = join(home, f);
    return existsSync(p) ? new DatabaseSync(p, { readOnly: true }) : null;
  };
  let accounts: ReportState["accounts"] = [];
  let journalHead: ReportState["journalHead"] = null;
  let lastPulseAt: number | null = null;
  const hot = open("hot.sqlite");
  try {
    accounts = (
      hot
        ?.prepare("SELECT account, rung, breaker, mode, locked, autonomy_stop FROM accounts ORDER BY account")
        .all() ?? []
    ).map((r) => {
      const x = r as {
        account: string;
        rung: string;
        breaker: string;
        mode: string;
        locked: number;
        autonomy_stop: number;
      };
      return {
        account: x.account,
        rung: x.rung,
        breaker: x.breaker,
        mode: x.mode,
        locked: x.locked === 1,
        autonomyStop: x.autonomy_stop,
      };
    });
    const kv = hot?.prepare("SELECT value FROM settings WHERE key = 'last_pulse_at'").get() as
      | { value?: string }
      | undefined;
    lastPulseAt = kv?.value ? Number(kv.value) : null;
  } catch {
    /* an older or damaged home: report what we can */
  } finally {
    hot?.close();
  }
  const j = open("journal.sqlite");
  try {
    const h = j?.prepare("SELECT seq, row_sha256 FROM journal ORDER BY seq DESC LIMIT 1").get() as
      | { seq: number; row_sha256: string }
      | undefined;
    if (h) journalHead = { seq: h.seq, sha: h.row_sha256 };
  } catch {
    /* no journal yet */
  } finally {
    j?.close();
  }
  return {
    appVersion: APP_VERSION,
    mode,
    hotSchemaVersion: HOT_SCHEMA_VERSION,
    constitutionSha: CONSTITUTION_SHA256,
    accounts,
    journalHead,
    lastPulseAt,
    licence,
  };
}

/** The last `n` interesting lines across the Savant logs, oldest first, each prefixed with its file name. */
export function recentErrors(logDir: string, n = LOG_LINES): string[] {
  if (!existsSync(logDir)) return [];
  const files = readdirSync(logDir)
    .filter((f) => f.endsWith(".log"))
    .map((f) => ({ f, t: statSync(join(logDir, f)).mtimeMs }))
    .sort((a, b) => a.t - b.t);
  const out: string[] = [];
  for (const { f } of files) {
    // the tail of each file is enough: logs can be large
    const buf = readFileSync(join(logDir, f));
    const tail = buf.subarray(Math.max(0, buf.length - 512 * 1024)).toString("utf8");
    for (const line of tail.split(/\r?\n/))
      if (INTERESTING.test(line)) out.push(`${f}: ${line.slice(0, 500)}`);
  }
  return out.slice(-n);
}

/** Build the bundle the user will see and send. Everything in it has been scrubbed. */
export function buildReport(
  s: ReportState,
  o: ReportOptions & { logDir?: string; savantHome?: string; home?: string; now?: number } = {},
): Bundle {
  const ctx = { home: o.home ?? homedir(), savantHome: o.savantHome };
  const meta = {
    kind: "savant-bug-report" as const,
    format: 1,
    made_at: new Date(o.now ?? Date.now()).toISOString(),
    metadata_only: Boolean(o.metadataOnly),
    app: { version: s.appVersion, mode: s.mode },
    os: { platform: process.platform, arch: process.arch, release: release(), node: process.versions.node },
    state: {
      hot_schema_version: s.hotSchemaVersion,
      constitution_sha256: s.constitutionSha.slice(0, 12),
      journal_head: s.journalHead,
      last_pulse_at: s.lastPulseAt === null ? null : new Date(s.lastPulseAt).toISOString(),
      licence: s.licence,
      accounts: s.accounts.map((a) => ({
        account: a.account,
        rung: a.rung,
        breaker: a.breaker,
        mode: a.mode,
        locked: a.locked,
        autonomy_stop: a.autonomyStop,
      })),
    },
    doctor: s.checks.map((c) => ({
      check: c.label ?? c.name ?? "?",
      ok: c.ok ?? (c.level ? c.level === "ok" : null),
      detail: (c.detail ?? c.text ?? "").slice(0, 300),
    })),
  };
  const full = o.metadataOnly
    ? meta
    : {
        ...meta,
        note: (o.note ?? "").slice(0, 2000),
        reply_to: o.replyTo ?? "",
        logs: o.logDir ? recentErrors(o.logDir) : [],
      };
  // the reply address is the one thing the user typed on purpose to be contacted: kept, but nothing else of that shape
  const keep = new Set(["reply_to", "journal_head", "sha"]);
  const clean = scrub(full, ctx, keep) as Bundle;
  if ("reply_to" in clean && typeof o.replyTo === "string") clean.reply_to = o.replyTo.trim().slice(0, 254);
  // trim the oldest log lines until it fits the hub's limit
  const logs = (clean as { logs?: string[] }).logs;
  while (logs && logs.length && Buffer.byteLength(JSON.stringify(clean)) > MAX_BUNDLE_BYTES) logs.shift();
  return clean;
}

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export interface SendResult {
  ok: boolean;
  ref?: string;
  receivedAt?: string | undefined;
  /** offline fallback: where the bundle was saved, and a ready mailto link */
  savedTo?: string;
  mailto?: string;
  message: string;
}

/** A mailto link with the subject and body filled in (the file has to be attached by hand). */
export function mailtoFor(file: string, version: string): string {
  const subject = `Savant ${version} bug report`;
  const body = [
    "Hi,",
    "",
    "Savant couldn't reach the report server, so it saved my report here:",
    file,
    "",
    "I've attached that file. What happened:",
    "",
  ].join("\n");
  return `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

/** Post the bundle to the hub; on any failure save it locally and hand back the email fallback. */
export async function sendReport(
  bundle: Bundle,
  hubUrl: string,
  savantHome: string,
  f: Fetcher = (u, i) => fetch(u, i),
  now = Date.now(),
): Promise<SendResult> {
  const body = JSON.stringify(bundle);
  try {
    const r = await f(`${hubUrl.replace(/\/+$/, "")}/v1/support/report`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    const j = (await r.json().catch(() => ({}))) as { ref?: string; received_at?: string; message?: string };
    if (r.ok && j.ref)
      return {
        ok: true,
        ref: j.ref,
        receivedAt: j.received_at,
        message: `Sent. Your reference is ${j.ref}. Quote it if you write to us.`,
      };
    if (r.status === 429 || r.status === 413 || r.status === 400) {
      // the server said no on purpose: still give the user a way to send it
      return {
        ...saveLocal(bundle, savantHome, now),
        message: j.message ?? `The report server said no (${r.status}).`,
      };
    }
    throw new Error(`HTTP ${r.status}`);
  } catch {
    return saveLocal(bundle, savantHome, now);
  }
}

function saveLocal(bundle: Bundle, savantHome: string, now: number): SendResult {
  const dir = join(savantHome, "reports");
  mkdirSync(dir, { recursive: true });
  const file = join(
    dir,
    `savant-report-${new Date(now).toISOString().slice(0, 19).replace(/[:T]/g, "-")}.json`,
  );
  writeFileSync(file, `${JSON.stringify(bundle, null, 2)}\n`, { mode: 0o600 });
  const version = String((bundle.app as { version?: string } | undefined)?.version ?? "");
  return {
    ok: false,
    savedTo: file,
    mailto: mailtoFor(file, version),
    message: `Our report server couldn't be reached, so the report was saved to ${scrubText(file, { home: homedir() })}. Email it to ${SUPPORT_EMAIL} and we'll take it from there.`,
  };
}
