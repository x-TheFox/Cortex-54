import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { shouldAutoKeychain } from "../local/keychain.ts";
import { install, plan, uninstall } from "../local/service.ts";
import { doctrineViolations } from "../src/contracts/doctrine.ts";
import { Brain } from "../src/cortex/Brain.ts";
import { HOT_SCHEMA } from "../src/cortex/hot-schema.ts";
import { readiness } from "../src/cortex/readiness.ts";
import { NullNotifier } from "../src/discord/notifier.ts";
import { InboxNotifier, readFeed } from "../src/notify/inbox.ts";
import { PushNotifier } from "../src/notify/push.ts";
import { constitution, doctrine, doctrineWith } from "./helpers.ts";
import { FakeBroker, FakeMarketData, Market } from "./sim/FakeBroker.ts";
import { memoryD1, memorySql } from "./sim/sqlite.ts";

/** Finish pass: features the audit marked as covered only partly, each with the missing assertion. */

describe("F-072 FEED", () => {
  it("keeps at most `keep` cards and nothing older than the age limit", async () => {
    const sql = memorySql();
    for (const s of HOT_SCHEMA) sql.exec(s);
    let now = 1_000_000;
    const inbox = new InboxNotifier(sql, new NullNotifier(), () => now, 5, 10_000);
    for (let i = 0; i < 120; i++) {
      now += 100;
      await inbox.post("briefs", { content: `card ${i}` });
    }
    const feed = readFeed(sql, { limit: 200 });
    expect(feed.length).toBeLessThanOrEqual(5 + 50); // pruned every 50 writes
    expect(feed.every((f) => f.ts >= now - 10_000)).toBe(true);
    expect(feed[0]?.msg.content).toBe("card 119");
  });

  it("the cockpit renders card text as text, never as HTML", () => {
    for (const f of ["web/src/feed.tsx", "web/src/assize.tsx", "web/src/engine.tsx", "web/src/support.tsx"])
      if (existsSync(f)) expect(readFileSync(f, "utf8")).not.toContain("dangerouslySetInnerHTML");
  });
});

describe("F-112 phone push", () => {
  it("sends only to the topic URL, with no credentials, and only the channels meant for a phone", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const push = new PushNotifier(
      new NullNotifier(),
      "https://ntfy.sh/savant-test-topic",
      () => undefined,
      async (url, init) => {
        calls.push({ url, headers: init?.headers as Record<string, string> });
        return new Response("ok");
      },
    );
    await push.post("alarms", {
      embeds: [{ title: "PAPER breaker GREEN → YELLOW", description: "drawdown 3.1%" }],
    });
    await push.post("briefs", { content: "a daily brief stays in the app" });
    await push.post("court", { embeds: [{ title: "Opening statement" }] }); // court only pushes rulings
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://ntfy.sh/savant-test-topic");
    const keys = Object.keys(calls[0]?.headers ?? {}).map((k) => k.toLowerCase());
    expect(keys).not.toContain("authorization");
    expect(keys.sort()).toEqual(["priority", "tags", "title"]);
  });
});

describe("F-084 keychain by default on the desktop", () => {
  it("moves keys to the system keychain once, unless the user already chose", () => {
    expect(shouldAutoKeychain({ secret_store: "file" })).toBe(true);
    expect(shouldAutoKeychain({ secret_store: "file", secret_store_chosen: true })).toBe(false);
    expect(shouldAutoKeychain({ secret_store: "keychain" })).toBe(false);
  });
});

describe("F-101 background service", () => {
  it("install writes the unit and uninstall removes it (Linux plan, enable/disable stubbed)", () => {
    const home = mkdtempSync(join(tmpdir(), "svc-"));
    const p = plan(
      "linux",
      ["/usr/bin/node", "/opt/savant/cortexd.mjs"],
      { CORTEX_HOME: join(home, ".savant") },
      home,
    );
    const quiet = { ...p, enable: [], disable: [] };
    expect(install(quiet).some((x) => x.startsWith("wrote"))).toBe(true);
    expect(p.file && existsSync(p.file)).toBe(true);
    expect(readFileSync(p.file as string, "utf8")).toContain("/opt/savant/cortexd.mjs");
    expect(uninstall(quiet).some((x) => x.startsWith("removed"))).toBe(true);
    expect(existsSync(p.file as string)).toBe(false);
  });
  it("macOS uses a LaunchAgent named com.savant.daemon", () => {
    const p = plan("darwin", ["/x/node", "/x/cortexd.mjs"], { CORTEX_HOME: "/h/.savant" }, "/h");
    expect(p.file).toBe("/h/Library/LaunchAgents/com.savant.daemon.plist");
    expect(p.content).toContain("<string>/x/cortexd.mjs</string>");
  });
});

