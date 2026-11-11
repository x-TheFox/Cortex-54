import "./plain.ts";

/**
 * getsavant.pro/contact (ADR-122, ADR-126): six topics into the support queue on the hub (through the site's /hub proxy, so it
 * stays same-origin), and an instant receipt with the reference and the time it was received. The EU withdrawal route
 * (Directive (EU) 2023/2673) is the same form with its topic chosen; `?topic=withdrawal` opens it that way. The email
 * address is printed on the page, so nobody depends on this script.
 */
const HINTS: Record<string, string> = {
  bug: "Something in the app doesn't work. Help → Report a problem in the app sends us the details too.",
  billing: "Charges, refunds, trials, moving your licence to another computer.",
  withdrawal:
    "EU and UK consumers can withdraw from the contract. Give the email you ordered with. You get a timestamped receipt at once.",
  security: "Something that could expose keys, money or data. These go to the top of the queue.",
  enterprise:
    "Tell us what you run: how many accounts and computers, the markets, and any limits you need. We reply with a quote.",
  general: "Anything else.",
};
const WITHDRAW_TEXT = "I withdraw from my contract for Savant.";

export async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const form = document.querySelector<HTMLFormElement>("[data-contact]");
if (form) {
  const err = form.querySelector<HTMLElement>("[data-error]") as HTMLElement;
  const hint = form.querySelector<HTMLElement>("[data-topic-hint]") as HTMLElement;
  const send = form.querySelector<HTMLButtonElement>("[data-send]") as HTMLButtonElement;
  const msg = form.elements.namedItem("message") as HTMLTextAreaElement;
  const topic = () =>
    (form.querySelector<HTMLInputElement>('input[name="topic"]:checked')?.value ?? "general") as string;
  const pick = (t: string) => {
    const r = form.querySelector<HTMLInputElement>(`input[name="topic"][value="${t}"]`);
    if (r) r.checked = true;
    sync();
  };
  const sync = () => {
    const t = topic();
    hint.textContent = HINTS[t] ?? "";
    send.textContent = t === "withdrawal" ? "Withdraw from contract" : "Send";
    if (t === "withdrawal" && !msg.value.trim()) msg.value = `${WITHDRAW_TEXT} `;
  };
  form.addEventListener("change", sync);
  const q = new URLSearchParams(location.search).get("topic");
  if (q && q in HINTS) pick(q);
  else sync();
  document.querySelector("[data-withdraw]")?.addEventListener("click", (e) => {
    e.preventDefault();
    pick("withdrawal");
    history.replaceState(null, "", "?topic=withdrawal");
    form.scrollIntoView({
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
    (form.elements.namedItem("email") as HTMLInputElement).focus();
  });

  const fail = (t: string) => {
    err.textContent = t;
    err.hidden = false;
    err.focus?.();
  };
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    err.hidden = true;
    const f = new FormData(form);
    const email = String(f.get("email") ?? "").trim();
    const message = String(f.get("message") ?? "").trim();
    const licence = String(f.get("licence") ?? "").trim();
    if (!/^\S+@\S+\.\S+$/.test(email)) return fail("Give an email address we can reply to.");
    if (message.length < 10) return fail("Tell us a little more (at least a sentence).");
    send.disabled = true;
    const label = send.textContent;
    send.textContent = "Sending…";
    try {
      const r = await fetch("/hub/v1/support/contact", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          topic: topic(),
          email,
          message,
          website: String(f.get("website") ?? ""),
          ...(licence ? { licence_hash: await sha256Hex(licence) } : {}),
        }),
      });
      const j = (await r.json().catch(() => ({}))) as {
        ref?: string;
        received_at?: string;
        message?: string;
      };
      if (!r.ok || !j.ref)
        return fail(j.message ?? "That didn't go through. Email sam@getsavant.pro instead.");
      receipt(topic(), j.ref, j.received_at ?? new Date().toISOString(), email);
    } catch {
      fail("Our server couldn't be reached. Email sam@getsavant.pro instead; it reaches the same people.");
    } finally {
      send.disabled = false;
      send.textContent = label;
    }
  });
}

function receipt(t: string, ref: string, at: string, email: string): void {
  const main = document.querySelector("#main .chapter") as HTMLElement;
  const d = new Date(at);
  const local = d.toLocaleString(undefined, { dateStyle: "long", timeStyle: "medium" });
  const utc = `${d.toISOString().replace("T", " ").slice(0, 19)} UTC`;
  const w = t === "withdrawal";
  main.innerHTML = "";
  const el = (tag: string, cls: string, text: string) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    e.textContent = text;
    return e;
  };
  const head = el(
    "h1",
    "welcome-title",
    w ? "We received your withdrawal." : "Thanks. We'll reply by email.",
  );
  head.tabIndex = -1;
  const box = document.createElement("div");
  box.className = "receipt-box";
  box.setAttribute("role", "status");
  box.append(
    el("p", "kicker", w ? "Withdrawal receipt" : "Receipt"),
    el("p", "receipt-ref", ref),
    el("p", "", `Received ${local} (${utc}).`),
    el("p", "", `Reply to: ${email}`),
  );
  main.append(
    el("p", "kicker", "Contact"),
    head,
    box,
    el(
      "p",
      "lede",
      w
        ? "Keep this page or note the reference: it records when you withdrew. Your plan ends and what you paid in the last 14 days is refunded; we confirm by email."
        : "Quote the reference if you write again. We answer every message ourselves.",
    ),
    el("p", "fine", "Questions about this message: sam@getsavant.pro"),
  );
  head.focus();
}
