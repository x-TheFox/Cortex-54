/**
 * Rules register (first half): the landing page's build and motion rules (ADR-084/090). Static checks against the
 * source plus the real Vite plugins run on the real index.html. Each test title starts with its rule id.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { constitution } from "../helpers.ts";

const read = (p: string) => readFileSync(p, "utf8");
const html = read("landing/index.html");
const visibleText = html
  .replace(/<script[\s\S]*?<\/script>/gi, " ")
  .replace(/<style[\s\S]*?<\/style>/gi, " ")
  .replace(/<!--[\s\S]*?-->/g, " ")
  .replace(/<[^>]+>/g, " ")
  .replace(/\s+/g, " ");
const motion = read("landing/src/motion.ts");
const main = read("landing/src/main.ts");

type HtmlPlugin = { name: string; transformIndexHtml: (h: string) => string };
// Loaded by a computed path so the landing's own tsconfig (DOM, Vite) stays out of the Node test program.
const VITE = "../../landing/vite.config.ts";
const plugins = async (): Promise<HtmlPlugin[]> =>
  ((await import(/* @vite-ignore */ VITE)) as { default: { plugins: HtmlPlugin[] } }).default.plugins;
const plugin = async (name: string) => {
  const p = (await plugins()).find((x) => x.name === name);
  if (!p) throw new Error(`no plugin ${name}`);
  return p;
};

describe("motion (RULE-143 / 155 / 158)", () => {
  it("RULE-143: motion is procedural — expo/power/none easing only, no springs, elastic or bounce", () => {
    const eases = [...motion.matchAll(/ease:\s*"([^"]+)"/g)].map((m) => m[1] as string);
    expect(motion).toMatch(/const EASE = "expo\.out"/);
    for (const e of eases) expect(e).toMatch(/^(none|expo\.\w+|power\d\.\w+)$/);
    expect(motion).not.toMatch(/elastic|bounce|back\.(in|out)|spring/i);
  });

  it("RULE-155: reduced-motion users never load the motion chunk; pinned scenes only at ≥1081×720", () => {
    expect(main).toMatch(/matchMedia\("\(prefers-reduced-motion: reduce\)"\)/);
    const start = main.slice(main.indexOf("const startMotion"), main.indexOf("const startMotion") + 200);
    expect(start).toMatch(/if \(reduce\.matches\) return;\s*import\("\.\/motion\.ts"\)/);
    expect(main).not.toMatch(/^import .*motion\.ts/m); // only ever a dynamic import
    expect(motion).toMatch(/const DESKTOP = "\(min-width: 1081px\) and \(min-height: 720px\)"/);
    expect(motion).toMatch(/pin:/);
  });

  it("RULE-158: the hero lede (the phone LCP element) never fades in", () => {
    const css = read("landing/src/styles.css");
    const lede = css.match(/\.hero-lede\s*\{[^}]*\}/)?.[0] ?? "";
    expect(lede).not.toBe("");
    expect(lede).not.toMatch(/animation|opacity|transition/);
    expect(motion).not.toMatch(/hero-lede/);
    // the scroll parallax moves .hero-copy, but only in y: no opacity on the lede's container
    for (const m of motion.matchAll(/\.to\("\.hero-copy",\s*\{([^}]*)\}/g))
      expect(m[1]).not.toMatch(/opacity/);
    expect(html).toMatch(/class="lede hero-lede"/);
    expect(html.match(/<p class="lede hero-lede"[^>]*>/)?.[0]).not.toMatch(/data-reveal/);
  });
});