describe("F-135 first-run warm-up", () => {
  it("before the first scan finishes, the ready banner says so in plain words", () => {
    const r = readiness({
      killed: false,
      license: { required: false, ok: true },
      realAccount: true,
      termsAccepted: true,
      modelsOk: true,
      account: null,
      warmingUp: true,
    });
    expect(r.ready).toBe(false);
    expect(r.headline).toBe("Getting ready");
    expect(r.detail).toMatch(/first market scan is running.*within a few minutes/);
  });
});

describe("F-130 the LIVE gate is advice, not a block (ADR-083)", () => {
  it("status shows the gate's verdict, and RATIFY works even when the gate fails", () => {
    let now = Date.UTC(2026, 10, 9, 12);
    const market = new Market(() => now);
    const sql = memorySql();
    for (const s of HOT_SCHEMA) sql.exec(s);
    const d = doctrineWith((x) => {
      const live = x.accounts.LIVE as { enabled?: boolean } | undefined;
      if (live) live.enabled = true;
    });
    const brain = new Brain({
      sql,
      d: d ?? doctrine,
      c: constitution,
      brokers: { PAPER: new FakeBroker(market, 54, () => now), LIVE: new FakeBroker(market, 54, () => now) },
      market: new FakeMarketData(market),
      notifier: new NullNotifier(),
      d1: memoryD1(),
      readKillFlag: async () => false,
      now: () => now,
      clef: null,
      llm: null,
      dispatcher: null,
      scar: null,
      clairic: null,
    });
    brain.init({ test: true });
    sql.exec(
      "INSERT INTO settings (key, value, updated_at) VALUES ('live_gate', ?, 0)",
      JSON.stringify({ at: now, rows: [{ criterion: "(b) ≥30 days", status: "FAIL", value: "3 days" }] }),
    );
    expect(brain.status().liveGate?.rows[0]).toMatchObject({ status: "FAIL" });
    expect(brain.setDial("LIVE", 3, "owner", true)).toMatch(/RATIFY recorded/);
    now += 11 * 60_000;
    expect(brain.setDial("LIVE", 3, "owner", true)).toMatch(/Stop 3/);
  });
});

describe("F-002 doctrine can only tighten the constitution", () => {
  const loosen: [string, (d: typeof doctrine, h: typeof constitution.hard_limits) => void][] = [
    [
      "max_positions",
      (d, h) => {
        if (d.rungs.R1) d.rungs.R1.max_positions = h.max_concurrent_positions + 1;
      },
    ],
    [
      "red_daily_loss",
      (d, h) => {
        d.breakers.red_daily_loss = h.max_daily_loss_pct + 0.01;
      },
    ],
    [
      "red_drawdown",
      (d, h) => {
        d.breakers.red_drawdown = h.red_breaker_max_drawdown_pct + 0.01;
      },
    ],
    [
      "unlock hours",
      (d, h) => {
        d.breakers.paper_auto_unlock_hours = h.paper_red_auto_unlock_min_hours - 1;
      },
    ],
    [
      "ATR multiple",
      (d, h) => {
        d.sizing.min_stop_atr_multiple = h.min_stop_atr_multiple - 0.1;
      },
    ],
    [
      "hard-stop fraction",
      (d, h) => {
        d.budgets.hard_stop_fraction = h.free_tier_hard_stop_fraction + 0.01;
      },
    ],
  ];
  for (const [name, f] of loosen)
    it(`loosening ${name} fails the build gate`, () => {
      const d = structuredClone(doctrine);
      f(d, constitution.hard_limits);
      expect(doctrineViolations(d, constitution).length).toBeGreaterThan(0);
    });
  it("the shipped doctrine passes", () => expect(doctrineViolations(doctrine, constitution)).toEqual([]));
});

