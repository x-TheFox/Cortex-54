import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkflowDispatcher } from "../src/cortex/dispatch.ts";
import { DispatchBusy } from "../src/cortex/dispatch.ts";
import type { LocalConfig } from "./config.ts";

/**
 * Local job runner (ADR-064). The brain "dispatches" its batch workflows exactly as in the cloud (research, Kronos,
 * dossiers, Governor), but here each one is a local Python subprocess (`uv run …`) that posts its signed batch back
 * to this machine's /ingest/batch. No GitHub account, no Actions minutes, no cloud. Jobs that need a pinned upstream
 * checkout get it cloned once into the Savant home.
 */

const UPSTREAM = {
  repo: "tradermonty/claude-trading-skills",
  sha: "cb0f3aadffed6d1089db4b224162c964368baa46",
};
const KRONOS = { repo: "shiyu-coder/Kronos", sha: "67b630e67f6a18c9e9be918d9b4337c960db1e9a" };

export interface JobSpec {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  vendor?: "upstream" | "kronos";
  key: string;
}

/** Map a dispatch (workflow + inputs) to a local command. Pure; null for unknown jobs. */
export function jobFor(
  workflow: string,
  inputs: Record<string, string>,
  ctx: { researchDir: string; home: string; url: string; cfg: LocalConfig },
): JobSpec | null {
  const k = ctx.cfg.keys;
  const env: Record<string, string> = {
    CORTEX_URL: ctx.url,
    INGEST_HMAC_SECRET: ctx.cfg.secrets.ingest_hmac,
    ...(k.ALPACA_PAPER_KEY_ID
      ? { ALPACA_KEY_ID: k.ALPACA_PAPER_KEY_ID, ALPACA_SECRET: k.ALPACA_PAPER_SECRET ?? "" }
      : {}),
    ...Object.fromEntries(
      (
        [
          "GEMINI_API_KEY",
          "GROQ_API_KEY",
          "NVIDIA_API_KEY",
          "OPENROUTER_API_KEY",
          "SEC_USER_AGENT",
          "FMP_API_KEY",
          "FRED_API_KEY",
        ] as const
      )
        .filter((n) => k[n])
        .map((n) => [n, k[n] as string]),
    ),
    // ADR-072: the research desk uses the user's model pool too (not only the built-in free keys)
    ...(ctx.cfg.llm.endpoints.length ? { LLM_POOL: JSON.stringify(ctx.cfg.llm) } : {}),
    RUN_URL: "",
    // the Python env lives in the Savant home, never inside the (read-only, signed) app bundle
    UV_PROJECT_ENVIRONMENT: join(ctx.home, "venv"),
    // uv's own Python lives in the Savant home too, so Settings → Reset removes everything research installed
    UV_PYTHON_INSTALL_DIR: join(ctx.home, "python"),
  };
  const uv = (extra: string[], groups: string[] = []) => [
    "run",
    "--directory",
    ctx.researchDir,
    ...groups.flatMap((g) => ["--group", g]),
    "python",
    "-m",
    ...extra,
  ];
  if (workflow === "governor.yml")
    return {
      cmd: uvCommand(),
      args: uv(["cortex_research.governor.run", ...(inputs.weekly === "true" ? ["--weekly"] : [])]),
      // ADR-091: proposals land in the Savant home for approval in the app (there is no repository to open a PR on)
      env: { ...env, GOVERNOR_STATE_DIR: ctx.home },
      key: `governor${inputs.weekly === "true" ? "-weekly" : ""}`,
    };
  if (workflow !== "research.yml") return null;
  const job = inputs.job ?? "";
  if (!["crypto", "equity", "world", "options", "screeners", "kronos", "backtest", "dossier"].includes(job))
    return null;
  const vendorDir = join(ctx.home, "vendor");
  if (job === "dossier")
    return {
      cmd: uvCommand(),
      args: uv(["cortex_research.run", "dossier"]),
      env: {
        ...env,
        DOSSIER_SYMBOL: inputs.symbol ?? "",
        DOSSIER_CONTEXT: inputs.context ?? "",
        DOSSIER_ARENA: inputs.arena ?? "",
        DOSSIER_MODE: inputs.mode ?? "case",
        DOSSIER_DEPTH: inputs.depth ?? "standard",
        DOSSIER_CATALYST: inputs.catalyst ?? "",
        DOSSIER_KILL: inputs.kill ?? "",
      },
      key: `dossier-${inputs.symbol ?? "?"}`,
    };
  // audit 2026-11-05 (soak): the forecast job downloads PyTorch (~0.7 GB) on first run; a demo user (simulated broker,
  // trying the app) shouldn't pay that. Kronos is court context only (ADR-041), so the demo loses nothing it trades on.
  if (job === "kronos" && ctx.cfg.mode === "demo") return null;
  if (job === "kronos")
    return {
      cmd: uvCommand(),
      args: uv(["cortex_research.run", "kronos"], ["kronos", "chronos"]),
      env: { ...env, KRONOS_DIR: join(vendorDir, "kronos"), KRONOS_SHA: KRONOS.sha },
      vendor: "kronos",
      key: "kronos",
    };
  if (job === "options")
    return { cmd: uvCommand(), args: uv(["cortex_research.options.lab"]), env, key: "options" };
  const needsUpstream = job === "crypto" || job === "equity" || job === "screeners";
  return {
    cmd: uvCommand(),
    args: uv(["cortex_research.run", job]),
    env: {
      ...env,
      ...(needsUpstream ? { UPSTREAM_DIR: join(vendorDir, "upstream"), UPSTREAM_SHA: UPSTREAM.sha } : {}),
    },
    ...(needsUpstream ? { vendor: "upstream" as const } : {}),
    key: job,
  };
}

