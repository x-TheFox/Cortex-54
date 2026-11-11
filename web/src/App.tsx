import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type AccountView,
  command,
  consumeLoginHash,
  type SettingsView,
  type StatusView,
  useNow,
  useResource,
} from "./api.ts";
import { AskPage } from "./ask.tsx";
import { drawdown, ecam, rungPlain } from "./ecam.ts";
import { EngineCardDialog } from "./engine.tsx";
import { FeedPage } from "./feed.tsx";
import { FcstPage } from "./forecast.tsx";
import { GUIDE_SEEN_KEY, Guide } from "./guide.tsx";
import { ago, Dial, heat, pct, Trend, usd, utc } from "./instruments.tsx";
import { Onboarding } from "./onboarding.tsx";
import { Opening } from "./opening.tsx";
import { AccountPanel, CourtPanel } from "./overhead.tsx";
import { AcctPage, FunnelPage, GovPage, MemPage, OptPage, StsPage } from "./pages.tsx";
import { SettingsPage } from "./settings.tsx";
import { HelpDialog } from "./support.tsx";
import { TermsGate } from "./terms.tsx";
import { Today } from "./today.tsx";

// ADR-071: the app is the main dashboard; FEED and ASK carry everything Discord used to, SET configures it all.
const PAGES = [
  { id: "ACCT", title: "ACCOUNTS" },
  { id: "FEED", title: "FEED · EVERYTHING THE ROBOT SAYS" },
  { id: "ASK", title: "ASK THE ROBOT" },
  { id: "FUNNEL", title: "FUNNEL · COURT AND REJECTIONS" },
  { id: "MEM", title: "MEMORY" },
  { id: "OPT", title: "OPTIONS SHADOW LAB" },
  { id: "GOV", title: "GOVERNOR" },
  { id: "STS", title: "STATUS" },
  { id: "FCST", title: "FORECAST · KRONOS VS THE ROBOT" },
  { id: "SET", title: "SETTINGS" },
] as const;
type PageId = (typeof PAGES)[number]["id"];

function readPage(): PageId {
  try {
    const v = localStorage.getItem("cortex.sd");
    if (v && PAGES.some((p) => p.id === v)) return v as PageId;
  } catch {
    /* storage unavailable: default page */
  }
  return "ACCT";
}

function AccountColumn({
  a,
  s,
  local = false,
  demo = false,
}: {
  a: AccountView;
  s: StatusView;
  local?: boolean;
  demo?: boolean;
}) {
  if (!a.configured || a.equityUsd === null) {
    const live = a.account === "LIVE";
    return (
      <div className={`acct ${live ? "acct-dormant" : ""}`} data-guide={live ? "live" : undefined}>
        <div className="acct-head">
          <span className="label">{a.account}</span>
          <span className="label dim">{a.account === "LIVE" ? "DORMANT" : "NO DATA"}</span>
        </div>
        <div className={`equity ${live ? "off" : "unknown"}`}>
          <small>$</small>
          {live ? "—" : "XX"}
        </div>
        <div className="dormant">
          {a.account === "LIVE"
            ? "Real money starts only when you RATIFY it. The paper record and the graduation gate are shown first."
            : "Waiting for the first reconciliation."}
        </div>
      </div>
    );
  }
  const dd = drawdown(a);
  const h = heat(a);
  const start = a.startUsd ?? 54;
  const pnl = a.hwmUsd !== null ? a.equityUsd - start : null;
  return (
    <div className="acct">
      <div className="acct-head">
        <span className="label" title={`${a.account} · ${a.rung}`}>
          {demo ? <span className="demo-chip">DEMO · simulated money</span> : a.account} · {rungPlain(a.rung)}
        </span>
        <span className="label dim" title={`Autonomy STOP ${a.autonomyStop}`}>
          {a.autonomyStop === 0 ? "Switched off" : "Trades by itself"}
        </span>
      </div>
      <div data-guide="equity">
        <div className={`equity ${a.breaker === "RED" ? "red" : ""}`}>
          <small>$</small>
          {a.equityUsd.toFixed(2)}
        </div>
        <div className="sub">
          SINCE {usd(start)}{" "}
          <span className={pnl !== null && pnl < 0 ? "down" : "up"}>
            {pnl === null ? "—" : `${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(2)}`}
          </span>
          {"  ·  "}HWM {usd(a.hwmUsd)}
          {a.account === "PAPER" && ` · MODELED COSTS ${usd(a.modeledCostUsd)}`}
        </div>
      </div>
      <div className="dials" data-guide={a.account === "PAPER" ? "dials" : undefined}>
        <Dial label="DRAWDOWN" value={dd} max={0.12} amber={0.03} red={0.1} fmt={(v) => pct(v)} />
        <Dial label="HEAT" value={h} max={0.15} amber={0.09} red={0.12} fmt={(v) => pct(v)} />
        {a.account === "PAPER" &&
          (local ? (
            // ADR-075: no Cloudflare quotas on your own computer; the limit that matters is the AI models' daily caps
            <Dial
              label="AI USE TODAY"
              value={s.modelUse?.worst.fraction ?? 0}
              max={1}
              amber={0.7}
              red={0.9}
              fmt={(v) => pct(v, 0)}
            />
          ) : (
            <Dial
              label="FREE TIER"
              value={s.budget.worst.fraction}
              max={1}
              amber={0.7}
              red={0.9}
              fmt={(v) => pct(v, 0)}
            />
          ))}
      </div>
      <div data-guide={a.account === "PAPER" ? "trend" : undefined}>
        <Trend
          points={s.equity[a.account]}
          hwm={a.hwmUsd}
          label={`${a.account} equity`}
          bench={s.benchmark?.[a.account]}
        />
      </div>
    </div>
  );
}

