import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { disagrees, effectiveLicense, heldByIntegrity, nativeVerdict } from "../local/integrity.ts";
import { checkLicense, licensedTier, publisherKeygen } from "../local/license.ts";
import { presetAllowed } from "../src/contracts/presets.ts";
import { tierOf } from "../src/license/format.ts";
import { checkDeviceCredential, deriveKey, deviceCredential } from "../workers/license/src/common.ts";
import { handle } from "../workers/license/src/index.ts";
import { founderTiers, seatState, syncFounderStock } from "../workers/license/src/seats.ts";

/** ADR-126: plan tiers inside the signed licence, the founding-cohort cap, key separation and the integrity hold. */
const keys = publisherKeygen();
const M1 = "a".repeat(40);
const member = (variant_id: string, status = "active") => ({
  id: "mem_abc123",
  status,
  product_id: "prod_savant",
  product: { id: "prod_savant", title: "Savant" },
  variant_id,
  user_id: "user_1",
  current_period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  metadata: {},
});
const whopFor = (m: object) => async (_u: string, i?: RequestInit) =>
  Response.json(i?.method === "PATCH" ? { ...m, ...JSON.parse(String(i.body)) } : m);
const env = {
  WHOP_API_KEY: "test",
  LICENSE_SIGNING_KEY: keys.privateKeyPem,
  WHOP_GROWTH_PLAN_IDS: "plan_growthM,plan_growthY",
  WHOP_ENTERPRISE_PLAN_IDS: "plan_ent",
};
const activate = (body: object, m: object) =>
  handle(
    new Request("https://lic.example/v1/activate", { method: "POST", body: JSON.stringify(body) }),
    env,
    whopFor(m),
  ).then((r) => r.json() as Promise<{ ok: boolean; license: Record<string, unknown> }>);

describe("ADR-126 plan tiers in the licence", () => {
  it("a Growth purchase gets a v3 token whose tier is signed; an older app still gets v2", async () => {
    const r = await activate({ key: "KEY-1234-5678", machine: M1, accept: [2, 3] }, member("plan_growthM"));
    expect(r.license.v).toBe(3);
    expect(r.license.tier).toBe("growth");
    const st = checkLicense(r.license, keys.publicKeyB64, Date.now(), M1);
    expect(st.required && st.ok).toBe(true);
    expect(licensedTier(st)).toBe("growth");
    // upgrading the tier by hand breaks the signature
    const forged = checkLicense({ ...r.license, tier: "enterprise" }, keys.publicKeyB64, Date.now(), M1);
    expect(forged.required && !forged.ok).toBe(true);
    const old = await activate({ key: "KEY-1234-5678", machine: M1 }, member("plan_growthM"));
    expect(old.license.v).toBe(2);
    expect(licensedTier(checkLicense(old.license, keys.publicKeyB64, Date.now(), M1))).toBe("standard");
  });

  it("Standard and Enterprise plans map to their tiers; unknown plans are Standard", async () => {
    for (const [plan, tier] of [
      ["plan_std", "standard"],
      ["plan_ent", "enterprise"],
      ["plan_growthY", "growth"],
    ]) {
      const r = await activate({ key: "KEY-1234-5678", machine: M1, accept: [3] }, member(plan as string));
      expect(r.license.tier).toBe(tier);
    }
    expect(tierOf(null)).toBe("standard");
  });

  it("Growth's preset needs the Growth tier (or Enterprise); Standard is always allowed", () => {
    expect(presetAllowed("standard", "standard")).toBe(true);
    expect(presetAllowed("growth", "standard")).toBe(false);
    expect(presetAllowed("growth", "growth")).toBe(true);
    expect(presetAllowed("growth", "enterprise")).toBe(true);
    // a build without licences (source checkout) unlocks everything; a lapsed licence is Standard
    expect(licensedTier({ required: false })).toBe("enterprise");
    expect(licensedTier({ required: true, ok: false, reason: "x" })).toBe("standard");
  });
});

