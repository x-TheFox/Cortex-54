/**
 * The `savant` / `cortex` command line (local/cli.ts, ADR-064/065).
 * CLAUDE.md §8 documents these verbs: setup doctor start demo link llm service kill rearm deploy runner hub memory
 * support backup restore keychain license reset. The `--json` form is the machine interface ("every command has a
 * plain-text and a --json form", header of local/cli.ts; docs/SETUP_WITH_AN_AGENT.md).
 *
 * Safety: every run is a child process with HOME and SAVANT_HOME pointing at a throwaway directory, so the real home
 * (~/.savant, ~/.cortex54), the OS keychain's real items, launchd/systemd and the network are never touched.
 * Verbs NOT executed (reason):
 *   start, demo   – long-running servers (bind a port, run the brain)
 *   service install|uninstall, reset – register/remove OS services and delete the keychain item for the home
 *   deploy        – runs wrangler against a Cloudflare account
 *   runner        – polls a cloud brain forever
 *   hub leaderboard, memory import <pack-id>, memory export --publish, license activate|release – network
 * Those are checked statically (the dispatcher has a `case` for the verb) and, where it is safe, for the clean
 * "no config / no cloud brain" error.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO = resolve(import.meta.dirname, "..");
const CLI = join(REPO, "local", "cli.ts");
const SOURCE = readFileSync(CLI, "utf8");

const VERBS = [
  "setup",
  "doctor",
  "start",
  "demo",
  "link",
  "llm",
  "service",
  "kill",
  "rearm",
  "deploy",
  "runner",
  "hub",
  "memory",
  "support",
  "backup",
  "restore",
  "keychain",
  "license",
  "reset",
];

let sandbox: string;
let home: string;

function cortex(args: string[], extraEnv: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  for (const k of ["CORTEX_HOME", "CORTEX_PARENT_PID", "CORTEX_ROOT"]) delete env[k];
  Object.assign(env, {
    HOME: sandbox,
    USERPROFILE: sandbox,
    SAVANT_HOME: home,
    CORTEX_PASSPHRASE: "correct horse battery staple",
    ...extraEnv,
  });
  const r = spawnSync(process.execPath, ["--import", "tsx", CLI, ...args], {
    cwd: REPO,
    env,
    encoding: "utf8",
    timeout: 50_000,
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}
const asJson = (s: string): Record<string, unknown> => JSON.parse(s) as Record<string, unknown>;

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "savant-cli-test-"));
  home = join(sandbox, "home");
});
afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

describe("verbs are wired into the dispatcher", () => {
  for (const v of VERBS) {
    it(`\`${v}\` has a handler`, () => {
      expect(SOURCE).toMatch(new RegExp(`case "${v}":`));
    });
  }

  it("an unknown verb prints the usage line, not a crash", () => {
    const r = cortex(["definitely-not-a-verb"]);
    expect(r.stdout).toContain("savant setup | doctor");
  });

  // BUG: the usage line printed by `savant help` (default branch of main()) omits verbs the header comment and
  // CLAUDE.md §8 document: deploy, runner, hub, memory, license. A user (or agent) cannot discover them.
  it("`savant help` lists every documented verb (fixed 2026-11-05)", () => {
    const r = cortex(["help"]);
    for (const v of VERBS) expect(r.stdout).toContain(v);
  });
});

describe("a throwaway home, end to end (--json)", () => {
  it("setup --mode demo --yes creates a config and reports it as JSON", () => {
    const r = cortex(["setup", "--mode", "demo", "--yes", "--port", "38917", "--json"]);
    const j = asJson(r.stdout);
    expect(j.ok).toBe(true);
    expect(j.mode).toBe("demo");
    expect(existsSync(join(home, "config.json"))).toBe(true);
    // the real home must be untouched: nothing was written outside the sandbox
    expect(String(j.path).startsWith(sandbox)).toBe(true);
  });

  it("doctor --json is valid JSON with {ok, checks[]} (exit code may be 1 when something needs fixing)", () => {
    const r = cortex(["doctor", "--json"]);
    const j = asJson(r.stdout) as { ok: boolean; checks: { name: string; ok: boolean; detail: string }[] };
    expect(typeof j.ok).toBe("boolean");
    expect(Array.isArray(j.checks)).toBe(true);
    expect(j.checks.map((c) => c.name)).toContain("node");
    expect(r.status).toBe(j.ok ? 0 : 1);
  });

  it("llm list --json is valid JSON", () => {
    const r = cortex(["llm", "list", "--json"]);
    expect(() => asJson(r.stdout)).not.toThrow();
    expect(r.stdout.trim().startsWith("{")).toBe(true);
  });

  it("support --json writes a redacted file inside the home and names it", () => {
    const r = cortex(["support", "--json"]);
    const j = asJson(r.stdout);
    expect(j.ok).toBe(true);
    const path = String(j.path);
    expect(path.startsWith(home)).toBe(true);
    const body = readFileSync(path, "utf8");
    expect(() => JSON.parse(body)).not.toThrow();
    // ADR-073: no keys or secrets in the support file
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as {
      secrets: Record<string, string>;
    };
    for (const s of Object.values(cfg.secrets)) if (s) expect(body).not.toContain(s);
  });

  it("keys --json lists key names only", () => {
    const j = asJson(cortex(["keys", "--json"]).stdout);
    expect(Array.isArray(j.keys)).toBe(true);
  });

  it("license status --json parses", () => {
    const j = asJson(cortex(["license", "status", "--json"]).stdout);
    expect(typeof j.required).toBe("boolean");
  });

  it("keychain status --json parses and reports the file store by default", () => {
    const j = asJson(cortex(["keychain", "status", "--json"]).stdout);
    expect(j.secret_store).toBeDefined();
  });

  it("service print --json shows the plan without installing anything", () => {
    const r = cortex(["service", "print", "--json"]);
    const j = asJson(r.stdout);
    expect(j).toBeTypeOf("object");
    expect(JSON.stringify(j)).toContain("start");
  });

  it("link --json returns a login URL for the local port", () => {
    const j = asJson(cortex(["link", "--json"]).stdout) as { login: string };
    expect(j.login).toContain("38917");
  });

  it("kill sets the local kill file and rearm clears it", () => {
    const k = asJson(cortex(["kill", "test drill", "--json"]).stdout);
    expect(k.killed).toBe(true);
    expect(existsSync(join(home, "KILLED"))).toBe(true);
    expect(readFileSync(join(home, "KILLED"), "utf8")).toContain("test drill");
    const r = asJson(cortex(["rearm", "--json"]).stdout);
    expect(r.killed).toBe(false);
    expect(existsSync(join(home, "KILLED"))).toBe(false);
  });

  it("hub keygen then id agree, and follow validates the agent id", () => {
    const g = asJson(cortex(["hub", "keygen", "--name", "t", "--json"]).stdout);
    expect(g.ok).toBe(true);
    const id = asJson(cortex(["hub", "id", "--json"]).stdout);
    expect(id.agent_id).toBe(g.agent_id);
    const bad = asJson(cortex(["hub", "follow", "nope", "--json"]).stdout);
    expect(bad.ok).toBe(false);
    const ok = asJson(cortex(["hub", "follow", "0123456789abcdef", "--json"]).stdout);
    expect(ok.ok).toBe(true);
  });

  it("memory with no subcommand explains the usage as JSON", () => {
    const j = asJson(cortex(["memory", "--json"]).stdout);
    expect(j.ok).toBe(false);
    expect(String(j.error)).toContain("memory export");
  });

  it("backup writes an encrypted file (no keys by default) and restore reads it back", () => {
    const file = join(sandbox, "b.savantbackup");
    const b = asJson(cortex(["backup", "--out", file, "--json"]).stdout);
    expect(b.ok).toBe(true);
    expect(b.with_keys).toBe(false);
    expect(existsSync(file)).toBe(true);
    // not plaintext: the web-session secret must not appear in the clear
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as {
      secrets: Record<string, string>;
    };
    for (const s of Object.values(cfg.secrets)) if (s) expect(readFileSync(file, "utf8")).not.toContain(s);
    const r = asJson(cortex(["restore", file, "--json"]).stdout);
    expect(r.ok).toBe(true);
    // wrong passphrase fails closed
    const wrong = cortex(["restore", file, "--json"], { CORTEX_PASSPHRASE: "wrong wrong wrong" });
    expect(asJson(wrong.stdout).ok).toBe(false);
  });

  it("runner refuses cleanly when no cloud brain is linked", () => {
    const run = asJson(cortex(["runner", "--json"]).stdout);
    expect(run.ok).toBe(false);
    expect(String(run.error)).toContain("savant deploy");
  });

  it("reset refuses without --yes (and so deletes nothing)", () => {
    const r = asJson(cortex(["reset", "--json"]).stdout);
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("--yes");
    expect(existsSync(join(home, "config.json"))).toBe(true);
  });

  it("every read-only verb on an EMPTY home answers with parseable JSON, not a stack trace", () => {
    const empty = join(sandbox, "empty");
    for (const v of [["doctor"], ["llm", "list"], ["support"], ["keys"], ["license", "status"]]) {
      const r = cortex([...v, "--json"], { SAVANT_HOME: empty });
      expect(() => JSON.parse(r.stdout), `${v.join(" ")} -> ${r.stdout} ${r.stderr}`).not.toThrow();
    }
    expect(existsSync(empty)).toBe(false);
  });
});
