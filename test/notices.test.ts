/**
 * Third-party notices (ADR-087, scripts/third-party.ts): the generated THIRD_PARTY_NOTICES.md lists every component
 * shipped inside an installer with its licence and licence text. Runs the real script against this repository's
 * installed node_modules (pnpm reads local metadata; CARGO_NET_OFFLINE keeps `cargo metadata` off the network, and if
 * cargo is unavailable the script simply omits crates, which these tests do not rely on).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

interface Pkg {
  name: string;
  version: string;
  license?: string;
  dependencies?: Record<string, string>;
}
const pkg = JSON.parse(readFileSync("package.json", "utf8")) as Pkg & {
  dependencies: Record<string, string>;
};
/** Packages the panel bundles at build time besides `dependencies` (WEB_RUNTIME in scripts/third-party.ts). */
const WEB_RUNTIME = [
  "react",
  "react-dom",
  "scheduler",
  "qrcode-generator",
  "@fontsource/b612",
  "@fontsource/b612-mono",
];

let dir: string;
let doc: string;
let stdout: string;
const rows = new Map<string, { version: string; license: string }[]>();

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "savant-notices-"));
  const file = join(dir, "THIRD_PARTY_NOTICES.md");
  stdout = execFileSync(process.execPath, ["--import", "tsx", "scripts/third-party.ts", file], {
    encoding: "utf8",
    env: { ...process.env, CARGO_NET_OFFLINE: "true" },
    maxBuffer: 64 * 1024 * 1024,
    timeout: 100_000,
  });
  doc = readFileSync(file, "utf8");
  for (const line of doc.split("\n")) {
    const m = /^\| (.+?) \| (.+?) \| (.+?) \| (.+?) \|$/.exec(line);
    if (!m || m[1] === "Component" || m[1]?.startsWith("---")) continue;
    const list = rows.get(m[1] as string) ?? [];
    list.push({ version: m[2] as string, license: m[3] as string });
    rows.set(m[1] as string, list);
  }
}, 110_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Locate an installed package the way Node would from `from`'s real path (pnpm's sibling layout included). */
function locate(from: string, dep: string): string | null {
  let cur = realpathSync(from);
  for (;;) {
    for (const c of [
      join(cur, "node_modules", dep),
      basename(cur) === "node_modules" ? join(cur, dep) : "",
    ]) {
      if (c && existsSync(join(c, "package.json"))) return realpathSync(c);
    }
    const up = dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

describe("THIRD_PARTY_NOTICES.md (ADR-087)", () => {
  it("is produced, with the standard header and a components summary line", () => {
    expect(doc.startsWith("# Third-party notices")).toBe(true);
    expect(doc).toContain("| Component | Version | Licence | Source |");
    expect(stdout).toMatch(/: \d+ components \(\d+ MPL-2\.0\)/);
    expect(doc).toContain("## Licence texts");
    expect(doc).toContain("## Ported and attributed code");
  });

  it("lists the bundled Node.js runtime", () => {
    expect(rows.get("Node.js runtime")?.[0]?.license).toMatch(/^MIT/);
  });

  it("lists every runtime dependency in package.json, at the installed version, with its licence", () => {
    const deps = Object.keys(pkg.dependencies);
    expect(deps.length).toBeGreaterThan(0);
    for (const name of deps) {
      const dirOf = locate(process.cwd(), name);
      expect(dirOf, `${name} installed`).not.toBeNull();
      const installed = JSON.parse(readFileSync(join(dirOf as string, "package.json"), "utf8")) as Pkg;
      const hit = rows.get(name);
      expect(hit, `${name} is listed`).toBeDefined();
      expect(
        hit?.some((r) => r.version.split(", ").includes(installed.version)),
        `${name} ${installed.version}`,
      ).toBe(true);
      for (const r of hit ?? []) {
        expect(r.license.trim(), `${name} licence`).not.toBe("");
        expect(r.license, `${name} licence`).not.toMatch(/unknown|see text/i);
      }
      if (installed.license)
        expect(hit?.[0]?.license.toLowerCase(), name).toBe(installed.license.toLowerCase());
    }
  });

  it("lists the panel's bundled runtime packages (react, fonts, QR code) too", () => {
    for (const name of WEB_RUNTIME) {
      expect(rows.has(name), `${name} is listed`).toBe(true);
      expect(rows.get(name)?.[0]?.license).not.toMatch(/unknown|see text/i);
    }
  });

  it("lists the production dependency closure (transitive packages are shipped too)", () => {
    const seen = new Set<string>();
    const queue: string[] = [];
    for (const d of Object.keys(pkg.dependencies)) {
      const p = locate(process.cwd(), d);
      if (p) queue.push(p);
    }
    const missing: string[] = [];
    while (queue.length) {
      const p = queue.pop() as string;
      if (seen.has(p)) continue;
      seen.add(p);
      const j = JSON.parse(readFileSync(join(p, "package.json"), "utf8")) as Pkg;
      if (!rows.has(j.name)) missing.push(j.name);
      for (const d of Object.keys(j.dependencies ?? {})) {
        const q = locate(p, d);
        if (q) queue.push(q);
      }
    }
    expect(seen.size).toBeGreaterThan(Object.keys(pkg.dependencies).length);
    expect(missing).toEqual([]);
  });

  const printed = () =>
    new Set(
      doc
        .slice(doc.indexOf("## Licence texts"))
        .split("\n")
        .filter((l) => l.startsWith("### "))
        .flatMap((l) => l.slice(4).split(", "))
        .map((h) => h.replace(/ \d[^ ]*$/, "")),
    );
  const hasLicenceFile = (name: string) => {
    const d = locate(process.cwd(), name);
    return d !== null && readdirSync(d).some((f) => /^(licen[cs]e|copying|notice)([.-].*)?$/i.test(f));
  };
  const direct = [...Object.keys(pkg.dependencies), ...WEB_RUNTIME];

  it("prints the licence text of each direct runtime dependency that ships one", () => {
    const have = printed();
    const withFile = direct.filter(hasLicenceFile);
    expect(withFile.length).toBeGreaterThanOrEqual(5);
    for (const name of withFile) expect(have.has(name), `${name} licence text`).toBe(true);
  });

  // BUG: qrcode-generator (MIT, bundled into the panel) ships no LICENSE file, so scripts/third-party.ts prints a table
  // row but no licence text for it; the permission notice MIT asks to be kept with copies is absent from
  // THIRD_PARTY_NOTICES.md (NOTICE.md only names the licence). Fix: carry a fallback text for such packages.
  it("every direct runtime dependency has its licence text printed, even without a LICENSE file (fixed 2026-11-05)", () => {
    const have = printed();
    for (const name of direct) expect(have.has(name), `${name} licence text`).toBe(true);
  });

  it("includes the ported/attributed code from NOTICE.md", () => {
    const notice = readFileSync("NOTICE.md", "utf8")
      .replace(/^# .*\n/, "")
      .trim();
    expect(notice.length).toBeGreaterThan(0);
    expect(doc).toContain(
      notice
        .split("\n")
        .find((l) => l.trim().length > 20)
        ?.trim() ?? notice,
    );
  });

  it("names every MPL-2.0 component in the source-availability sentence", () => {
    const mpl = [...rows.entries()].filter(([, v]) => v.some((r) => /MPL/.test(r.license))).map(([k]) => k);
    if (mpl.length === 0) return;
    expect(doc).toContain("Mozilla Public License 2.0");
    for (const n of mpl) expect(doc).toContain(n);
  });
});
