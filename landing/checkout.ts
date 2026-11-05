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

export const PLANS = {
  monthly: {
    price: "$35",
    per: "month",
    url: `${W}/checkout/${SANDBOX ? "plan_UfvJ9u4WKuMeQ" : "plan_4bBHwmIccRi3d"}`,
  },
  yearly: {
    price: "$299",
    per: "year",
    url: `${W}/checkout/${SANDBOX ? "plan_3b0KMg9drJ65j" : "plan_1uDX0TPE2wKea"}`,
  },
  demo: { url: `${W}/checkout/${SANDBOX ? "plan_KiWjiwzlAB9Wd" : "plan_YlojATUwHM5Um"}` },
} as const;

export const TRIAL_DAYS = 7;

/** The launch pricing's name (operator, 2026-11-02): early customers buy the Founder edition while launch settles. */
export const EDITION = "Founder edition";

/** Where customers find their licence key, downloads and billing (Whop's own account page). */
export const ORDERS_URL = `${W}/@me/settings/orders`;
