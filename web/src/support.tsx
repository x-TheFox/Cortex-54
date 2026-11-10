import { useState } from "react";
import { post } from "./api.ts";
import { Dialog } from "./dialog.tsx";

/**
 * Help, Report a problem and Contact us (ADR-122). The source is private and Discord is gone, so this is how a buyer
 * reaches us: a scrubbed bug report they read in full before it goes, or a message on one of five topics. Both land in
 * the same queue as getsavant.pro/contact and answer with a reference like SAV-TKT-8F2A2Q. The email address is always
 * shown in plain text, so nobody is stuck behind a broken form.
 */
export const SUPPORT_EMAIL = "sam@getsavant.pro";

export const TOPICS = [
  {
    id: "bug",
    label: "Bug report",
    hint: "Something in the app doesn't work. Report a problem sends us the details.",
  },
  {
    id: "billing",
    label: "Billing & licence",
    hint: "Charges, refunds, moving your licence to another computer.",
  },
  {
    id: "withdrawal",
    label: "EU/consumer withdrawal",
    hint: "Withdraw from your contract (EU and UK consumers). You get a timestamped receipt at once.",
  },
  {
    id: "security",
    label: "Security vulnerability",
    hint: "Something that could expose keys, money or data.",
  },
  { id: "general", label: "General question", hint: "Anything else." },
] as const;
export type TopicId = (typeof TOPICS)[number]["id"];

type View = "menu" | "report" | "contact";

export function HelpDialog({
  onClose,
  start = "menu",
  topic,
}: {
  onClose: () => void;
  start?: View;
  topic?: TopicId;
}) {
  const [view, setView] = useState<View>(start);
  if (view === "report") return <ReportDialog onClose={onClose} />;
  if (view === "contact") return <ContactDialog onClose={onClose} {...(topic ? { topic } : {})} />;
  return (
    <Dialog label="Help" onClose={onClose}>
      <p className="label dim">HELP</p>
      <h2 className="onb-title">How can we help?</h2>
      <div className="onb-choices">
        <button type="button" className="onb-choice" data-autofocus onClick={() => setView("report")}>
          <b>Report a problem</b>
          <span>
            Sends us what went wrong, with no keys, balances or account numbers. You see all of it first.
          </span>
        </button>
        <button type="button" className="onb-choice" onClick={() => setView("contact")}>
          <b>Contact us</b>
          <span>Billing, your licence, withdrawing from your contract, security, or a question.</span>
        </button>
        <a className="onb-choice" href="https://getsavant.pro/docs/" target="_blank" rel="noreferrer">
          <b>Read the guides</b>
          <span>Install, getting started, live trading, troubleshooting.</span>
        </a>
      </div>
      <p className="cost">
        Or email <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>. We answer every message ourselves.
      </p>
    </Dialog>
  );
}

interface ReportResult {
  ok: boolean;
  message: string;
  bundle?: Record<string, unknown>;
  ref?: string;
  receivedAt?: string;
  savedTo?: string;
  mailto?: string;
}

