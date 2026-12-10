/**
 * Browser-style interaction commands for SAVI ("Refresh this page",
 * "Go back", "Zoom in", "Press Escape", "Move to the next section").
 *
 * Everything here is deliberately scoped to SpendWise: page reload, the app's
 * own history stack, in-page zoom, the focused control and section-level
 * scrolling. No OS-level actions, no unrestricted browser automation, no tab
 * control (the app has no tabs — that command answers honestly instead of
 * pretending).
 *
 * `matchBrowserCommand` is pure; `executeBrowserCommand` touches the DOM and
 * verifies what it can before SAVI announces anything.
 */

import { countOpenOverlays, isInteractive, waitFor } from './saviDom.ts';

export type BrowserCommand =
  | { kind: 'refresh' }
  | { kind: 'history'; direction: 'back' | 'forward' }
  | { kind: 'zoom'; delta: 1 | -1 | 0 }
  | { kind: 'press-key'; key: 'Enter' | 'Escape' }
  | { kind: 'next-section' }
  | { kind: 'unsupported'; feature: 'tabs' };

export interface BrowserExecResult {
  ok: boolean;
  reply: string;
}

const REFRESH =
  /^(?:please\s+)?(?:refresh|reload)(?:\s+(?:(?:the|this)\s+)?(?:page|screen|app|site))?\s*[.!]?$/i;
const HISTORY = /^(?:please\s+)?(?:go|navigate|move)\s+(?:back|forward)(?:\s+(?:one|1)\s+page)?(?:\s+page)?\s*[.!]?$/i;
const ZOOM_IN = /^(?:please\s+)?zoom\s+(?:in|up)\s*[.!]?$/i;
const ZOOM_OUT = /^(?:please\s+)?zoom\s+(?:out|down)\s*[.!]?$/i;
const ZOOM_RESET =
  /^(?:please\s+)?(?:reset|restore|set)\s+(?:the\s+)?(?:zoom|zoom\s+level)(?:\s+(?:to\s+)?default)?\s*[.!]?$/i;
const PRESS_ENTER = /^(?:please\s+)?(?:press|hit|push)\s+(?:the\s+)?(?:enter|return)(?:\s+key)?\s*[.!]?$/i;
const PRESS_ESCAPE = /^(?:please\s+)?(?:press|hit|push)\s+(?:the\s+)?(?:escape|esc)(?:\s+key)?\s*[.!]?$/i;
const NEXT_SECTION =
  /^(?:please\s+)?(?:go|move|jump|scroll|take\s+me)\s+to\s+(?:the\s+)?next\s+(?:section|part|screen|block)\s*[.!]?$/i;
const NEXT_TAB =
  /^(?:please\s+)?(?:switch|go|move|change)\s+to\s+(?:the\s+)?(?:next|following)\s+tab\s*[.!]?$/i;

/**
 * Decide whether an utterance is a browser-style interaction command.
 * Runs before the scroll and navigation matchers so "go to the next section"
 * scrolls and "go back" walks history instead of routing somewhere odd.
 */
export function matchBrowserCommand(transcript: string): BrowserCommand | null {
  const text = String(transcript || '').trim();
  if (!text) return null;
  if (NEXT_TAB.test(text)) return { kind: 'unsupported', feature: 'tabs' };
  if (REFRESH.test(text)) return { kind: 'refresh' };
  if (HISTORY.test(text)) {
    return { kind: 'history', direction: /\bforward\b/i.test(text) ? 'forward' : 'back' };
  }
  if (ZOOM_RESET.test(text)) return { kind: 'zoom', delta: 0 };
  if (ZOOM_IN.test(text)) return { kind: 'zoom', delta: 1 };
  if (ZOOM_OUT.test(text)) return { kind: 'zoom', delta: -1 };
  if (PRESS_ESCAPE.test(text)) return { kind: 'press-key', key: 'Escape' };
  if (PRESS_ENTER.test(text)) return { kind: 'press-key', key: 'Enter' };
  if (NEXT_SECTION.test(text)) return { kind: 'next-section' };
  return null;
}

function currentZoom(): number {
  const raw = window.getComputedStyle(document.documentElement).zoom;
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) && value > 0 ? value : 1;
}