/** RULE-439: research jobs never need GitHub credentials, so they don't inherit them from the app's environment. */
const NOT_FOR_JOBS =
  /^(GITHUB_TOKEN|GH_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_PAT|CLOUDFLARE_API_TOKEN|WHOP_API_KEY)$/;
export function childEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !NOT_FOR_JOBS.test(k)) out[k] = v;
  return out;
}

export class LocalJobs implements WorkflowDispatcher {
  private readonly running = new Map<string, ChildProcess>();
  readonly log: { at: number; key: string; event: string }[] = [];

  constructor(
    private readonly ctx: { researchDir: string; home: string; url: string; cfg: LocalConfig },
    private readonly spawner: typeof spawn = spawn,
  ) {}

  /** Same contract as the GitHub dispatcher: returns once started; throws when it can't start. */
  async dispatch(workflow: string, inputs: Record<string, string>): Promise<void> {
    if (!this.ctx.cfg.research.enabled) throw new Error("local research is disabled in config");
    const spec = jobFor(workflow, inputs, this.ctx);
    if (!spec) throw new Error(`no local runner for ${workflow} ${inputs.job ?? ""}`);
    if (this.running.has(spec.key)) return; // already running: same as GitHub's per-job concurrency group
    if (this.running.size >= this.ctx.cfg.research.max_parallel)
      throw new DispatchBusy("local job slots full");
    if (spec.vendor) this.ensureVendor(spec.vendor);
    const logs = join(this.ctx.home, "logs");
    mkdirSync(logs, { recursive: true });
    const out = createWriteStream(join(logs, `${spec.key.replace(/[^a-z0-9-]/gi, "_")}.log`), { flags: "a" });
    out.write(`\n=== ${new Date().toISOString()} ${spec.cmd} ${spec.args.join(" ")}\n`);
    const child = this.spawner(spec.cmd, spec.args, {
      env: { ...childEnv(process.env), ...spec.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.pipe(out);
    child.stderr?.pipe(out);
    this.running.set(spec.key, child);
    this.note(spec.key, "started");
    child.on("error", (e) => {
      this.running.delete(spec.key);
      this.note(spec.key, `error ${String(e).slice(0, 120)}`);
    });
    child.on("exit", (code) => {
      this.running.delete(spec.key);
      this.note(spec.key, `exit ${code}`);
    });
  }

  active(): string[] {
    return [...this.running.keys()];
  }

  private note(key: string, event: string): void {
    this.log.push({ at: Date.now(), key, event });
    if (this.log.length > 200) this.log.shift();
  }

  /**
   * The two open-source packages the research desk runs, pinned by commit. Fetched as a plain archive from the public
   * code host with the curl and tar that ship with macOS, Windows 10+ and Linux: no git, no account (audit F-A6-13).
   */
  private ensureVendor(which: "upstream" | "kronos"): void {
    const v = which === "upstream" ? UPSTREAM : KRONOS;
    const root = join(this.ctx.home, "vendor");
    const dir = join(root, which);
    const stamp = join(dir, ".savant-sha");
    if (existsSync(stamp) && readFileSync(stamp, "utf8").trim() === v.sha) return;
    mkdirSync(dir, { recursive: true });
    const archive = join(root, `${which}.tar.gz`);
    const get = spawnSync(
      "curl",
      [
        "-fsSL",
        "--retry",
        "2",
        "--connect-timeout",
        "20",
        "--max-time",
        "120",
        "-o",
        archive,
        `https://codeload.github.com/${v.repo}/tar.gz/${v.sha}`,
      ],
      // audit AGT-04: a stalled download must never freeze the app (spawnSync blocks the whole process)
      { stdio: "ignore", timeout: 130_000 },
    );
    if (get.status !== 0) throw new Error(`could not download ${v.repo} (check the internet connection)`);
    const untar = spawnSync("tar", ["-xzf", archive, "-C", dir, "--strip-components=1"], {
      stdio: "ignore",
      timeout: 60_000,
    });
    rmSync(archive, { force: true });
    if (untar.status !== 0) throw new Error(`could not unpack ${v.repo}`);
    writeFileSync(stamp, `${v.sha}\n`);
  }
}

/**
 * The uv to run: the copy bundled with the desktop app (the shell passes SAVANT_UV, scripts/fetch-uv.ts), else one on
 * PATH (source checkouts, the headless image).
 */
export function uvCommand(env: NodeJS.ProcessEnv = process.env): string {
  const b = env.SAVANT_UV;
  return b && existsSync(b) ? b : "uv";
}