export function ReportDialog({ onClose }: { onClose: () => void }) {
  const [note, setNote] = useState("");
  const [email, setEmail] = useState("");
  const [metaOnly, setMetaOnly] = useState(false);
  const [preview, setPreview] = useState<Record<string, unknown> | null>(null);
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<ReportResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const body = (send: boolean) => ({ send, metadataOnly: metaOnly, note, replyTo: email });
  const look = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await post<ReportResult>("/api/settings/report", body(false));
      if (r.bundle) setPreview(r.bundle);
      else setErr(r.message);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const send = async () => {
    setBusy(true);
    setErr(null);
    try {
      setRes(await post<ReportResult>("/api/settings/report", body(true)));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (res?.ok)
    return (
      <Dialog label="Report sent" onClose={onClose}>
        <p className="label dim">REPORT SENT</p>
        <h2 className="onb-title">Thanks. We have it.</h2>
        <p className="receipt">
          Reference{" "}
          <b data-autofocus tabIndex={-1}>
            {res.ref}
          </b>
          {res.receivedAt && <> · received {new Date(res.receivedAt).toLocaleString()}</>}
        </p>
        <p className="cost">
          Quote the reference if you write to us.{" "}
          {email
            ? `We reply to ${email}.`
            : "You didn't leave an email, so we can't reply directly; write to us with the reference if you'd like an answer."}
        </p>
        <div className="onb-nav">
          <button type="button" className="onb-btn primary" onClick={onClose}>
            Done
          </button>
        </div>
      </Dialog>
    );
  if (res && !res.ok)
    return (
      <Dialog label="Report saved" onClose={onClose}>
        <p className="label dim">NOT SENT YET</p>
        <h2 className="onb-title">Our server couldn't take it, so it's saved on this computer.</h2>
        <p className="cost">{res.message}</p>
        {res.savedTo && (
          <p className="receipt">
            <code>{res.savedTo}</code>
          </p>
        )}
        <div className="onb-nav">
          {res.mailto && (
            <a className="onb-btn primary" href={res.mailto} data-autofocus>
              Write the email
            </a>
          )}
          <button type="button" className="onb-btn" onClick={onClose}>
            Close
          </button>
        </div>
        <p className="cost">
          Attach the saved file to the email. It holds no keys, balances or account numbers.
        </p>
      </Dialog>
    );

  return (
    <Dialog label="Report a problem" onClose={onClose} wide>
      <p className="label dim">REPORT A PROBLEM</p>
      <h2 className="onb-title">Tell us what went wrong.</h2>
      <label className="dlg-field">
        <span>What happened? (optional)</span>
        <textarea
          data-autofocus
          rows={4}
          maxLength={2000}
          value={note}
          onChange={(e) => {
            setNote(e.target.value);
            setPreview(null);
          }}
          placeholder="What you did, what you expected, what happened instead."
        />
      </label>
      <label className="dlg-field">
        <span>Your email, if you'd like an answer (optional)</span>
        <input
          type="email"
          autoComplete="email"
          maxLength={254}
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            setPreview(null);
          }}
        />
      </label>
      <label className="toggle">
        <input
          type="checkbox"
          checked={metaOnly}
          onChange={(e) => {
            setMetaOnly(e.target.checked);
            setPreview(null);
          }}
        />
        <span>
          Send the basics only: versions, system and robot state, without your note or the error log.
        </span>
      </label>
      <p className="cost">
        Before anything is sent, keys, licence keys, balances, account numbers, email addresses and your name
        in file paths are removed. Look at the report first: what you see is exactly what we get.
      </p>
      {preview && (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard
        <section className="report-preview" aria-label="The report, exactly as it will be sent" tabIndex={0}>
          <pre>{JSON.stringify(preview, null, 2)}</pre>
        </section>
      )}
      {err && <p className="red">{err}</p>}
      <div className="onb-nav">
        {!preview ? (
          <button type="button" className="onb-btn primary" disabled={busy} onClick={() => void look()}>
            {busy ? "Building…" : "Look at the report"}
          </button>
        ) : (
          <button type="button" className="onb-btn primary" disabled={busy} onClick={() => void send()}>
            {busy ? "Sending…" : "Send this report"}
          </button>
        )}
        <button type="button" className="onb-btn" onClick={onClose}>
          Cancel
        </button>
      </div>
      <p className="cost">
        Rather email it? Write to <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>. In a terminal:{" "}
        <code>savant report</code>.
      </p>
    </Dialog>
  );
}