async function executeZoom(delta: 1 | -1 | 0): Promise<BrowserExecResult> {
  const before = currentZoom();
  const target =
    delta === 0 ? 1 : Math.min(2.5, Math.max(0.5, before * (delta === 1 ? 1.15 : 1 / 1.15)));
  document.documentElement.style.zoom = String(target);
  await new Promise((resolve) => window.setTimeout(resolve, 60));
  const after = currentZoom();
  if (delta !== 0 && Math.abs(after - before) < 0.01) {
    document.documentElement.style.zoom = '';
    return { ok: false, reply: 'Zoom is not supported in this browser.' };
  }
  if (delta === 0 && Math.abs(after - 1) > 0.01 && document.documentElement.style.zoom === '') {
    return { ok: false, reply: 'Zoom is not supported in this browser.' };
  }
  const percent = Math.round(after * 100);
  if (delta === 0) return { ok: true, reply: 'Zoom reset to 100%.' };
  return { ok: true, reply: `Zoomed ${delta === 1 ? 'in' : 'out'} — now ${percent}%.` };
}

async function executeEnter(): Promise<BrowserExecResult> {
  const active = document.activeElement;
  if (!active || active === document.body) {
    return { ok: false, reply: 'Nothing is focused — focus a control first, then press Enter.' };
  }
  if (active instanceof HTMLElement) {
    if (/^(BUTTON|A)$/.test(active.tagName) || active.getAttribute('role') === 'button') {
      if (!isInteractive(active)) return { ok: false, reply: 'The focused control is not available.' };
      active.click();
      return { ok: true, reply: 'Pressed Enter on the focused control.' };
    }
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(active.tagName)) {
      const form = active.closest('form');
      if (form instanceof HTMLFormElement) {
        if (!form.checkValidity()) {
          form.reportValidity();
          return { ok: false, reply: "The form isn't complete yet — fill in the required fields first." };
        }
        form.requestSubmit();
        const closed = await waitFor(() => (form.isConnected ? null : true), 1200);
        return closed
          ? { ok: true, reply: 'Submitted the focused form.' }
          : { ok: false, reply: "The form is still open — it doesn't look like it submitted." };
      }
      // No form: Enter in a text field activates its default action.
      active.click();
      return { ok: true, reply: 'Pressed Enter.' };
    }
  }
  return { ok: false, reply: 'Nothing actionable is focused right now.' };
}

async function executeEscape(): Promise<BrowserExecResult> {
  const before = countOpenOverlays();
  const target = document.activeElement instanceof HTMLElement ? document.activeElement : document.body;
  target.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }),
  );
  const closed = await waitFor(() => (countOpenOverlays() < before ? true : null), 700);
  if (closed) return { ok: true, reply: 'Closed the open panel.' };
  if (before === 0) return { ok: true, reply: 'There was no open popup to close.' };
  return { ok: false, reply: "I couldn't close the open panel." };
}

async function executeNextSection(): Promise<BrowserExecResult> {
  const startY = window.scrollY;
  const targets = Array.from(
    document.querySelectorAll<HTMLElement>('h1, h2, h3, section, [data-section]'),
  ).filter((el) => {
    const rect = el.getBoundingClientRect();
    return rect.height > 0 && rect.top + window.scrollY > startY + 60;
  });
  if (targets.length === 0) return { ok: false, reply: "You're already at the last section." };
  const next = targets.reduce((best, el) => {
    const top = el.getBoundingClientRect().top + window.scrollY;
    const bestTop = best.getBoundingClientRect().top + window.scrollY;
    return top < bestTop ? el : best;
  });
  const top = next.getBoundingClientRect().top + window.scrollY - 24;
  window.scrollTo({ top, behavior: 'smooth' });
  const moved = await waitFor(() => (Math.abs(window.scrollY - startY) > 20 ? true : null), 700);
  return moved
    ? { ok: true, reply: 'Moved to the next section.' }
    : { ok: false, reply: "You're already at the last section." };
}

/**
 * Run a browser-style command, verifying what happens. `refresh` announces
 * itself before reloading (the page context dies with the reload, so nothing
 * can be verified afterwards — the visible reload is the proof).
 */
export async function executeBrowserCommand(command: BrowserCommand): Promise<BrowserExecResult> {
  if (typeof document === 'undefined') return { ok: false, reply: 'I cannot do that right now.' };

  switch (command.kind) {
    case 'refresh':
      // Delay long enough for the spoken confirmation to finish before the
      // page context (and the utterance itself) dies with the reload.
      window.setTimeout(() => window.location.reload(), 1300);
      return { ok: true, reply: 'Refreshing this page.' };

    case 'history':
      if (command.direction === 'back') window.history.back();
      else window.history.forward();
      return { ok: true, reply: command.direction === 'back' ? 'Going back.' : 'Going forward.' };

    case 'zoom':
      return executeZoom(command.delta);

    case 'press-key':
      return command.key === 'Escape' ? executeEscape() : executeEnter();

    case 'next-section':
      return executeNextSection();

    case 'unsupported':
      return { ok: false, reply: 'Switching tabs is not available inside SpendWise.' };
  }
}
