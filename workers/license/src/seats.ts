import { type Env, type Fetch, json, type Membership, planOf, whop } from "./common.ts";

/**
 * ADR-126: the founding cohort. Each paid tier sells its first 50 seats at the founder price (monthly and yearly
 * together), then the site switches that tier to the general-release price.
 *
 * Two layers keep the cap:
 *   - Whop itself: every founder plan has a stock, so checkout refuses once it reaches 0 (the hard limit);
 *   - this file: `syncFounderStock` (cron) sets both founder plans of a tier to the seats the tier has left, so monthly
 *     and yearly share one cap of 50, and `GET /v1/seats` tells the site which price to show.
 * A seat is taken by a current member (trialing, active, past due or completed); a trial cancelled before it pays
 * frees its seat.
 */

export interface FounderTier {
  tier: "standard" | "growth";
  cap: number;
  /** founder plans (monthly, yearly) that share the cap */
  plans: string[];
}

const TAKEN = ["trialing", "active", "past_due", "completed"];

/** `standard:plan_a|plan_b,growth:plan_c|plan_d` → tiers. Unknown names and empty parts are ignored. */
export function founderTiers(env: Env): FounderTier[] {
  const cap = Number(env.FOUNDER_SEATS ?? 50);
  return (env.FOUNDER_PLANS ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .flatMap((part) => {
      const [tier, plans] = part.split(":");
      if ((tier !== "standard" && tier !== "growth") || !plans) return [];
      const ids = plans.split("|").filter((p) => /^plan_[A-Za-z0-9]{6,30}$/.test(p));
      return ids.length ? [{ tier, cap: Number.isFinite(cap) && cap > 0 ? cap : 50, plans: ids }] : [];
    });
}

/** Current members on one plan (at most `limit`; the cap is small, so a few pages at most). */
export async function membersOn(env: Env, f: Fetch, plan: string, limit = 500): Promise<number> {
  let n = 0;
  let after = "";
  for (let page = 0; page < 10 && n < limit; page++) {
    const q = new URLSearchParams({ first: "100" });
    q.append("variant_ids", plan); // Whop's current name for plans (plan_ids is ignored by the v1 API)
    for (const s of TAKEN) q.append("statuses", s);
    if (env.WHOP_ACCOUNT_ID) q.set("account_id", env.WHOP_ACCOUNT_ID);
    if (after) q.set("after", after);
    const r = await whop(env, f, "GET", `/memberships?${q}`);
    if (!r.ok) throw new Error(`whop ${r.status}`);
    const d = (await r.json()) as {
      data?: Membership[];
      page_info?: { has_next_page?: boolean; end_cursor?: string | null };
    };
    // count only what really matches, in case a filter is ignored upstream
    n += (d.data ?? []).filter((m) => planOf(m) === plan && TAKEN.includes(m.status)).length;
    if (!d.page_info?.has_next_page || !d.page_info.end_cursor) break;
    after = d.page_info.end_cursor;
  }
  return n;
}

export interface SeatState {
  tier: string;
  cap: number;
  taken: number;
  left: number;
  open: boolean;
}

export async function seatState(env: Env, f: Fetch): Promise<SeatState[]> {
  const out: SeatState[] = [];
  for (const t of founderTiers(env)) {
    let taken = 0;
    for (const p of t.plans) taken += await membersOn(env, f, p);
    const left = Math.max(0, t.cap - taken);
    out.push({ tier: t.tier, cap: t.cap, taken, left, open: left > 0 });
  }
  return out;
}

/** GET /v1/seats: public, cached for two minutes. On an upstream failure the founder price stays shown (Whop's stock
 * is still the hard limit), so a Whop outage never shows a customer the higher price by mistake. */
export async function seatsRoute(env: Env, f: Fetch): Promise<Response> {
  try {
    const tiers = await seatState(env, f);
    const r = json({
      ok: true,
      tiers: tiers.map(({ tier, cap, left, open }) => ({ tier, cap, left, open })),
    });
    r.headers.set("cache-control", "public, max-age=120");
    return r;
  } catch {
    const r = json({ ok: false, tiers: [] }, 200);
    r.headers.set("cache-control", "public, max-age=30");
    return r;
  }
}

/** Cron: set every founder plan's stock to the seats its tier has left, so monthly and yearly share one cap. */
export async function syncFounderStock(
  env: Env,
  f: Fetch,
): Promise<{ tier: string; left: number; ok: boolean }[]> {
  const res: { tier: string; left: number; ok: boolean }[] = [];
  const states = await seatState(env, f);
  for (const t of founderTiers(env)) {
    const left = states.find((s) => s.tier === t.tier)?.left ?? 0;
    let ok = true;
    for (const p of t.plans) {
      const r = await whop(env, f, "PATCH", `/plans/${p}`, { stock: left, unlimited_stock: false });
      ok &&= r.ok;
    }
    res.push({ tier: t.tier, left, ok });
  }
  return res;
}
