import { useEffect, useMemo, useState } from "react";
import {
  type EndpointView,
  type ModelList,
  type PoolPrefs,
  type Preset,
  post,
  presetFor,
  type Result,
  type SettingsView,
  type StatusView,
  type Tier,
  useResource,
  waitForBrain,
} from "./api.ts";
import { EngineCardDialog } from "./engine.tsx";
import { Qr } from "./qr.tsx";
import { SupportButtons } from "./support.tsx";

/**
 * SETTINGS (ADR-071/072): everything the robot needs, in plain words, on one page. Each section saves on its own;
 * the local brain applies a save in a few seconds without a restart. Keys never come back to the browser: a saved key
 * shows only as "…last4".
 */

export type Save = (patch: Record<string, unknown>) => Promise<Result>;

export function useSaver(reload: () => void): { save: Save; saving: boolean } {
  const [saving, setSaving] = useState(false);
  const save: Save = async (patch) => {
    setSaving(true);
    try {
      const r = await post<Result>("/api/settings/save", patch);
      if (r.ok) await waitForBrain();
      reload();
      return r;
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    } finally {
      setSaving(false);
    }
  };
  return { save, saving };
}

function Note({ r }: { r: Result | null }) {
  if (!r) return null;
  return (
    <p className={`note-line ${r.ok ? "green" : "amber"}`} role="status">
      {r.message}
    </p>
  );
}

function Secret(props: {
  label: string;
  hint?: string | undefined;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <label className="set-field">
      <span className="label dim">{props.label}</span>
      <input
        className="field plain"
        type="password"
        autoComplete="off"
        spellCheck={false}
        placeholder={
          props.hint ? `saved ${props.hint} · paste to replace` : (props.placeholder ?? "paste here")
        }
        value={props.value}
        onChange={(e) => props.onChange(e.target.value.trim())}
      />
    </label>
  );
}

const Ext = ({ href, children }: { href: string; children: string }) => (
  <a href={href} target="_blank" rel="noreferrer noopener">
    {children}
  </a>
);

// ------------------------------------------------------------------ trading account

/** ADR-083: a live (real-money) Alpaca account. It connects dormant (Stop 0); turning it on is a ratification. */
function LiveAccount({ s, save, saving }: { s: SettingsView; save: Save; saving: boolean }) {
  const k = s.keys ?? {};
  const connected = Boolean(k.ALPACA_LIVE_KEY_ID?.set && k.ALPACA_LIVE_SECRET?.set);
  const [open, setOpen] = useState(connected);
  const [keyId, setKeyId] = useState("");
  const [secret, setSecret] = useState("");
  const [r, setR] = useState<Result | null>(null);
  const live = s.live;
  const margin = /margin/i.test(live?.reason ?? "");
  return (
    <div className="alert-opt live-acct">
      <b>Live account (real money)</b>
      {!open && !connected ? (
        <p className="cost">
          Optional. Connect your real Alpaca account when you're ready. It joins switched off: Savant trades
          it only after you turn it on yourself.{" "}
          <button type="button" className="chip" onClick={() => setOpen(true)}>
            SET UP LIVE
          </button>
        </p>
      ) : (
        <>
          {connected && live ? (
            <p className="cost">
              Connected: ${live.equityUsd?.toFixed(2) ?? "—"} ·{" "}
              {live.autonomyStop === 0 ? <b>switched off</b> : <b className="red">TRADING REAL MONEY</b>}. To
              turn it on, use the LIVE autonomy dial at the bottom of the cockpit and type RATIFY (twice, 10
              minutes apart, on a fresh sign-in).
            </p>
          ) : (
            <p className="cost">
              In Alpaca, switch to your <b>live</b> account and generate API keys (Home → API keys). They
              start switched off here: nothing is ever bought with real money until you ratify it in the
              cockpit. Use a cash account: Savant never borrows, shorts or uses margin.{" "}
              <Ext href="https://app.alpaca.markets/brokerage/dashboard/overview">Open Alpaca →</Ext>
            </p>
          )}
          <div className="set-grid">
            <Secret
              label="LIVE KEY ID"
              hint={k.ALPACA_LIVE_KEY_ID?.hint}
              value={keyId}
              onChange={setKeyId}
              placeholder="AK…"
            />
            <Secret
              label="LIVE SECRET"
              hint={k.ALPACA_LIVE_SECRET?.hint}
              value={secret}
              onChange={setSecret}
            />
          </div>
          <div className="set-actions">
            <button
              type="button"
              className="chip"
              onClick={async () =>
                setR(await post<Result>("/api/settings/test", { kind: "alpaca_live", keyId, secret }))
              }
            >
              TEST (READ ONLY)
            </button>
            <button
              type="button"
              className="chip go"
              disabled={saving || (!keyId && !secret)}
              onClick={async () =>
                setR(
                  await save({
                    keys: {
                      ...(keyId ? { ALPACA_LIVE_KEY_ID: keyId } : {}),
                      ...(secret ? { ALPACA_LIVE_SECRET: secret } : {}),
                    },
                  }),
                )
              }
            >
              {connected ? "REPLACE KEYS" : "CONNECT (STAYS OFF)"}
            </button>
            {connected && (
              <button
                type="button"
                className="chip"
                onClick={async () => {
                  if (
                    confirm(
                      "Disconnect the live account? Savant stops managing it; open positions stay at Alpaca.",
                    )
                  )
                    setR(await save({ keys: { ALPACA_LIVE_KEY_ID: null, ALPACA_LIVE_SECRET: null } }));
                }}
              >
                DISCONNECT
              </button>
            )}
          </div>
          {margin && (
            <div className="set-actions">
              <span className="cost">This live account allows margin, so Savant holds it.</span>
              <button
                type="button"
                className="chip go"
                onClick={async () => setR(await post<Result>("/api/settings/cash-only", { account: "LIVE" }))}
              >
                MAKE IT CASH-ONLY
              </button>
            </div>
          )}
        </>
      )}
      <Note r={r} />
    </div>
  );
}

export function TradingSection({ s, save, saving }: { s: SettingsView; save: Save; saving: boolean }) {
  const [mode, setMode] = useState(s.mode ?? "demo");
  const [keyId, setKeyId] = useState("");
  const [secret, setSecret] = useState("");
  const [r, setR] = useState<Result | null>(null);
  const k = s.keys ?? {};
  const test = async () => setR(await post<Result>("/api/settings/test", { kind: "alpaca", keyId, secret }));
  // audit UX-02: the live account line follows the brain (polled), not the settings snapshot taken before the switch
  const st = useResource<StatusView>(s.mode === "paper" ? "/api/state" : null, 10_000);
  const brainPaper = st.data?.accounts.find((a) => a.account === "PAPER" && a.reconciledAt !== null);
  const acct =
    brainPaper && brainPaper.equityUsd !== null && s.account
      ? {
          ...s.account,
          equityUsd: brainPaper.equityUsd,
          startUsd: brainPaper.startUsd ?? s.account.startUsd,
          reason: brainPaper.modeReason,
        }
      : s.account;
  const margin = s.mode === "paper" && /margin/i.test(acct?.reason ?? "");
  return (
    <section className="set-sec">
      <h4>Trading account</h4>
      {s.mode === "paper" && acct?.equityUsd !== null && acct?.equityUsd !== undefined && (
        <p className="cost">
          Connected: <b>${acct.equityUsd.toFixed(2)}</b> in the account (started at $
          {acct.startUsd.toFixed(2)}). The robot sizes every trade from what is really there, inside the same
          risk limits.
        </p>
      )}
      {margin && (
        <div className="alert-opt danger-zone">
          <b>This paper account allows borrowing (margin)</b>
          <p className="cost">
            Alpaca's paper accounts start as margin accounts. Savant only trades with its own cash, so it
            holds new trades until borrowing is switched off. This changes one setting at Alpaca (borrowing
            capped at 1x, shorting off); your money and positions stay as they are.
          </p>
          <div className="set-actions">
            <button
              type="button"
              className="chip go"
              onClick={async () => setR(await post<Result>("/api/settings/cash-only", {}))}
            >
              MAKE IT CASH-ONLY
            </button>
          </div>
        </div>
      )}
      <div className="choice-row" role="radiogroup" aria-label="Mode">
        <button
          type="button"
          className="choice"
          aria-pressed={mode === "demo"}
          onClick={() => setMode("demo")}
        >
          <b>Demo</b>
          <span>No accounts. A simulated $1,000 on live crypto prices. Nothing to set up.</span>
        </button>
        <button
          type="button"
          className="choice"
          aria-pressed={mode === "paper"}
          onClick={() => setMode("paper")}
        >
          <b>Paper</b>
          <span>
            Your free Alpaca paper account: fake money, real market. Adds stocks, news and research.
          </span>
        </button>
      </div>
      {mode === "paper" && (
        <>
          <p className="cost">
            Create a free account at <Ext href="https://app.alpaca.markets/signup">alpaca.markets</Ext>, open
            the <b>Paper</b> dashboard, and press <b>Generate</b> under API keys. Use paper keys only.
          </p>
          <div className="set-grid">
            <Secret
              label="KEY ID"
              hint={k.ALPACA_PAPER_KEY_ID?.hint}
              value={keyId}
              onChange={setKeyId}
              placeholder="PK…"
            />
            <Secret label="SECRET" hint={k.ALPACA_PAPER_SECRET?.hint} value={secret} onChange={setSecret} />
          </div>
        </>
      )}
      <div className="set-actions">
        {mode === "paper" && (
          <button type="button" className="chip" onClick={() => void test()}>
            TEST CONNECTION
          </button>
        )}
        <button
          type="button"
          className="chip go"
          disabled={saving}
          onClick={async () =>
            setR(
              await save({
                mode,
                keys: {
                  ...(keyId ? { ALPACA_PAPER_KEY_ID: keyId } : {}),
                  ...(secret ? { ALPACA_PAPER_SECRET: secret } : {}),
                },
              }),
            )
          }
        >
          {saving ? "SAVING…" : "SAVE"}
        </button>
      </div>
      <Note r={r} />
      <LiveAccount s={s} save={save} saving={saving} />
    </section>
  );
}

// ------------------------------------------------------------------ AI models (the pool)

const prefsNote = (s: SettingsView) => {
  const p = s.llm?.prefs;
  if (!p) return "";
  const order = p.prefer === "free_first" ? "free first" : p.prefer === "paid_first" ? "paid first" : "mixed";
  return ` · ${order} · ${p.round_robin ? "round robin" : "fixed order"}`;
};

