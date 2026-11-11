/**
 * Fetch the official standalone uv binary for the desktop app's sidecar, so the research desk (Python jobs: research,
 * forecasts, the weekly review) runs without the user installing anything. uv then fetches its own managed Python into
 * the Savant home on the first research run (local/jobs.ts sets UV_PYTHON_INSTALL_DIR there).
 * Usage: tsx scripts/fetch-uv.ts [target-triple] (default: this machine).
 * Like the Node runtime (scripts/fetch-node-runtime.ts), the version and every archive's sha256 are pinned here, so the
 * download channel is not the trust root for what lands in the signed installers. To move to a newer uv, update
 * UV_VERSION and the hashes from the release's .sha256 files in a reviewed commit (prefer a release at least two weeks
 * old). uv is dual-licensed MIT / Apache-2.0 (NOTICE.md).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const UV_VERSION = "0.13.5"; // released 2026-10-22
const TRIPLES: Record<string, { ext: "tar.gz" | "zip"; sha256: string }> = {
  "aarch64-apple-darwin": {
    ext: "tar.gz",
    sha256: "743f85035a1996ecb350659e01cd9faea9709829be09b1b4b03c73eaf3c9cd73",
  },
  "x86_64-apple-darwin": {
    ext: "tar.gz",
    sha256: "b0f52b0e3945b4107d89024ea38e625683011fbfc05a0d98f9fa2d6dcee28c66",
  },
  "x86_64-unknown-linux-gnu": {
    ext: "tar.gz",
    sha256: "f68d291c75783122dad58ab77def0e13f3233f358731db5d6d7e8715603b928f",
  },
  "aarch64-unknown-linux-gnu": {
    ext: "tar.gz",
    sha256: "4bb69cf95ed13f23713bb7bc09f241896ea0c75b7c557e615a20604b82f9c403",
  },
  "x86_64-pc-windows-msvc": {
    ext: "zip",
    sha256: "a38b8d1902b7cfbc76b423ba1bb456f623f42064cdc72628b6075b89afd1019a",
  },
};

const host = execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/host: (\S+)/)?.[1] ?? "";
const triple = process.argv[2] ?? host;
const t = TRIPLES[triple];
if (!t) throw new Error(`unsupported target ${triple}`);
const file = `uv-${triple}.${t.ext}`;
const url = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${file}`;
const buf = Buffer.from(await (await fetch(url)).arrayBuffer());
const got = createHash("sha256").update(buf).digest("hex");
if (got !== t.sha256) throw new Error(`checksum mismatch for ${file}`);
const dir = mkdtempSync(join(tmpdir(), "uv-"));
const archive = join(dir, file);
writeFileSync(archive, buf);
execFileSync("tar", ["-xf", archive, "-C", dir]); // bsdtar reads .zip too (macOS, Windows 10+)
const exe = t.ext === "zip" ? "uv.exe" : "uv";
const src = [join(dir, `uv-${triple}`, exe), join(dir, exe)].find((p) => existsSync(p));
if (!src) throw new Error(`no ${exe} inside ${file}`);
const outDir = "desktop/src-tauri/binaries";
mkdirSync(outDir, { recursive: true });
const dest = join(outDir, `uv-${triple}${t.ext === "zip" ? ".exe" : ""}`);
copyFileSync(src, dest);
chmodSync(dest, 0o755);
console.log(`uv ${UV_VERSION} ${triple} (sha256 ${got.slice(0, 12)}…) → ${dest}`);