describe("ADR-126 key separation (HKDF)", () => {
  it("derives distinct keys per purpose, never the raw secret", async () => {
    const a = await deriveKey("secret", "device-credential/v2");
    const b = await deriveKey("secret", "other/v1");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
    expect(a).toBe(await deriveKey("secret", "device-credential/v2"));
  });

  it("new device credentials use the derived key and older ones still work", async () => {
    const e = { WHOP_API_KEY: "x", LICENSE_SIGNING_KEY: "pem" };
    const cred = await deviceCredential(e, "mem_abc123", M1);
    expect(await checkDeviceCredential(e, cred, M1)).toBe("mem_abc123");
    expect(await checkDeviceCredential(e, cred, "b".repeat(40))).toBeNull();
    // a credential issued before ADR-126 (HMAC keyed on the raw secret)
    const { createHmac } = await import("node:crypto");
    const legacy = `dk.mem_abc123.${createHmac("sha256", "pem").update(`mem_abc123:${M1}`).digest("hex").slice(0, 40)}`;
    expect(legacy).not.toBe(cred);
    expect(await checkDeviceCredential(e, legacy, M1)).toBe("mem_abc123");
  });
});

describe("ADR-126 founding cohort: 50 seats per tier", () => {
  const seatsEnv = {
    WHOP_API_KEY: "x",
    LICENSE_SIGNING_KEY: "",
    FOUNDER_PLANS: "standard:plan_sfm001|plan_sfy001,growth:plan_gfm001|plan_gfy001,bogus:plan_zzz001",
    FOUNDER_SEATS: "3",
  };
  /** members by plan; an API that ignores the plan filter would return all of them, so the count re-checks */
  const fake = (byPlan: Record<string, string[]>) => {
    const patches: { path: string; body: unknown }[] = [];
    const f = async (u: string, i?: RequestInit) => {
      const url = new URL(u);
      if (i?.method === "PATCH") {
        patches.push({ path: url.pathname, body: JSON.parse(String(i.body)) });
        return Response.json({ ok: true });
      }
      const all = Object.entries(byPlan).flatMap(([plan, st]) =>
        st.map((status, n) => ({ id: `mem_${plan}${n}`, status, variant_id: plan })),
      );
      return Response.json({ data: all, page_info: { has_next_page: false } });
    };
    return { f, patches };
  };

  it("monthly and yearly share one cap; cancelled trials free their seat; unknown tiers are ignored", async () => {
    expect(founderTiers(seatsEnv).map((t) => t.tier)).toEqual(["standard", "growth"]);
    const w = fake({
      plan_sfm001: ["active", "trialing"],
      plan_sfy001: ["active", "canceled"],
      plan_gfm001: ["expired"],
      plan_other: ["active", "active", "active"],
    });
    const s = await seatState(seatsEnv as never, w.f);
    expect(s).toEqual([
      { tier: "standard", cap: 3, taken: 3, left: 0, open: false },
      { tier: "growth", cap: 3, taken: 0, left: 3, open: true },
    ]);
    // the cron sets both founder plans of a tier to what the tier has left (0 = Whop refuses checkout)
    const r = await syncFounderStock(seatsEnv as never, w.f);
    expect(r).toEqual([
      { tier: "standard", left: 0, ok: true },
      { tier: "growth", left: 3, ok: true },
    ]);
    expect(w.patches).toEqual([
      { path: "/api/v1/plans/plan_sfm001", body: { stock: 0, unlimited_stock: false } },
      { path: "/api/v1/plans/plan_sfy001", body: { stock: 0, unlimited_stock: false } },
      { path: "/api/v1/plans/plan_gfm001", body: { stock: 3, unlimited_stock: false } },
      { path: "/api/v1/plans/plan_gfy001", body: { stock: 3, unlimited_stock: false } },
    ]);
  });

  it("GET /v1/seats is public and never shows the higher price because Whop is down", async () => {
    const ok = await handle(new Request("https://lic.example/v1/seats"), seatsEnv as never, fake({}).f);
    expect(((await ok.json()) as { tiers: { open: boolean }[] }).tiers.every((t) => t.open)).toBe(true);
    const down = await handle(
      new Request("https://lic.example/v1/seats"),
      seatsEnv as never,
      async () => new Response("", { status: 503 }),
    );
    expect(await down.json()).toEqual({ ok: false, tiers: [] }); // the site keeps the founder prices it was built with
  });
});

