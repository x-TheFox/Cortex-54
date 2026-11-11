import { useEffect, useRef, useState } from "react";
import { useFocusTrap } from "./dialog.tsx";

/**
 * The first launch, paced (ADR-123). Only the very first time Savant opens (the terms have never been accepted): a few
 * calm beats that say what this is and how it protects money, then the terms. It never comes back after that; an
 * update that changes the terms shows the terms alone. Skip is always there. With Reduce Motion nothing moves and
 * nothing advances by itself: each beat waits for Continue.
 */
const BEATS: { hallmark?: string; title: string; text: string }[] = [
  {
    title: "Savant",
    text: "An autonomous trading agent that shows its working.",
  },
  {
    hallmark: "ASSIZE",
    title: "Models argue.",
    text: "Before a news-driven trade, AI models from different families argue for and against it. They give odds, never a size.",
  },
  {
    hallmark: "KEEL",
    title: "Code decides.",
    text: "Plain code sizes every trade from your account and the stop. Every trade has a stop and a plan to exit.",
  },
  {
    hallmark: "BULWARK",
    title: "Limits no model can change.",
    text: "Losing makes it smaller. Losing more makes it stop. Real money stays off until you switch it on yourself.",
  },
  {
    hallmark: "IRONBOOK",
    title: "Everything on the record.",
    text: "Every decision is written to a journal that can't be edited. Your keys and your money stay with you.",
  },
];
const BEAT_MS = 3200;

export function Opening({ onDone }: { onDone: () => void }) {
  const [i, setI] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const reduce = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  useFocusTrap(ref, true, onDone);
  const last = i === BEATS.length - 1;
  // biome-ignore lint/correctness/useExhaustiveDependencies: each beat restarts its own timer
  useEffect(() => {
    if (reduce || last) return;
    const t = setTimeout(() => setI((x) => x + 1), BEAT_MS);
    return () => clearTimeout(t);
  }, [i, reduce, last]);
  const b = BEATS[i] ?? BEATS[0];
  return (
    <div
      className={`opening${reduce ? " still" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label="Welcome to Savant"
    >
      <div className="opening-stage" ref={ref} tabIndex={-1}>
        <div className="opening-beat" key={i} aria-live="polite">
          {b?.hallmark ? <p className="hallmark">{b.hallmark}</p> : <p className="opening-mark">EDENCORP</p>}
          <h2 className="opening-title">{b?.title}</h2>
          <p className="opening-text">{b?.text}</p>
        </div>
        <ol className="opening-dots" aria-label={`Step ${i + 1} of ${BEATS.length}`}>
          {BEATS.map((x, n) => (
            <li key={x.title} className={n <= i ? "on" : ""} />
          ))}
        </ol>
        <div className="opening-nav">
          {last ? (
            <button type="button" className="onb-btn primary" data-autofocus onClick={onDone}>
              Read the terms and start
            </button>
          ) : (
            <button type="button" className="onb-btn primary" data-autofocus onClick={() => setI(i + 1)}>
              Continue
            </button>
          )}
          {!last && (
            <button type="button" className="onb-skip" onClick={onDone}>
              Skip
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
