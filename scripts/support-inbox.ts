/**
 * The operator's support inbox (ADR-122): bug reports from the app and messages from getsavant.pro/contact, newest
 * first, straight from the hub's D1 database through wrangler (your own Cloudflare login; there is no admin endpoint).
 *
 *   pnpm support:inbox                  open items, newest first (withdrawals, security and paying customers marked)
 *   pnpm support:inbox --all            include closed ones
 *   pnpm support:inbox --show <ref>     one item in full (a bug report's note, versions, state and log lines)
 *   pnpm support:inbox --dump <ref>     write a bug report's bundle to support-dumps/<ref>.json for replay
 *   pnpm support:inbox --close <ref>    mark it answered
 *   pnpm support:inbox --local          read the local dev database (wrangler dev) instead of production
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const DB = "savant-hub";
export const REF = /^SAV-TKT-[0-9A-HJKMNP-TV-Z]{4,6}$/;

export type Exec = (sql: string) => Record<string, unknown>[];

/** Runs one statement through wrangler and returns its rows. */
export function wranglerExec(local: boolean): Exec {
  return (sql) => {
    const out = execFileSync(
      "pnpm",
      [
        "exec",
        "wrangler",
        "d1",
        "execute",
        DB,
        "-c",
        "hub/wrangler.jsonc",
        local ? "--local" : "--remote",
        "--json",
        "--command",
        sql,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
    );
    const j = JSON.parse(out) as { results?: Record<string, unknown>[] }[];
    return j.flatMap((x) => x.results ?? []);
  };
}

const LABEL: Record<string, string> = {
  bug: "Bug report",
  billing: "Billing & licence",
  withdrawal: "EU WITHDRAWAL",
  security: "SECURITY",
  general: "Question",
};

export interface Item {
  ref: string;
  kind: "report" | "contact";
  at: number;
  status: string;
  topic: string;
  priority: number;
  email: string | null;
  first: string;
}

/** Both queues merged, newest first (priority items stay in time order but are marked). */
export function listItems(exec: Exec, all = false): Item[] {
  const where = all ? "" : "WHERE status = 'open'";
  const reports = exec(
    `SELECT ref, created_at, status, topic, priority, email, note, app_version FROM support_reports ${where} ORDER BY created_at DESC LIMIT 200`,
  ).map(
    (r): Item => ({
      ref: String(r.ref),
      kind: "report",
      at: Number(r.created_at),
      status: String(r.status),
      topic: "bug",
      priority: Number(r.priority ?? 0),
      email: (r.email as string | null) ?? null,
      first: `${r.app_version ? `v${r.app_version} · ` : ""}${String(r.note ?? "").split("\n")[0] || "(no note)"}`,
    }),
  );
  const contacts = exec(
    `SELECT ref, created_at, status, topic, priority, email, message FROM support_contacts ${where} ORDER BY created_at DESC LIMIT 200`,
  ).map(
    (r): Item => ({
      ref: String(r.ref),
      kind: "contact",
      at: Number(r.created_at),
      status: String(r.status),
      topic: String(r.topic),
      priority: Number(r.priority ?? 0),
      email: (r.email as string | null) ?? null,
      first: String(r.message ?? "").split("\n")[0] ?? "",
    }),
  );
  return [...reports, ...contacts].sort((a, b) => b.at - a.at);
}

export function formatItem(x: Item): string {
  const when = new Date(x.at).toISOString().replace("T", " ").slice(0, 16);
  const flag = x.topic === "withdrawal" || x.topic === "security" ? "!!" : x.priority ? "★ " : "  ";
  const what = x.kind === "report" ? "Bug report (app)" : (LABEL[x.topic] ?? x.topic);
  return `${flag} ${x.ref}  ${when} UTC  ${what.padEnd(18)} ${(x.email ?? "-").padEnd(28)} ${x.first.slice(0, 70)}${x.status === "closed" ? "  [closed]" : ""}`;
}

/** A single quote-safe SQL literal for a reference (references are validated first; this is belt and braces). */
const lit = (ref: string) => `'${ref.replace(/'/g, "''")}'`;

export function findOne(exec: Exec, ref: string): { table: string; row: Record<string, unknown> } | null {
  if (!REF.test(ref)) throw new Error(`not a reference: ${ref}`);
  for (const table of ["support_reports", "support_contacts"]) {
    const row = exec(`SELECT * FROM ${table} WHERE ref = ${lit(ref)}`)[0];
    if (row) return { table, row };
  }
  return null;
}

export function closeItem(exec: Exec, ref: string): boolean {
  const hit = findOne(exec, ref);
  if (!hit) return false;
  exec(`UPDATE ${hit.table} SET status = 'closed' WHERE ref = ${lit(ref)}`);
  return true;
}

export function dumpItem(exec: Exec, ref: string, dir = "support-dumps"): string | null {
  const hit = findOne(exec, ref);
  if (!hit) return null;
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${ref}.json`);
  const body =
    hit.table === "support_reports" ? JSON.parse(String(hit.row.bundle)) : { ...hit.row, ip: undefined };
  writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
  return file;
}

function main(argv: string[]): void {
  const exec = wranglerExec(argv.includes("--local"));
  const val = (k: string) => {
    const i = argv.indexOf(`--${k}`);
    return i >= 0 ? (argv[i + 1] ?? "") : null;
  };
  const show = val("show");
  const dump = val("dump");
  const close = val("close");
  if (show) {
    const hit = findOne(exec, show);
    if (!hit) throw new Error(`${show} not found`);
    const row: Record<string, unknown> = { ...hit.row, ip: undefined };
    if (hit.table === "support_reports") row.bundle = JSON.parse(String(row.bundle));
    console.log(JSON.stringify(row, null, 2));
    return;
  }
  if (dump) {
    const file = dumpItem(exec, dump);
    console.log(file ? `Wrote ${file}` : `${dump} not found`);
    return;
  }
  if (close) {
    console.log(closeItem(exec, close) ? `${close} closed.` : `${close} not found`);
    return;
  }
  const items = listItems(exec, argv.includes("--all"));
  if (!items.length) {
    console.log(argv.includes("--all") ? "No support items yet." : "Inbox empty: nothing open.");
    return;
  }
  console.log(
    `${items.length} ${argv.includes("--all") ? "items" : "open"} (!! = withdrawal or security, ★ = paying customer)\n`,
  );
  for (const x of items) console.log(formatItem(x));
  console.log("\nReply by email. --show <ref> for the whole item, --close <ref> when answered.");
}

if (import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2));
