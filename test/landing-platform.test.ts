/**
 * Which installer a visitor gets (ADR-094 downloads, docs/install). Findings that shape this file:
 *
 *  - The website has NO user-agent / platform auto-detection (nothing in landing/ reads navigator.userAgent,
 *    navigator.platform or userAgentData). It offers explicit buttons: "macOS · Apple silicon" -> /download/mac,
 *    "macOS · Intel" -> /download/mac-intel, Windows, Linux. That is deliberate-looking and correct for Macs: every
 *    browser on an Apple-silicon Mac reports "Intel Mac OS X" in its user agent, so sniffing cannot tell the chips apart.
 *  - So "an Intel Mac is never sent the Apple Silicon build" is enforced by (a) the link table on the pages and
 *    (b) the download Worker's target/alias table and asset picker (workers/downloads/src/index.ts).
 * These tests pin both, against the real pages and the real Worker with a fake release host.
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ALIASES,
  type Env,
  handle,
  pick,
  type Release,
  resetCache,
  TARGETS,
} from "../workers/downloads/src/index.ts";

const env: Env = { RELEASES_REPO: "o/bins" };
const V = "0.3.0";
const asset = (platform: string, ext: string) => `Savant_${V}_${platform}${ext}`;

function host(files: string[]) {
  const fetched: string[] = [];
  const f = async (url: string): Promise<Response> => {
    if (url.includes("api.github.com")) {
      return Response.json({
        tag_name: `v${V}`,
        published_at: "2026-11-01T00:00:00Z",
        assets: files.map((name) => ({ name, size: 10 })),
      });
    }
    const m = /releases\/download\/[^/]+\/(.+)$/.exec(url);
    if (m) {
      const file = decodeURIComponent(m[1] as string);
      fetched.push(file);
      return files.includes(file) ? new Response(`bytes:${file}`) : new Response("nf", { status: 404 });
    }
    return new Response("?", { status: 404 });
  };
  return { f, fetched };
}
const get = (path: string, f: (u: string) => Promise<Response>) =>
  handle(new Request(`https://dl.example${path}`), env, f);

const ALL = Object.values(TARGETS).map((t) => asset(t.platform, t.ext));

describe("the website has no UA sniffing, only explicit choices", () => {
  const pages = [
    "landing/index.html",
    "landing/welcome/index.html",
    "landing/src/account-page.ts",
    "landing/src/welcome-page.ts",
    "landing/src/main.ts",
    "landing/src/downloads.ts",
    "landing/docs/install.md",
  ];
  it("nothing under landing/ reads the browser's platform (tripwire: update these tests if detection is added)", () => {
    for (const p of pages)
      expect(readFileSync(p, "utf8"), p).not.toMatch(/userAgent|navigator\.platform|userAgentData/);
  });

  it("every download link on the site points at a target the Worker knows", () => {
    const links = new Set<string>();
    for (const p of pages) {
      for (const m of readFileSync(p, "utf8").matchAll(/\/download\/([a-z0-9-]+)(?=["')\s>])/g))
        links.add(m[1] as string);
    }
    expect(links.size).toBeGreaterThanOrEqual(4);
    for (const l of links) expect(TARGETS[l] ?? TARGETS[ALIASES[l] ?? ""], `/download/${l}`).toBeDefined();
  });

  /** [label, href] pairs from HTML anchors, the TS `h("a", ...)` builder and markdown links. */
  function labelled(): [string, string][] {
    const out: [string, string][] = [];
    for (const p of pages) {
      const s = readFileSync(p, "utf8");
      for (const m of s.matchAll(/<a[^>]*href="\/download\/([a-z0-9-]+)"[^>]*>([^<]+)</g))
        out.push([m[2] as string, m[1] as string]);
      for (const m of s.matchAll(/href:\s*"\/download\/([a-z0-9-]+)"\s*\}\s*,\s*"([^"]+)"/g))
        out.push([m[2] as string, m[1] as string]);
      for (const m of s.matchAll(/\[([^\]]+)\]\(\/download\/([a-z0-9-]+)\)/g))
        out.push([m[1] as string, m[2] as string]);
    }
    return out;
  }

  it("the Intel Mac button/link is /download/mac-intel and the Apple silicon one is /download/mac, on every page", () => {
    const l = labelled();
    const intel = l.filter(([t]) => /intel/i.test(t));
    const arm = l.filter(([t]) => /apple silicon/i.test(t));
    expect(intel.length).toBeGreaterThanOrEqual(3);
    expect(arm.length).toBeGreaterThanOrEqual(3);
    for (const [t, h] of intel) expect(h, t).toBe("mac-intel");
    for (const [t, h] of arm) expect(h, t).toBe("mac");
  });

  it("Windows and Linux labels never point at a Mac build and vice versa", () => {
    for (const [t, h] of labelled()) {
      const target = TARGETS[h] ?? TARGETS[ALIASES[h] ?? ""];
      if (/windows/i.test(t)) expect(target?.platform, t).toMatch(/^windows-/);
      if (/linux|appimage|\.deb|\.rpm/i.test(t)) expect(target?.platform, t).toMatch(/^linux-/);
      if (/macOS|\bmac\b/i.test(t)) expect(target?.platform, t).toMatch(/^darwin-/);
    }
  });
});

