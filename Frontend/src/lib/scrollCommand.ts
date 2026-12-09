/**
 * Scroll → action parser for SAVI.
 *
 * SAVI is a *global* assistant, so a spoken "scroll down" must move the page
 * without leaving it (and without a round-trip to the AI backend). This module
 * is the small, deterministic piece that decides whether an utterance is a
 * scroll command and, if so, which direction — and whether it asks for a small
 * nudge ("scroll down a little") or the full distance ("scroll to the last").
 *
 * Design rules (important — these keep real queries away from the page):
 *  - `matchScrollCommand` is *pure*: no React, no DOM, no network, so it is
 *    trivially testable. `executeScroll` is the only piece that touches the DOM.
 *  - It is deliberately strict: the utterance must explicitly mention scrolling
 *    (the English word "scroll" or its Devanagari spellings), so a finance
 *    question, a mutation or a route change can never be hijacked by it.
 *  - Only directions that are unambiguous are returned; anything else falls
 *    through to `null` and the normal AI pipeline handles it.
 */

export type ScrollDirection = 'up' | 'down' | 'top' | 'bottom';

export interface ScrollCommand {
  /** Where to move relative to the current position. */
  direction: ScrollDirection;
  /** True for "a little" / "thoda" — a small nudge instead of a near-full step. */
  small: boolean;
}

/** Explicit scroll intent: English or Devanagari spellings of "scroll". */
const SCROLL_MENTION = /scroll|स्क्रॉल|स्क्रोल/i;

/** "a little" / "thoda" / "हल्का" — ask for a small nudge rather than a full step. */
const LITTLE =
  /\b(?:a\s+little|little|slightly|a\s+bit|small|thoda|thoda\s+sa|zara|jara)\b|थोड़ा|ज़रा|हल्का/i;

/** Absolute positions: "scroll to the end/last", "page ke end tak", "अंत तक". */
const AT_BOTTOM =
  /\b(?:bottom|end|last|end\s+of|bottom\s+of)\b|(?:end|last|bottom|niche|khatam)\s+tak|अंत|आखिर|सबसे\s+नीचे/i;

/** Absolute top: "scroll to the top", "sabse upar", "शीर्ष". */
const AT_TOP =
  /\b(?:top|beginning|start)\b|sabse\s+upar|शीर्ष|सबसे\s+ऊपर/i;

/** Relative up/down, English + romanised + Devanagari. */
const GO_DOWN = /\bdown\b|नीचे|niche/i;
const GO_UP = /\bup\b|ऊपर|upar/i;

/**
 * Decide whether an utterance asks SAVI to *scroll the page*.
 *
 * @returns the matched command, or `null` when the utterance is a question, a
 *          mutation or navigation and must flow on to the existing pipelines.
 */
export function matchScrollCommand(transcript: string): ScrollCommand | null {
  const text = String(transcript || '').trim().toLowerCase();
  if (!text || !SCROLL_MENTION.test(text)) return null;

  const small = LITTLE.test(text);

  // Absolute positions win over relative directions, so "scroll down to the
  // end" still lands at the end and "scroll up to the top" still lands on top.
  if (AT_BOTTOM.test(text)) return { direction: 'bottom', small: false };
  if (AT_TOP.test(text)) return { direction: 'top', small: false };
  if (GO_DOWN.test(text)) return { direction: 'down', small };
  if (GO_UP.test(text)) return { direction: 'up', small };

  // A bare "scroll" (or "scroll kar") nudges the page down.
  return { direction: 'down', small };
}

/**
 * The scrollable element nearest the middle of the viewport (an open modal or
 * panel with its own scrollbar), or `null` when the page itself is the scroller.
 */
function findScrollTarget(): HTMLElement | null {
  const vh = window.innerHeight || 1;
  const candidates = Array.from(
    document.querySelectorAll<HTMLElement>('div, section, main, article, ul')
  ).filter((el) => {
    const style = window.getComputedStyle(el);
    if (!/auto|scroll/.test(style.overflowY)) return false;
    if (el.scrollHeight <= el.clientHeight + 16) return false;
    const rect = el.getBoundingClientRect();
    // Only containers that are visible and cover a meaningful part of the
    // viewport — never a hidden list tucked away off screen.
    return rect.height >= vh * 0.4 && rect.bottom > 0 && rect.top < vh;
  });
  if (candidates.length === 0) return null;
  // The largest visible container is the one the user is actually looking at.
  return candidates.reduce((best, el) =>
    el.getBoundingClientRect().height > best.getBoundingClientRect().height ? el : best
  );
}

/**
 * Scroll to an absolute offset: smoothly when the browser actually animates,
 * instantly as a safety net. Some environments (reduced-motion settings,
 * automated browsers) silently ignore `behavior: 'smooth'`, which would turn
 * every spoken scroll command into a no-op — so after a short delay we check
 * whether the scroller moved at all and snap it if it did not.
 */
function applyScroll(scroller: HTMLElement | null, top: number): void {
  const read = () => (scroller ? scroller.scrollTop : window.scrollY);
  const write = (behavior: ScrollBehavior) => {
    if (scroller) scroller.scrollTo({ top, behavior });
    else window.scrollTo({ top, behavior });
  };

  const startY = read();
  if (Math.abs(top - startY) < 1) return; // already there
  write('smooth');
  window.setTimeout(() => {
    if (Math.abs(read() - startY) < 1) write('auto');
  }, 250);
}

/** Move the page (or the open panel) exactly as the scroll command asked. */
export function executeScroll(command: ScrollCommand): void {
  const vh = window.innerHeight || 1;
  // A "little" nudge covers a quarter of the screen; a plain "scroll down"
  // covers most of it, so one command reaches the next section at once.
  const step = command.small ? Math.round(vh * 0.25) : Math.round(vh * 0.8);
  const scroller = findScrollTarget();
  const read = () => (scroller ? scroller.scrollTop : window.scrollY);

  if (command.direction === 'bottom' || command.direction === 'top') {
    // Browsers clamp any oversized value to the scroll extent.
    const top = command.direction === 'bottom' ? Number.MAX_SAFE_INTEGER : 0;
    applyScroll(scroller, top);
    return;
  }

  const delta = command.direction === 'down' ? step : -step;
  applyScroll(scroller, read() + delta);
}
