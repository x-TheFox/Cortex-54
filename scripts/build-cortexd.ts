/**
 * Bundle cortexd (the local brain + `cortex` CLI) into one file plus its resources, for the desktop app and for
 * headless installs (ADR-066):
 *
 *   dist/cortexd/cortexd.mjs     everything in local/ and src/ (zod, the Anthropic SDK…) in one ES module
 *   dist/cortexd/public/         the built web terminal
 *   dist/cortexd/migrations/     journal schema
 *   dist/cortexd/research/       the Python research package (run with uv)
 *   dist/cortexd/workers, wrangler.jsonc, config/   only what `savant deploy` needs
 *
 * Run with: node dist/cortexd/cortexd.mjs <command>   (CORTEX_ROOT defaults to the bundle's own folder)
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { compileResearch, obfuscateBundle } from "./protect.ts";

const out = "dist/cortexd";
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
await build({
  entryPoints: ["local/cli.ts"],
  outfile: join(out, "cortexd.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  minify: true,
  sourcemap: false,
  legalComments: "none",
  banner: {
    js: [
      "import { createRequire as __cr } from 'node:module';const require = __cr(import.meta.url);",
      "import { dirname as __dn } from 'node:path';import { fileURLToPath as __fu } from 'node:url';",
      "process.env.CORTEX_ROOT ??= __dn(__fu(import.meta.url));",
    ].join(""),
  },
  external: ["node:*"],
  logLevel: "warning",
  // ADR-077: the publisher's licence key is baked in at build time (empty = a build that doesn't check licences)
  define: {
    "process.env.CORTEX_LICENSE_PUBKEY_BUILTIN": JSON.stringify(process.env.CORTEX_LICENSE_PUBKEY ?? ""),
    // ADR-122: the release version, for bug reports and the first-update message
    "process.env.SAVANT_VERSION_BUILTIN": JSON.stringify(process.env.CORTEX_VERSION ?? "dev"),
    // ADR-086: where the app activates Whop licence keys, and the store it links to
    "process.env.SAVANT_LICENSE_URL_BUILTIN": JSON.stringify(process.env.SAVANT_LICENSE_URL ?? ""),
    "process.env.SAVANT_STORE_URL_BUILTIN": JSON.stringify(process.env.SAVANT_STORE_URL ?? ""),
  },
});
const copy = (from: string, to = from, filter?: (p: string) => boolean) => {
  if (existsSync(from)) cpSync(from, join(out, to), { recursive: true, ...(filter ? { filter } : {}) });
};
copy("public");
copy("migrations");
copy("config");
// Closed-source product build (ADR-066): no TypeScript source ships. `savant deploy` (own-Cloudflare mode) needs the
// worker source, so it only works from a build made with --with-cloud-deploy (internal/advanced use).
if (process.argv.includes("--with-cloud-deploy")) {
  copy("wrangler.jsonc");
  copy("src", "src");
  copy("workers/sentinel", "workers/sentinel");
}
copy("research", "research", (p) => !/(\.venv|\.vendor|__pycache__|\.pytest_cache|tests)(\/|$)/.test(p));
// ADR-087: the legal texts, the licence and every third-party notice ship inside each installer
// run through this Node with the tsx loader: a bare `tsx` is a .cmd shim on Windows that execFileSync can't start
const tsx = (args: string[]) =>
  execFileSync(process.execPath, ["--import", "tsx", ...args], { stdio: "inherit" });
tsx(["scripts/build-legal.ts", join(out, "legal")]);
tsx(["scripts/third-party.ts", join(out, "legal", "THIRD_PARTY_NOTICES.md")]);
// ADR-089: shipped builds are obfuscated and carry research bytecode only (--no-protect for quick local builds)
if (!process.argv.includes("--no-protect")) {
  const t = Date.now();
  obfuscateBundle(join(out, "cortexd.mjs"));
  const pyc = compileResearch(join(out, "research"));
  console.log(
    `protected in ${((Date.now() - t) / 1000).toFixed(1)} s (research ${pyc ? "bytecode" : "source"})`,
  );
}
writeFileSync(join(out, "VERSION"), `${process.env.CORTEX_VERSION ?? "dev"} ${new Date().toISOString()}\n`);
console.log(`cortexd bundle → ${out}`);
