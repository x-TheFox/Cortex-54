import { useEffect, useRef, useState } from "react";
import { post, useResource } from "./api.ts";

/**
 * ASSIZE, the court transcript (ADR-123). A hearing reads top to bottom like a record: the matter, the advocate, the
 * contrarian, the rebuttal, the panel, the arbiter, and the ruling (the WRIT). Playback reveals it step by step at
 * reading speed; everything said so far stays on screen. A recorded hearing replayed in the demo says so plainly.
 */
export interface ReplayStep {
  id: number;
  who: string;
  emoji: string;
  kind: string;
  text: string;
  detail?: string;
}
export interface HearingView {
  steps: ReplayStep[];
  eli5: { summary: string; steps: { id: number; plain: string }[] } | null;
  eli5_enabled: boolean;
  /** a real hearing recorded earlier and replayed (the demo); shown as a historical simulation */
  recorded?: { at: string; label: string };
}

const READ_MS = (t: string) => Math.min(9000, Math.max(2600, t.length * 38));

export function Assize({
  id,
  onClose,
  autoplay = false,
}: {
  id: string;
  onClose?: () => void;
  autoplay?: boolean;
}) {
  const h = useResource<HearingView>(`/api/hearings?id=${encodeURIComponent(id)}`);
  const [i, setI] = useState(0);
  const [playing, setPlaying] = useState(autoplay);
  const [eli5, setEli5] = useState<HearingView["eli5"]>(null);
  const [plain, setPlain] = useState(false);
  const [msg, setMsg] = useState("");
  const live = useRef<HTMLOListElement>(null);
  const steps = h.data?.steps ?? [];
  const reduce = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  useEffect(() => {
    if (h.data?.eli5) setEli5(h.data.eli5);
  }, [h.data]);
  useEffect(() => {
    if (!playing || steps.length === 0) return;
    if (i >= steps.length - 1) {
      setPlaying(false);
      return;
    }
    const t = setTimeout(() => setI((x) => x + 1), READ_MS(steps[i]?.text ?? ""));
    return () => clearTimeout(t);
  }, [playing, i, steps]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: follow the newest statement as it appears
  useEffect(() => {
    live.current?.lastElementChild?.scrollIntoView({
      block: "nearest",
      behavior: reduce ? "auto" : "smooth",
    });
  }, [i]);
  if (h.loading && !h.data) return <p className="empty">Opening the record…</p>;
  if (h.error || !h.data)
    return <p className="empty amber">This hearing couldn't be loaded: {h.error ?? "not found"}</p>;
  const plainOf = (sid: number) => eli5?.steps.find((x) => x.id === sid)?.plain;
  const explain = async () => {
    if (eli5) return setPlain((x) => !x);
    setMsg("Asking your AI models for a plain-English version…");
    const r = await post<{ ok: boolean; message: string; eli5?: HearingView["eli5"] }>("/api/settings/eli5", {
      id,
    });
    setMsg(r.ok ? "" : r.message);
    if (r.ok && r.eli5) {
      setEli5(r.eli5);
      setPlain(true);
    }
  };
  const shown = steps.slice(0, i + 1);
  const ruling = steps.at(-1)?.kind === "verdict" && i === steps.length - 1 ? steps.at(-1) : null;
  return (
    <section className="assize" aria-label="Court hearing">
      <header className="assize-head">
        <div>
          <p className="hallmark">ASSIZE</p>
          <p className="hallmark-sub">Where AI models argue a trade before it can be placed.</p>
        </div>
        {onClose && (
          <button type="button" className="chip" onClick={onClose}>
            CLOSE
          </button>
        )}
      </header>
      {h.data.recorded && (
        <p className="assize-recorded">
          <b>Historical simulation.</b> {h.data.recorded.label} Recorded{" "}
          {new Date(h.data.recorded.at).toLocaleString(undefined, {
            dateStyle: "medium",
            timeStyle: "short",
          })}
          ; replayed here. Nothing was traded.
        </p>
      )}
      {plain && eli5 && <p className="prose assize-eli5">{eli5.summary}</p>}
      <ol className="assize-record" ref={live} aria-live="polite">
        {shown
          .filter((s) => s.kind !== "verdict")
          .map((s) => (
            <li key={s.id} className={`assize-step k-${s.kind}${s.id === i ? " now" : ""}`}>
              <p className="assize-who">
                <span aria-hidden="true">{s.emoji}</span> {s.who}
              </p>
              <p className="prose">{plain ? (plainOf(s.id) ?? s.text) : s.text}</p>
              {s.detail && <p className="assize-detail">{s.detail}</p>}
            </li>
          ))}
      </ol>
      {ruling && (
        <article className="writ" aria-label="The ruling">
          <p className="hallmark">WRIT</p>
          <p className="hallmark-sub">The record of what the court decided and why.</p>
          <p className="writ-text">{plain ? (plainOf(ruling.id) ?? ruling.text) : ruling.text}</p>
          <p className="assize-detail">
            The court only says how sure it is. If a trade follows, the risk engine sizes it from the account
            and the stop, or says no.
          </p>
        </article>
      )}
      <div className="set-actions assize-controls">
        <button type="button" className="chip" disabled={i === 0} onClick={() => setI(i - 1)}>
          ← BACK
        </button>
        <button
          type="button"
          className="chip go"
          onClick={() => (i >= steps.length - 1 ? (setI(0), setPlaying(true)) : setPlaying((p) => !p))}
        >
          {playing ? "PAUSE" : i >= steps.length - 1 ? "FROM THE START" : "PLAY"}
        </button>
        <button type="button" className="chip" disabled={i >= steps.length - 1} onClick={() => setI(i + 1)}>
          NEXT →
        </button>
        <input
          type="range"
          min={0}
          max={Math.max(0, steps.length - 1)}
          value={i}
          aria-label="Hearing position"
          onChange={(e) => setI(Number(e.target.value))}
        />
        <span className="dimtext">
          {i + 1} of {steps.length}
        </span>
        {h.data.eli5_enabled && (
          <button type="button" className="chip" onClick={explain}>
            {plain ? "ORIGINAL WORDS" : "EXPLAIN LIKE I'M 5"}
          </button>
        )}
      </div>
      {msg && <p className="note-line amber">{msg}</p>}
    </section>
  );
}
