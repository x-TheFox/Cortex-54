import { type ReactNode, type RefObject, useEffect, useRef } from "react";

/**
 * A modal that behaves: focus moves in on open, Tab and Shift+Tab stay inside, Escape closes, and focus goes back to
 * whatever opened it (audit JP-P3.4). Every dialog in the cockpit uses it.
 */
export function useFocusTrap(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  onEscape?: () => void,
): void {
  useEffect(() => {
    if (!active) return;
    const el = ref.current;
    if (!el) return;
    const before = document.activeElement as HTMLElement | null;
    const focusables = () =>
      [
        ...el.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ].filter((x) => x.offsetParent !== null || x === document.activeElement);
    const first = el.querySelector<HTMLElement>("[data-autofocus]") ?? focusables()[0];
    (first ?? el).focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && onEscape) {
        e.preventDefault();
        onEscape();
        return;
      }
      if (e.key !== "Tab") return;
      const f = focusables();
      if (f.length === 0) {
        e.preventDefault();
        return;
      }
      const a = f[0] as HTMLElement;
      const z = f[f.length - 1] as HTMLElement;
      if (e.shiftKey && (document.activeElement === a || !el.contains(document.activeElement))) {
        e.preventDefault();
        z.focus();
      } else if (!e.shiftKey && (document.activeElement === z || !el.contains(document.activeElement))) {
        e.preventDefault();
        a.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      before?.focus?.();
    };
  }, [ref, active, onEscape]);
}

export function Dialog({
  label,
  onClose,
  children,
  wide,
}: {
  label: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, true, onClose);
  return (
    <div className="onb" role="dialog" aria-modal="true" aria-label={label}>
      <div className={`onb-card${wide ? " wide" : ""}`} ref={ref} tabIndex={-1}>
        <button type="button" className="dlg-close" aria-label="Close" onClick={onClose}>
          ×
        </button>
        {children}
      </div>
    </div>
  );
}