describe("the download Worker maps each system to the right build", () => {
  beforeEach(resetCache);

  const expected: [string, string][] = [
    ["mac", "darwin-aarch64"],
    ["mac-intel", "darwin-x86_64"],
    ["windows", "windows-x86_64"],
    ["linux", "linux-x86_64"],
    ["linux-arm", "linux-aarch64"],
    ["linux-deb", "linux-x86_64"],
    ["linux-arm-deb", "linux-aarch64"],
    ["windows-msi", "windows-x86_64"],
  ];
  for (const [target, platform] of expected) {
    it(`/download/${target} -> ${platform}`, async () => {
      const h = host(ALL);
      const r = await get(`/download/${target}`, h.f);
      expect(r.status).toBe(200);
      expect(h.fetched[0]).toMatch(new RegExp(`_${platform}(\\.|-setup)`));
    });
  }

  it("an Intel Mac is never sent the Apple silicon build: every intel/x64-style name resolves to x86_64", () => {
    const names = [...Object.keys(TARGETS), ...Object.keys(ALIASES)].filter((n) =>
      /intel|x64|x86|amd64/.test(n),
    );
    expect(names).toContain("mac-intel");
    expect(names).toContain("macos-intel");
    for (const n of names) {
      const t = TARGETS[n] ?? TARGETS[ALIASES[n] as string];
      expect(t?.platform, n).toMatch(/x86_64/);
    }
  });

  it("no alias that names Apple silicon / arm resolves to an Intel build", () => {
    for (const [alias, target] of Object.entries(ALIASES)) {
      if (/arm|aarch|apple-silicon/.test(alias)) expect(TARGETS[target]?.platform, alias).toMatch(/aarch64/);
    }
  });

  it("when the release has only the Apple silicon dmg, /download/mac-intel is a 404, not the arm build", async () => {
    const h = host([asset("darwin-aarch64", ".dmg"), asset("windows-x86_64", "-setup.exe")]);
    const r = await get("/download/mac-intel", h.f);
    expect(r.status).toBe(404);
    expect(h.fetched).toEqual([]);
    resetCache();
    const ok = await get("/download/mac", h.f);
    expect(ok.status).toBe(200);
  });

  it("pick() never crosses architectures even when file names are similar", () => {
    const rel: Release = {
      version: V,
      tag: `v${V}`,
      published_at: null,
      assets: [
        { name: asset("darwin-aarch64", ".dmg"), size: 1 },
        { name: asset("darwin-aarch64", ".app.tar.gz"), size: 1 },
        { name: asset("darwin-x86_64", ".app.tar.gz"), size: 1 },
        { name: asset("darwin-x86_64", ".dmg"), size: 1 },
      ],
    };
    expect(pick(rel, "mac")?.name).toBe(asset("darwin-aarch64", ".dmg"));
    expect(pick(rel, "mac-intel")?.name).toBe(asset("darwin-x86_64", ".dmg"));
  });

  it("guessable Mac names either reach the Intel build or fail; they never fall through to the arm build", async () => {
    for (const guess of [
      "mac-x64",
      "macos-x64",
      "mac-x86_64",
      "mac-amd64",
      "macos-intel",
      "intel",
      "darwin-x86_64",
      "mac-intel-dmg",
    ]) {
      resetCache();
      const h = host(ALL);
      const r = await get(`/download/${guess}`, h.f);
      if (r.status === 200) expect(h.fetched[0], guess).toContain("darwin-x86_64");
      else expect(h.fetched, guess).toEqual([]);
    }
  });

  it("pre-rebrand printed links keep their architecture (legacy file names)", async () => {
    const h = host(ALL);
    const intel = await get("/download/Savant_darwin-x86_64.dmg", h.f);
    expect(intel.status).toBe(200);
    expect(h.fetched[0]).toContain("darwin-x86_64");
    resetCache();
    const h2 = host(ALL);
    await get("/download/Savant_darwin-aarch64.dmg", h2.f);
    expect(h2.fetched[0]).toContain("darwin-aarch64");
  });
});
