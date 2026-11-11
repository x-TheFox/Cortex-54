import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// ADR-084: the landing page sells the product, so its copy is held to the claims list in CORTEX_LEDGER.md §14.
// Brittle on purpose, like test/docs.test.ts.
const html = readFileSync(new URL("../landing/index.html", import.meta.url), "utf8");
const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("landing page claims (ADR-084)", () => {
  it.each([
    [/notari[sz]ed/i, "notarization is conditional on secrets"],
    [/approve (each )?trades?\b(?! — there is no)/i, "no approve-each-trade mode exists"],
    [/guarantee[sd]? (returns|profit)/i, "no return promises"],
    [
      /\$\d[\d,.]* (a|per) (month|year)/i,
      "prices come from landing/checkout.ts tokens, never typed into the page",
    ],
    [/testimonial|trusted by|customers love/i, "no invented social proof"],
    [/docker/i, "the headless image has never run in a container"],
  ])("does not claim %s (%s)", (re) => {
    expect(text).not.toMatch(re);
  });

  it("keeps LIVE dormant, the demo labelled, and the risk section linked from the hero", () => {
    expect(text).toMatch(/LIVE · dormant until you ratify it/);
    expect(text).not.toMatch(/\bStop [0-4]\b/); // ADR-104: no Stop numbers in customer copy
    expect(text).toMatch(/synthetic data/);
    expect(html).toMatch(/id="risk"/);
    expect(html.slice(0, html.indexOf('id="process"'))).toMatch(/href="#risk"/);
  });

  it("is a closed-source product: no source or release links, buying goes through the plans to checkout", () => {
    const llms = readFileSync(new URL("../landing/public/llms.txt", import.meta.url), "utf8");
    expect(html).not.toMatch(/github/i);
    expect(llms).not.toMatch(/github/i);
    expect(html).not.toMatch(/download the latest release/i);
    expect(html.match(/href="#pricing"/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(html.match(/href="%%CHECKOUT_HREF%%"/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
  });

  it("sells through Whop: plan buttons, the trial, the refund policy and the legal pages", () => {
    for (const t of ["%%PLAN_CARDS%%", "%%FOUNDER_SEATS%%", "%%TRIAL_DAYS%%"]) expect(html).toContain(t);
    for (const d of ["terms", "eula", "privacy", "refunds", "risk"])
      expect(html).toContain(`./legal/${d}.html`);
  });

  it("sells any account size, not only $54", () => {
    expect(text).toMatch(/any size/);
    expect(html).toContain("%%RUNG_ROWS%%");
    expect(text).not.toMatch(/Two \$54 accounts|starting from \$54/);
  });

  it("prints engine numbers from config, not by hand", () => {
    for (const t of ["%%CONSTITUTION_ARTICLES%%", "%%RUNG_ROWS%%", "%%T3_PER_DAY%%", "%%B_RED%%"]) {
      expect(html).toContain(t);
    }
  });
});

// SAV-MKT-002 / docs/RESULTS_POLICY.md: performance numbers only from landing/results.json, which traces each figure
// to a committed replay record; always with the drop beside the return, benchmarks, and a hypothetical disclosure.
describe("simulated results on the site (SAV-MKT-002)", () => {
  const results = JSON.parse(readFileSync(new URL("../landing/results.json", import.meta.url), "utf8")) as {
    label: string;
    periods: { savant_1k: { source: string; sha256: string; max_drop: number }; benchmarks: unknown[] }[];
  };
  it("the results table is generated, never typed by hand", () => {
    expect(html).toContain("%%RESULT_ROWS%%");
    const exhibit = html.slice(html.indexOf("Exhibit C"), html.indexOf('id="hypothetical"'));
    expect(exhibit).not.toMatch(/<td>\s*[+−-]?\d+(\.\d+)?%/); // no literal percentages in table cells
  });
  it("every figure traces to a committed run record with a matching hash", async () => {
    const { createHash } = await import("node:crypto");
    expect(results.label).toMatch(/simulated/i);
    for (const p of results.periods) {
      const raw = readFileSync(new URL(`../${p.savant_1k.source}`, import.meta.url));
      expect(createHash("sha256").update(raw).digest("hex")).toBe(p.savant_1k.sha256);
      expect(p.savant_1k.max_drop).toBeGreaterThan(0);
      expect(p.benchmarks.length).toBe(2);
    }
  });
  it("carries the hypothetical-performance disclosure and the not-advice line", () => {
    expect(text).toMatch(/Hypothetical or simulated performance results have inherent limitations/);
    expect(text).toMatch(/benefit of hindsight/);
    expect(text).toMatch(/not investment advice/);
    expect(html).toContain("%%RESULT_EDGE%%"); // return per worst drop, generated from results.json
  });
  it("the results switch (SAVANT_RESULTS=off) removes the whole exhibit and every result token", async () => {
    const { resultsSwitch } = await import("../landing/vite.config.ts");
    const off = resultsSwitch(html, false);
    expect(off).not.toMatch(/%%RESULT_|Exhibit C|results:start|\/docs\/results\//);
    expect(off.replace(/<[^>]+>/g, " ")).not.toMatch(/\d+(\.\d+)?\s?%\s*(a year|in the period)/i);
    const on = resultsSwitch(html, true);
    expect(on).toContain("%%RESULT_ROWS%%");
    expect(on).not.toContain("results:start");
  });
  it("never puts a return figure in the hero", () => {
    const hero = html.slice(0, html.indexOf("</header>", html.indexOf('class="hero')) + 1 || 4000);
    expect(hero).not.toMatch(/\d+(\.\d+)?\s?%\s*(a year|\/yr|annual|CAGR|returns?)/i);
  });
});

describe("finish pass: site details the audit found untested", () => {
  const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

  it("F-065 / ADR-126: Standard and Growth at founder and general-release prices, 7-day trial, eight distinct checkouts", async () => {
    const { TIERS, ENTERPRISE, FOUNDER_SEATS, PLANS, TRIAL_DAYS } = await import("../landing/checkout.ts");
    const p = (t: keyof typeof TIERS) =>
      [
        TIERS[t].founder.monthly,
        TIERS[t].founder.yearly,
        TIERS[t].retail.monthly,
        TIERS[t].retail.yearly,
      ].map((x) => x.price);
    expect(p("standard")).toEqual(["$49", "$470", "$99", "$950"]);
    expect(p("growth")).toEqual(["$89", "$850", "$179", "$1,720"]);
    expect([TRIAL_DAYS, FOUNDER_SEATS]).toEqual([7, 50]);
    const urls = Object.values(TIERS).flatMap((t) =>
      [t.founder.monthly, t.founder.yearly, t.retail.monthly, t.retail.yearly].map((x) => x.url),
    );
    expect(new Set([...urls, PLANS.demo.url]).size).toBe(9);
    for (const u of urls) expect(u).toMatch(/^https:\/\/whop\.com\/checkout\/plan_/);
    // yearly is about two months free on every plan
    const n = (x: string) => Number(x.replace(/[^0-9.]/g, ""));
    for (const t of Object.values(TIERS))
      for (const set of [t.founder, t.retail]) {
        const off = 1 - n(set.yearly.price) / (12 * n(set.monthly.price));
        expect(off).toBeGreaterThan(0.15);
        expect(off).toBeLessThan(0.25);
      }
    // Enterprise is a conversation, never a checkout button
    expect(ENTERPRISE.contact).toBe("/contact/?topic=enterprise");
    expect(html).toContain("%%PLAN_CARDS%%");
  });

  it("F-121: JSON-LD parses, names EdenCORP as the company and carries both prices; robots and sitemap agree", async () => {
    const { jsonLd } = await import("../landing/seo.ts");
    const ld = JSON.parse(jsonLd().replace(/^<script[^>]*>|<\/script>$/g, "")) as {
      "@graph": { "@type": string; name: string; offers?: { price: string }[] }[];
    };
    const g = ld["@graph"];
    expect(g.find((x) => x["@type"] === "Organization")?.name).toBe("EdenCORP");
    expect(g.find((x) => x["@type"] === "SoftwareApplication")?.name).toBe("Savant");
    expect(g.find((x) => x["@type"] === "Product")?.offers?.map((o) => o.price)).toEqual([
      "49",
      "470",
      "89",
      "850",
      "0",
    ]);
    for (const tag of ["og:title", "og:description", "og:image", "og:url"]) expect(html).toContain(tag);
    const robots = read("landing/public/robots.txt");
    expect(robots).toContain("Sitemap: https://getsavant.pro/sitemap.xml");
    for (const p of ["/welcome/", "/account/", "/activate/"]) expect(robots).toContain(`Disallow: ${p}`);
    const locs = [...read("landing/public/sitemap.xml").matchAll(/<loc>([^<]+)<\/loc>/g)].map(
      (m) => m[1] ?? "",
    );
    expect(locs.length).toBeGreaterThan(5);
    expect(locs.every((l) => l.startsWith("https://getsavant.pro/"))).toBe(true);
    expect(locs.some((l) => /^https:\/\/getsavant\.pro\/(welcome|account|activate)\//.test(l))).toBe(false);
  });

  it("F-066: the welcome page gives the three steps and starts in the keyless demo", () => {
    const w = read("landing/welcome/index.html")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ");
    expect(w).toContain("Three steps and it's running.");
    expect(w).toMatch(/keyless demo/);
    expect(read("landing/welcome/index.html")).toContain('name="robots" content="noindex');
  });

  it("F-068: the refund policy says one trial per customer, 14 days from any charge, and how a pending charge settles", () => {
    const r = read("docs/legal/refunds.md");
    expect(r).toContain("one trial per customer");
    expect(r).toMatch(/within \*\*14 days of any charge\*\*/);
    expect(r).toMatch(/refund follows when it settles/);
  });
});

describe("finish pass: reviewer re-sample (R1:LEG-01, R1:STALE-04)", () => {
  const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  it("the simulated demo is never called a live demo, anywhere on the site", () => {
    for (const f of ["landing/index.html", "landing/public/llms.txt"])
      expect(read(f)).not.toMatch(/live demo/i);
  });
  it("customers are not told the rules change by the operator's git commits", () => {
    expect(read("landing/index.html")).not.toMatch(/git commit from the operator/i);
  });
});