describe("copy and buy buttons (RULE-146 / 147 / 153)", () => {
  it("RULE-146: visible copy names functions, never repo paths", () => {
    expect(visibleText).not.toMatch(/\bsrc\/|\b[\w-]+\.tsx?\b|\bconfig\/[\w-]+\.(json|yaml)\b/);
  });

  it("RULE-147: Get Savant takes people to the plans; only a plan's own button (or the plain Whop link) opens checkout", () => {
    const anchors = [...html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/g)].map((m) => m[0]);
    const buy = anchors.filter((x) => />\s*(Get Savant|Buy)/i.test(x.replace(/<a\b[^>]*>/, ">")));
    expect(buy.length).toBeGreaterThanOrEqual(2);
    for (const a of buy) expect(a).toMatch(/href="#pricing"/);
    for (const a of anchors.filter((x) => /\sdata-checkout(\s|>)/.test(x)))
      expect(a).toMatch(/href="%%CHECKOUT_HREF%%"/);
    for (const a of anchors.filter((x) => /href="%%CHECKOUT_HREF%%"/.test(x)))
      expect(a).toMatch(/data-checkout/);
    expect(html).toContain("%%PLAN_CARDS%%"); // each plan card carries its own checkout buttons (data-checkout-plan)
  });

  it("RULE-153: the page makes none of the forbidden claims, the community hub included", () => {
    for (const re of [
      /notari[sz]ed/i,
      /docker/i,
      /testimonial|trusted by/i,
      /\bcommunity hub\b|\bthe hub\b/i,
    ])
      expect(visibleText).not.toMatch(re);
    expect(visibleText).not.toMatch(/approve (each )?trades?\b(?! — there is no)/i);
    expect(visibleText).not.toMatch(/\$\d[\d,.]* (a|per) (month|year)/i);
  });
});

describe("build output (RULE-151 / 152 / 156)", () => {
  it("RULE-151: the constitution articles are rendered from config/constitution.json at build time", async () => {
    expect(html).toContain("%%CONSTITUTION_ARTICLES%%");
    const out = (await plugin("cortex-config-tokens")).transformIndexHtml(html);
    expect(out).not.toMatch(/%%[A-Z0-9_]+%%/);
    const esc = (s: string) =>
      s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    for (const u of constitution.untouchables) {
      expect(out).toContain(`${u.id} · ${esc(u.name)}`);
      expect(out).toContain(esc(u.rule.slice(0, 60)));
    }
    expect(out.match(/class="article"/g)).toHaveLength(constitution.untouchables.length);
  });

  it("RULE-152: the sizer and chain exhibits import the real PositionSizer and Journal, not copies", () => {
    const sizer = read("landing/src/sizer.ts");
    const chain = read("landing/src/chain.ts");
    expect(sizer).toMatch(
      /import \{[^}]*sizePosition[^}]*\} from "\.\.\/\.\.\/src\/risk\/PositionSizer\.ts"/,
    );
    expect(chain).toMatch(/import \{[^}]*rowHash[^}]*\} from "\.\.\/\.\.\/src\/journal\/Journal\.ts"/);
    expect(sizer).not.toMatch(/function sizePosition/);
    expect(chain).not.toMatch(/function rowHash/);
  });

  it("RULE-156: the CSP is a meta tag injected at build only, and nothing loads from a CDN", async () => {
    expect(html).toContain("<!--CSP-->");
    expect(html).not.toMatch(/Content-Security-Policy/);
    const csp = await plugin("cortex-landing-csp");
    expect((csp as unknown as { apply?: string }).apply).toBe("build");
    const out = csp.transformIndexHtml(html);
    const meta = out.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1] ?? "";
    expect(meta).toMatch(/default-src 'none'/);
    expect(meta).not.toMatch(/https?:|\*/);
    expect(html).not.toMatch(/<script\b[^>]*src="https?:\/\//);
    const links = [...html.matchAll(/<link\b[^>]*>/g)].map((m) => m[0]);
    for (const l of links.filter((x) =>
      /rel="(stylesheet|preload|modulepreload|preconnect|dns-prefetch)"/.test(x),
    ))
      expect(l).not.toMatch(/href="https?:\/\//);
  });
});

describe("assets (RULE-157)", () => {
  it("RULE-157: cockpit.webp is a 1600×1000 screenshot", () => {
    const b = readFileSync("landing/public/cockpit.webp");
    expect(b.subarray(0, 4).toString()).toBe("RIFF");
    expect(b.subarray(8, 12).toString()).toBe("WEBP");
    const kind = b.subarray(12, 16).toString();
    let w = 0;
    let h = 0;
    if (kind === "VP8 ") {
      w = b.readUInt16LE(26) & 0x3fff;
      h = b.readUInt16LE(28) & 0x3fff;
    } else if (kind === "VP8X") {
      w = 1 + b.readUIntLE(24, 3);
      h = 1 + b.readUIntLE(27, 3);
    } else if (kind === "VP8L") {
      const bits = b.readUInt32LE(21);
      w = 1 + (bits & 0x3fff);
      h = 1 + ((bits >> 14) & 0x3fff);
    }
    expect([w, h]).toEqual([1600, 1000]);
  });
});
