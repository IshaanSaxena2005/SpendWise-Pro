/**
 * Spoken UI-action → real DOM click for SAVI.
 *
 * SAVI already distingu *navigation* ("open transactions") from *business
 * operations* ("add 200 for food"). This module adds the missing third case: a
 * command that asks SAVI to operate the UI itself — "click on Add Transaction"
 * must open the Add-Transaction modal, NOT create a transaction.
 *
 * Two responsibilities:
 *  1. `matchUiAction` — pure, testable parser that decides whether an utterance
 *     is a UI-action request and which control it targets (including an
 *     optional ordinal: "click the second edit button"). It requires an
 *     explicit click-ish verb, an open/show-style verb, the word "button", or a
 *     direct "edit/delete this transaction" phrase, so plain financial phrases
 *     never get mistaken for clicks.
 *  2. `resolveUiActionElement` — resolves the target in the live DOM using a
 *     stable `data-savi-action` attribute first, then the element's accessible
 *     name, and reports honestly whether exactly one control matched, several
 *     matched (the caller must ask *which one*), or nothing did.
 *
 * The parser is pure (no DOM, no React) so it can be unit-tested under Node; the
 * resolver is a no-op when `document` is unavailable.
 */

import { accessibleName, isInteractive, normalizeName, waitFor } from './saviDom.ts';

export type UiActionId =
  | 'add-transaction'
  | 'export-csv'
  | 'manage-recurring'
  | 'new-goal'
  | 'add-budget'
  | 'notifications'
  | 'edit-transaction'
  | 'delete'
  | 'edit'
  | 'save'
  | 'cancel'
  | 'apply'
  | 'clear'
  | 'close'
  | 'view-all'
  | 'next'
  | 'previous';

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

export type UiActionOrdinal = number | 'last' | null;

