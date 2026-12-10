/**
 * Scroll → action parser for SAVI.
 *
 * SAVI is a *global* assistant, so a spoken "scroll down" must move the page
 * (or a specific panel) without leaving it and without a round-trip to the AI
 * backend. This module decides whether an utterance is a scroll command and,
 * if so, which direction, how far, whether it repeats, and *what* to scroll —
 * the whole page or a named container such as "the transactions table".
 *
 * Design rules (important — these keep real queries away from the page):
 *  - `matchScrollCommand` is *pure*: no React, no DOM, no network, so it is
 *    trivially testable. The `execute*` functions are the only DOM touchers.
 *  - It only fires on explicit scrolling intent: the word "scroll", a direct
 *    up/down movement phrase ("move up slightly", "go a little upwards") or an
 *    explicit page-edge phrase ("go to the top"). A finance question, a
 *    mutation or a route change can never be hijacked by it.
 *  - Three distances exist and differ: small (0.35 viewport), medium
 *    (0.8 viewport), large (1.4 viewport). Plain "scroll down" and
 *    "a little" are small, "more" is medium, "a lot" is large.
 *  - When the user names a container ("scroll down inside the transactions
 *    table") the page is NEVER scrolled instead: if the container can't be
 *    found the command fails honestly so SAVI can say so.
 */

export type ScrollDirection = 'up' | 'down' | 'top' | 'bottom' | 'middle';

/** Three genuinely different distances. */
export type ScrollAmount = 'small' | 'medium' | 'large';

/** A one-shot step, a repeating scroll, or a request to stop repeating. */
export interface StepScroll {
  mode: 'single' | 'repeat';
  direction: ScrollDirection;
  amount: ScrollAmount;
  /** "scroll down slowly" — halves the distance for a gradual move. */
  slow: boolean;
  /** Named panel/section to scroll instead of the page ("transactions table"). */
  container: string | null;
}

/** "Stop scrolling" — ends any repeating scroll. */
export interface StopScroll {
  mode: 'stop';
}

export type ScrollCommand = StepScroll | StopScroll;

/** Viewport fractions per amount — small/medium/large must differ. */
const DISTANCE: Record<ScrollAmount, number> = {
  small: 0.35,
  medium: 0.8,
  large: 1.4,
};

/** Explicit scroll intent: English or Devanagari spellings of "scroll". */
const SCROLL_MENTION = /scroll|स्क्रॉल|स्क्रोल/i;

/**
 * Direct movement without the word "scroll": "move up slightly",
 * "go a little upwards", "nudge down". Requires an immediate up/down word so
 * "move to the next field" or "go to history" can never match.
 */
const MOVE_MENTION =
  /\b(?:go|move|nudge)\s+(?:(?:a\s+little|a\s+bit|slightly|slowly)\s+)?(?:up|down|upward|downward|upwards|downwards)(?:\s+(?:slightly|a\s+little|a\s+bit|slowly))?\b/i;

/** Explicit page-edge phrases without "scroll": "go to the top / middle". */
const EDGE_MENTION =
  /\b(?:go|move|jump|take\s+me)\s+to\s+(?:the\s+)?(?:top|bottom|middle|centre|center|end|start|beginning)\b/i;

/** "stop scrolling" / "cancel the scroll". */
const STOP = /^(?:please\s+)?(?:stop|halt|pause|cancel|quit)\s+(?:the\s+)?(?:page\s+)?scroll(?:ing)?\b/i;

/** "keep scrolling down" / "continue scrolling" / "scroll continuously". */
const REPEAT = /\b(?:keep|continue|keep\s+on|go\s+on)\s+(?:on\s+)?scrolling\b|\bscroll\w*\s+continuously\b/i;

/** "a little" / "thoda" / "slightly" — a small nudge. */
const LITTLE =
  /\b(?:a\s+little|little|slightly|a\s+bit|small|thoda|thoda\s+sa|zara|jara)\b|थोड़ा|ज़रा|हल्का/i;

/** "scroll down more" — a medium step. */
const MORE = /\b(?:more|further|further\s+down|further\s+up|bigger)\b/i;

/** "scroll down a lot" / "significantly" — a large step. */
const LOT = /\b(?:a\s+lot|lots|significantly|way\s+(?:up|down)|a\s+good\s+deal)\b/i;

