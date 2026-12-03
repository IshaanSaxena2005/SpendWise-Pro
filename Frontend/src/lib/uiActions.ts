/**
 * Spoken UI-action → real DOM click for SAVI.
 *
 * SAVI already distinguishes *navigation* ("open transactions") from *business
 * operations* ("add 200 for food"). This module adds the missing third case: a
 * command that asks SAVI to operate the UI itself — "click on Add Transaction"
 * must open the Add-Transaction modal, NOT create a transaction.
 *
 * Two responsibilities:
 *  1. `matchUiAction` — pure, testable parser that decides whether an utterance
 *     is a UI-action request and which control it targets. It deliberately
 *     requires an explicit click-ish verb ("click", "tap", "press", …) or the
 *     word "button", so plain financial phrases never get mistaken for clicks.
 *  2. `findUiActionElement` / `waitForUiActionElement` — resolve the target in
 *     the live DOM using a stable `data-savi-action` attribute first, then the
 *     element's accessible name, and return a real element the caller can
 *     `.click()` (the same thing a user click does).
 *
 * The parser is pure (no DOM, no React) so it can be unit-tested under Node; the
 * resolvers are no-ops when `document` is unavailable.
 */

export type UiActionId =
  | 'add-transaction'
  | 'export-csv'
  | 'manage-recurring'
  | 'new-goal'
  | 'notifications'
  | 'edit-transaction';

export interface UiActionDefinition {
  id: UiActionId;
  /** Human-friendly label, spoken back by SAVI on success. */
  label: string;
  /**
   * Route the control normally lives on. Used only as a *fallback*: if the
   * control isn't on the current page, SAVI navigates here and retries.
   */
  fallbackRoute: string;
  /** Value of the `data-savi-action` attribute used as the stable selector. */
  attribute: string;
  /** Extra spoken aliases (beyond `label`) that trigger this action. */
  aliases: string[];
}

export interface UiActionMatch {
  id: UiActionId;
  label: string;
  fallbackRoute: string;
  attribute: string;
}

/**
 * Registry of supported UI actions. Order matters: aliases are checked in this
 * order, so more specific actions are listed first.
 */
export const UI_ACTIONS: UiActionDefinition[] = [
  {
    id: 'add-transaction',
    label: 'Add Transaction',
    fallbackRoute: '/dashboard/transactions',
    attribute: 'add-transaction',
    aliases: ['add transaction', 'new transaction', 'add expense button', 'new expense button'],
  },
  {
    id: 'manage-recurring',
    label: 'Manage Recurring',
    fallbackRoute: '/dashboard/transactions',
    attribute: 'manage-recurring',
    aliases: ['manage recurring', 'recurring transactions', 'manage recurring transactions'],
  },
  {
    id: 'new-goal',
    label: 'New Goal',
    fallbackRoute: '/dashboard/goals',
    attribute: 'new-goal',
    aliases: ['new goal', 'add goal', 'create goal button', 'add a new goal'],
  },
  {
    id: 'export-csv',
    label: 'Export CSV',
    fallbackRoute: '/dashboard/transactions',
    attribute: 'export-csv',
    aliases: ['export csv', 'download csv', 'export transactions', 'export data'],
  },
  {
    id: 'notifications',
    label: 'Notifications',
    fallbackRoute: '',
    attribute: 'notifications',
    aliases: ['notification bell', 'notifications', 'notification', 'bell'],
  },
  {
    id: 'edit-transaction',
    label: 'Edit transaction',
    fallbackRoute: '/dashboard/transactions',
    attribute: 'edit-transaction',
    aliases: ['edit transaction', 'edit button', 'edit the transaction', 'edit expense'],
  },
];

/** Verbs that explicitly mean "operate the UI for me". */
const UI_VERBS: string[] = [
  'click',
  'click on',
  'tap',
  'tap on',
  'press',
  'hit',
  'dabao',
  'daba do',
  'daba',
  'क्लिक',
  'दबाओ',
];

