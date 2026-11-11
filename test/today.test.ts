import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StatusView } from "../web/src/api.ts";
import { Today } from "../web/src/today.tsx";

/** F-074: the TODAY sentence says, in plain words, what the robot has, holds and whether anything needs the owner. */
const status = (over: Record<string, unknown> = {}) =>
  ({
    accounts: [
      {
        account: "PAPER",
        configured: true,
        equityUsd: 1_012.5,
        startUsd: 1_000,
        mode: "NORMAL",
        positions: [{ symbol: "BTC/USD" }, { symbol: "NVDA" }],
        ...over,
      },
    ],
  }) as unknown as StatusView;
const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");

describe("F-074 TODAY sentence", () => {
  it("money, change since the start, what it holds, and that nothing needs you", () => {
    const t = text(
      renderToStaticMarkup(createElement(Today, { s: status(), e: null, now: 0, goFeed: () => {} })),
    );
    expect(t).toContain("The robot has $1,012.50");
    expect(t).toContain("(+$12.50 since it started with $1,000.00)");
    expect(t).toContain("It holds BTC/USD, NVDA.");
    expect(t).toContain("Nothing needs you.");
  });
  it("a loss reads as a minus, paused says so, and a warning asks for a look", () => {
    const e = { warnings: [{ title: "Broker stop missing" }], cautions: [] } as never;
    const t = text(
      renderToStaticMarkup(
        createElement(Today, {
          s: status({ equityUsd: 990, positions: [], mode: "PAUSED" }),
          e,
          now: 0,
          goFeed: () => {},
        }),
      ),
    );
    expect(t).toContain("(−$10.00 since it started");
    expect(t).toContain("It holds nothing right now.");
    expect(t).toContain("New trades are paused.");
    expect(t).toContain("Needs a look: broker stop missing.");
  });
});