/** "scroll down slowly" — gradual (and smaller). */
const SLOW = /\bslow(?:ly)?\b|धीरे/i;

/** Absolute bottom: "scroll to the bottom/end/last", "end tak". */
const AT_BOTTOM =
  /\b(?:to|at)\s+(?:the\s+)?(?:bottom|end|last)\b|\b(?:bottom|end)\s+of\b|(?:end|last|bottom|niche|khatam)\s+tak|अंत|आखिर|सबसे\s+नीचे/i;

/** Absolute top: "scroll to the top/beginning", "sabse upar". */
const AT_TOP =
  /\b(?:to|at)\s+(?:the\s+)?(?:top|beginning|start)\b|\b(?:top|beginning)\s+of\b|sabse\s+upar|शीर्ष|सबसे\s+ऊपर/i;

/** Absolute middle: "go to the middle", "scroll to the center". */
const AT_MIDDLE =
  /\b(?:to|at)\s+(?:the\s+)?(?:middle|centre|center)\b|\b(?:middle|centre|center)\s+of\b|\bbeech\b|बीच/i;

/** Relative up/down, English + romanised + Devanagari. */
// `upwards`/`downwards` (and their `-ward` spellings) must count as directions
// too — otherwise "go a little upwards" would silently fall back to 'down'.
const GO_DOWN = /\bdown(?:wards?|ward)?\b|नीचे|niche/i;
const GO_UP = /\bup(?:wards?|ward)?\b|ऊपर|upar/i;

/**
 * A named container: "scroll down inside the transactions table",
 * "scroll up in the left panel", "go to the middle of the chart section".
 * `of` is included so "…the end of the transactions table" targets the table,
 * but generic tails ("the page", "general") are blacklisted back to the page.
 */
const CONTAINER = /\b(?:inside|within|in|of)\s+(?:the\s+)?(.+?)\s*$/i;

const GENERIC_CONTAINER =
  /^(?:page|this\s+page|the\s+page|general|here|it|me|something|everything|stuff|dashboard|screen)\b/i;

/** Tokens too weak to identify a container on their own. */
const CONTAINER_STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'in', 'inside', 'within', 'my', 'please', 'this', 'that',
]);

function tokenize(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter((token) => token && !CONTAINER_STOPWORDS.has(token));
}

/**
 * Extract the named container from an utterance, or `null` when the command
 * targets the page itself. Trailing modifiers ("a little", "slowly") are
 * stripped first so they never become part of the container name.
 */
function extractContainer(text: string): string | null {
  const trimmed = text.replace(
    /\s+(?:a\s+little|a\s+bit|slightly|slowly|more|a\s+lot|please)\s*$/i,
    '',
  );
  const match = trimmed.match(CONTAINER);
  if (!match) return null;
  const phrase = match[1].trim().replace(/^(?:the|this)\s+/i, '');
  if (!phrase || GENERIC_CONTAINER.test(phrase)) return null;
  if (tokenize(phrase).length === 0) return null;
  return phrase;
}

/**
 * Decide whether an utterance asks SAVI to *scroll something*.
 *
 * @returns the matched command, or `null` when the utterance is a question, a
 *          mutation or navigation and must flow on to the existing pipelines.
 */
export function matchScrollCommand(transcript: string): ScrollCommand | null {
  const text = String(transcript || '').trim().toLowerCase();
  if (!text) return null;

  const hasIntent =
    SCROLL_MENTION.test(text) || MOVE_MENTION.test(text) || EDGE_MENTION.test(text);
  if (!hasIntent) return null;

  if (STOP.test(text)) return { mode: 'stop' };

  const direction: ScrollDirection = AT_BOTTOM.test(text)
    ? 'bottom'
    : AT_TOP.test(text)
      ? 'top'
      : AT_MIDDLE.test(text)
        ? 'middle'
        : GO_DOWN.test(text)
          ? 'down'
          : GO_UP.test(text)
            ? 'up'
            : 'down'; // a bare "scroll" nudges down

  const amount: ScrollAmount = LOT.test(text)
    ? 'large'
    : MORE.test(text)
      ? 'medium'
      : LITTLE.test(text) || SLOW.test(text)
        ? 'small'
        : 'small'; // plain "scroll down" is a small step by design

  return {
    // "Keep scrolling" only loops a *relative* direction — repeating an
    // absolute jump ("keep scrolling to the bottom") would just spin forever,
    // so it degrades to a single move.
    mode: REPEAT.test(text) && (direction === 'up' || direction === 'down') ? 'repeat' : 'single',
    direction,
    amount,
    slow: SLOW.test(text),
    container: extractContainer(text),
  };
}