/** Lowercase, strip punctuation, collapse whitespace, then split into tokens. */
function tokenize(input: string): string[] {
  return input
    .toLowerCase()
    .replace(/[.,!?;:"'`()[\]{}\\|<>@#$%^&*_+=\-~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

/** True when the phrase's tokens appear consecutively in `tokens`. */
function containsPhrase(tokens: string[], phrase: string): boolean {
  const phraseTokens = phrase.split(' ').filter(Boolean);
  if (phraseTokens.length === 0 || phraseTokens.length > tokens.length) return false;
  for (let i = 0; i <= tokens.length - phraseTokens.length; i += 1) {
    let matched = true;
    for (let j = 0; j < phraseTokens.length; j += 1) {
      if (tokens[i + j] !== phraseTokens[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/**
 * Decide whether an utterance asks SAVI to *click a control*.
 *
 * @returns the matched action (with label/route/selector), or `null` when the
 *          utterance is navigation or a business operation and must flow on to
 *          the existing router / AI pipeline.
 */
export function matchUiAction(transcript: string): UiActionMatch | null {
  const tokens = tokenize(transcript);
  if (tokens.length === 0) return null;

  // A number means an amount ("click add 200 for food") — treat as a business
  // operation, never a UI click.
  if (tokens.some((token) => /[0-9]/.test(token))) return null;

  // Only an explicit click-ish verb (or the word "button") triggers a UI action.
  // This is what keeps "add an expense for food" from opening the form.
  const hasUiVerb = UI_VERBS.some((verb) => containsPhrase(tokens, verb));
  const mentionsButton = containsPhrase(tokens, 'button');
  if (!hasUiVerb && !mentionsButton) return null;

  for (const action of UI_ACTIONS) {
    const phrases = [action.label, ...action.aliases];
    if (phrases.some((phrase) => containsPhrase(tokens, phrase))) {
      return {
        id: action.id,
        label: action.label,
        fallbackRoute: action.fallbackRoute,
        attribute: action.attribute,
      };
    }
  }

  return null;
}

const CLICKABLE_SELECTOR =
  'button, a[href], [role="button"], input[type="submit"], input[type="button"]';

/** Visible, enabled and actually laid out (so we never "click" a hidden node). */
function isClickable(el: HTMLElement): boolean {
  if (el.hasAttribute('disabled')) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  const style = window.getComputedStyle(el);
  return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
}

/** Best-effort accessible name: aria-label → visible text → title. */
function accessibleName(el: HTMLElement): string {
  const aria = el.getAttribute('aria-label');
  if (aria && aria.trim()) return aria;
  const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (text) return text;
  return el.getAttribute('title') ?? '';
}

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Resolve the element a UI-action should click. Stable `data-savi-action`
 * attribute first; otherwise the first visible control whose accessible name
 * matches the action's label.
 */
export function findUiActionElement(match: UiActionMatch): HTMLElement | null {
  if (typeof document === 'undefined') return null;

  const byAttribute = Array.from(
    document.querySelectorAll<HTMLElement>(`[data-savi-action="${match.attribute}"]`),
  ).find(isClickable);
  if (byAttribute) return byAttribute;

  const wanted = normalize(match.label);
  const candidates = Array.from(
    document.querySelectorAll<HTMLElement>(CLICKABLE_SELECTOR),
  ).filter(isClickable);

  const exact = candidates.find((el) => normalize(accessibleName(el)) === wanted);
  if (exact) return exact;

  return candidates.find((el) => normalize(accessibleName(el)).includes(wanted)) ?? null;
}

/**
 * Wait (briefly) for the target to appear — used right after navigating to the
 * page that owns the control, since React renders it a tick after `navigate()`.
 */
export function waitForUiActionElement(
  match: UiActionMatch,
  timeoutMs = 1600,
): Promise<HTMLElement | null> {
  if (typeof document === 'undefined') return Promise.resolve(null);

  const immediate = findUiActionElement(match);
  if (immediate) return Promise.resolve(immediate);

  return new Promise((resolve) => {
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      const el = findUiActionElement(match);
      if (el || Date.now() - startedAt > timeoutMs) {
        window.clearInterval(timer);
        resolve(el ?? null);
      }
    }, 100);
  });
}
