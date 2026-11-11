import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { DISPATCH_JOBS } from "../../src/cortex/dispatch.ts";
import { shippedDoctrine } from "../helpers.ts";

const read = (p: string) => readFileSync(p, "utf8");
const workflow = (f: string) =>
  parse(read(`.github/workflows/${f}`)) as {
    on: { schedule: { cron: string }[] };
    jobs: Record<
      string,
      { needs?: string | string[]; if?: string; steps: { name?: string; run?: string; if?: string }[] }
    >;
  };
const step = (f: string, name: RegExp) =>
  Object.values(workflow(f).jobs)
    .flatMap((j) => j.steps ?? [])
    .find((s) => name.test(s.name ?? ""));

describe("research and governor workflows (RULE-231, RULE-239, RULE-293, RULE-310)", () => {
  it("RULE-231: the options job runs at 14:50 and 19:40 UTC on weekdays only", () => {
    // ADR-124: no GitHub schedule; the timing lives in the dispatch table, and the workflow still maps it to the job
    const pick = step("research.yml", /pick|job/i)?.run ?? read(".github/workflows/research.yml");
    expect(pick).toMatch(
      /"50 14 \* \* 1-5" \] \|\| \[ "\$\{\{ github\.event\.schedule \}\}" = "40 19 \* \* 1-5" \]; then echo "job=options"/,
    );
    expect(
      DISPATCH_JOBS.filter((j) => j.inputs?.job === "options")
        .map((j) => j.cron)
        .sort(),
    ).toEqual(["40 19 * * 1-5", "50 14 * * 1-5"]);
  });

  it("RULE-293: the backtest lab runs Sundays at 07:13 UTC", () => {
    expect(DISPATCH_JOBS.some((j) => j.cron === "13 7 * * 0" && j.inputs?.job === "backtest")).toBe(true);
    expect(read(".github/workflows/research.yml")).toMatch(/"13 7 \* \* 0" \]; then echo "job=backtest"/);
  });

  it("RULE-239: a scheduled research run skips when the brain dispatched the same job in the last 90 min", () => {
    const s = step("research.yml", /Skip if the brain already dispatched/);
    expect(s?.if).toBe("github.event_name == 'schedule'");
    expect(s?.run).toContain("date -u -d '-90 minutes'");
    expect(s?.run).toContain("--event workflow_dispatch");
    expect(s?.run).toContain('select(.displayTitle == \\"research $JOB\\")');
    expect(s?.run).toContain('echo "skip=true"');
  });

  it("RULE-239: the governor's window is 6 h", () => {
    const g = read(".github/workflows/governor.yml");
    expect(g).toContain("date -u -d '-6 hours'");
    expect(g).toContain("--workflow governor.yml --event workflow_dispatch");
  });

  it("RULE-310: the governor runs config:build and the config/calibration tests before any PR, on a dated branch pushed without -f", () => {
    const g = read(".github/workflows/governor.yml");
    const build = g.indexOf("pnpm config:build");
    const tests = g.indexOf("pnpm vitest run test/config.test.ts test/court.test.ts test/scar.test.ts");
    const pr = g.indexOf("gh pr create");
    expect(build).toBeGreaterThan(0);
    expect(tests).toBeGreaterThan(build);
    expect(pr).toBeGreaterThan(tests);
    expect(g).toContain('branch="governor/proposals-$(date -u +%Y%m%d)-${{ github.run_id }}"');
    const push = g.split("\n").filter((l) => /git push/.test(l));
    expect(push.length).toBeGreaterThan(0);
    for (const l of push) expect(l).not.toMatch(/\s-f\b|--force/);
  });
});