// ── Execution ────────────────────────────────────────────────────────────────

export interface ScrollOutcome {
  ok: boolean;
  target: 'page' | 'container';
  /** Whether the scroller actually moved — checked, never assumed. */
  moved: boolean;
  reason?: 'container-not-found' | 'not-scrollable';
}

function distancePx(amount: ScrollAmount, slow: boolean): number {
  const vh = window.innerHeight || 1;
  return Math.round(vh * DISTANCE[amount] * (slow ? 0.5 : 1));
}

/**
 * The scrollable element nearest the middle of the viewport (an open modal or
 * panel with its own scrollbar), or `null` when the page itself is the scroller.
 */
function findScrollTarget(): HTMLElement | null {
  const vh = window.innerHeight || 1;
  const candidates = Array.from(
    document.querySelectorAll<HTMLElement>('div, section, main, article, ul'),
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
    el.getBoundingClientRect().height > best.getBoundingClientRect().height ? el : best,
  );
}

/**
 * Resolve the element a *named* container refers to ("the transactions
 * table"). Candidates are real scrollable regions; a container matches when
 * every significant token of the phrase appears in its accessible name, id,
 * class, nearest heading or opening text — or its tag/descendants cover a
 * structural token like "table" or "list".
 */
function findContainer(phrase: string): HTMLElement | null {
  const tokens = tokenize(phrase);
  if (tokens.length === 0) return null;

  const vh = window.innerHeight || 1;
  const candidates = Array.from(
    document.querySelectorAll<HTMLElement>('div, section, main, article, ul, table, pre'),
  ).filter((el) => {
    if (el.scrollHeight <= el.clientHeight + 16) return false;
    const rect = el.getBoundingClientRect();
    return rect.height >= 60 && rect.bottom > 0 && rect.top < vh;
  });

  let best: { el: HTMLElement; hits: number } | null = null;
  for (const el of candidates) {
    const heading = el.querySelector('h1, h2, h3, h4');
    const ancestors: string[] = [];
    let parent: HTMLElement | null = el.parentElement;
    for (let depth = 0; parent && depth < 3; depth += 1, parent = parent.parentElement) {
      const parentHeading = parent.querySelector('h1, h2, h3, h4');
      if (parentHeading) ancestors.push(parentHeading.textContent ?? '');
      ancestors.push(parent.textContent?.slice(0, 300) ?? '');
    }
    const hay = [
      el.getAttribute('aria-label') ?? '',
      el.id,
      el.className,
      el.tagName,
      heading?.textContent ?? '',
      el.textContent?.slice(0, 400) ?? '',
      ...ancestors,
    ]
      .join(' ')
      .toLowerCase();

    const hits = tokens.filter(
      (token) =>
        hay.includes(token) ||
        (token === 'table' && !!el.querySelector('table')) ||
        (token === 'list' && /^(ul|ol)$/.test(el.tagName)),
    ).length;
    if (hits === tokens.length) {
      const rect = el.getBoundingClientRect();
      const score = rect.height;
      if (!best || score > best.el.getBoundingClientRect().height) best = { el, hits };
    }
  }
  return best?.el ?? null;
}

/** Scroll a scroller (page or element) to an absolute offset, honestly. */
async function scrollTo(top: number, scroller: HTMLElement | null): Promise<boolean> {
  const read = () => (scroller ? scroller.scrollTop : window.scrollY);
  const write = (behavior: ScrollBehavior) => {
    if (scroller) scroller.scrollTo({ top, behavior });
    else window.scrollTo({ top, behavior });
  };

  const startY = read();
  if (Math.abs(top - startY) < 1) return false; // already there — don't claim movement
  write('smooth');
  await new Promise((resolve) => window.setTimeout(resolve, 300));
  if (Math.abs(read() - startY) < 1) {
    // Some environments (reduced motion, automated browsers) silently ignore
    // smooth scrolling — snap it so the command is never a silent no-op.
    write('auto');
    await new Promise((resolve) => window.setTimeout(resolve, 90));
  }
  return Math.abs(read() - startY) >= 1;
}

