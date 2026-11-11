import { describe, expect, it } from "vitest";
import { type Env, handle, step } from "../workers/site/src/index.ts";

/** ADR-121: getsavant.pro on Cloudflare Workers static assets keeps every vercel.json behaviour. */
function env(points: unknown[] = []) {
  const seen: string[] = [];
  const svc = (name: string) => ({
    fetch: async (r: Request) => {
      seen.push(`${name} ${r.method} ${r.url} ip=${r.headers.get("cf-connecting-ip")}`);
      return new Response(name);
    },
  });
  const e: Env = {
    ASSETS: {
      fetch: async (r: Request) => {
        const p = new URL(r.url).pathname;
        return p === "/missing" ? new Response("404 page", { status: 404 }) : new Response(`asset ${p}`);
      },
    },
    LICENSE: svc("license"),
    HUB: svc("hub"),
    DOWNLOADS: svc("downloads"),
    VIEWS: { writeDataPoint: (p) => void points.push(p) },
  };
  return { e, seen };
}
const req = (u: string, init?: RequestInit) => new Request(`https://getsavant.pro${u}`, init);

describe("site Worker (ADR-121)", () => {
  it("sends www to the apex, keeping the path", async () => {
    const r = await handle(new Request("https://www.getsavant.pro/docs/install/?x=1"), env().e);
    expect(r.status).toBe(301);
    expect(r.headers.get("location")).toBe("https://getsavant.pro/docs/install/?x=1");
  });

  it("redirects downloads and buy, proxies api, hub and updates through service bindings", async () => {
    const { e, seen } = env();
    const d = await handle(req("/download/mac"), e);
    expect(d.status).toBe(302);
    expect(d.headers.get("location")).toBe("https://dl.getsavant.pro/download/mac");
    expect((await handle(req("/buy"), e)).headers.get("location")).toBe("https://getsavant.pro/#pricing");
    await handle(
      req("/api/v1/account?k=1", { method: "POST", headers: { "cf-connecting-ip": "1.2.3.4" } }),
      e,
    );
    await handle(req("/hub/v1/leaderboard"), e);
    await handle(req("/updates/latest.json"), e);
    await handle(req("/downloads.json"), e);
    expect(seen).toEqual([
      "license POST https://api.getsavant.pro/v1/account?k=1 ip=1.2.3.4",
      "hub GET https://hub.getsavant.pro/v1/leaderboard ip=null",
      "downloads GET https://dl.getsavant.pro/updates/latest.json ip=null",
      "downloads GET https://dl.getsavant.pro/info ip=null",
    ]);
  });

  it("serves pages with the security headers, immutable assets, and the 404 page", async () => {
    const { e } = env();
    const r = await handle(req("/"), e);
    expect(await r.text()).toBe("asset /");
    expect(r.headers.get("strict-transport-security")).toContain("max-age=63072000");
    expect(r.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
    expect(r.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect((await handle(req("/assets/a.js"), e)).headers.get("cache-control")).toContain("immutable");
    const nf = await handle(req("/missing"), e);
    expect(nf.status).toBe(404);
    expect(nf.headers.get("cache-control")).toBeNull();
  });

  it("counts buyer-journey steps with no cookie, IP or user agent", async () => {
    const points: { blobs?: string[] }[] = [];
    const { e } = env(points);
    await handle(
      req("/", { headers: { "cf-connecting-ip": "9.9.9.9", "user-agent": "UA", cookie: "a=b" } }),
      e,
    );
    await handle(req("/legal/terms.html"), e);
    await handle(req("/download/mac", { headers: { referer: "https://getsavant.pro/" } }), e);
    expect(points.map((p) => p.blobs?.[0])).toEqual(["1-home", "4-download-click"]);
    expect(JSON.stringify(points)).not.toMatch(/9\.9\.9\.9|UA|a=b/);
    expect(points[1]?.blobs?.[2]).toBe("internal");
    expect(step("/welcome/")).toBe("5-welcome");
  });
});