function PoolStatus({ s }: { s: SettingsView }) {
  const notes = s.pool?.notes ?? [];
  return (
    <div className="pool-status">
      {notes.map((n) => (
        <p
          key={n.text}
          className={`note-line ${n.level === "ok" ? "green" : n.level === "warn" ? "amber" : "red"}`}
        >
          {n.level === "block" ? "⛔ " : n.level === "warn" ? "⚠️ " : "✓ "}
          {n.text}
        </p>
      ))}
      {s.pool && s.pool.entries.length > 0 && (
        <details>
          <summary className="cost">
            {s.pool.entries.length} {s.pool.entries.length === 1 ? "model" : "models"} in rotation · tried in
            this order{prefsNote(s)}
          </summary>
          <ol className="pool-list">
            {s.pool.entries.map((e) => (
              <li key={`${e.provider}/${e.model}`}>
                <span className={`tier ${e.tier}`}>{e.tier.toUpperCase()}</span> {e.model}{" "}
                <span className="dimtext">
                  · {e.source} · {e.family}
                </span>
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}

/** Paste anything: a key (recognized), or a URL. Then pick models. */
function AddSource({ s, save, done }: { s: SettingsView; save: Save; done: () => void }) {
  const presets = s.presets ?? [];
  const [input, setInput] = useState("");
  const [preset, setPreset] = useState<Preset | null>(null);
  const [fmt, setFmt] = useState<"openai" | "anthropic">("openai");
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [tier, setTier] = useState<Tier>("paid");
  const [list, setList] = useState<ModelList | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [manual, setManual] = useState("");
  const [filter, setFilter] = useState("");
  const [r, setR] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const isUrl = /^https?:\/\//.test(input.trim());
  const key = isUrl ? "" : input.trim();

  const choose = (p: Preset | null, raw = input) => {
    setPreset(p);
    setList(null);
    setPicked([]);
    setR(null);
    if (p) {
      setFmt(p.format);
      setUrl(/^https?:\/\//.test(raw.trim()) ? raw.trim() : p.url);
      setName(p.name.replace(/ \(.*\)$/, ""));
      setTier(p.tier);
    } else if (/^https?:\/\//.test(raw.trim())) {
      setUrl(raw.trim());
      setName(new URL(raw.trim()).host);
      setTier(/127\.0\.0\.1|localhost/.test(raw) ? "local" : "paid");
    }
  };
  const onPaste = (v: string) => {
    setInput(v);
    const p = /^https?:\/\//.test(v.trim())
      ? (presets.find((x) => x.url && v.trim().startsWith(x.url.replace(/\/v1$/, ""))) ?? null)
      : presetFor(v, presets);
    choose(p, v);
  };
  const discover = async () => {
    setBusy(true);
    const l = await post<ModelList>("/api/settings/models", { format: fmt, url, key, side: "" });
    setList(l);
    if (l.ok) setUrl(l.url);
    setBusy(false);
  };
  const builtin = preset?.builtinKey && !isUrl;
  const add = async () => {
    setBusy(true);
    const models = [
      ...picked,
      ...manual
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean),
    ];
    const r = builtin
      ? await save({ keys: { [preset?.builtinKey as string]: key } })
      : await save({
          llm: {
            endpoints: [
              ...(s.llm?.endpoints ?? []),
              { name: name || "Endpoint", format: fmt, url, key, models, tier },
            ],
          },
        });
    setR(r);
    setBusy(false);
    if (r.ok) done();
  };
  const shown = useMemo(
    () =>
      list?.ok ? list.models.filter((m) => m.toLowerCase().includes(filter.toLowerCase())).slice(0, 200) : [],
    [list, filter],
  );
  const canAdd = builtin || ((picked.length > 0 || manual.trim() !== "") && /^https?:\/\//.test(url));
  return (
    <div className="add-source">
      <label className="set-field">
        <span className="label dim">PASTE AN API KEY, OR THE ADDRESS OF A MODEL SERVER</span>
        <input
          className="field plain"
          type={isUrl || input === "" ? "text" : "password"}
          autoComplete="off"
          spellCheck={false}
          placeholder="sk-ant-…  ·  gsk_…  ·  AIza…  ·  http://127.0.0.1:11434/v1"
          value={input}
          onChange={(e) => onPaste(e.target.value)}
        />
      </label>
      <div className="preset-row">
        <span className="cost">or pick:</span>
        {presets.map((p) => (
          <button
            key={p.id}
            type="button"
            className="chip"
            aria-pressed={preset?.id === p.id}
            onClick={() => choose(p)}
          >
            {p.name}
          </button>
        ))}
      </div>
      {preset && (
        <p className="cost">
          <b>{preset.name}.</b> {preset.note}{" "}
          {preset.keyUrl && !key && <Ext href={preset.keyUrl}>Get a key →</Ext>}
        </p>
      )}
      {builtin ? (
        <p className="cost">
          Recognized: a {preset?.name} key. It uses Savant's tested models for this provider:{" "}
          {(s.freeChains?.[preset?.id ?? ""] ?? []).join(", ") || "its verified models"}.
        </p>
      ) : (
        (preset || isUrl || key) && (
          <>
            <div className="set-grid">
              <label className="set-field">
                <span className="label dim">NAME</span>
                <input className="field plain" value={name} onChange={(e) => setName(e.target.value)} />
              </label>
              <label className="set-field">
                <span className="label dim">ADDRESS (BASE URL)</span>
                <input
                  className="field plain"
                  value={url}
                  onChange={(e) => setUrl(e.target.value.trim())}
                  placeholder="https://…/v1"
                />
              </label>
              <label className="set-field">
                <span className="label dim">SPEAKS</span>
                <select
                  className="field plain"
                  value={fmt}
                  onChange={(e) => setFmt(e.target.value as "openai" | "anthropic")}
                >
                  <option value="openai">OpenAI-compatible</option>
                  <option value="anthropic">Anthropic-compatible</option>
                </select>
              </label>
              <label className="set-field">
                <span className="label dim">COSTS</span>
                <select
                  className="field plain"
                  value={tier}
                  onChange={(e) => setTier(e.target.value as Tier)}
                >
                  <option value="free">Free tier</option>
                  <option value="paid">Paid</option>
                  <option value="local">On my computer</option>
                </select>
              </label>
            </div>
            <div className="set-actions">
              <button
                type="button"
                className="chip"
                disabled={busy || !/^https?:\/\//.test(url)}
                onClick={() => void discover()}
              >
                {busy ? "LOOKING…" : "FIND MODELS"}
              </button>
            </div>
            {list && !list.ok && (
              <p className="note-line amber">
                Couldn't list models here ({list.error}). Type the model name(s) below exactly as the provider
                spells them.
              </p>
            )}
            {list?.ok && (
              <>
                <input
                  className="field plain"
                  placeholder={`filter ${list.models.length} models`}
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                />
                <div className="model-pick">
                  {shown.map((m) => (
                    <label key={m} className="model-opt">
                      <input
                        type="checkbox"
                        checked={picked.includes(m)}
                        onChange={(e) =>
                          setPicked((p) => (e.target.checked ? [...p, m] : p.filter((x) => x !== m)))
                        }
                      />
                      {m}
                    </label>
                  ))}
                </div>
              </>
            )}
            {list && (
              <label className="set-field">
                <span className="label dim">
                  MODEL NAME(S), COMMA-SEPARATED {list.ok ? "(OPTIONAL)" : ""}
                </span>
                <input className="field plain" value={manual} onChange={(e) => setManual(e.target.value)} />
              </label>
            )}
          </>
        )
      )}
      {(builtin || list) && (
        <div className="set-actions">
          <button type="button" className="chip go" disabled={!canAdd || busy} onClick={() => void add()}>
            {builtin
              ? "SAVE KEY"
              : `ADD ${picked.length + manual.split(",").filter((x) => x.trim()).length || ""} MODEL(S)`}
          </button>
        </div>
      )}
      <Note r={r} />
    </div>
  );
}

function EndpointRow({ e, s, save }: { e: EndpointView; s: SettingsView; save: Save }) {
  const [r, setR] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const all = s.llm?.endpoints ?? [];
  const others = all.filter((x) => x.id !== e.id);
  // edits keep the endpoint's place in the list (order = which models are tried first)
  const withThis = (next: EndpointView) => all.map((x) => (x.id === e.id ? next : x));
  const test = async (model: string) => {
    setBusy(true);
    setR(await post<Result>("/api/settings/test", { kind: "model", endpoint: e.id, model }));
    setBusy(false);
  };
  return (
    <li className="ep">
      <div className="ep-head">
        <b>{e.name}</b> <span className={`tier ${e.tier}`}>{e.tier.toUpperCase()}</span>
        <span className="dimtext"> {e.url}</span>
        {e.keySet && <span className="dimtext"> · key {e.keyHint}</span>}
        <span className="spacer" />
        <label className="toggle">
          <input
            type="checkbox"
            checked={e.enabled}
            onChange={async (ev) =>
              setR(await save({ llm: { endpoints: withThis({ ...e, enabled: ev.target.checked }) } }))
            }
          />
          ON
        </label>
        <button
          type="button"
          className="chip"
          onClick={async () => {
            if (confirm(`Remove ${e.name}?`)) setR(await save({ llm: { endpoints: others } }));
          }}
        >
          REMOVE
        </button>
      </div>
      <label className="cap">
        <span className="dimtext">
          Max calls per day (blank = no limit; set it under a free tier's daily limit)
        </span>
        <input
          className="field plain"
          type="number"
          min={1}
          defaultValue={e.daily_cap ?? ""}
          onBlur={async (ev) => {
            const v = Number(ev.target.value);
            const next = { ...e, daily_cap: Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined };
            if (next.daily_cap !== e.daily_cap) setR(await save({ llm: { endpoints: withThis(next) } }));
          }}
        />
      </label>
      {e.tier === "paid" && <PriceRow e={e} s={s} save={save} withThis={withThis} />}
      <div className="ep-models">
        {e.models.map((m) => (
          <span key={m} className="model-tag">
            {m}
            <button type="button" aria-label={`Test ${m}`} disabled={busy} onClick={() => void test(m)}>
              test
            </button>
            <button
              type="button"
              aria-label={`Remove ${m}`}
              onClick={async () =>
                setR(
                  await save({
                    llm: { endpoints: withThis({ ...e, models: e.models.filter((x) => x !== m) }) },
                  }),
                )
              }
            >
              ×
            </button>
          </span>
        ))}
      </div>
      <Note r={r} />
    </li>
  );
}

const usd = (n: number) => (n < 0.01 && n > 0 ? "<$0.01" : `$${n.toFixed(2)}`);

/** ADR-075: what a paid endpoint costs, today's spend and an optional daily cap. */
function PriceRow({
  e,
  s,
  save,
  withThis,
}: {
  e: EndpointView;
  s: SettingsView;
  save: Save;
  withThis: (next: EndpointView) => EndpointView[];
}) {
  const [r, setR] = useState<Result | null>(null);
  const today = s.spend?.find((x) => x.provider === `ep:${e.id}`);
  const field = (k: "price_in" | "price_out" | "daily_spend_cap", label: string, step: string) => (
    <label className="set-field">
      <span className="label dim">{label}</span>
      <input
        className="field plain"
        type="number"
        min={0}
        step={step}
        defaultValue={e[k] ?? ""}
        onBlur={async (ev) => {
          const raw = ev.target.value.trim();
          const v = raw === "" ? null : Number(raw);
          if ((v ?? undefined) === e[k]) return;
          const next = { ...e, [k]: v } as unknown as EndpointView;
          setR(await save({ llm: { endpoints: withThis(next) } }));
        }}
      />
    </label>
  );
  return (
    <div className="price-row">
      <div className="set-grid">
        {field("price_in", "$ PER 1M INPUT TOKENS", "0.01")}
        {field("price_out", "$ PER 1M OUTPUT TOKENS", "0.01")}
        {field("daily_spend_cap", "STOP FOR THE DAY AFTER ($)", "0.5")}
      </div>
      <p className="cost">
        {e.price_in === undefined && e.price_out === undefined
          ? "Add the prices from the provider's pricing page to see what the court costs per day."
          : `Today: ${today ? `${usd(today.usd)} (${Math.round(today.input / 1000)}k in · ${Math.round(today.output / 1000)}k out)` : "$0.00"}${e.daily_spend_cap ? ` of ${usd(e.daily_spend_cap)}; after that the other models carry on until midnight UTC` : ""}.`}
      </p>
      <Note r={r} />
    </div>
  );
}

function BuiltinRow({
  s,
  save,
  id,
  label,
  keyName,
  keyUrl,
}: {
  s: SettingsView;
  save: Save;
  id: string;
  label: string;
  keyName: string;
  keyUrl: string;
}) {
  const k = s.keys?.[keyName];
  const [r, setR] = useState<Result | null>(null);
  if (!k?.set) return null;
  return (
    <li className="ep">
      <div className="ep-head">
        <b>{label}</b> <span className="tier free">FREE</span>
        <span className="dimtext">
          {" "}
          · key {k.hint} · tested models: {(s.freeChains?.[id] ?? []).join(", ")}
        </span>
        <span className="spacer" />
        <Ext href={keyUrl}>manage key</Ext>
        <button
          type="button"
          className="chip"
          onClick={async () => setR(await save({ keys: { [keyName]: null } }))}
        >
          REMOVE
        </button>
      </div>
      <Note r={r} />
    </li>
  );
}

interface ScoreRow {
  provider: string;
  model: string;
  calls: number;
  ok: number;
  schema_fail: number;
  rate_limited: number;
  timeouts: number;
  errors: number;
  avg_ok_ms: number | null;
  input_tokens?: number;
  output_tokens?: number;
}

/** price per provider from the user's endpoints (ADR-075) */
export function pricesOf(s: SettingsView): Record<string, { in: number; out: number }> {
  return Object.fromEntries(
    (s.llm?.endpoints ?? [])
      .filter((e) => e.price_in !== undefined || e.price_out !== undefined)
      .map((e) => [`ep:${e.id}`, { in: e.price_in ?? 0, out: e.price_out ?? 0 }]),
  );
}

/** ADR-072/075: how each model in the pool did over 7 days, from the brain's own call log, with cost and demote. */
function Scoreboard({ s, save }: { s: SettingsView; save: Save }) {
  const r = useResource<ScoreRow[]>("/api/models", 60_000);
  const [note, setNote] = useState<Result | null>(null);
  const names = Object.fromEntries((s.llm?.endpoints ?? []).map((e) => [`ep:${e.id}`, e.name]));
  const prices = pricesOf(s);
  const prefs = s.llm?.prefs ?? { prefer: "free_first", round_robin: true, allow_same_model: false };
  const demoted = prefs.demoted ?? [];
  const toggle = async (id: string) =>
    setNote(
      await save({
        llm: {
          prefs: {
            ...prefs,
            demoted: demoted.includes(id) ? demoted.filter((x) => x !== id) : [...demoted, id],
          },
        },
      }),
    );
  const demotedOnly = demoted.filter(
    (id) => !(r.data ?? []).some((x) => `${x.provider.replace(/~bear$/, "")}/${x.model}` === id),
  );
  if (!r.data || r.data.length === 0)
    return (
      <>
        <p className="cost">
          No court calls in the last 7 days yet. Each model's record appears here once it's used.
        </p>
        {demotedOnly.map((id) => (
          <p key={id} className="cost">
            Demoted: {id}{" "}
            <button type="button" className="chip" onClick={() => void toggle(id)}>
              RESTORE
            </button>
          </p>
        ))}
      </>
    );
  return (
    <div className="scroll-x">
      <table className="ecam stack">
        <thead>
          <tr>
            <th>Model</th>
            <th className="num">Calls</th>
            <th className="num">Answered</th>
            <th className="num">Bad format</th>
            <th className="num">Busy / slow</th>
            <th className="num">Avg time</th>
            <th className="num">Cost</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {r.data.map((x) => {
            const rate = x.calls ? x.ok / x.calls : 0;
            const base = x.provider.replace(/~bear$/, "");
            const id = `${base}/${x.model}`;
            const price = prices[base];
            const cost = price
              ? ((x.input_tokens ?? 0) * price.in + (x.output_tokens ?? 0) * price.out) / 1_000_000
              : null;
            const isDemoted = demoted.includes(id);
            return (
              <tr key={`${x.provider}/${x.model}`}>
                <td className="w" data-label="MODEL">
                  {x.model}{" "}
                  <span className="dimtext">· {names[x.provider.replace(/~bear$/, "")] ?? x.provider}</span>
                </td>
                <td className="num" data-label="CALLS">
                  {x.calls}
                </td>
                <td className={`num ${rate >= 0.8 ? "" : rate >= 0.5 ? "a" : "r"}`} data-label="ANSWERED">
                  {Math.round(rate * 100)}%
                </td>
                <td className="num" data-label="BAD FORMAT">
                  {x.schema_fail}
                </td>
                <td className="num" data-label="BUSY / SLOW">
                  {x.rate_limited + x.timeouts}
                </td>
                <td className="num" data-label="AVG TIME">
                  {x.avg_ok_ms === null ? "—" : `${(x.avg_ok_ms / 1000).toFixed(1)} s`}
                </td>
                <td className="num" data-label="COST (7 DAYS)">
                  {cost === null ? (base.startsWith("ep:") ? "—" : "free") : usd(cost)}
                </td>
                <td data-label="">
                  <button
                    type="button"
                    className="chip"
                    title={
                      isDemoted
                        ? "Put this model back in the rotation"
                        : "Leave this model out of the rotation (it stays saved)"
                    }
                    onClick={() => void toggle(id)}
                  >
                    {isDemoted ? "RESTORE" : "DEMOTE"}
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {demotedOnly.map((id) => (
        <p key={id} className="cost">
          Demoted: {id}{" "}
          <button type="button" className="chip" onClick={() => void toggle(id)}>
            RESTORE
          </button>
        </p>
      ))}
      <Note r={note} />
    </div>
  );
}

export function ModelsSection({ s, save, saving }: { s: SettingsView; save: Save; saving: boolean }) {
  const [adding, setAdding] = useState((s.pool?.entries.length ?? 0) === 0);
  const [found, setFound] = useState<
    { preset: string; name: string; url: string; models: string[] }[] | null
  >(null);
  const [r, setR] = useState<Result | null>(null);
  const prefs = s.llm?.prefs ?? { prefer: "free_first", round_robin: true, allow_same_model: false };
  const setPrefs = async (p: Partial<PoolPrefs>) => setR(await save({ llm: { prefs: { ...prefs, ...p } } }));
  const single = (s.pool?.models ?? 0) === 1;
  return (
    <section className="set-sec">
      <h4>The court's models</h4>
      <p className="cost">
        The court argues every news-driven trade with at least two different models: one makes the case,
        another attacks it. Add as many as you like, free or paid: Savant rotates through all of them (so free
        limits last longer) and falls back to the next when one fails. <b>Two or more models</b> from
        different companies work best.
      </p>
      <p className="cost">
        Free tiers come with the provider's terms. Google's free Gemini tier may use your prompts to improve
        its models and isn't offered to people in the EU, EEA, Switzerland or the UK: use a paid Gemini key
        there, or another provider. Use keys from your own account only; making extra accounts to raise free
        limits breaks most providers' terms. Savant sends models news and market data, never your broker keys.
      </p>
      <PoolStatus s={s} />
      {single && (
        <label className="toggle warn">
          <input
            type="checkbox"
            checked={prefs.allow_same_model}
            disabled={saving}
            onChange={(e) => void setPrefs({ allow_same_model: e.target.checked })}
          />
          Let this one model argue both sides. Not recommended: the bear tends to agree with the bull, so
          fewer bad trades get caught. Tick only if you understand that; adding a second model is better.
        </label>
      )}
      <ul className="ep-list">
        <BuiltinRow
          s={s}
          save={save}
          id="gemini"
          label="Google Gemini"
          keyName="GEMINI_API_KEY"
          keyUrl="https://aistudio.google.com/apikey"
        />
        <BuiltinRow
          s={s}
          save={save}
          id="groq"
          label="Groq"
          keyName="GROQ_API_KEY"
          keyUrl="https://console.groq.com/keys"
        />
        <BuiltinRow
          s={s}
          save={save}
          id="nim"
          label="NVIDIA NIM"
          keyName="NVIDIA_API_KEY"
          keyUrl="https://build.nvidia.com/settings/api-keys"
        />
        {(s.llm?.endpoints ?? []).map((e) => (
          <EndpointRow key={e.id} e={e} s={s} save={save} />
        ))}
      </ul>
      {adding ? (
        <AddSource s={s} save={save} done={() => setAdding(false)} />
      ) : (
        <div className="set-actions">
          <button type="button" className="chip go" onClick={() => setAdding(true)}>
            + ADD MODELS
          </button>
          <button
            type="button"
            className="chip"
            onClick={async () =>
              setFound((await post<{ found: typeof found }>("/api/settings/detect", {})).found ?? [])
            }
          >
            FIND MODELS ON THIS COMPUTER
          </button>
        </div>
      )}
      {found && (
        <div className="found">
          {found.length === 0 ? (
            <p className="cost">
              No local model server found. Install <Ext href="https://ollama.com/download">Ollama</Ext> or{" "}
              <Ext href="https://lmstudio.ai">LM Studio</Ext>, download a model, and look again.
            </p>
          ) : (
            found.map((f) => (
              <p key={f.url} className="cost">
                <b>{f.name}</b>: {f.models.slice(0, 8).join(", ")}{" "}
                <button
                  type="button"
                  className="chip"
                  onClick={async () =>
                    setR(
                      await save({
                        llm: {
                          endpoints: [
                            ...(s.llm?.endpoints ?? []),
                            {
                              name: f.name.replace(/ \(.*\)$/, ""),
                              format: "openai",
                              url: f.url,
                              key: "",
                              models: f.models.slice(0, 3),
                              tier: "local",
                            },
                          ],
                        },
                      }),
                    )
                  }
                >
                  USE {Math.min(3, f.models.length)}
                </button>
              </p>
            ))
          )}
        </div>
      )}
      <details className="advanced">
        <summary className="label dim">HOW THE MODELS ARE DOING (7 DAYS)</summary>
        <Scoreboard s={s} save={save} />
      </details>
      <details className="advanced">
        <summary className="label dim">HOW THE MODELS ARE USED</summary>
        <div className="choice-row" role="radiogroup" aria-label="Order">
          {(
            [
              [
                "free_first",
                "Free first",
                "Free and local models do the work; paid ones step in when they fail or run out.",
              ],
              ["paid_first", "Paid first", "Your paid models lead; free ones are the backup."],
              ["mixed", "Mix", "One rotation across everything."],
            ] as const
          ).map(([id, t, d]) => (
            <button
              key={id}
              type="button"
              className="choice"
              aria-pressed={prefs.prefer === id}
              disabled={saving}
              onClick={() => void setPrefs({ prefer: id })}
            >
              <b>{t}</b>
              <span>{d}</span>
            </button>
          ))}
        </div>
        <label className="toggle">
          <input
            type="checkbox"
            checked={prefs.round_robin}
            disabled={saving}
            onChange={(e) => void setPrefs({ round_robin: e.target.checked })}
          />
          Round robin: start with a different model each time (spreads free limits). Off: always try in order.
        </label>
        {!single && prefs.allow_same_model && (
          <label className="toggle warn">
            <input
              type="checkbox"
              checked={prefs.allow_same_model}
              disabled={saving}
              onChange={(e) => void setPrefs({ allow_same_model: e.target.checked })}
            />
            Let one model argue both sides. Not recommended: the bear tends to agree with the bull, so fewer
            bad trades get caught. Tick only if you understand that.
          </label>
        )}
      </details>
      <Note r={r} />
    </section>
  );
}

// ------------------------------------------------------------------ Clef + Clairic (Cloudflare AI)

export function ClefSection({ s, save, saving }: { s: SettingsView; save: Save; saving: boolean }) {
  const [acct, setAcct] = useState("");
  const [tok, setTok] = useState("");
  const [r, setR] = useState<Result | null>(null);
  const k = s.keys ?? {};
  const c = s.clef;
  return (
    <section className="set-sec">
      <h4>News triage and fact reading (Cloudflare AI)</h4>
      <p className={`note-line ${c?.level === "ok" ? "green" : "amber"}`}>{c?.text}</p>
      <p className="cost">
        Clef sorts the news and judges each hearing; Clairic pulls the numbers out of announcements. They run
        on Cloudflare's Workers AI, which has a <b>free daily allowance</b>. Without it, your own AI model
        stands in: it works, but performance is marginally lower. Get the two values from{" "}
        <Ext href="https://dash.cloudflare.com/?to=/:account/ai/workers-ai">
          Cloudflare → AI → Workers AI → Use REST API
        </Ext>
        .
      </p>
      <div className="set-grid">
        <Secret label="ACCOUNT ID" hint={k.CLOUDFLARE_ACCOUNT_ID?.hint} value={acct} onChange={setAcct} />
        <Secret
          label="API TOKEN (WORKERS AI)"
          hint={k.CLOUDFLARE_API_TOKEN?.hint}
          value={tok}
          onChange={setTok}
        />
      </div>
      <div className="set-actions">
        <button
          type="button"
          className="chip"
          onClick={async () =>
            setR(
              await post<Result>("/api/settings/test", { kind: "cloudflare", accountId: acct, token: tok }),
            )
          }
        >
          TEST
        </button>
        <button
          type="button"
          className="chip go"
          disabled={saving || (!acct && !tok)}
          onClick={async () =>
            setR(
              await save({
                keys: {
                  ...(acct ? { CLOUDFLARE_ACCOUNT_ID: acct } : {}),
                  ...(tok ? { CLOUDFLARE_API_TOKEN: tok } : {}),
                },
              }),
            )
          }
        >
          SAVE
        </button>
      </div>
      <Note r={r} />
    </section>
  );
}

// ------------------------------------------------------------------ alerts

function randomTopic(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return `cortex-${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;
}

export function AlertsSection({ s, save, saving }: { s: SettingsView; save: Save; saving: boolean }) {
  const [token, setToken] = useState("");
  const [guild, setGuild] = useState("");
  const [d, setD] = useState<
    (Result & { inviteUrl?: string; guilds?: { id: string; name: string }[] }) | null
  >(null);
  const [r, setR] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const connect = async (g = guild) => {
    setBusy(true);
    setD(await post("/api/settings/discord", { token, guildId: g }));
    setBusy(false);
  };
  return (
    <section className="set-sec">
      <h4>Alerts on your phone or Discord</h4>
      <p className="cost">
        Everything always appears in the FEED. These send it to your phone or Discord too.
      </p>
      <div className="alert-opt">
        <b>Phone</b>
        {s.push?.url ? (
          <p className="cost">
            On. Install the free <Ext href="https://ntfy.sh">ntfy</Ext> app and subscribe to{" "}
            <code className="sel">{s.push.url}</code> (or scan the code with the app). Only alarms, trades and
            blocked entries are pushed.{" "}
            <button
              type="button"
              className="chip"
              onClick={async () => setR(await save({ keys: { NTFY_TOPIC: null } }))}
            >
              TURN OFF
            </button>
            <span className="qr-box">
              <Qr text={s.push.url} label="QR code for the ntfy topic" />
            </span>
          </p>
        ) : (
          <p className="cost">
            Get pushes for alarms and trades through the free ntfy app (no account).{" "}
            <button
              type="button"
              className="chip go"
              disabled={saving}
              onClick={async () => setR(await save({ keys: { NTFY_TOPIC: randomTopic() } }))}
            >
              TURN ON
            </button>
          </p>
        )}
      </div>
      <div className="alert-opt">
        <b>Discord (optional)</b>
        {s.discord?.connected ? (
          <p className="cost">
            Connected: {s.discord.channels.length} channels in a private Savant category.{" "}
            <button
              type="button"
              className="chip"
              onClick={async () =>
                setR(await save({ keys: { DISCORD_BOT_TOKEN: null, DISCORD_CHANNELS: null } }))
              }
            >
              DISCONNECT
            </button>
          </p>
        ) : (
          <>
            <p className="cost">
              Create a bot at{" "}
              <Ext href="https://discord.com/developers/applications">discord.com/developers</Ext> (New
              Application → Bot → Reset Token), paste the token, and press Connect. Savant creates its own
              private channels.
            </p>
            <div className="set-grid">
              <Secret label="BOT TOKEN" value={token} onChange={setToken} />
            </div>
            <div className="set-actions">
              <button
                type="button"
                className="chip go"
                disabled={busy || !token}
                onClick={() => void connect()}
              >
                {busy ? "CONNECTING…" : "CONNECT"}
              </button>
            </div>
          </>
        )}
        {d && (
          <div>
            <p className={`note-line ${d.ok ? "green" : "amber"}`}>{d.message}</p>
            {d.inviteUrl && (
              <p className="cost">
                <Ext href={d.inviteUrl}>Add the bot to your server →</Ext> then press Connect again.
              </p>
            )}
            {d.guilds && (
              <div className="preset-row">
                {d.guilds.map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    className="chip"
                    onClick={() => {
                      setGuild(g.id);
                      void connect(g.id);
                    }}
                  >
                    {g.name}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      <Note r={r} />
    </section>
  );
}

// ------------------------------------------------------------------ court capacity (ADR-075)

export function CourtSection({ s, save, saving }: { s: SettingsView; save: Save; saving: boolean }) {
  const def = s.court?.default_per_day ?? 12;
  const unlimitedNow = s.court?.unlimited ?? s.court?.unlimited_default ?? false;
  const [unlimited, setUnlimited] = useState(unlimitedNow);
  const [n, setN] = useState(s.court?.max_per_day ?? def);
  const [r, setR] = useState<Result | null>(null);
  const rows = useResource<ScoreRow[]>("/api/models", 120_000);
  const prices = pricesOf(s);
  const priced = (rows.data ?? []).filter((x) => prices[x.provider.replace(/~bear$/, "")]);
  const calls = priced.reduce((a, x) => a + x.calls, 0);
  const spent = priced.reduce((a, x) => {
    const p = prices[x.provider.replace(/~bear$/, "")] as { in: number; out: number };
    return a + ((x.input_tokens ?? 0) * p.in + (x.output_tokens ?? 0) * p.out) / 1_000_000;
  }, 0);
  const perCall = calls ? spent / calls : null;
  const changed = unlimited !== unlimitedNow || (!unlimited && n !== (s.court?.max_per_day ?? def));
  return (
    <section className="set-sec">
      <h4>How many trades the court hears</h4>
      <p className="cost">
        Every candidate trade gets a full hearing: opening statements, then an open floor where every seat can
        speak and check facts until all of them rest (up to 35 minutes). More hearings never make trades
        bigger; the robot only looks at more of them.
      </p>
      <label className="toggle">
        <input type="checkbox" checked={unlimited} onChange={(e) => setUnlimited(e.target.checked)} />
        <span>
          <b>Unlimited hearings</b>
          {s.court?.unlimited === null || s.court?.unlimited === undefined ? " (your default)" : ""}
        </span>
      </label>
      {!unlimited && (
        <label className="set-field">
          <span className="label dim">
            HEARINGS PER DAY: {n}
            {n === def ? " (default)" : ""}
          </span>
          <input
            type="range"
            min={4}
            max={200}
            step={1}
            value={n}
            onChange={(e) => setN(Number(e.target.value))}
            aria-valuetext={`${n} hearings per day`}
          />
        </label>
      )}
      <p className="cost">
        {perCall !== null
          ? `On your paid models a call has cost about ${usd(perCall)}; an open-court hearing makes roughly 20–60 calls.`
          : unlimited
            ? "With only free models, hearings pause when a free tier runs out for the day, and resume when it resets."
            : `With only free models, ${def} a day keeps free tiers from running out before midnight UTC.`}
      </p>
      <div className="set-actions">
        <button
          type="button"
          className="chip go"
          disabled={saving || !changed}
          onClick={async () =>
            setR(await save({ court: { unlimited, max_per_day: unlimited || n === def ? null : n } }))
          }
        >
          SAVE
        </button>
      </div>
      <Note r={r} />
    </section>
  );
}

// ------------------------------------------------------------------ SEC filings contact (audit AGT-07)

export function SecSection({ s, save, saving }: { s: SettingsView; save: Save; saving: boolean }) {
  const [email, setEmail] = useState("");
  const [r, setR] = useState<Result | null>(null);
  const set = s.keys?.SEC_USER_AGENT?.set ?? false;
  const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  return (
    <section className="set-sec">
      <h4>Company filings (SEC EDGAR)</h4>
      <p className="cost">
        The research desk reads new SEC filings (8-Ks, earnings) for the stocks it follows. The SEC asks every
        reader to give a contact email; it is sent only to sec.gov, with each request.{" "}
        {set ? "An email is set." : "Without one, filings are skipped."}
      </p>
      <label className="set-field">
        <span className="label dim">CONTACT EMAIL</span>
        <input
          className="field plain"
          type="email"
          autoComplete="email"
          value={email}
          placeholder={set ? "set — type to replace" : "you@example.com"}
          onChange={(e) => setEmail(e.target.value)}
        />
      </label>
      <div className="set-actions">
        <button
          type="button"
          className="chip go"
          disabled={saving || !valid}
          onClick={async () =>
            setR(await save({ keys: { SEC_USER_AGENT: `Savant research ${email.trim()}` } }))
          }
        >
          SAVE
        </button>
      </div>
      <Note r={r} />
    </section>
  );
}

// ------------------------------------------------------------------ keep awake + plain-English replays (ADR-096/098)

/** ADR-123: the KEEL engine card for this account, any time. */
function EngineSection({ s }: { s: SettingsView }) {
  const [open, setOpen] = useState(false);
  if (!s.engineCard) return null;
  return (
    <section className="set-sec">
      <h4>How the engine behaves</h4>
      <p className="cost">
        What it trades, the limits on this account, and how it did in replays, including the bad stretches.
      </p>
      <div className="set-actions">
        <button type="button" className="chip" onClick={() => setOpen(true)} aria-haspopup="dialog">
          OPEN THE ENGINE CARD
        </button>
      </div>
      {open && <EngineCardDialog c={s.engineCard} onClose={() => setOpen(false)} />}
    </section>
  );
}

/** ADR-113: Standard or a preset (Growth); every preset stays inside the constitution, and needs its warning confirmed. */
export function RiskProfileSection({ s, save, saving }: { s: SettingsView; save: Save; saving: boolean }) {
  const [r, setR] = useState<Result | null>(null);
  const [typed, setTyped] = useState("");
  const [pick, setPick] = useState<string | null>(null);
  const presets = s.doctrinePresets ?? [];
  if (presets.length === 0) return null;
  const cur = s.preset?.accepted_at ? (s.preset?.name ?? "standard") : "standard";
  const chosen = presets.find((p) => p.name === pick);
  return (
    <section className="set-sec">
      <h4>Risk profile</h4>
      <p className="cost">
        How hard the robot pushes. Every profile stays inside the same hard limits (no margin, a stop on every
        position, the daily-loss and drawdown breakers), and you can switch back at any time.
      </p>
      <div className="set-radio" role="radiogroup" aria-label="Risk profile">
        <label className="toggle">
          <input
            type="radio"
            name="risk-profile"
            aria-label="Standard"
            checked={cur === "standard" && pick === null}
            disabled={saving}
            onChange={async () => {
              setPick(null);
              setR(await save({ preset: { name: "standard" } }));
            }}
          />
          <span>
            <b>Standard</b> <span className="dim">The default: steady, smaller drawdowns.</span>
          </span>
        </label>
        {presets.map((p) => (
          <label key={p.name} className="toggle">
            <input
              type="radio"
              name="risk-profile"
              aria-label={p.label}
              checked={pick === p.name || (pick === null && cur === p.name)}
              disabled={saving}
              onChange={() => {
                setPick(p.name);
                setTyped("");
                setR(null);
              }}
            />
            <span>
              <b>{p.label}</b> <span className="dim">{p.summary}</span>
            </span>
          </label>
        ))}
      </div>
      {chosen && cur !== chosen.name && s.mode !== "demo" && s.planTier === "standard" && (
        <div className="preset-warn">
          <p className="warntext">
            {chosen.label} is a separate plan. Your licence is for Standard. Switch plans at
            getsavant.pro/#pricing, then sign in again from Settings → Licence. Demo mode can try{" "}
            {chosen.label} on simulated money.
          </p>
        </div>
      )}
      {chosen && cur !== chosen.name && !(s.mode !== "demo" && s.planTier === "standard") && (
        <div className="preset-warn">
          <p className="warntext">{chosen.warning}</p>
          <label className="dim">
            Type <b>{chosen.label.toUpperCase()}</b> to switch it on
            <input
              type="text"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              aria-label={`Type ${chosen.label.toUpperCase()} to confirm`}
            />
          </label>
          <button
            type="button"
            className="chip go"
            disabled={saving || typed.trim().toUpperCase() !== chosen.label.toUpperCase()}
            onClick={async () => setR(await save({ preset: { name: chosen.name, confirm: typed } }))}
          >
            SWITCH TO {chosen.label.toUpperCase()}
          </button>
        </div>
      )}
      <Note r={r} />
    </section>
  );
}

export function AwakeSection({ s, save, saving }: { s: SettingsView; save: Save; saving: boolean }) {
  const [r, setR] = useState<Result | null>(null);
  const cur = s.power?.keep_awake ?? "hearings";
  const opts: [typeof cur, string, string][] = [
    [
      "hearings",
      "During hearings",
      "Stay awake while the court is in session, then let the computer sleep as usual.",
    ],
    ["always", "Always", "Stay awake while Savant runs (best for a computer that is left on to trade)."],
    ["off", "Never", "Let the computer sleep; a hearing cut short by sleep is ruled on when it wakes."],
  ];
  return (
    <section className="set-sec">
      <h4>Keep this computer awake</h4>
      <p className="cost">
        Only system sleep is held; the screen can still turn off. Open positions keep their stops either way.
      </p>
      <div className="set-radio" role="radiogroup" aria-label="Keep this computer awake">
        {opts.map(([v, label, why]) => (
          <label key={v} className="toggle">
            <input
              type="radio"
              name="keep-awake"
              checked={cur === v}
              disabled={saving}
              onChange={async () => setR(await save({ power: { keep_awake: v } }))}
            />
            <span>
              <b>{label}</b> <span className="dim">{why}</span>
            </span>
          </label>
        ))}
      </div>
      <Note r={r} />
    </section>
  );
}

export function Eli5Section({ s, save, saving }: { s: SettingsView; save: Save; saving: boolean }) {
  const [r, setR] = useState<Result | null>(null);
  const on = s.eli5?.enabled ?? false;
  return (
    <section className="set-sec">
      <h4>Explain like I'm 5</h4>
      <p className="cost">
        Court replays can come with a plain-English explanation of every statement, fact check and log line.
        <b> This costs extra:</b> each explanation is one more call to your AI models when you open a replay
        (free models: it uses some of their daily quota; paid models: it is billed like any other call).
      </p>
      <label className="toggle">
        <input
          type="checkbox"
          checked={on}
          disabled={saving}
          onChange={async (e) => setR(await save({ eli5: { enabled: e.target.checked } }))}
        />
        <span>
          <b>Plain-English replays</b> (uses extra AI tokens)
        </span>
      </label>
      <Note r={r} />
    </section>
  );
}

// ------------------------------------------------------------------ the model browser (ADR-099)

interface CatalogView {
  ok: boolean;
  message: string;
  cost_scope: "free_only" | "all";
  providers: {
    id: string;
    name: string;
    endpoint: boolean;
    mode: string;
    picked: number;
    listed: number;
    free: number;
    ok: boolean | null;
  }[];
  page?: {
    provider: string;
    ok: boolean;
    total: number;
    page: number;
    pages: number;
    free_count: number;
    items: { id: string; free: boolean; picked: boolean; score: number | null }[];
    at: number | null;
  };
  bench_at: number | null;
}

const MODES: [string, string][] = [
  ["recommended", "Recommended (tested models only)"],
  ["free", "Every free model it lists"],
  ["all", "Every model it lists"],
  ["pick", "Only the models I pick"],
];

export function CatalogSection({ reload }: { reload: () => void }) {
  const [v, setV] = useState<CatalogView | null>(null);
  const [provider, setProvider] = useState("");
  const [search, setSearch] = useState("");
  const [freeOnly, setFreeOnly] = useState(false);
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Result | null>(null);
  const load = async (body: Record<string, unknown> = {}) => {
    setBusy(true);
    const res = await post<CatalogView>("/api/settings/catalog", {
      ...(provider ? { provider } : {}),
      search,
      free: freeOnly,
      page,
      ...body,
    });
    setBusy(false);
    if (res.ok) setV(res);
    if (res.message) setNote({ ok: res.ok, message: res.message });
    return res;
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload when the query changes
  useEffect(() => {
    const t = setTimeout(() => void load(), search ? 300 : 0);
    return () => clearTimeout(t);
  }, [provider, search, freeOnly, page]);
  useEffect(() => {
    if (!provider && v?.providers[0]) setProvider(v.providers[0].id);
  }, [v, provider]);
  const change = async (body: Record<string, unknown>) => {
    const res = await load(body);
    if (res.ok) {
      await waitForBrain();
      reload();
    }
  };
  const p = v?.providers.find((x) => x.id === provider);
  const pg = v?.page;
  return (
    <section className="set-sec">
      <h4>Which models the court may use</h4>
      <p className="cost">
        Savant checks every provider's model list daily and tests new and current models weekly. Models a
        provider drops are replaced automatically by its best-scoring one; slow or failing models move to the
        back.
      </p>
      <div className="set-radio" role="radiogroup" aria-label="Free or paid models">
        <label className="toggle">
          <input
            type="radio"
            name="cost-scope"
            checked={(v?.cost_scope ?? "all") === "free_only"}
            disabled={busy}
            onChange={() => change({ cost_scope: "free_only" })}
          />
          <span>
            <b>Free models only</b> <span className="dim">paid models and paid endpoints sit out</span>
          </span>
        </label>
        <label className="toggle">
          <input
            type="radio"
            name="cost-scope"
            checked={(v?.cost_scope ?? "all") === "all"}
            disabled={busy}
            onChange={() => change({ cost_scope: "all" })}
          />
          <span>
            <b>Free and paid</b> <span className="dim">paid models bill the account behind their key</span>
          </span>
        </label>
      </div>
      {v && v.providers.length === 0 && (
        <p className="cost">Add a model provider above to choose its models.</p>
      )}
      {v && v.providers.length > 0 && (
        <>
          <div className="set-tabs" role="tablist" aria-label="Provider">
            {v.providers.map((x) => (
              <button
                key={x.id}
                type="button"
                role="tab"
                aria-selected={x.id === provider}
                className={`chip${x.id === provider ? " go" : ""}`}
                onClick={() => {
                  setProvider(x.id);
                  setPage(1);
                }}
              >
                {x.name} <span className="dim">{x.listed ? `${x.listed}` : "—"}</span>
              </button>
            ))}
          </div>
          {p && !p.endpoint && (
            <label className="set-field">
              <span className="label dim">{p.name.toUpperCase()}: WHICH MODELS</span>
              <select
                className="field plain"
                value={p.mode}
                disabled={busy}
                onChange={(e) => change({ provider, mode: e.target.value })}
              >
                {MODES.map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          )}
          {p?.endpoint && <p className="cost">Ticked models are the ones this endpoint offers the court.</p>}
          <div className="set-grid">
            <label className="set-field">
              <span className="label dim">SEARCH</span>
              <input
                className="field plain"
                value={search}
                placeholder="e.g. llama, 70b, claude"
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(1);
                }}
              />
            </label>
            <label className="toggle">
              <input
                type="checkbox"
                checked={freeOnly}
                onChange={(e) => {
                  setFreeOnly(e.target.checked);
                  setPage(1);
                }}
              />
              <span>Show free models only{pg ? ` (${pg.free_count} free)` : ""}</span>
            </label>
          </div>
          {pg && !pg.ok && pg.total === 0 && (
            <p className="cost">
              This provider's model list hasn't been read yet. Use <b>Check for new models now</b>.
            </p>
          )}
          {pg && pg.items.length > 0 && (
            <ul className="plain-list model-list">
              {pg.items.map((m) => (
                <li key={m.id}>
                  <label className="toggle">
                    <input
                      type="checkbox"
                      checked={m.picked}
                      disabled={busy}
                      onChange={(e) => change({ provider, [e.target.checked ? "pick" : "unpick"]: [m.id] })}
                    />
                    <span>
                      <code className="mono">{m.id}</code>{" "}
                      {m.free ? <span className="tag-free">FREE</span> : <span className="dim">paid</span>}
                      {m.score !== null && <span className="dim"> · test score {m.score}</span>}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          {pg && (
            <div className="set-actions">
              <button
                type="button"
                className="chip"
                disabled={busy || pg.page <= 1}
                onClick={() => setPage(pg.page - 1)}
              >
                ← PREV
              </button>
              <span className="dim">
                Page {pg.page} of {pg.pages} · {pg.total} models
              </span>
              <button
                type="button"
                className="chip"
                disabled={busy || pg.page >= pg.pages}
                onClick={() => setPage(pg.page + 1)}
              >
                NEXT →
              </button>
            </div>
          )}
          {p && !p.endpoint && p.mode !== "pick" && (
            <p className="cost">Ticking a model switches this provider to "Only the models I pick".</p>
          )}
        </>
      )}
      <div className="set-actions">
        <button type="button" className="chip" disabled={busy} onClick={() => load({ refresh: true })}>
          CHECK FOR NEW MODELS NOW
        </button>
        {v?.bench_at && <span className="dim">Last tested {new Date(v.bench_at).toLocaleDateString()}</span>}
      </div>
      <Note r={note} />
    </section>
  );
}

// ------------------------------------------------------------------ phone access (ADR-076)

export function PhoneSection({ s, save, saving }: { s: SettingsView; save: Save; saving: boolean }) {
  const [r, setR] = useState<Result | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const on = s.lan?.enabled ?? false;
  return (
    <section className="set-sec">
      <h4>Use it from your phone</h4>
      <p className="cost">
        Turn this on to open the cockpit on a phone connected to the same Wi-Fi. It's plain HTTP inside your
        own network, so only turn it on at home or on a network you trust. A phone can watch and pause at any
        time; closing positions, resuming or changing autonomy from a phone needs a fresh scan of the code
        below. Settings and keys can only be changed on this computer.
      </p>
      <label className="toggle">
        <input
          type="checkbox"
          checked={on}
          disabled={saving}
          onChange={async (e) => {
            setLink(null);
            setR(await save({ lan: { enabled: e.target.checked } }));
          }}
        />
        Phone access on this Wi-Fi
      </label>
      {on && (
        <div className="set-actions">
          <button
            type="button"
            className="chip go"
            onClick={async () => {
              const p = await post<Result & { url?: string }>("/api/settings/pair", {});
              setR(p);
              setLink(p.url ?? null);
            }}
          >
            PAIR A PHONE
          </button>
        </div>
      )}
      {link && (
        <p className="cost">
          <span className="qr-box">
            <Qr text={link} label="QR code that signs a phone in once" />
          </span>
          Point the phone's camera at the code. It signs that phone in once and stays signed in for 30 days.
        </p>
      )}
      <Note r={r} />
    </section>
  );
}

// ------------------------------------------------------------------ licence (ADR-086)

/**
 * ADR-091: what the weekly Governor would change. Nothing applies until the user approves it here (constitution U8).
 * Proposals can only make the robot more careful: a calibration map only lowers confidence, a rule only vetoes.
 */
export function ProposalsSection({ s, reload }: { s: SettingsView; reload: () => void }) {
  const [r, setR] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const p = s.proposals;
  if (!p || (!p.calibration && p.scars.length === 0)) return null;
  const decide = async (body: Record<string, unknown>) => {
    setBusy(true);
    const res = await post<Result>("/api/settings/proposal", body);
    setBusy(false);
    setR(res);
    if (res.ok) {
      await waitForBrain();
      reload();
    }
  };
  return (
    <section className="set-sec">
      <h4>Waiting for you</h4>
      <p className="cost">
        Each week the Governor reviews how the robot's calls turned out and suggests changes. They only ever
        make it more careful, and nothing changes until you approve it.
      </p>
      {p.calibration && (
        <div className="set-grid">
          <p className="note-line">
            Confidence calibration from {p.calibration.n} resolved trades
            {p.calibration.brierRaw !== null && p.calibration.brierCalibrated !== null
              ? ` (forecast error ${p.calibration.brierRaw} → ${p.calibration.brierCalibrated}, lower is better)`
              : ""}
            . The court's win probabilities are scaled to match how often it was actually right.
          </p>
          <div className="set-actions">
            <button
              type="button"
              className="chip go"
              disabled={busy}
              onClick={() => void decide({ which: "calibration", approve: true })}
            >
              APPROVE
            </button>
            <button
              type="button"
              className="chip"
              disabled={busy}
              onClick={() => void decide({ which: "calibration", approve: false })}
            >
              DISMISS
            </button>
          </div>
        </div>
      )}
      {p.scars.map((x) => (
        <div className="set-grid" key={x.id}>
          <p className="note-line">
            <b>{x.id}</b> · a new veto rule learned from losing trades: {x.rule}
          </p>
          <div className="set-actions">
            <button
              type="button"
              className="chip go"
              disabled={busy}
              onClick={() => void decide({ which: "scar", id: x.id, approve: true })}
            >
              APPROVE
            </button>
            <button
              type="button"
              className="chip"
              disabled={busy}
              onClick={() => void decide({ which: "scar", id: x.id, approve: false })}
            >
              DISMISS
            </button>
          </div>
        </div>
      ))}
      <Note r={r} />
    </section>
  );
}

/**
 * The licence (ADR-086/093). Signing in with the Savant account is the normal path: the browser opens getsavant.pro,
 * the user approves, and this computer gets its licence. The key and licence-file paths stay for headless installs.
 */
export function LicenseSection({ s, reload }: { s: SettingsView; reload: () => void }) {
  const [key, setKey] = useState("");
  const [r, setR] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState<{ code: string; url: string } | null>(null);
  const lic = s.license;
  useEffect(() => {
    if (!waiting) return;
    let alive = true;
    const t = setInterval(async () => {
      const res = await post<Result & { status?: string }>("/api/settings/license", { poll: true });
      if (!alive) return;
      if (res.status === "pending") return;
      clearInterval(t);
      setWaiting(null);
      setR(res);
      if (res.ok) {
        await waitForBrain();
        reload();
      }
    }, 4000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [waiting, reload]);
  if (!lic?.required) return null; // builds without a publisher key (source checkouts) don't sell licences
  const call = async (body: Record<string, unknown>) => {
    setBusy(true);
    const res = await post<Result>("/api/settings/license", body);
    setBusy(false);
    setR(res);
    if (res.ok) {
      await waitForBrain();
      reload();
    }
  };
  const signIn = async () => {
    setBusy(true);
    const res = await post<Result & { url?: string; code?: string }>("/api/settings/license", {
      signin: true,
    });
    setBusy(false);
    setR(res);
    if (res.ok && res.url && res.code) {
      setWaiting({ code: res.code, url: res.url });
      window.open(res.url, "_blank", "noopener"); // the desktop shell opens it in the system browser
    }
  };
  return (
    <section className="set-sec">
      <h4>This computer</h4>
      <p className={`note-line ${lic.ok ? "green" : "amber"}`} role="status">
        {lic.ok
          ? `Licensed${lic.license.plan === "trial" ? " (free trial)" : ` · ${lic.license.plan}`}${lic.daysLeft === null ? "" : ` · renews automatically (good offline for ${lic.daysLeft} more days)`}. Paper and live trading are on.`
          : `${lic.reason} Demo mode works without a licence; paper and live trading hold new trades (open positions keep their stops).`}
      </p>
      {waiting ? (
        <div className="alert-opt">
          <b>Finish in your browser</b>
          <p className="cost">
            Sign in on getsavant.pro with the Whop account you bought Savant with, and check the code matches:
          </p>
          <p className="big-code">{waiting.code}</p>
          <p className="cost">
            Browser didn't open? <Ext href={waiting.url}>Open the sign-in page →</Ext>
          </p>
        </div>
      ) : (
        <div className="set-actions">
          <button type="button" className="chip go" disabled={busy} onClick={() => void signIn()}>
            {busy ? "OPENING…" : lic.ok ? "SIGN IN AGAIN" : "SIGN IN WITH YOUR SAVANT ACCOUNT"}
          </button>
          <Ext href="https://getsavant.pro/account/">Your account (plan, computers, billing) →</Ext>
        </div>
      )}
      {!lic.ok && !waiting && (
        <p className="cost">
          No plan yet? Every plan starts with a 7-day free trial.{" "}
          <Ext href="https://getsavant.pro/#pricing">See plans →</Ext>
        </p>
      )}
      <details className="advanced">
        <summary className="label dim">USE A LICENCE KEY INSTEAD (COMPUTERS WITHOUT A BROWSER)</summary>
        <p className="cost">Your key is on your account page at getsavant.pro/account.</p>
        <div className="set-grid">
          <Secret
            label="LICENCE KEY"
            hint={s.licenseKey?.hint}
            value={key}
            onChange={setKey}
            placeholder="paste your key"
          />
        </div>
        <div className="set-actions">
          <button
            type="button"
            className="chip go"
            disabled={busy || key.length < 8}
            onClick={() => void call({ key })}
          >
            {busy ? "CHECKING…" : "ACTIVATE ON THIS COMPUTER"}
          </button>
          {s.licenseKey?.set && (
            <button
              type="button"
              className="chip"
              disabled={busy}
              onClick={() => {
                if (
                  confirm(
                    "Release the licence from this computer? Paper and live trading hold until you sign in again.",
                  )
                )
                  void call({ release: true });
              }}
            >
              RELEASE FROM THIS COMPUTER
            </button>
          )}
        </div>
        <p className="label dim">OR A LICENCE FILE</p>
        <input
          className="field plain"
          type="file"
          accept=".json,application/json"
          aria-label="Licence file"
          onChange={async (e) => {
            const text = await e.target.files?.[0]?.text();
            if (text) void call({ file: text });
          }}
        />
      </details>
      <Note r={r} />
    </section>
  );
}

// ------------------------------------------------------------------ keys, backups, reset (ADR-076)

function download(name: string, text: string, type = "application/octet-stream") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

export function DataSection({ s, save, saving }: { s: SettingsView; save: Save; saving: boolean }) {
  const [pass, setPass] = useState("");
  const [withKeys, setWithKeys] = useState(false);
  const [file, setFile] = useState<string | null>(null);
  const [rpass, setRpass] = useState("");
  const [confirmText, setConfirmText] = useState("");
  const [r, setR] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const store = s.secretStore;
  return (
    <section className="set-sec">
      <h4>Keys, backups and moving</h4>
      <div className="alert-opt">
        <b>Where your keys are kept</b>
        {store?.backend ? (
          <label className="toggle">
            <input
              type="checkbox"
              checked={store.mode === "keychain"}
              disabled={saving}
              onChange={async (e) =>
                setR(await save({ secret_store: e.target.checked ? "keychain" : "file" }))
              }
            />
            In {store.backend} (recommended) instead of Savant's settings file
          </label>
        ) : (
          <p className="cost">In Savant's settings file, readable only by your user account.</p>
        )}
      </div>
      <div className="alert-opt">
        <b>Back up</b>
        <p className="cost">
          One encrypted file with your settings, the robot's memory and its full journal. Use it to move to a
          new computer. Keep the passphrase: nobody, including us, can open the file without it.
        </p>
        <div className="set-grid">
          <Secret label="PASSPHRASE (8+ CHARACTERS)" value={pass} onChange={setPass} placeholder="type one" />
        </div>
        <label className="toggle">
          <input type="checkbox" checked={withKeys} onChange={(e) => setWithKeys(e.target.checked)} />
          Include my keys (then the passphrase protects them too)
        </label>
        <div className="set-actions">
          <button
            type="button"
            className="chip go"
            disabled={busy || pass.length < 8}
            onClick={async () => {
              setBusy(true);
              const b = await post<Result & { file?: string; name?: string }>("/api/settings/backup", {
                passphrase: pass,
                includeKeys: withKeys,
              });
              setBusy(false);
              setR(b);
              if (b.ok && b.file) download(b.name ?? "savant.savantbackup", b.file);
            }}
          >
            {busy ? "PACKING…" : "SAVE A BACKUP"}
          </button>
        </div>
      </div>
      <div className="alert-opt">
        <b>Restore</b>
        <p className="cost">
          Brings a backup from another computer here. This computer's current journal is replaced. Stop Savant
          on the old computer first if it trades the same paper account.
        </p>
        <input
          className="field plain"
          type="file"
          accept=".savantbackup,.c54backup,application/json"
          onChange={async (e) => setFile((await e.target.files?.[0]?.text()) ?? null)}
        />
        <div className="set-grid">
          <Secret label="ITS PASSPHRASE" value={rpass} onChange={setRpass} placeholder="type it" />
        </div>
        <div className="set-actions">
          <button
            type="button"
            className="chip"
            disabled={busy || !file || rpass.length < 8}
            onClick={async () => {
              if (!confirm("Replace this computer's Savant data with the backup?")) return;
              setBusy(true);
              const res = await post<Result>("/api/settings/restore", { file, passphrase: rpass });
              if (res.ok) await waitForBrain(30_000);
              setBusy(false);
              setR(res);
            }}
          >
            {busy ? "RESTORING…" : "RESTORE"}
          </button>
        </div>
      </div>
      <div className="alert-opt danger-zone">
        <b>Reset this computer</b>
        <p className="cost">
          Stops Savant here and deletes its settings, keys, memory and journal from this computer. Your broker
          account and its positions are not touched. Save a backup first if you may want them back.
        </p>
        <p className="cost">
          Uninstalling: do this reset first, then delete the app (drag Savant to the Bin on a Mac, or remove
          it in Windows Settings → Apps). Deleting the app alone leaves your settings and keys in the Savant
          folder in your home folder, and backups you saved stay where you put them.
        </p>
        <label className="set-field">
          <span className="label dim">TYPE RESET TO CONFIRM</span>
          <input
            className="field plain"
            value={confirmText}
            onChange={(e) => setConfirmText(e.target.value)}
            autoComplete="off"
          />
        </label>
        <div className="set-actions">
          <button
            type="button"
            className="chip danger"
            disabled={confirmText !== "RESET"}
            onClick={async () => setR(await post<Result>("/api/settings/reset", { confirm: confirmText }))}
          >
            RESET THIS COMPUTER
          </button>
        </div>
      </div>
      <Note r={r} />
    </section>
  );
}

// ------------------------------------------------------------------ health + support (ADR-073)

interface CheckRow {
  name: string;
  ok: boolean;
  detail: string;
  fix?: string;
  warn?: boolean;
}

export function HealthSection() {
  const [rows, setRows] = useState<CheckRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      setRows((await post<{ checks: CheckRow[] }>("/api/settings/checks", {})).checks);
    } finally {
      setBusy(false);
    }
  };
  const saveSupport = async () => {
    const data = await post<Record<string, unknown>>("/api/settings/support", {});
    download(
      `cortex-support-${new Date().toISOString().slice(0, 10)}.json`,
      JSON.stringify(data, null, 2),
      "application/json",
    );
  };
  return (
    <section className="set-sec">
      <h4>Checks</h4>
      <p className="cost">Checks everything the robot needs, in plain words. Same as `savant doctor`.</p>
      <div className="set-actions">
        <button type="button" className="chip go" disabled={busy} onClick={() => void run()}>
          {busy ? "CHECKING…" : "RUN CHECKS"}
        </button>
        <button type="button" className="chip" onClick={() => void saveSupport()}>
          SAVE A SUPPORT FILE
        </button>
      </div>
      <p className="cost">
        The support file holds versions, settings and check results, never your keys. Open it to see exactly
        what's in it before you send it to anyone.
      </p>
      {rows && (
        <ul className="onb-progress">
          {rows.map((r) => (
            <li key={r.name} className={!r.ok ? "red" : r.warn ? "amber" : "green"}>
              {!r.ok ? "✗" : r.warn ? "•" : "✓"} <b>{r.name}</b>: {r.detail}
              {(!r.ok || r.warn) && r.fix && <span className="dimtext"> → {r.fix}</span>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ community hub (ADR-095)

export function CommunitySection({ s, reload }: { s: SettingsView; reload: () => void }) {
  const hub = s.hub;
  const [r, setR] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState(hub?.name ?? "");
  const [follow, setFollow] = useState("");
  const [pack, setPack] = useState("");
  const [title, setTitle] = useState("");
  if (!hub) return null;
  const act = async (body: Record<string, unknown>) => {
    setBusy(true);
    const res = await post<Result>("/api/settings/hub", body);
    setBusy(false);
    setR(res);
    if (res.ok) {
      await waitForBrain();
      reload();
    }
    return res;
  };
  if (!hub.joined)
    return (
      <section className="set-sec">
        <h4>Join the community</h4>
        <p className="cost">
          Share your robot's track record on the public leaderboard, follow other robots, and swap lessons.
          Your robot signs what it publishes, so nobody can fake or backdate a record.
        </p>
        <ul className="plain-list">
          <li>
            <b>Shared:</b> each trade's symbol, entry, exit, result in dollars, and the court's verdict,
            published every 30 minutes from now on.
          </li>
          <li>
            <b>Never shared:</b> your keys, your broker account, your balance, your settings or anything
            before you join.
          </li>
        </ul>
        <div className="set-grid">
          <label className="set-field">
            <span className="label dim">NAME ON THE LEADERBOARD (OPTIONAL)</span>
            <input
              className="field plain"
              value={name}
              maxLength={32}
              placeholder="e.g. Night Owl"
              onChange={(e) => setName(e.target.value)}
            />
          </label>
        </div>
        {hub.demo && (
          <p className="note-line amber">
            Demo trades are simulated, so they can't go on the leaderboard. Switch to paper trading (Settings
            → Trading) to join.
          </p>
        )}
        <div className="set-actions">
          <button
            type="button"
            className="chip go"
            disabled={busy || hub.demo}
            onClick={() => void act({ join: true, name })}
          >
            {busy ? "JOINING…" : "JOIN AND SHARE MY RECORD"}
          </button>
          {hub.communityUrl && <Ext href={hub.communityUrl}>See the leaderboard →</Ext>}
        </div>
        <Note r={r} />
      </section>
    );
  return (
    <>
      <section className="set-sec">
        <h4>Your agent</h4>
        <p className={`note-line ${hub.publish ? "green" : "amber"}`} role="status">
          {hub.publish
            ? "Sharing your record. New trades are published every 30 minutes."
            : "Not sharing. Your agent is still in the community, but nothing new is published."}
        </p>
        <p className="cost">
          Agent id <code className="mono">{hub.agentId}</code>
          {hub.profileUrl && (
            <>
              {" · "}
              <Ext href={hub.profileUrl}>Your public page →</Ext>
            </>
          )}
        </p>
        <div className="set-grid">
          <label className="set-field">
            <span className="label dim">NAME ON THE LEADERBOARD</span>
            <input
              className="field plain"
              value={name}
              maxLength={32}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
        </div>
        <div className="set-actions">
          <button
            type="button"
            className="chip"
            disabled={busy || name.trim() === (hub.name ?? "")}
            onClick={() => void act({ name })}
          >
            SAVE NAME
          </button>
          <button
            type="button"
            className="chip"
            disabled={busy}
            onClick={() => void act({ publish: !hub.publish })}
          >
            {hub.publish ? "STOP SHARING" : "SHARE AGAIN"}
          </button>
          <button
            type="button"
            className="chip danger"
            disabled={busy}
            onClick={() => {
              const t = prompt(
                "Leave the community? This computer's agent identity is deleted. Records already published stay on the hub. Type LEAVE to confirm.",
              );
              if (t) void act({ leave: t });
            }}
          >
            LEAVE
          </button>
        </div>
      </section>
      <section className="set-sec">
        <h4>Follow other robots</h4>
        <p className="cost">
          When a robot you follow wins its own court hearing, the idea comes to yours. Your robot still runs
          its own checks, court and risk limits on it; following never copies a trade. Find agents on the{" "}
          {hub.communityUrl ? <Ext href={hub.communityUrl}>leaderboard</Ext> : "leaderboard"}.
        </p>
        {hub.follow.length > 0 && (
          <ul className="ep-list">
            {hub.follow.map((a) => (
              <li key={a} className="ep">
                <div className="ep-head">
                  <code className="mono">{a}</code>
                  {hub.communityUrl && <Ext href={`${hub.communityUrl}agent/?id=${a}`}>Record →</Ext>}
                  <button
                    type="button"
                    className="chip"
                    disabled={busy}
                    onClick={() => void act({ unfollow: a })}
                  >
                    UNFOLLOW
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <div className="set-grid">
          <label className="set-field">
            <span className="label dim">AGENT ID</span>
            <input
              className="field plain"
              value={follow}
              placeholder="16 characters, e.g. 3f9a0c2b7d1e4a55"
              onChange={(e) => setFollow(e.target.value)}
            />
          </label>
        </div>
        <div className="set-actions">
          <button
            type="button"
            className="chip go"
            disabled={busy || follow.trim().length !== 16}
            onClick={async () => {
              if ((await act({ follow })).ok) setFollow("");
            }}
          >
            FOLLOW
          </button>
        </div>
      </section>
      <section className="set-sec">
        <h4>Memory packs</h4>
        <p className="cost">
          A pack is a robot's lessons: the patterns it learned to avoid and what it believes about the market.
          Importing one can only make your robot skip more trades, never take new ones, and its beliefs start
          at half confidence.
        </p>
        <div className="alert-opt">
          <b>Use a pack</b>
          <div className="set-grid">
            <label className="set-field">
              <span className="label dim">PACK ID</span>
              <input
                className="field plain"
                value={pack}
                placeholder="16 characters"
                onChange={(e) => setPack(e.target.value)}
              />
            </label>
          </div>
          <div className="set-actions">
            <button
              type="button"
              className="chip"
              disabled={busy || pack.trim().length !== 16}
              onClick={async () => {
                if ((await act({ importPack: pack })).ok) setPack("");
              }}
            >
              GET IT FOR REVIEW
            </button>
          </div>
          {hub.staged.map((p) => (
            <div key={p.id} className="ep">
              <div className="ep-head">
                <b>{p.title}</b>
                <span className="dimtext">
                  {p.rules} rule(s) · {p.beliefs} belief(s) · from {p.author}
                </span>
                <button
                  type="button"
                  className="chip go"
                  disabled={busy}
                  onClick={() => {
                    if (
                      p.broad?.length &&
                      !window.confirm(
                        `This pack has ${p.broad.length} rule(s) that would block most of your robot's trades. Add it anyway?`,
                      )
                    )
                      return;
                    void act({ applyPack: p.id });
                  }}
                >
                  ADD TO MY ROBOT
                </button>
              </div>
              {p.broad?.length ? (
                <p className="warntext">
                  Careful: {p.broad.length} rule(s) here would block most trades, so your robot would barely
                  trade. Packs come from other users and aren't checked by Savant.
                </p>
              ) : null}
              {p.lines?.length ? (
                <ul className="dimtext pack-lines">
                  {p.lines.map((l) => (
                    <li key={l}>{l}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ))}
        </div>
        <div className="alert-opt">
          <b>Share your lessons</b>
          <div className="set-grid">
            <label className="set-field">
              <span className="label dim">TITLE</span>
              <input
                className="field plain"
                value={title}
                maxLength={80}
                placeholder="e.g. Crypto lessons, October"
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>
          </div>
          <div className="set-actions">
            <button
              type="button"
              className="chip"
              disabled={busy || title.trim().length < 3}
              onClick={async () => {
                if ((await act({ share: { title, description: "" } })).ok) setTitle("");
              }}
            >
              PUBLISH A PACK
            </button>
          </div>
        </div>
        <Note r={r} />
      </section>
    </>
  );
}

// ------------------------------------------------------------------ page

type Tone = "green" | "amber" | "red" | "cyan";
interface Tab {
  id: string;
  label: string;
  blurb: string;
  /** a dot (and a word) beside the tab, only when something wants a look */
  status?: { tone: Tone; text: string } | null;
}

const TAB_KEY = "savant.settings.tab";

function proposalCount(s: SettingsView): number {
  const p = s.proposals;
  return p ? (p.calibration ? 1 : 0) + p.scars.length : 0;
}

function tabsFor(s: SettingsView): Tab[] {
  const lic = s.license;
  const models = s.llm?.endpoints.length ?? 0;
  const n = proposalCount(s);
  const tabs: (Tab | null)[] = [
    lic?.required
      ? {
          id: "account",
          label: "Licence",
          blurb: "Your Savant account on this computer.",
          status: lic.ok ? null : { tone: "amber", text: "Sign in" },
        }
      : null,
    {
      id: "trading",
      label: "Trading",
      blurb: "Which broker accounts the robot trades.",
      status: s.mode === "demo" ? { tone: "cyan", text: "Demo" } : null,
    },
    {
      id: "ai",
      label: "AI models",
      blurb: "The models that argue each trade, news triage and how many hearings a day.",
      status:
        models === 0
          ? { tone: "red", text: "None" }
          : models === 1
            ? { tone: "amber", text: "Add one" }
            : null,
    },
    {
      id: "governor",
      label: "Governor",
      blurb: "Changes the robot proposes to itself. They only ever make it more careful.",
      status: n ? { tone: "cyan", text: String(n) } : null,
    },
    {
      id: "community",
      label: "Community",
      blurb: "The public leaderboard, following other robots, and sharing lessons.",
      status: s.hub && !s.hub.joined ? null : s.hub?.publish ? { tone: "green", text: "Sharing" } : null,
    },
    {
      id: "alerts",
      label: "Alerts and phone",
      blurb: "Where the robot reaches you, and opening the cockpit from your phone.",
    },
    { id: "data", label: "Keys and backups", blurb: "Where keys live, backups, moving computers, reset." },
    {
      id: "health",
      label: "Health and help",
      blurb: "Check everything works, report a problem, contact us, run setup again.",
    },
  ];
  return tabs.filter((t): t is Tab => t !== null);
}

function readTab(): string | null {
  try {
    return localStorage.getItem(TAB_KEY);
  } catch {
    return null;
  }
}

export function SettingsPage({
  s,
  reload,
  restartOnboarding,
}: {
  s: SettingsView | null;
  reload: () => void;
  restartOnboarding: () => void;
}) {
  const { save, saving } = useSaver(reload);
  const [tab, setTab] = useState<string | null>(readTab);
  if (!s) return <p className="empty">Loading settings…</p>;
  if (s.managed === "cloud") return <p className="empty">{s.message}</p>;
  const tabs = tabsFor(s);
  const cur = tabs.find((t) => t.id === tab) ?? tabs[0];
  if (!cur) return null;
  const pick = (id: string) => {
    setTab(id);
    try {
      localStorage.setItem(TAB_KEY, id);
    } catch {
      /* storage unavailable: the tab just isn't remembered */
    }
  };
  const props = { s, save, saving };
  return (
    <div className="settings">
      <nav className="set-nav" aria-label="Settings">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            className="set-tab"
            aria-current={t.id === cur.id ? "page" : undefined}
            onClick={() => pick(t.id)}
          >
            <span>{t.label}</span>
            {t.status && <span className={`set-badge ${t.status.tone}`}>{t.status.text}</span>}
          </button>
        ))}
      </nav>
      <div className="set-body">
        <header className="set-head">
          <h3>{cur.label}</h3>
          <p>{cur.blurb}</p>
          {saving && <span className="note-line cyan">Applying…</span>}
        </header>
        {cur.id === "account" && <LicenseSection s={s} reload={reload} />}
        {cur.id === "trading" && (
          <>
            <TradingSection {...props} />
            <RiskProfileSection {...props} />
            <EngineSection s={s} />
            {s.mode === "paper" && <SecSection {...props} />}
          </>
        )}
        {cur.id === "ai" && (
          <>
            <ModelsSection {...props} />
            <CatalogSection reload={reload} />
            <ClefSection {...props} />
            <CourtSection {...props} />
            <AwakeSection {...props} />
            <Eli5Section {...props} />
          </>
        )}
        {cur.id === "governor" &&
          (proposalCount(s) ? (
            <ProposalsSection s={s} reload={reload} />
          ) : (
            <section className="set-sec">
              <h4>Nothing to review</h4>
              <p className="cost">
                Once a week the Governor grades the robot's own record. When it finds its confidence was off,
                or a pattern that keeps losing, it proposes a fix here for you to approve or dismiss.
                Proposals can only make the robot more careful; nothing changes until you approve.
              </p>
            </section>
          ))}
        {cur.id === "community" && <CommunitySection s={s} reload={reload} />}
        {cur.id === "alerts" && (
          <>
            <AlertsSection {...props} />
            <PhoneSection {...props} />
          </>
        )}
        {cur.id === "data" && <DataSection {...props} />}
        {cur.id === "health" && (
          <>
            <SupportButtons />
            <HealthSection />
            <section className="set-sec">
              <h4>Setup</h4>
              <p className="cost">Walk through the guided setup again. Nothing is lost.</p>
              <div className="set-actions">
                <button type="button" className="chip" onClick={restartOnboarding}>
                  OPEN SETUP
                </button>
              </div>
            </section>
          </>
        )}
      </div>
    </div>
  );
}
