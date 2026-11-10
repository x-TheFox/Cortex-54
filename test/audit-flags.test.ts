/**
 * Audit §0.4: every audit/sandbox switch is opt-in at BUILD time and absent from shipping configuration; nothing a
 * customer sets at runtime can redirect licence, payment, sign-in or update endpoints. docs/LAB.md (build-time switches) lists them.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(p, "utf8");

describe("audit switches never reach a shipping build (§0.4)", () => {
  it("checkout links are production unless SAVANT_AUDIT_WHOP_SANDBOX=1 at site build", async () => {
    delete process.env.SAVANT_AUDIT_WHOP_SANDBOX;
    const c = await import("../landing/checkout.ts");
    expect(c.CHECKOUT_URL).toBe("https://whop.com/savant-agent/");
    for (const p of Object.values(c.PLANS)) expect(p.url).toMatch(/^https:\/\/whop\.com\/checkout\/plan_/);
    expect(c.ORDERS_URL).toBe("https://whop.com/@me/settings/orders");
  });

  it("the site's Whop OAuth defaults are the production client and host", () => {
    const s = read("landing/src/auth.ts");
    expect(s).toMatch(/VITE_WHOP_CLIENT_ID \|\| "app_ge1Rv8QkJmsDdh"/);
    expect(s).toMatch(/VITE_WHOP_AUTHORIZE_URL \|\| "https:\/\/api\.whop\.com\/oauth\/authorize"/);
  });

  it("the app reads its licence server, store and publisher key only as build-time constants", () => {
    const lic = read("local/license.ts");
    const envReads = [...lic.matchAll(/process\.env\.([A-Z_]+)/g)].map((m) => m[1]);
    for (const name of envReads) expect(name).toMatch(/_BUILTIN$/);
    const build = read("scripts/build-cortexd.ts");
    for (const name of new Set(envReads))
      expect(build, `${name} must be replaced by esbuild define`).toContain(`"process.env.${name}"`);
  });

  it("SAV-SEC-002: a release build fails when the brain bundle is missing instead of switching the tamper check off", () => {
    const b = read("desktop/src-tauri/build.rs");
    expect(b).toMatch(/PROFILE[\s\S]*"release"/);
    expect(b).toMatch(/Err\(_\) if release => panic!/);
  });

  it("no workflow or release script sets an audit or integrity-skip switch", () => {
    for (const f of [".github/workflows/release.yml", ".github/workflows/ci.yml", "package.json"]) {
      const s = read(f);
      expect(s, f).not.toMatch(/SAVANT_SKIP_INTEGRITY|SAVANT_AUDIT_|WHOP_SANDBOX|VITE_WHOP_/);
    }
  });
});

describe("desktop window CSP (W3-X-012)", () => {
  it("the Tauri window has a strict content security policy, not null", async () => {
    const { readFileSync } = await import("node:fs");
    const conf = JSON.parse(readFileSync("desktop/src-tauri/tauri.conf.json", "utf8")) as {
      app: { security: { csp: string | null } };
    };
    const csp = conf.app.security.csp ?? "";
    expect(csp).toMatch(/default-src 'self'/);
    expect(csp).toMatch(/object-src 'none'/);
    expect(csp).not.toMatch(/unsafe-eval|\*/);
  });
});