export function ContactDialog({
  onClose,
  topic: initial = "general",
}: {
  onClose: () => void;
  topic?: TopicId;
}) {
  const [topic, setTopic] = useState<TopicId>(initial);
  const [email, setEmail] = useState("");
  const [message, setMessage] = useState(
    initial === "withdrawal" ? "I withdraw from my contract for Savant. Order email: " : "",
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<{ ref: string; receivedAt?: string } | null>(null);
  const [mailto, setMailto] = useState<string | null>(null);
  const t = TOPICS.find((x) => x.id === topic) ?? TOPICS[4];
  const send = async () => {
    setErr(null);
    if (!/^\S+@\S+\.\S+$/.test(email)) {
      setErr("Give an email address we can reply to.");
      return;
    }
    if (message.trim().length < 10) {
      setErr("Tell us a little more.");
      return;
    }
    setBusy(true);
    try {
      const r = await post<{
        ok: boolean;
        message: string;
        ref?: string;
        receivedAt?: string;
        mailto?: string;
      }>("/api/settings/contact", { topic, email, message });
      if (r.ok && r.ref) setDone({ ref: r.ref, ...(r.receivedAt ? { receivedAt: r.receivedAt } : {}) });
      else {
        setErr(r.message);
        if (r.mailto) setMailto(r.mailto);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  if (done)
    return (
      <Dialog label="Message sent" onClose={onClose}>
        <p className="label dim">{topic === "withdrawal" ? "WITHDRAWAL RECEIVED" : "MESSAGE SENT"}</p>
        <h2 className="onb-title">
          {topic === "withdrawal" ? "We received your withdrawal." : "Thanks. We'll reply by email."}
        </h2>
        <p className="receipt">
          Reference{" "}
          <b data-autofocus tabIndex={-1}>
            {done.ref}
          </b>
          {done.receivedAt && (
            <>
              {" "}
              · received {new Date(done.receivedAt).toLocaleString()} (
              {new Date(done.receivedAt).toISOString().replace("T", " ").slice(0, 19)} UTC)
            </>
          )}
        </p>
        <p className="cost">
          {topic === "withdrawal"
            ? "Keep this receipt. Your plan ends and what you paid in the last 14 days is refunded; we confirm by email."
            : `We reply to ${email}. Quote the reference if you write again.`}
        </p>
        <div className="onb-nav">
          <button type="button" className="onb-btn primary" onClick={onClose}>
            Done
          </button>
        </div>
      </Dialog>
    );
  return (
    <Dialog label="Contact us" onClose={onClose} wide>
      <p className="label dim">CONTACT US</p>
      <h2 className="onb-title">Write to us.</h2>
      <fieldset className="topics">
        <legend>Topic</legend>
        {TOPICS.map((x) => (
          <label key={x.id} className="topic">
            <input
              type="radio"
              name="topic"
              value={x.id}
              checked={topic === x.id}
              onChange={() => setTopic(x.id)}
              {...(x.id === initial ? { "data-autofocus": true } : {})}
            />
            <span>{x.label}</span>
          </label>
        ))}
      </fieldset>
      <p className="cost">{t.hint}</p>
      <label className="dlg-field">
        <span>Your email</span>
        <input
          type="email"
          autoComplete="email"
          required
          maxLength={254}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </label>
      <label className="dlg-field">
        <span>Message</span>
        <textarea rows={6} maxLength={5000} value={message} onChange={(e) => setMessage(e.target.value)} />
      </label>
      <p className="cost">
        Your licence key isn't sent; a one-way fingerprint of it puts paying customers first. For a bug,
        Report a problem sends us the details we need.
      </p>
      {err && <p className="red">{err}</p>}
      <div className="onb-nav">
        <button type="button" className="onb-btn primary" disabled={busy} onClick={() => void send()}>
          {busy ? "Sending…" : topic === "withdrawal" ? "Withdraw from contract" : "Send"}
        </button>
        {mailto && (
          <a className="onb-btn" href={mailto}>
            Email instead
          </a>
        )}
        <button type="button" className="onb-btn" onClick={onClose}>
          Cancel
        </button>
      </div>
      <p className="cost">
        Or email <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a> directly.
      </p>
    </Dialog>
  );
}

/** Settings → Health: the same two doors. */
export function SupportButtons() {
  const [open, setOpen] = useState<View | null>(null);
  return (
    <section className="set-sec">
      <h4>Get help</h4>
      <p className="cost">
        Report a problem sends us what went wrong (you see every line first). Contact us covers billing, your
        licence, withdrawing from your contract, security, and questions. Or email {SUPPORT_EMAIL}.
      </p>
      <div className="set-actions">
        <button type="button" className="chip go" onClick={() => setOpen("report")} aria-haspopup="dialog">
          REPORT A PROBLEM
        </button>
        <button type="button" className="chip" onClick={() => setOpen("contact")} aria-haspopup="dialog">
          CONTACT US
        </button>
      </div>
      {open && <HelpDialog start={open} onClose={() => setOpen(null)} />}
    </section>
  );
}