/** Resolve what to scroll; distinguishes "container missing" from "page". */
function resolveTarget(
  container: string | null,
): { scroller: HTMLElement | null; outcome?: Pick<ScrollOutcome, 'ok' | 'reason'> } {
  if (container) {
    const el = findContainer(container);
    if (!el) return { scroller: null, outcome: { ok: false, reason: 'container-not-found' } };
    return { scroller: el };
  }
  return { scroller: findScrollTarget() };
}

function isScrollable(scroller: HTMLElement | null): boolean {
  if (scroller) return scroller.scrollHeight > scroller.clientHeight + 8;
  const doc = document.documentElement;
  return doc.scrollHeight > (window.innerHeight || 0) + 8;
}

function currentTop(scroller: HTMLElement | null): number {
  return scroller ? scroller.scrollTop : window.scrollY;
}

function targetTop(command: StepScroll, scroller: HTMLElement | null): number {
  if (command.direction === 'top') return 0;
  if (command.direction === 'bottom') return Number.MAX_SAFE_INTEGER; // clamped by the browser
  const extent = scroller
    ? scroller.scrollHeight - scroller.clientHeight
    : document.documentElement.scrollHeight - (window.innerHeight || 0);
  if (command.direction === 'middle') return Math.round(extent / 2);
  const delta = distancePx(command.amount, command.slow);
  return currentTop(scroller) + (command.direction === 'down' ? delta : -delta);
}

/**
 * Execute a one-shot scroll and report whether the target actually moved.
 * Page and container scrolls are both supported; a missing container fails
 * without ever scrolling the page behind it.
 */
export async function executeScroll(command: StepScroll): Promise<ScrollOutcome> {
  if (typeof document === 'undefined') {
    return { ok: false, target: 'page', moved: false, reason: 'not-scrollable' };
  }
  const { scroller, outcome } = resolveTarget(command.container);
  if (outcome) return { target: 'container', moved: false, ...outcome };
  const target = command.container ? 'container' : 'page';

  if (!isScrollable(scroller) && command.direction !== 'top') {
    return { ok: false, target, moved: false, reason: 'not-scrollable' };
  }

  const moved = await scrollTo(targetTop(command, scroller), scroller);
  return { ok: true, target, moved };
}

// ── Repeating scroll ("keep scrolling down" … "stop scrolling") ──────────────

let activeRepeat: { timer: number; stuck: number } | null = null;

/** Stop any repeating scroll. Returns `true` when one was running. */
export function stopScrolling(): boolean {
  if (!activeRepeat) return false;
  window.clearInterval(activeRepeat.timer);
  activeRepeat = null;
  return true;
}

/**
 * Start a repeating scroll in the given direction (restarting replaces any
 * previous loop). It stops by itself once the scroller reaches its edge, so
 * it can never spin forever against a boundary.
 *
 * @returns `false` when the target couldn't be resolved (e.g. a named
 *          container that isn't on the page) — the caller must not claim
 *          scrolling started.
 */
export function startRepeatScroll(command: StepScroll): boolean {
  stopScrolling();
  if (typeof document === 'undefined') return false;
  const { scroller, outcome } = resolveTarget(command.container);
  if (outcome || !isScrollable(scroller)) return false;

  const delta = distancePx(command.amount, command.slow) * (command.direction === 'up' ? -1 : 1);
  const step = () => {
    const before = currentTop(scroller);
    if (command.direction === 'top' || command.direction === 'bottom') return; // edge loops are pointless
    if (scroller) scroller.scrollTop = before + delta;
    else window.scrollTo(0, before + delta);
    const after = currentTop(scroller);
    if (Math.abs(after - before) < 1) {
      if (activeRepeat) activeRepeat.stuck += 1;
      if ((activeRepeat?.stuck ?? 0) >= 3) stopScrolling(); // reached the edge
    } else if (activeRepeat) {
      activeRepeat.stuck = 0;
    }
  };
  activeRepeat = { timer: window.setInterval(step, 160), stuck: 0 };
  step();
  return true;
}