export function App() {
  const [boot, setBoot] = useState<"pending" | "ok" | "expired" | "none">("pending");
  useEffect(() => {
    void consumeLoginHash().then(setBoot);
  }, []);
  const st = useResource<StatusView>(boot === "pending" ? null : "/api/state", 15_000);
  const settings = useResource<SettingsView>(boot === "pending" ? null : "/api/settings", 0);
  const [onb, setOnb] = useState<boolean | null>(null);
  // ADR-073: first launch (local mode, not onboarded yet) opens the welcome screen once per load
  useEffect(() => {
    if (onb !== null) return;
    if (settings.data) setOnb(settings.data.managed === "local" && settings.data.onboarded === false);
    else if (settings.error) setOnb(false);
  }, [settings.data, settings.error, onb]);
  const now = useNow(1000);
  const [help, setHelp] = useState(false);
  const [openingDone, setOpeningDone] = useState(false);
  const firstLaunch =
    settings.data?.managed === "local" &&
    !!settings.data.terms &&
    !settings.data.terms.accepted &&
    settings.data.terms.acceptedAt === null;
  const [engineOpen, setEngineOpen] = useState(false);
  const [page, setPageState] = useState<PageId>(readPage);
  const [ackCaut, setAckCaut] = useState<string>("");
  const [ackWarn, setAckWarn] = useState<string>("");
  const [toast, setToast] = useState<{ msg: string; err: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [guide, setGuide] = useState(false);
  const called = useRef("");

  const setPage = useCallback((p: PageId) => {
    setPageState(p);
    try {
      localStorage.setItem("cortex.sd", p);
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
      if (e.key === "?") {
        setGuide(true);
        return;
      }
      const i = e.key === "0" ? 9 : Number(e.key) - 1;
      const p = PAGES[i];
      if (p) setPage(p.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setPage]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 7000);
    return () => clearTimeout(t);
  }, [toast]);

  const run = useCallback(
    async (name: string, args: Record<string, unknown>) => {
      setBusy(true);
      try {
        const r = await command(name, args);
        setToast({ msg: r.message, err: !r.ok });
      } catch (e) {
        setToast({ msg: e instanceof Error ? e.message : String(e), err: true });
      } finally {
        setBusy(false);
        st.reload();
      }
    },
    [st],
  );

  // local mode shows LIVE only once a live account is connected (ADR-083); a keyless LIVE column only confuses
  const local = settings.data?.managed === "local";
  const s = useMemo(
    () =>
      st.data && local
        ? { ...st.data, accounts: st.data.accounts.filter((a) => a.account !== "LIVE" || a.configured) }
        : st.data,
    [st.data, local],
  );
  const e = useMemo(() => (s ? ecam(s, now) : null), [s, now]);
  const warnKey = e ? e.warnings.map((w) => w.id).join(",") : "";
  const cautKey = e ? e.cautions.map((c) => c.id).join(",") : "";
  const warnLit = warnKey !== "" && warnKey !== ackWarn;
  const cautLit = cautKey !== "" && cautKey !== ackCaut;

  // ECAM auto-call: a new warning or caution brings up the system page that explains it (once per new set).
  const alertKey = `${warnKey}|${cautKey}`;
  useEffect(() => {
    if (!e || alertKey === "|" || alertKey === called.current) return;
    called.current = alertKey;
    const first = e.warnings[0] ?? e.cautions[0];
    if (first) setPage(first.page);
  }, [alertKey, e, setPage]);

  // First visit: offer the guide once (it can be reopened any time with GUIDE or "?").
  useEffect(() => {
    if (!s || onb !== false) return; // after onboarding (or on a cloud brain), not on top of it
    try {
      if (!localStorage.getItem(GUIDE_SEEN_KEY)) {
        localStorage.setItem(GUIDE_SEEN_KEY, "1");
        setGuide(true);
      }
    } catch {
      /* storage unavailable: the GUIDE key still works */
    }
  }, [s, onb]);

  if (st.signedOut || boot === "expired") {
    return (
      <main className="cockpit">
        <div className="signin">
          <div className="display">
            <div className="glass">
              <span className="label dim">SAVANT · CORTEX</span>
              <p className="alert caution">
                <span className="alert-title">
                  {boot === "expired" ? "LOGIN LINK EXPIRED" : "NO SESSION"}
                </span>
              </p>
              <p className="alert-action">OPEN THE DASHBOARD FROM THE SAVANT APP (TRAY → OPEN)</p>
              <p className="alert-action">OR RUN `savant link` IN A TERMINAL</p>
              <p className="alert-action">EACH LINK WORKS ONCE, FOR 10 MINUTES</p>
            </div>
          </div>
        </div>
      </main>
    );
  }

  const pulseAge = s?.lastPulseAt ? now - s.lastPulseAt : null;
  const pageMeta = PAGES.find((p) => p.id === page) ?? PAGES[0];

  return (
    <main className="cockpit">
      <header className="strip" data-guide="annunciators">
        <button
          type="button"
          className={`annun ${warnLit ? "lit warning" : ""}`}
          aria-label={
            warnLit
              ? `Master warning: ${e?.warnings.length} active. Press to acknowledge.`
              : "Master warning: dark"
          }
          onClick={() => warnLit && setAckWarn(warnKey)}
        >
          MASTER
          <br />
          WARN
        </button>
        <div className="strip-title" data-guide="strip">
          <span className="brand">
            SAVANT<small>CORTEX AGENT</small>
          </span>
          <span className="readouts" aria-live="off">
            <span>
              UTC <b>{utc(now)}</b>
            </span>
            <span title="When the robot last checked the markets and its accounts">
              LAST CHECK{" "}
              <b
                className={
                  pulseAge === null || pulseAge > 480_000 ? "red" : pulseAge > 360_000 ? "amber" : ""
                }
              >
                {s ? ago(s.lastPulseAt, now) : "—"}
              </b>
            </span>
            <span>
              JOURNAL <b>{s ? `#${s.journalHead.seq}` : "—"}</b>
            </span>
            <span>
              DATA{" "}
              <b className={st.error ? "amber" : ""}>
                {st.error ? "FAULT" : st.updatedAt ? `${ago(st.updatedAt, now)}` : "—"}
              </b>
            </span>
          </span>
        </div>
        <button
          type="button"
          className={`annun ${cautLit ? "lit caution" : ""}`}
          aria-label={
            cautLit
              ? `Master caution: ${e?.cautions.length} active. Press to acknowledge.`
              : "Master caution: dark"
          }
          onClick={() => cautLit && setAckCaut(cautKey)}
        >
          MASTER
          <br />
          CAUT
        </button>
      </header>

      {s?.readiness && !s.readiness.ready && (
        <div className={`ready-banner ${s.readiness.level}`} role="status">
          <b>{s.readiness.headline}.</b> {s.readiness.detail}
        </div>
      )}

      <h1 className="sr-only">Savant cockpit</h1>
      <section className="display" aria-label="Engine and warning display">
        <div className="glass ewd">
          <div className="ewd-acct">
            {s ? (
              s.accounts.map((a) => (
                <AccountColumn
                  key={a.account}
                  a={a}
                  s={s}
                  local={local}
                  demo={settings.data?.mode === "demo"}
                />
              ))
            ) : (
              <div className="acct">
                <div className="skeleton" style={{ width: 120 }} />
                <div className="skeleton" style={{ width: 200, height: 40 }} />
              </div>
            )}
          </div>
          <div className="memo" aria-live="polite" data-guide="memo">
            {st.error && (
              <div className="alert caution">
                <span className="alert-title">TERMINAL DATA FAULT</span>
                <span className="alert-detail">{st.error}</span>
                <span className="alert-action">RETRYING EVERY 15 S</span>
              </div>
            )}
            {e?.warnings.map((w) => (
              <div key={w.id} className="alert warning">
                <span className="alert-title">{w.title}</span>
                <span className="alert-detail">{w.detail}</span>
                {w.actions.map((x) => (
                  <span key={x} className="alert-action">
                    {x}
                  </span>
                ))}
              </div>
            ))}
            {e?.cautions.map((c) => (
              <div key={c.id} className="alert caution">
                <span className="alert-title">{c.title}</span>
                <span className="alert-detail">{c.detail}</span>
                {c.actions.map((x) => (
                  <span key={x} className="alert-action">
                    {x}
                  </span>
                ))}
              </div>
            ))}
            {e && (
              <ul className="memo-list" aria-label="Memo">
                {e.memos.map((m) => (
                  <li key={m}>{m}</li>
                ))}
              </ul>
            )}
            {e && e.warnings.length === 0 && e.cautions.length === 0 && (
              <span className="normal">All clear · nothing needs you</span>
            )}
          </div>
        </div>
      </section>

      <section className="display" aria-label="System display" data-guide="sd">
        <div className="glass sd">
          <h2 className="sd-title">{pageMeta.title}</h2>
          {!s ? (
            <div className="bars">
              <div className="skeleton" style={{ width: "60%" }} />
              <div className="skeleton" style={{ width: "45%" }} />
            </div>
          ) : page === "ACCT" ? (
            <>
              <Today s={s} e={e} now={now} goFeed={() => setPage("FEED")} />
              <AcctPage s={s} now={now} />
            </>
          ) : page === "FUNNEL" ? (
            <FunnelPage />
          ) : page === "MEM" ? (
            <MemPage />
          ) : page === "OPT" ? (
            <OptPage />
          ) : page === "GOV" ? (
            <GovPage now={now} />
          ) : page === "FCST" ? (
            <FcstPage now={now} />
          ) : page === "FEED" ? (
            <FeedPage now={now} openEngine={() => setEngineOpen(true)} />
          ) : page === "ASK" ? (
            <AskPage goFeed={() => setPage("FEED")} />
          ) : page === "SET" ? (
            <SettingsPage s={settings.data} reload={settings.reload} restartOnboarding={() => setOnb(true)} />
          ) : (
            <StsPage s={s} now={now} />
          )}
        </div>
      </section>

      <nav className="ecp" aria-label="System pages" data-guide="ecp">
        {PAGES.map((p, i) => (
          <button
            key={p.id}
            type="button"
            className="key"
            aria-pressed={page === p.id}
            aria-label={`${p.title.split(" · ")[0]} (key ${(i + 1) % 10})`}
            onClick={() => setPage(p.id)}
          >
            <span>
              {p.id}
              <span className="hot">{(i + 1) % 10}</span>
            </span>
            <span className="lamp" />
          </button>
        ))}
        <span className="spacer" />
        <span className="note">Keys 1–9, 0 · ? for the guide</span>
        <button type="button" className="key guide-key" onClick={() => setGuide(true)} aria-haspopup="dialog">
          <span>GUIDE</span>
          <span className="lamp" />
        </button>
        <button type="button" className="key guide-key" onClick={() => setHelp(true)} aria-haspopup="dialog">
          <span>HELP</span>
          <span className="lamp" />
        </button>
      </nav>

      {s && (
        <section className="overhead" aria-label="Overhead panel" data-guide="overhead">
          {s.accounts.map((a) => (
            <AccountPanel
              key={a.account}
              a={a}
              run={run}
              busy={busy}
              gate={s.liveGate ?? null}
              rules={s.liveRules ?? null}
            />
          ))}
          <CourtPanel run={run} busy={busy} />
        </section>
      )}

      {/* ADR-123: the paced opening, only before the terms were ever accepted (the very first launch) */}
      {firstLaunch && !openingDone && <Opening onDone={() => setOpeningDone(true)} />}
      {settings.data?.managed === "local" &&
        settings.data.terms &&
        !settings.data.terms.accepted &&
        (!firstLaunch || openingDone) && <TermsGate s={settings.data} reload={settings.reload} />}

      {onb && settings.data && (settings.data.terms?.accepted ?? true) && (
        <Onboarding
          s={settings.data}
          reload={settings.reload}
          close={() => {
            // leaving setup (finished or "just look around") always opens the guide: the cockpit is new to them
            setOnb(false);
            try {
              localStorage.setItem(GUIDE_SEEN_KEY, "1");
            } catch {
              /* storage unavailable */
            }
            setGuide(true);
          }}
        />
      )}

      <Guide
        open={guide}
        onClose={() => setGuide(false)}
        setPage={setPage}
        equityUsd={s?.accounts.find((a) => a.account === "PAPER")?.equityUsd ?? null}
      />

      {help && <HelpDialog onClose={() => setHelp(false)} />}
      {engineOpen && settings.data?.engineCard && (
        <EngineCardDialog c={settings.data.engineCard} onClose={() => setEngineOpen(false)} />
      )}

      {toast && (
        <div className={`toast ${toast.err ? "err" : ""}`} role="status">
          {toast.msg}
        </div>
      )}
    </main>
  );
}
