import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { docsVars } from "../../scripts/docs-vars.ts";

const url = vi.hoisted(() => ({ value: "https://whop.com/savant-agent/" }));
vi.mock("../../landing/checkout.ts", async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return {
    ...real,
    get CHECKOUT_URL() {
      return url.value;
    },
  };
});

type HtmlPlugin = { name: string; transformIndexHtml: (html: string) => string };
async function tokenPlugin(): Promise<HtmlPlugin> {
  const cfg = (await import("../../landing/vite.config.ts")).default as unknown as { plugins: HtmlPlugin[] };
  const p = cfg.plugins.find((x) => x.name === "cortex-config-tokens");
  if (!p) throw new Error("token plugin missing");
  return p;
}
const indexHtml = readFileSync("landing/index.html", "utf8");

describe("landing build guards (RULE-426)", () => {
  it("RULE-426: the build prints the hosted checkout into the page", async () => {
    url.value = "https://whop.com/savant-agent/";
    const out = (await tokenPlugin()).transformIndexHtml(indexHtml);
    expect(out).toContain('href="https://whop.com/savant-agent/"');
    expect(out).not.toMatch(/github\.com/i);
  });

  it("RULE-426: a non-https checkout link fails the landing build", async () => {
    url.value = "http://whop.com/savant-agent/";
    const p = await tokenPlugin();
    expect(() => p.transformIndexHtml(indexHtml)).toThrow(/must be an https:\/\/ link/);
  });

  it("RULE-426: a checkout link to GitHub fails the landing build", async () => {
    url.value = "https://github.com/x-TheFox/Cortex-54/releases";
    const p = await tokenPlugin();
    expect(() => p.transformIndexHtml(indexHtml)).toThrow(/must not point at the source repository/);
    url.value = "https://whop.com/savant-agent/";
  });
});

describe("pricing (RULE-428, F-065)", () => {
  it("RULE-428 / F-065 / ADR-126: hosted Whop checkouts for every plan, a 7-day trial, a free demo plan, Enterprise by contact", async () => {
    const c = await vi.importActual<typeof import("../../landing/checkout.ts")>("../../landing/checkout.ts");
    expect(c.PLANS.monthly).toMatchObject({ price: "$49", per: "month" });
    expect(c.PLANS.yearly).toMatchObject({ price: "$470", per: "year" });
    for (const p of [c.PLANS.monthly, c.PLANS.yearly, c.PLANS.demo])
      expect(p.url).toMatch(/^https:\/\/whop\.com\/checkout\/plan_\w+$/);
    expect(c.TRIAL_DAYS).toBe(7);
    const out = (await tokenPlugin()).transformIndexHtml(indexHtml);
    for (const t of Object.values(c.TIERS))
      for (const set of [t.founder, t.retail])
        for (const pr of [set.monthly, set.yearly]) {
          expect(out).toContain(pr.price);
          expect(out).toContain(pr.url);
        }
    // the founder price is what the page shows; the general-release price waits in data attributes for the switch
    expect(out).toMatch(
      /data-tier="growth"[\s\S]*?class="plan-amount"[^>]*data-retail-price="\$179"[^>]*>\$89</,
    );
    expect(out).toContain('href="/contact/?topic=enterprise"');
    expect(out).not.toMatch(/data-tier="enterprise"[\s\S]{0,800}whop\.com\/checkout/);
  });

  it("RULE-428 / ADR-126: the licence server counts only the Savant products (Standard and Growth)", () => {
    const w = readFileSync("workers/license/wrangler.jsonc", "utf8");
    expect(w).toMatch(/"WHOP_PRODUCT_IDS":\s*"prod_sdzK9Kr4E2Kgz,prod_OTK66fwuc58b0"/);
  });
});

describe("technical SEO (RULE-451)", () => {
  it("RULE-451: the home page carries JSON-LD (Organization, WebSite, SoftwareApplication, Product, FAQPage), OG, Twitter and a canonical", async () => {
    const out = (await tokenPlugin()).transformIndexHtml(indexHtml);
    const ld = out.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1] ?? "";
    const g = JSON.parse(ld) as { "@graph": { "@type": string }[] };
    expect(g["@graph"].map((x) => x["@type"])).toEqual([
      "Organization",
      "WebSite",
      "SoftwareApplication",
      "Product",
      "FAQPage",
    ]);
    for (const t of ['rel="canonical"', 'property="og:title"', 'property="og:image"', 'name="twitter:card"'])
      expect(out).toContain(t);
  });

  it("RULE-451: every docs page carries a canonical, Open Graph and a Twitter card", async () => {
    const { buildDocs } = await import("../../scripts/build-docs.ts");
    const out = mkdtempSync(join(tmpdir(), "savant-docs-"));
    const pages = buildDocs("landing/docs", out, [], docsVars());
    expect(pages.length).toBeGreaterThan(3);
    for (const p of pages) {
      const html = readFileSync(join(out, p === "index" ? "" : p, "index.html"), "utf8");
      expect(html).toMatch(/<link rel="canonical" href="https:\/\/getsavant\.pro\/docs\//);
      expect(html).toContain('property="og:title"');
      expect(html).toContain('name="twitter:card"');
    }
  });
});
