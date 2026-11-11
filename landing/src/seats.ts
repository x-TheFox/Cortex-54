/**
 * ADR-126: the pricing section's live parts.
 *   - The billing switch shows the monthly or the yearly price and checkout on every card.
 *   - The founding cohort: the page is built with founder prices; the licence server says how many founder seats each
 *     tier has left (a meter on the card), and when a tier's are gone the card shows the general-release price and
 *     links to those plans. Any failure keeps the founder prices (Whop's own stock still refuses a founder checkout
 *     once the seats are gone).
 */
type Seat = { tier: string; cap: number; left: number; open: boolean };

export function applySeats(root: ParentNode, tiers: Seat[]): void {
  for (const t of tiers) {
    const card = root.querySelector<HTMLElement>(`[data-tier="${t.tier}"]`);
    if (!card) continue;
    const fill = card.querySelector<HTMLElement>("[data-seat-fill]");
    const text = card.querySelector<HTMLElement>("[data-seat-text]");
    if (t.open) {
      if (fill) fill.style.width = `${Math.max(4, Math.round((t.left / Math.max(1, t.cap)) * 100))}%`;
      if (text) text.textContent = `${t.left} of ${t.cap} founder seats left at this price`;
      continue;
    }
    for (const el of Array.from(card.querySelectorAll<HTMLElement>("[data-retail-price]")))
      el.textContent = el.dataset.retailPrice ?? el.textContent;
    for (const a of Array.from(card.querySelectorAll<HTMLAnchorElement>("[data-retail-href]")))
      a.href = a.dataset.retailHref ?? a.href;
    for (const s of Array.from(card.querySelectorAll<HTMLElement>("[data-strike]"))) s.hidden = true;
    const ed = card.querySelector<HTMLElement>("[data-edition]");
    if (ed) ed.textContent = "";
    const seats = card.querySelector<HTMLElement>("[data-seats]");
    if (seats) seats.hidden = true;
  }
}

/** The monthly/yearly switch: one attribute on the section, CSS does the rest. */
export function bindBilling(root: ParentNode = document): void {
  const plans = root.querySelector<HTMLElement>(".plans[data-billing]");
  if (!plans) return;
  for (const r of Array.from(plans.querySelectorAll<HTMLInputElement>("[data-billing-pick]")))
    r.addEventListener("change", () => {
      if (r.checked) plans.dataset.billing = r.value;
    });
}

export async function loadSeats(root: ParentNode = document): Promise<void> {
  bindBilling(root);
  if (!root.querySelector("[data-tier]")) return;
  try {
    const r = await fetch("/api/v1/seats", { signal: AbortSignal.timeout(6000) });
    const d = (await r.json()) as { ok?: boolean; tiers?: Seat[] };
    if (d.ok && Array.isArray(d.tiers)) applySeats(root, d.tiers);
  } catch {
    /* keep the founder prices */
  }
}