describe("release and downloads (RULE-437, RULE-441, F-122)", () => {
  const vercel = JSON.parse(read("landing/vercel.json")) as {
    redirects: { source: string; destination: string }[];
    headers: { source: string; headers: { key: string; value: string }[] }[];
  };
  const all = Object.fromEntries(
    (vercel.headers.find((h) => h.source === "/(.*)")?.headers ?? []).map((h) => [h.key, h.value]),
  );

  it("RULE-437 / F-122: every landing page gets HSTS, nosniff, no-referrer, frame and permissions headers", () => {
    expect(all["Strict-Transport-Security"]).toMatch(/max-age=63072000; includeSubDomains/);
    expect(all["X-Content-Type-Options"]).toBe("nosniff");
    expect(all["Referrer-Policy"]).toBe("no-referrer");
    expect(all["X-Frame-Options"]).toBe("SAMEORIGIN");
    expect(all["Permissions-Policy"]).toContain("camera=()");
    expect(all["Cross-Origin-Opener-Policy"]).toBe("same-origin");
  });

  it("F-122: the built landing page carries a strict CSP (no inline scripts, fonts self-hosted)", () => {
    const v = read("landing/vite.config.ts");
    for (const p of ["default-src 'none'", "script-src 'self'", "font-src 'self'", "base-uri 'none'"])
      expect(v).toContain(`"${p}"`);
    expect(read("landing/index.html")).toContain("<!--CSP-->");
  });

  it("RULE-437: /download/* redirects to the downloads worker; the release goes live only when every platform built", () => {
    expect(vercel.redirects).toContainEqual({
      source: "/download/:path*",
      destination: "https://dl.getsavant.pro/download/:path*",
      permanent: false,
    });
    const rel = workflow("release.yml");
    const publish = Object.values(rel.jobs).find((j) =>
      j.steps.some((s) => /--draft=false --latest/.test(s.run ?? "")),
    );
    expect(publish?.needs).toEqual(["plan", "build", "demo", "windows-smoke"]); // the Windows installer smoke test gates the release too
    expect(publish?.if).toContain("needs.build.result == 'success'");
    expect(publish?.if).toContain("needs.demo.result == 'success'");
  });

  it("RULE-441: release assets are uploaded only under versioned names (no version-less duplicates)", () => {
    const src = read("scripts/release-assets.ts");
    const puts = [...src.matchAll(/put\([^,]+,\s*`([^`]+)`\)/g)].map((m) => m[1] as string);
    expect(puts.length).toBeGreaterThan(0);
    for (const n of puts) expect(n).toMatch(/^Savant_\$\{version\}_\$\{platform\}/);
    expect(src).not.toMatch(/copyFileSync\([^)]*latest/i);
    const up = step("release.yml", /Upload to the draft release/)?.run ?? "";
    expect(up).toContain('[[ "$f" == out/updater-*.json ]] || files+=("$f")');
  });
});

describe("web cockpit build (RULE-253, RULE-261, RULE-297, RULE-379)", () => {
  it("RULE-253: the cockpit polls /api/state every 15 s, and only while the page is visible", () => {
    expect(read("web/src/App.tsx")).toMatch(/useResource<StatusView>\([^)]*"\/api\/state", 15_000\)/);
    const api = read("web/src/api.ts");
    expect(api).toMatch(
      /setInterval\(\(\) => \{\s*if \(document\.visibilityState === "visible"\) void load\(\);/,
    );
  });

  it("RULE-261: the synthetic mock API is a dev-server-only plugin and is dropped when CORTEX_API is set", () => {
    const m = read("web/mock-api.ts");
    expect(m).toMatch(/name: "cortex-mock-api",\s*apply: "serve",\s*configureServer/);
    expect(m).not.toMatch(/generateBundle|transform\(|renderChunk/);
    const v = read("web/vite.config.ts");
    expect(v).toContain("plugins: backend ? [react()] : [react(), mockApi()]");
    // nothing in the app imports it
    for (const f of ["web/src/App.tsx", "web/src/api.ts", "web/src/main.tsx"]) {
      try {
        expect(read(f)).not.toMatch(/mock-api/);
      } catch (e) {
        if (!String(e).includes("ENOENT")) throw e;
      }
    }
  });

  it("RULE-297: the web CSP allows self-hosted fonts (font-src 'self') and nothing else external", () => {
    const h = read("web/public/_headers");
    const csp = h.split("\n").find((l) => l.includes("Content-Security-Policy")) ?? "";
    expect(csp).toContain("font-src 'self'");
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toMatch(/https?:\/\//);
  });

  it("RULE-379: the web terminal is an installable PWA (standalone manifest with an icon, a service worker)", () => {
    const m = JSON.parse(read("web/public/manifest.webmanifest")) as {
      display: string;
      start_url: string;
      icons: { src: string }[];
    };
    expect(m.display).toBe("standalone");
    expect(m.start_url).toBe("/");
    expect(m.icons.length).toBeGreaterThan(0);
    expect(read("web/index.html")).toMatch(/rel="manifest"/);
    expect(read("web/public/sw.js").length).toBeGreaterThan(0);
  });
});

describe("strategy universe (RULE-264)", () => {
  it("RULE-264: the deterministic breakout baseline scans all 13 liquid crypto pairs", () => {
    const s = shippedDoctrine.strategies.find((x) => x.id === "CRYPTO_BREAKOUT_BASELINE_V1");
    expect(s?.universe).toHaveLength(13);
    expect(new Set(s?.universe)).toEqual(new Set(shippedDoctrine.watchlists.crypto));
  });
});
