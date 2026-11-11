/**
 * ADR-126: the founding cohort's price switch. The page is built with founder prices; when the licence server says a
 * tier's founder seats are gone, its card shows the general-release price and links to those plans. Any failure keeps
 * the founder prices (Whop's own stock still refuses a founder checkout once the seats are gone).
 */
type Seat = { tier: string; cap: number; left: number; open: boolean };

export function applySeats(root: ParentNode, tiers: Seat[]): void {
  for (const t of tiers) {
    const card = root.querySelector<HTMLElement>(`[data-tier="${t.tier}"]`);
    if (!card) continue;
    const seats = card.querySelector<HTMLElement>("[data-seats]");
    if (t.open) {
      if (seats && t.left <= 10)
        seats.textContent = `${t.left} founder seat${t.left === 1 ? "" : "s"} left. ${seats.textContent ?? ""}`;
      continue;
    }
    for (const el of Array.from(card.querySelectorAll<HTMLElement>("[data-retail-price]")))
      el.textContent = el.dataset.retailPrice ?? el.textContent;
    for (const a of Array.from(card.querySelectorAll<HTMLAnchorElement>("[data-retail-href]")))
      a.href = a.dataset.retailHref ?? a.href;
    const ed = card.querySelector<HTMLElement>("[data-edition]");
    if (ed) ed.textContent = "General release";
    if (seats) seats.textContent = "Founder seats are gone; this is the price for new customers.";
  }
}

export async function loadSeats(root: ParentNode = document): Promise<void> {
  if (!root.querySelector("[data-tier]")) return;
  try {
    const r = await fetch("/api/v1/seats", { signal: AbortSignal.timeout(6000) });
    const d = (await r.json()) as { ok?: boolean; tiers?: Seat[] };
    if (d.ok && Array.isArray(d.tiers)) applySeats(root, d.tiers);
  } catch {
    /* keep the founder prices */
  }
}
