import { describe, expect, it } from "vitest";
import { scrub, scrubText } from "../local/scrub.ts";

/**
 * ADR-122: raw secrets injected into logs, config and doctor text never survive the bug reporter's scrubber.
 * Every value below is a made-up fixture with the real shape of its kind.
 */
const SECRETS: Record<string, string> = {
  // assembled at runtime so secret scanners don't mistake this test for a leak
  gemini: ["AIza", "SyD3x4mPl3F1xTuR3n0tR34lK3yAbCdEf12"].join(""),
  geminiNew: "AQ.Ab8RN6Lx3mPlEf1xTuRe0nLyNoTrEaL",
  groq: "gsk_f1XtUrE0nLyN0tReAlK3y9876543210abcd",
  openrouter: "sk-or-v1-0123456789abcdef0123456789abcdef0123456789abcdef",
  anthropic: "sk-ant-api03-F1xTuRe_0nLy-N0tReAl-K3yAbCdEfGhIjKl",
  openai: "sk-proj-F1xTuRe0nLyN0tReAlK3yAbCdEfGhIjKlMn",
  nvidia: "nvapi-F1xTuRe0nLyN0tReAlK3yAbCdEfGhIjKl",
  huggingface: "hf_F1xTuRe0nLyN0tReAlK3yAbCdEfGh",
  github: "ghp_F1xTuRe0nLyN0tReAlK3yAbCdEfGhIjKl",
  alpacaKeyId: "PKF1XTUR30NLYN0TR3AL",
  alpacaSecret: "Fx9tUr3OnLyN0tR3aLs3cR3tK3yAbCdEfGhIjKlMn",
  whopApi: "apik_F1xTuRe0nLyN0tReAlK3y",
  licence: "SVNT-8F2A-Q9ZK-77XD",
  licenceToken: [
    "eyJhbGciOiJFZERTQSJ9",
    "eyJtYWNoaW5lIjoiYWJjIiwiZXhwIjo5OTk5fQ",
    "c2lnbmF0dXJlX2ZpeHR1cmVfb25seQ",
  ].join("."),
  bearer: "Bearer F1xTuRe0nLyN0tReAlT0k3n",
  discordHook: "https://discord.com/api/webhooks/123456789012345678/F1xTuRe0nLyN0tReAl-T0k3n",
  ntfy: "https://ntfy.sh/savant-alerts-f1xture-topic",
  urlToken: "https://example.com/feed?token=F1xTuRe0nLyN0tReAl&x=1",
  account: "PA3F1XTURE09",
  email: "jane.doe@example.com",
  ip: "203.0.113.42",
  privateKey: "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIF1xTuRe0nLy\n-----END PRIVATE KEY-----",
};
const ctx = { home: "/Users/janedoe", savantHome: "/Users/janedoe/.savant" };

describe("bug report scrubber (ADR-122)", () => {
  it.each(Object.entries(SECRETS))("removes a %s from free text", (_, secret) => {
    const line = `2026-11-09T10:00:00Z ERROR request failed with ${secret} (retrying)`;
    const out = scrubText(line, ctx);
    expect(out).not.toContain(secret);
    // no recognisable fragment either (≥ 10 characters of the secret's tail)
    const core = secret.replace(/^.*?[_./-]/, "").slice(-12);
    if (core.length >= 10) expect(out).not.toContain(core);
    expect(out).toContain("ERROR request failed");
  });

  it("turns the user's name in paths into $HOME and the Savant home into $SAVANT_HOME", () => {
    const out = scrubText(
      "open /Users/janedoe/.savant/hot.sqlite; log C:\\Users\\JaneDoe\\AppData\\x; /home/jane/.cache; /Users/janedoe/Documents",
      ctx,
    );
    expect(out).toBe("open $SAVANT_HOME/hot.sqlite; log $HOME\\AppData\\x; $HOME/.cache; $HOME/Documents");
    expect(out.toLowerCase()).not.toContain("jane");
  });

  it("removes money amounts from text", () => {
    const out = scrubText("equity $54.20, cash 1,234.56 USD, loss -$1.35", ctx);
    expect(out).not.toMatch(/54\.20|1,234\.56|1\.35/);
  });

  it("keeps what a report needs: hashes, versions, times, symbols, rungs and error text", () => {
    const head = "9f2c1d0e8b7a6f5e4d3c2b1a09f8e7d6c5b4a3928170615f4e3d2c1b0a998877";
    const line = `v0.2.0 BTC/USD rung R1 breaker GREEN chain ${head} at 2026-11-09T10:00:00Z model gemini-2.5-flash-lite: 429`;
    expect(scrubText(line, ctx)).toBe(line);
  });

  it("scrubs a whole config-shaped object: secret fields, money fields and identities", () => {
    const cfg = {
      mode: "paper",
      keys: {
        ALPACA_PAPER_KEY_ID: SECRETS.alpacaKeyId,
        ALPACA_PAPER_SECRET: SECRETS.alpacaSecret,
        GEMINI_API_KEY: SECRETS.gemini,
      },
      keys_set: ["GEMINI_API_KEY"],
      endpoints: [
        { name: "My Groq", key: SECRETS.groq, key_set: true, url: "https://api.groq.com/openai/v1" },
      ],
      discord: { webhook: SECRETS.discordHook },
      license: { key: SECRETS.licence, token: SECRETS.licenceToken, machine_id: "a".repeat(40), ok: true },
      accounts: [
        {
          account: "PAPER",
          equityUsd: 54.2,
          hwmUsd: 60,
          rung: "R1",
          breaker: "GREEN",
          account_number: SECRETS.account,
        },
      ],
      reply_to: SECRETS.email,
      note: `my key ${SECRETS.openai} stopped working, see /Users/janedoe/.savant/logs/daemon.log`,
    };
    const out = scrub(cfg, ctx);
    const text = JSON.stringify(out);
    for (const s of Object.values(SECRETS)) expect(text).not.toContain(s);
    expect(text).not.toContain("54.2");
    expect(text).not.toContain("janedoe");
    expect(out.keys_set).toEqual(["GEMINI_API_KEY"]); // which keys are set is useful, and not secret
    expect(out.endpoints[0]?.key_set).toBe(true);
    expect(out.license.ok).toBe(true);
    expect(out.accounts[0]).toMatchObject({ account: "PAPER", rung: "R1", breaker: "GREEN" });
    expect(out.note).toContain("$SAVANT_HOME/logs/daemon.log");
    expect(() => JSON.parse(text)).not.toThrow();
  });

  it("is idempotent and never grows a secret back", () => {
    const once = scrubText(Object.values(SECRETS).join(" | "), ctx);
    expect(scrubText(once, ctx)).toBe(once);
  });
});
