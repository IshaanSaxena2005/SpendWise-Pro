/**
 * Shared DOM helpers for SAVI's website-control command executors.
 *
 * The matchers in `formCommands` / `filterCommands` / `browserCommands` /
 * `uiActions` are pure, but their executors all need the same small pieces:
 * "is this control actually visible and enabled", "what is its accessible
 * name", "set this React-controlled input's value" and "how many popups are
 * open right now" (so SAVI never claims success it cannot see).
 *
 * Nothing here knows about React — everything is plain DOM, which keeps the
 * executors testable in a real browser and harmless in Node (guards return
 * safe defaults when `document` is missing).
 */

/** Lowercase, strip punctuation, collapse whitespace — for name comparison. */
export function normalizeName(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Best-effort accessible name: aria-label → visible text → title. */
export function accessibleName(el: HTMLElement): string {
  const aria = el.getAttribute('aria-label');
  if (aria && aria.trim()) return aria;
  const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (text) return text;
  return el.getAttribute('title') ?? '';
}

/** Visible, enabled and actually laid out (so we never touch a hidden node). */
export function isInteractive(el: HTMLElement): boolean {
  if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return false;
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  const style = window.getComputedStyle(el);
  if (style.visibility === 'hidden' || style.display === 'none') return false;
  if (Number.parseFloat(style.opacity || '1') < 0.05) return false;
  return true;
}

/** Poll `predicate` until it returns a truthy value or the timeout expires. */
export function waitFor<T>(
  predicate: () => T | null | undefined | false,
  timeoutMs = 900,
  intervalMs = 60,
): Promise<T | null> {
  if (typeof document === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const tick = () => {
      const value = predicate();
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        resolve(null);
        return;
      }
      window.setTimeout(tick, intervalMs);
    };
    tick();
  });
}

/**
 * Set an input/select/textarea value the way a user would, in a way React
 * notices: the *native* value setter is used (so React's value tracker sees a
 * real change) followed by bubbling `input` + `change` events.
 */
export function setNativeValue(
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
): void {
  if (el instanceof HTMLSelectElement) {
    el.value = value;
  } else {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

/** Every open popup/overlay/modal currently on screen (visible only). */
export function countOpenOverlays(): number {
  if (typeof document === 'undefined') return 0;
  const candidates = document.querySelectorAll<HTMLElement>(
    '.fixed.inset-0, [role="dialog"]:not([inert]), [aria-modal="true"]',
  );
  let open = 0;
  for (const el of Array.from(candidates)) {
    if (el.hasAttribute('inert')) continue;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    if (Number.parseFloat(style.opacity || '1') < 0.05) continue;
    if (el.className.includes('pointer-events-none') && !el.className.includes('pointer-events-auto')) {
      // Closed popups keep their layout but stop intercepting the pointer.
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (style.opacity === '0') continue;
    }
    open += 1;
  }
  return open;
}

/** Today's date as `YYYY-MM-DD` (local calendar day, `en-CA` formatting). */
export function todayISO(offsetDays = 0): string {
  const date = new Date();
  date.setDate(date.getDate() + offsetDays);
  return date.toLocaleDateString('en-CA');
}

/** First/last day of a month as `YYYY-MM-DD`. `monthOffset` 0 = current month. */
export function monthBoundsISO(monthOffset: number): { from: string; to: string } {
  const now = new Date();
  const from = new Date(now.getFullYear(), now.getMonth() + monthOffset, 1);
  const to = new Date(now.getFullYear(), now.getMonth() + monthOffset + 1, 0);
  const fmt = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return { from: fmt(from), to: fmt(to) };
}
