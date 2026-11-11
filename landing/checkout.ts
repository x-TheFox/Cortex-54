/**
 * Where buying happens (ADR-086): Whop hosts checkout, licence keys and the customer's downloads. Prices live here
 * once and are printed into the page at build time; change them here and on Whop together.
 * Nothing on the page ever links to the source repository or its releases.
 */
// AUDIT (docs/LAB.md (build-time switches) SAVANT_AUDIT_WHOP_SANDBOX): build-time only, read by the site build (Node), never by the
// shipped app. Set to 1 to print the Whop sandbox's checkout links; unset in every production build.
const SANDBOX = typeof process !== "undefined" && process.env?.SAVANT_AUDIT_WHOP_SANDBOX === "1";
const W = SANDBOX ? "https://sandbox.whop.com" : "https://whop.com";

export const CHECKOUT_URL = SANDBOX ? `${W}/checkout/plan_UfvJ9u4WKuMeQ` : "https://whop.com/savant-agent/";

const buy = (live: string, sandbox: string) => `${W}/checkout/${SANDBOX ? sandbox : live}`;
const SB_M = "plan_UfvJ9u4WKuMeQ"; // the sandbox has one monthly and one yearly plan; every tier uses them there
const SB_Y = "plan_3b0KMg9drJ65j";

/**
 * ADR-126: three plans. Standard and Growth are separate products on Whop (Growth is not an add-on); Enterprise is a
 * conversation, not a checkout. The first 50 seats of each paid tier (monthly and yearly together) are the founding
 * cohort at the founder price; after that the site shows the general-release price (`GET /api/v1/seats`, kept honest
 * by Whop's stock on the founder plans). Yearly is about two months free. Change prices here and on Whop together.
 */
export const FOUNDER_SEATS = 50;
export interface Price {
  price: string;
  per: "month" | "year";
  url: string;
}
export interface PaidTier {
  id: "standard" | "growth";
  name: string;
  founder: { monthly: Price; yearly: Price };
  retail: { monthly: Price; yearly: Price };
}
export const TIERS: Record<"standard" | "growth", PaidTier> = {
  standard: {
    id: "standard",
    name: "Standard",
    founder: {
      monthly: { price: "$49", per: "month", url: buy("plan_4bBHwmIccRi3d", SB_M) },
      yearly: { price: "$470", per: "year", url: buy("plan_1uDX0TPE2wKea", SB_Y) },
    },
    retail: {
      monthly: { price: "$99", per: "month", url: buy("plan_MK84RLn9KM18q", SB_M) },
      yearly: { price: "$950", per: "year", url: buy("plan_2Q1MIbyzn2hrH", SB_Y) },
    },
  },
  growth: {
    id: "growth",
    name: "Growth",
    founder: {
      monthly: { price: "$89", per: "month", url: buy("plan_Twph3SbfkfsMZ", SB_M) },
      yearly: { price: "$850", per: "year", url: buy("plan_I2QyuEh3vrFQd", SB_Y) },
    },
    retail: {
      monthly: { price: "$179", per: "month", url: buy("plan_6HPI2gxqvvy3m", SB_M) },
      yearly: { price: "$1,720", per: "year", url: buy("plan_Pj612kuWOPMUp", SB_Y) },
    },
  },
};
/** Enterprise and prop desks: custom terms, an annual contract, a quote after a conversation. */
export const ENTERPRISE = {
  name: "Enterprise",
  guide: "Usually $1,500 to $5,000 a month on an annual contract",
  contact: "/contact/?topic=enterprise",
};

/** Kept for older callers: Standard at the founder price, and the free demo plan. */
export const PLANS = {
  monthly: TIERS.standard.founder.monthly,
  yearly: TIERS.standard.founder.yearly,
  demo: { url: buy("plan_YlojATUwHM5Um", "plan_KiWjiwzlAB9Wd") },
} as const;

export const TRIAL_DAYS = 7;

/** The launch pricing's name (operator, 2026-11-02): early customers buy the Founder edition while launch settles. */
export const EDITION = "Founder edition";

/** Where customers find their licence key, downloads and billing (Whop's own account page). */
export const ORDERS_URL = `${W}/@me/settings/orders`;