describe("ADR-126 integrity hold (native and brain verdicts disagree)", () => {
  const home = () => mkdtempSync(join(tmpdir(), "integ-"));
  const ok = (tier: "standard" | "growth") =>
    ({
      required: true,
      ok: true,
      daysLeft: 10,
      license: { v: 3, tier } as never,
    }) as const;
  const put = (h: string, s: string) => {
    writeFileSync(join(h, "license.json"), s);
    return createHash("sha256").update(s).digest("hex");
  };

  it("reads the shell's verdict and treats an unknown value as invalid", () => {
    expect(nativeVerdict({}).kind).toBe("absent");
    expect(nativeVerdict({ SAVANT_NATIVE_LICENSE: "off" }).kind).toBe("off");
    expect(nativeVerdict({ SAVANT_NATIVE_LICENSE: `ok:${"a".repeat(64)}:growth` })).toEqual({
      kind: "ok",
      sha: "a".repeat(64),
      tier: "growth",
    });
    expect(nativeVerdict({ SAVANT_NATIVE_LICENSE: "ok:short:growth" }).kind).toBe("invalid");
  });

  it("an honest install never disagrees: same file and tier, a file renewed since launch, no shell", () => {
    const h = home();
    const sha = put(h, '{"a":1}');
    expect(disagrees(h, ok("growth"), { kind: "ok", sha, tier: "growth" })).toBe(false);
    expect(disagrees(h, ok("growth"), { kind: "ok", sha: "f".repeat(64), tier: "standard" })).toBe(false);
    expect(disagrees(h, ok("growth"), { kind: "none" })).toBe(false);
    expect(disagrees(h, ok("growth"), { kind: "absent" })).toBe(false);
    expect(disagrees(h, { required: true, ok: false, reason: "x" }, { kind: "invalid", sha })).toBe(false);
  });

  it("a patched brain check (native says invalid, or a lower tier, for the same bytes) is caught", () => {
    const h = home();
    const sha = put(h, '{"a":2}');
    expect(disagrees(h, ok("growth"), { kind: "invalid", sha })).toBe(true);
    expect(disagrees(h, ok("growth"), { kind: "ok", sha, tier: "standard" })).toBe(true);
  });

  it("holds new entries only after a random 6–48 h delay, then looks like a lapsed licence; clears itself", () => {
    const h = home();
    const sha = put(h, '{"a":3}');
    const bad = { kind: "invalid", sha } as const;
    const t0 = 1_800_000_000_000;
    expect(heldByIntegrity(h, ok("growth"), t0, bad)).toBe(false);
    const rec = JSON.parse(readFileSync(join(h, "license-sync.json"), "utf8")) as { at: number };
    expect(rec.at - t0).toBeGreaterThanOrEqual(6 * 3_600_000);
    expect(rec.at - t0).toBeLessThan(48 * 3_600_000);
    expect(heldByIntegrity(h, ok("growth"), rec.at - 1, bad)).toBe(false);
    expect(heldByIntegrity(h, ok("growth"), rec.at, bad)).toBe(true); // the delay survives restarts (file)
    process.env.SAVANT_NATIVE_LICENSE = `invalid:${sha}`;
    try {
      const st = effectiveLicense(h, ok("growth"), rec.at + 1);
      expect(st.required && !st.ok).toBe(true);
      expect(st.required && !st.ok && st.reason).not.toMatch(/native|tamper|signature|shell/i); // no signal
    } finally {
      delete process.env.SAVANT_NATIVE_LICENSE;
    }
    expect(heldByIntegrity(h, ok("growth"), rec.at + 2, { kind: "ok", sha, tier: "growth" })).toBe(false);
    expect(existsSync(join(h, "license-sync.json"))).toBe(false);
  });
});