describe("desktop shell rules (F-093/F-094/F-097, RULE-383/409; behaviour tests are cargo tests in desktop/src-tauri)", () => {
  const rs = readFileSync("desktop/src-tauri/src/lib.rs", "utf8");
  it("an update installs only from the tray's update click", () => {
    expect(rs.match(/download_and_install/g)).toHaveLength(1);
    const click = rs.indexOf('"update" if !packaged()');
    const install = rs.indexOf("download_and_install");
    expect(click).toBeGreaterThan(0);
    expect(install).toBeGreaterThan(click);
    expect(install - click).toBeLessThan(1500);
  });
  it("the brain stops when the app quits; closing the window only hides it; kill and re-arm call the brain", () => {
    expect(rs).toMatch(/RunEvent::Exit[\s\S]{0,200}c\.kill\(\)/);
    expect(rs).toMatch(/CloseRequested[\s\S]{0,120}window\.hide\(\)/);
    expect(rs).toMatch(/"kill" => \{[\s\S]{0,120}cortex_cmd\(&p, &\["kill", "tray"\]\)/);
    expect(rs).toMatch(/"rearm" => \{[\s\S]{0,120}cortex_cmd\(&p, &\["rearm"\]\)/);
  });
  it("a tampered bundle never runs, not even for a tray command; the release build fails without the bundle", () => {
    expect(rs).toMatch(
      /if integrity_ok\(p\) \{[\s\S]{0,120}\} else \{\s*c\.args\(\["-e", "process\.exit\(3\)"\]\)/,
    );
    expect(readFileSync("desktop/src-tauri/build.rs", "utf8")).toMatch(/Err\(_\) if release => panic!/);
  });
  it("the bundled Node runtime is pinned by sha256 for every platform and checked after download", () => {
    const f = readFileSync("scripts/fetch-node-runtime.ts", "utf8");
    expect(f.match(/sha256: "[0-9a-f]{64}"/g)?.length).toBeGreaterThanOrEqual(5);
    expect(f).toMatch(/createHash\("sha256"\)/);
  });
  it("the release workflow runs the desktop cargo tests on every platform", () => {
    expect(readFileSync(".github/workflows/release.yml", "utf8")).toMatch(
      /cargo test --lib --target \$\{\{ matrix\.target \}\}/,
    );
  });
});

describe("copy fixes the audit made without a test", () => {
  const flat = (f: string) =>
    readFileSync(f, "utf8")
      .replace(/\{" "\}/g, " ")
      .replace(/\s+/g, " ");
  it("F-069 / SAV-MKT-001: onboarding says only news-driven trades go to the AI court; rules find the rest", () => {
    const o = flat("web/src/onboarding.tsx");
    expect(o).toContain("rule-based strategies find setups, news-driven trades are argued by two AI models");
    expect(o).not.toMatch(/argues every trade/);
  });
  it("F-119 / SAV-HUB-010: the community page never claims a record can't be deleted, and says what it doesn't prove", () => {
    const c = flat("landing/src/community-page.ts");
    expect(c).not.toMatch(/quietly deleted|can't be (edited|deleted)/);
    expect(c).toContain("doesn't prove the broker fills were real or that every trade was published");
  });
});

describe("F-087 / RULE-408 reset", () => {
  it("deletes the Savant home and its keychain item, and nothing else", async () => {
    const { wipeHome } = await import("../local/wipe.ts");
    const { newConfig, saveConfig } = await import("../local/config.ts");
    const root = mkdtempSync(join(tmpdir(), "wipe-"));
    const home = join(root, ".savant");
    saveConfig(newConfig("demo"), home);
    writeFileSync(join(root, "neighbour.txt"), "keep me");
    const deleted: string[] = [];
    const secrets = { get: () => null, set: () => undefined, del: (a: string) => void deleted.push(a) };
    wipeHome(home, secrets as never);
    expect(existsSync(home)).toBe(false);
    expect(deleted).toHaveLength(1);
    expect(readFileSync(join(root, "neighbour.txt"), "utf8")).toBe("keep me");
  });
  it("refuses a folder that isn't a Savant home", async () => {
    const { wipeHome } = await import("../local/wipe.ts");
    const dir = mkdtempSync(join(tmpdir(), "notsavant-"));
    writeFileSync(join(dir, "important.doc"), "x");
    expect(() => wipeHome(dir, { del: () => undefined } as never)).toThrow(/doesn't look like a Savant home/);
    expect(existsSync(join(dir, "important.doc"))).toBe(true);
  });
  it("the reset path never talks to the broker", () => {
    const w = readFileSync("local/wipe.ts", "utf8");
    expect(w).not.toMatch(/broker|alpaca|fetch\(/i);
  });
});

describe("workflows and docs (F-099, F-120, F-125)", () => {
  const wf = (n: string) => readFileSync(`.github/workflows/${n}.yml`, "utf8");
  const triggers = (s: string) =>
    [...(s.split(/^on:\s*$/m)[1]?.split(/^\S/m)[0] ?? "").matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1]);
  it("F-125 (ADR-124): batch and safety workflows run only when the operator starts them; deploy only from main", () => {
    for (const n of ["canary", "governor", "kill-switch", "research", "watchdog"]) {
      expect(triggers(wf(n)), n).toEqual(["workflow_dispatch"]);
      expect(wf(n)).not.toMatch(/^\s*schedule:/m);
    }
    expect(wf("ci")).toMatch(
      /deploy:[\s\S]*?if: github\.ref == 'refs\/heads\/main' && github\.event_name == 'push'/,
    );
  });
  it("F-099: the release builds all five platforms, ships latest.json, and makes updater files only when signed", () => {
    const r = wf("release");
    for (const t of [
      "aarch64-apple-darwin",
      "x86_64-apple-darwin",
      "x86_64-unknown-linux-gnu",
      "aarch64-unknown-linux-gnu",
      "x86_64-pc-windows-msvc",
    ])
      expect(r).toContain(`target: ${t}`);
    expect(r).toMatch(/gh release upload [^\n]*latest\.json/);
    expect(r).toMatch(/createUpdaterArtifacts: signed/);
  });
  it("F-120: every buyer doc fills all its tokens from the shipped config", async () => {
    const { fillDocVars } = await import("../scripts/build-docs.ts");
    const { docsVars } = await import("../scripts/docs-vars.ts");
    const vars = docsVars();
    const { readdirSync } = await import("node:fs");
    const pages = readdirSync("landing/docs").filter((f) => f.endsWith(".md"));
    expect(pages.length).toBeGreaterThanOrEqual(10);
    for (const p of pages) {
      const out = fillDocVars(readFileSync(`landing/docs/${p}`, "utf8"), vars, p);
      expect(out).not.toMatch(/%%[A-Z0-9_]+%%/);
    }
    expect(vars.CRYPTO_MIN).toBe("$250");
  });
});

describe("F-108 the LAB brain is cloud-only", () => {
  it("the local runtime never builds a LAB brain or a LAB broker", () => {
    const rt = readFileSync("local/runtime.ts", "utf8");
    expect(rt).not.toMatch(/LabCortex|lab\.ts|LAB_ALPACA|accounts\.LAB/);
  });
});

describe("F-076 settings changed outside the app apply live", () => {
  it("reloads once per real change, not for the app's own saves, and not mid-reload", async () => {
    const { ConfigWatch } = await import("../local/config-watch.ts");
    const { loadConfig, newConfig, saveConfig } = await import("../local/config.ts");
    const home = mkdtempSync(join(tmpdir(), "watch-"));
    const cfg = newConfig("demo");
    saveConfig(cfg, home);
    let reloads = 0;
    let busy = false;
    const w = new ConfigWatch(
      home,
      loadConfig(home) ?? cfg,
      () => reloads++,
      () => busy,
    );
    expect(w.check()).toBe(false); // nothing new
    saveConfig({ ...cfg, port: cfg.port + 1 }, home); // e.g. `savant setup --set port=…`
    expect(w.check()).toBe(true);
    expect(w.check()).toBe(false); // same content again
    const own = { ...cfg, port: cfg.port + 2 };
    saveConfig(own, home);
    w.mark(loadConfig(home) ?? own); // the app saved it itself
    expect(w.check()).toBe(false);
    busy = true;
    saveConfig({ ...cfg, port: cfg.port + 3 }, home);
    expect(w.check()).toBe(false);
    busy = false;
    expect(w.check()).toBe(true);
    expect(reloads).toBe(2);
    writeFileSync(join(home, "config.json"), "{ half-written");
    expect(w.check()).toBe(false);
  });
});
