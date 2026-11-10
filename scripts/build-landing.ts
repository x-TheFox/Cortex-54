/**
 * Builds the landing page (ADR-084) into landing-dist/: the page itself, then the demo cockpit (ADR-077) into
 * landing-dist/demo/ so the page's demo button opens it from the same origin. The cockpit's Worker-only files
 * (_headers, the service worker) are dropped, as the Pages deploy always did.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDocs } from "./build-docs.ts";
import { buildLegal, page } from "./build-legal.ts";
import { docsVars } from "./docs-vars.ts";

/**
 * ADR-121 / LEGAL_STRATEGY §5.1 (operator approved, 2026-11-09): the results exhibit, the method page and results.json
 * ship by default. SAVANT_RESULTS=off takes every performance number off the site in one build (docs/RESULTS_POLICY.md).
 */
const RESULTS_ON = process.env.SAVANT_RESULTS !== "off";

const run = (args: string[]) => execFileSync("pnpm", ["exec", ...args], { stdio: "inherit" });

run(["vite", "build", "--config", "landing/vite.config.ts"]);
run(["vite", "build", "--config", "web/vite.demo.config.ts", "--outDir", "../landing-dist/demo"]);
for (const f of ["landing-dist/demo/_headers", "landing-dist/demo/sw.js"]) if (existsSync(f)) rmSync(f);
buildLegal(["landing-dist/legal"]); // ADR-087: terms, EULA, privacy, refunds, risk
buildDocs("landing/docs", "landing-dist/docs", RESULTS_ON ? [] : ["results"], docsVars()); // ADR-093: install guide and help
if (!RESULTS_ON) rmSync("landing-dist/results.json", { force: true });
// and the third-party notices, the same file every installer ships
const tp = join(mkdtempSync(join(tmpdir(), "savant-tp-")), "THIRD_PARTY_NOTICES.md");
execFileSync("pnpm", ["exec", "tsx", "scripts/third-party.ts", tp], { stdio: "inherit" });
writeFileSync("landing-dist/legal/third-party.html", page(readFileSync(tp, "utf8")).html);
// ADR-121: Cloudflare Workers static assets serve landing-dist (workers/site keeps the old vercel.json redirects,
// rewrites and headers). vercel.json still travels along so the old Vercel project can be redeployed as a rollback,
// but the Worker never serves it.
copyFileSync("landing/vercel.json", "landing-dist/vercel.json");
writeFileSync("landing-dist/.assetsignore", "vercel.json\n.assetsignore\n");
console.log(
  RESULTS_ON ? "results exhibit on" : "results exhibit OFF (SAVANT_RESULTS=off): no performance numbers",
);
if (!existsSync("landing-dist/index.html") || !existsSync("landing-dist/demo/index.html")) {
  throw new Error("landing build incomplete");
}
console.log("landing → landing-dist/ (demo cockpit at landing-dist/demo/)");