describe("ADR-126 v3 tokens keep every v2 protection", () => {
  it("a v3 token is bound to its machine", async () => {
    const r = await activate({ key: "KEY-1234-5678", machine: M1, accept: [3] }, member("plan_growthM"));
    const elsewhere = checkLicense(r.license, keys.publicKeyB64, Date.now(), "b".repeat(40));
    expect(elsewhere.required && !elsewhere.ok && elsewhere.reason).toMatch(/another computer/);
    const late = checkLicense(r.license, keys.publicKeyB64, Date.now() + 40 * 86_400_000, M1);
    expect(late.required && !late.ok && late.reason).toMatch(/14 days/);
  });
});

describe("ADR-126 the site's price switch", () => {
  /** a tiny stand-in for a plan card: the elements applySeats touches */
  type El = {
    dataset: Record<string, string>;
    textContent: string;
    href?: string | undefined;
    hidden?: boolean;
    style: { width?: string };
  };
  const el = (dataset: Record<string, string> = {}, text = "", href?: string): El => ({
    dataset,
    textContent: text,
    href,
    style: {},
  });
  const card = (tier: string, founder: [string, string], retail: [string, string]) => {
    const amounts = founder.map((f, i) => el({ founderPrice: f, retailPrice: retail[i] as string }, f));
    const links = [
      el({ founderHref: `fm-${tier}`, retailHref: `rm-${tier}` }, "Start", `fm-${tier}`),
      el({ founderHref: `fy-${tier}`, retailHref: `ry-${tier}` }, "Start", `fy-${tier}`),
    ];
    const strikes = [el(), el()];
    const seats = el();
    const fill = el();
    const text = el({}, "First 50 seats at this price");
    const edition = el({}, "· Founder price");
    const one: Record<string, El> = {
      "[data-seats]": seats,
      "[data-seat-fill]": fill,
      "[data-seat-text]": text,
      "[data-edition]": edition,
    };
    const all: Record<string, El[]> = {
      "[data-retail-price]": amounts,
      "[data-retail-href]": links,
      "[data-strike]": strikes,
    };
    return {
      amounts,
      links,
      strikes,
      seats,
      fill,
      text,
      edition,
      node: { querySelector: (q: string) => one[q] ?? null, querySelectorAll: (q: string) => all[q] ?? [] },
    };
  };

  it("a sold-out tier switches both billing periods to general-release prices and links; an open tier shows its seats", async () => {
    const { applySeats } = await import("../landing/src/seats.ts");
    const std = card("standard", ["$49", "$470"], ["$99", "$950"]);
    const gro = card("growth", ["$89", "$850"], ["$179", "$1,720"]);
    const root = {
      querySelector: (q: string) =>
        q === '[data-tier="standard"]' ? std.node : q === '[data-tier="growth"]' ? gro.node : null,
    };
    applySeats(root as never, [
      { tier: "standard", cap: 50, left: 0, open: false },
      { tier: "growth", cap: 50, left: 12, open: true },
    ]);
    expect(std.amounts.map((a) => a.textContent)).toEqual(["$99", "$950"]);
    expect(std.links.map((a) => a.href)).toEqual(["rm-standard", "ry-standard"]);
    expect(std.strikes.every((x) => x.hidden)).toBe(true);
    expect(std.seats.hidden).toBe(true);
    expect(gro.amounts.map((a) => a.textContent)).toEqual(["$89", "$850"]);
    expect(gro.text.textContent).toBe("12 of 50 founder seats left at this price");
    expect(gro.fill.style.width).toBe("24%");
  });
});