export interface UiActionMatch {
  id: UiActionId;
  label: string;
  fallbackRoute: string;
  attribute: string;
  /** Which of several matching controls to press ("the second edit button"). */
  ordinal: UiActionOrdinal;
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
    id: 'add-budget',
    label: 'Add Budget',
    fallbackRoute: '/dashboard/budgets',
    attribute: 'add-budget',
    aliases: ['add budget', 'create budget', 'new budget', 'budget form'],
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
  {
    id: 'delete',
    label: 'Delete',
    fallbackRoute: '/dashboard/transactions',
    attribute: 'delete-transaction',
    aliases: ['delete', 'delete button', 'delete transaction', 'remove', 'remove button', 'remove transaction'],
  },
  {
    id: 'edit',
    label: 'Edit',
    fallbackRoute: '',
    attribute: '',
    aliases: ['edit', 'edit button'],
  },
  {
    id: 'save',
    label: 'Save',
    fallbackRoute: '',
    attribute: '',
    aliases: ['save', 'save button', 'save changes'],
  },
  {
    id: 'cancel',
    label: 'Cancel',
    fallbackRoute: '',
    attribute: '',
    aliases: ['cancel', 'cancel button'],
  },
  {
    id: 'apply',
    label: 'Apply',
    fallbackRoute: '',
    attribute: '',
    aliases: ['apply', 'apply button'],
  },
  {
    id: 'clear',
    label: 'Clear',
    fallbackRoute: '',
    attribute: '',
    aliases: ['clear', 'clear button', 'clear all'],
  },
  {
    id: 'close',
    label: 'Close',
    fallbackRoute: '',
    attribute: '',
    aliases: ['close', 'close button', 'close modal', 'close dialog'],
  },
  {
    id: 'view-all',
    label: 'View All',
    fallbackRoute: '',
    attribute: '',
    aliases: ['view all', 'see all', 'view all button'],
  },
  {
    id: 'next',
    label: 'Next',
    fallbackRoute: '',
    attribute: '',
    aliases: ['next', 'next page', 'next button', 'next step'],
  },
  {
    id: 'previous',
    label: 'Previous',
    fallbackRoute: '',
    attribute: '',
    aliases: ['previous', 'previous page', 'previous button', 'previous step'],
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

/**
 * Open/show-style verbs that also trigger a UI action *when an action's own
 * phrase is present* ("open notifications", "view all"). Deliberately excludes
 * "go to"/"move to" so "go to the next section" keeps meaning a scroll.
 */
const OPEN_VERBS: string[] = ['open', 'show', 'show me', 'view', 'display', 'launch', 'bring up'];

/** Direct lifecycle phrases that don't need a click verb (spec §5). */
const EDIT_THIS_TRANSACTION = /\bedit\s+(?:my\s+|the\s+)?(?:last|this|current)\s+transactions?\b/;
const DELETE_THIS_TRANSACTION = /\b(?:delete|remove)\s+(?:the\s+)?(?:this|current)\s+transactions?\b/;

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
 * Parse which of several matching controls the user means: "the second edit
 * button", "number 3", "the last one". Also used to answer a spoken
 * clarification ("second") on the next turn.
 */
export function parseOrdinal(text: string): UiActionOrdinal {
  const t = String(text || '').toLowerCase();
  const numbered = t.match(/\b(?:number|option|#)\s*(\d{1,2})\b/) ?? t.match(/\b(\d{1,2})(?:st|nd|rd|th)\b/);
  if (numbered) {
    const n = Number.parseInt(numbered[1], 10);
    return n >= 1 && n <= 99 ? n : null;
  }
  const words: Record<string, number> = {
    first: 1, second: 2, third: 3, fourth: 4, fifth: 5,
    sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10,
  };
  for (const [word, value] of Object.entries(words)) {
    if (new RegExp(`\\b${word}\\b`).test(t)) return value;
  }
  if (/\b(?:last|final)\b/.test(t)) return 'last';
  const bare = t.trim().match(/^(\d)$/); // a bare "2" while answering a question
  if (bare) return Number.parseInt(bare[1], 10);
  return null;
}

/**
 * Decide whether an utterance asks SAVI to *click a control*.
 *
 * @returns the matched action (with label/route/selector/ordinal), or `null`
 *          when the utterance is navigation or a business operation and must
 *          flow on to the existing router / AI pipeline.
 */
export function matchUiAction(transcript: string): UiActionMatch | null {
  const raw = String(transcript || '').trim();
  if (!raw) return null;
  const text = raw.toLowerCase();
  const tokens = tokenize(text);
  if (tokens.length === 0) return null;

  // A number means an amount ("click add 200 for food") — treat as a business
  // operation, never a UI click. Ordinals ("2nd") are stripped first so
  // "click the 2nd edit button" still works.
  const withoutOrdinals = text
    .replace(/\b\d{1,2}(?:st|nd|rd|th)\b/g, ' ')
    .replace(/\b(?:number|option|#)\s*\d{1,2}\b/g, ' ');
  if (/[0-9]/.test(withoutOrdinals)) return null;

  // Direct lifecycle phrases: "edit my last transaction", "delete this
  // transaction". Named/other deletions ("delete the Zinger transaction")
  // intentionally stay on the AI pipeline.
  if (EDIT_THIS_TRANSACTION.test(text)) {
    const action = UI_ACTIONS.find((a) => a.id === 'edit-transaction');
    if (action) {
      return {
        id: action.id,
        label: action.label,
        fallbackRoute: action.fallbackRoute,
        attribute: action.attribute,
        ordinal: /\blast\b/.test(text) ? 'last' : null,
      };
    }
  }
  if (DELETE_THIS_TRANSACTION.test(text)) {
    const action = UI_ACTIONS.find((a) => a.id === 'delete');
    if (action) {
      return {
        id: action.id,
        label: action.label,
        fallbackRoute: action.fallbackRoute,
        attribute: action.attribute,
        ordinal: null,
      };
    }
  }

  // Only an explicit click-ish verb, an open/show verb or the word "button"
  // triggers a UI action. This is what keeps "add an expense for food" from
  // opening the form.
  const hasUiVerb =
    UI_VERBS.some((verb) => containsPhrase(tokens, verb)) ||
    OPEN_VERBS.some((verb) => containsPhrase(tokens, verb)) ||
    containsPhrase(tokens, 'button');
  if (!hasUiVerb) return null;

  for (const action of UI_ACTIONS) {
    const phrases = [action.label, ...action.aliases];
    if (phrases.some((phrase) => containsPhrase(tokens, phrase))) {
      return {
        id: action.id,
        label: action.label,
        fallbackRoute: action.fallbackRoute,
        attribute: action.attribute,
        ordinal: parseOrdinal(text),
      };
    }
  }

  return null;
}

const CLICKABLE_SELECTOR =
  'button, a[href], [role="button"], input[type="submit"], input[type="button"]';

export type UiActionResolution =
  | { status: 'ok'; element: HTMLElement; candidates: number }
  /** Several controls matched — SAVI must ask which one before clicking. */
  | { status: 'ambiguous'; candidates: number }
  | { status: 'not-found' };

/**
 * Resolve the element a UI-action should press. Stable `data-savi-action`
 * attribute first; otherwise visible controls whose accessible name matches the
 * action's label (exact matches win over partial ones). The ordinal — when the
 * user named one — picks among several matches; without an ordinal several
 * matches are reported as `ambiguous` so SAVI asks instead of guessing.
 */
export function resolveUiActionElement(match: UiActionMatch): UiActionResolution {
  if (typeof document === 'undefined') return { status: 'not-found' };

  let list: HTMLElement[] = [];
  if (match.attribute) {
    list = Array.from(
      document.querySelectorAll<HTMLElement>(`[data-savi-action="${match.attribute}"]`),
    ).filter(isInteractive);
  }
  if (list.length === 0) {
    const wanted = normalizeName(match.label);
    const all = Array.from(document.querySelectorAll<HTMLElement>(CLICKABLE_SELECTOR)).filter(
      isInteractive,
    );
    const exact = all.filter((el) => normalizeName(accessibleName(el)) === wanted);
    list =
      exact.length > 0
        ? exact
        : wanted
          ? all.filter((el) => normalizeName(accessibleName(el)).includes(wanted))
          : [];
  }
  if (list.length === 0) return { status: 'not-found' };

  if (match.ordinal === 'last') {
    return { status: 'ok', element: list[list.length - 1], candidates: list.length };
  }
  if (typeof match.ordinal === 'number') {
    const el = list[match.ordinal - 1];
    // Out of range ("the fifth edit" with three rows) → ask again, don't guess.
    if (!el) return { status: 'ambiguous', candidates: list.length };
    return { status: 'ok', element: el, candidates: list.length };
  }
  if (list.length === 1) return { status: 'ok', element: list[0], candidates: 1 };
  return { status: 'ambiguous', candidates: list.length };
}

/**
 * Wait (briefly) for the target to appear — used right after navigating to the
 * page that owns the control, since React renders it a tick after `navigate()`.
 * `ambiguous` is definitive (the controls are already there) and returns at
 * once so SAVI can ask its question immediately.
 */
export function waitForUiActionElement(
  match: UiActionMatch,
  timeoutMs = 1600,
): Promise<UiActionResolution> {
  if (typeof document === 'undefined') return Promise.resolve({ status: 'not-found' });
  return waitFor(
    () => {
      const resolution = resolveUiActionElement(match);
      return resolution.status === 'not-found' ? null : resolution;
    },
    timeoutMs,
    80,
  ).then((resolution) => resolution ?? { status: 'not-found' });
}
