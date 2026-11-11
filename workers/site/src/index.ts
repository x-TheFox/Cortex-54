/**
 * getsavant.pro on Cloudflare Workers static assets (ADR-121). The static site is `landing-dist/`; this Worker runs
 * first and keeps what `landing/vercel.json` used to do on Vercel, then hands everything else to the assets.
 */

interface Service {
  fetch: (req: Request) => Promise<Response>;
}
export interface Env {
  ASSETS: Service;
  /** service bindings: the visitor's own cf-connecting-ip reaches the licence server's and hub's rate limits */
  LICENSE?: Service;
  HUB?: Service;
  DOWNLOADS?: Service;
  /** optional Workers Analytics Engine dataset: one point per page view of a buyer-journey page */
  VIEWS?: { writeDataPoint: (p: { blobs?: string[]; doubles?: number[]; indexes?: string[] }) => void };
}

export type Fetch = (req: Request) => Promise<Response>;

const APEX = "https://getsavant.pro";
const DL = "https://dl.getsavant.pro";

/** Same-origin proxies (the site's pages call these paths; the services live on their own hosts). */
const PROXIES: { prefix: string; origin: string; svc: "LICENSE" | "HUB" }[] = [
  { prefix: "/api/", origin: "https://api.getsavant.pro", svc: "LICENSE" },
  { prefix: "/hub/", origin: "https://hub.getsavant.pro", svc: "HUB" },
];

/** Through the service binding when deployed (keeps the visitor's IP for rate limits), else a plain fetch. */
const call = (svc: Service | undefined, f: Fetch, req: Request) => (svc ? svc.fetch(req) : f(req));

const SECURITY: Record<string, string> = {
  "strict-transport-security": "max-age=63072000; includeSubDomains; preload",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "cross-origin-opener-policy": "same-origin",
  "x-frame-options": "SAMEORIGIN",
  // the page CSP is a meta tag written at build (landing/vite.config.ts csp()); frame-ancestors only works as a header
  "content-security-policy": "frame-ancestors 'self'",
};

/** The buyer journey, in order: which step a page view belongs to (anything else isn't counted). */
export function step(path: string): string | null {
  if (path === "/" || path === "/index.html") return "1-home";
  if (path.startsWith("/demo")) return "2-demo";
  if (path.startsWith("/docs/install")) return "3-install-docs";
  if (path === "/buy") return "4-buy-click";
  if (path.startsWith("/download/")) return "4-download-click";
  if (path.startsWith("/welcome")) return "5-welcome";
  if (path.startsWith("/activate")) return "6-activate";
  if (path.startsWith("/account")) return "7-account";
  if (path.startsWith("/contact")) return "contact";
  return null;
}

function count(env: Env, req: Request, path: string): void {
  const s = step(path);
  if (!s || !env.VIEWS || req.method !== "GET") return;
  // no cookie, no IP, no user agent: only the step, the country (coarse) and whether it came from another site
  const ref = req.headers.get("referer");
  const external = ref ? !ref.startsWith(APEX) : true;
  const country = (req as Request & { cf?: { country?: string } }).cf?.country ?? "XX";
  try {
    env.VIEWS.writeDataPoint({
      indexes: [s],
      blobs: [s, country, external ? "external" : "internal"],
      doubles: [1],
    });
  } catch {
    // counting never breaks a page
  }
}

function withHeaders(r: Response, extra: Record<string, string> = {}): Response {
  const out = new Response(r.body, r);
  for (const [k, v] of Object.entries({ ...SECURITY, ...extra }))
    if (!out.headers.has(k)) out.headers.set(k, v);
  return out;
}

export async function handle(req: Request, env: Env, f: Fetch = (r) => fetch(r)): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  if (url.hostname === "www.getsavant.pro") return Response.redirect(`${APEX}${path}${url.search}`, 301);
  count(env, req, path);

  if (path.startsWith("/download/")) return Response.redirect(`${DL}${path}${url.search}`, 302);
  // the plans first, then checkout from the plan a person picks
  if (path === "/buy" || path === "/buy/") return Response.redirect(`${APEX}/#pricing`, 302);
  if (path === "/updates/latest.json")
    return call(env.DOWNLOADS, f, new Request(`${DL}/updates/latest.json`, req));
  if (path === "/downloads.json") return call(env.DOWNLOADS, f, new Request(`${DL}/info`, req));
  for (const p of PROXIES)
    if (path.startsWith(p.prefix))
      return call(env[p.svc], f, new Request(`${p.origin}/${path.slice(p.prefix.length)}${url.search}`, req));

  const r = await env.ASSETS.fetch(req);
  const immutable = path.startsWith("/assets/") && r.ok;
  return withHeaders(r, immutable ? { "cache-control": "public, max-age=31536000, immutable" } : {});
}

export default { fetch: (req: Request, env: Env) => handle(req, env) };
