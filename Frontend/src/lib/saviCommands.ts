/**
 * SAVI's website-control dispatcher: one pure entry point that maps a spoken
 * utterance onto the correct local command — or `null` when the utterance
 * belongs to the AI backend.
 *
 * Priority (spec §7 — navigation/UI commands must never trigger transactions,
 * and each layer owns a distinct phrasing space):
 *
 *   1. self      — commands about SAVI itself ("close SAVI", "stop speaking")
 *   2. form      — field verbs ("enter 500", "select Food", "save this form")
 *   3. ui        — explicit clicks ("click Add Transaction", "open notifications")
 *   4. filter    — search/filter/sort ("search for zinger", "filter by Food")
 *   5. browser   — page chrome ("refresh this page", "go back", "press escape")
 *   6. scroll    — movement ("scroll down a lot", "go to the middle")
 *   7. nav       — routes ("open transactions", "return to dashboard")
 *
 * It also splits *sequential* commands ("open transactions, search for
 * Zinger, and scroll down a little") into segments — but only returns a chain
 * when **every** segment resolves to a local command. One non-local segment
 * ("add ₹500 for groceries and open transactions") sends the whole original
 * utterance to the AI untouched, so chained commands can never half-execute.
 */

import { matchBrowserCommand, type BrowserCommand } from './browserCommands.ts';
import { matchFilterCommand, type FilterCommand } from './filterCommands.ts';
import { matchFormCommand, type FormCommand } from './formCommands.ts';
import { matchScrollCommand, type ScrollCommand } from './scrollCommand.ts';
import { matchSelfCommand, type SelfCommand } from './saviSelfCommands.ts';
import { matchUiAction, type UiActionMatch } from './uiActions.ts';
import { matchVoiceNavigation, type VoiceNavigationMatch } from './voiceNavigation.ts';

export type LocalCommand =
  | { kind: 'self'; command: SelfCommand }
  | { kind: 'form'; command: FormCommand }
  | { kind: 'ui'; match: UiActionMatch }
  | { kind: 'filter'; command: FilterCommand }
  | { kind: 'browser'; command: BrowserCommand }
  | { kind: 'scroll'; command: ScrollCommand }
  | { kind: 'nav'; match: VoiceNavigationMatch };

/** Run one utterance through every local matcher, in priority order. */
export function matchLocalCommand(transcript: string): LocalCommand | null {
  const text = String(transcript || '').trim();
  if (!text) return null;

  const self = matchSelfCommand(text);
  if (self) return { kind: 'self', command: self };

  const form = matchFormCommand(text);
  if (form) return { kind: 'form', command: form };

  const ui = matchUiAction(text);
  if (ui) return { kind: 'ui', match: ui };

  const filter = matchFilterCommand(text);
  if (filter) return { kind: 'filter', command: filter };

  const browser = matchBrowserCommand(text);
  if (browser) return { kind: 'browser', command: browser };

  const scroll = matchScrollCommand(text);
  if (scroll) return { kind: 'scroll', command: scroll };

  const nav = matchVoiceNavigation(text);
  if (nav) return { kind: 'nav', match: nav };

  return null;
}

/**
 * Split a spoken utterance into sequential segments: "open transactions,
 * search for Zinger, and scroll down a little" → three commands. Connectors
 * (commas, "and", "then") are consumed; a lone segment is returned as-is.
 */
export function splitCommandChain(transcript: string): string[] {
  const text = String(transcript || '').trim();
  if (!text) return [];
  return text
    .split(/\s*(?:,|\band\b|\bthen\b)\s*/i)
    .map((segment) => segment.trim().replace(/^[,.\s]+|[,.\s]+$/g, ''))
    .filter(Boolean);
}

/**
 * Resolve a *sequential* command, or `null` when the utterance is a single
 * command (or contains a segment that isn't a local command and must go to
 * the AI as a whole).
 *
 * @returns one local command per segment — at least two — for the caller to
 *          execute in order.
 */
export function matchCommandChain(transcript: string): LocalCommand[] | null {
  const segments = splitCommandChain(transcript);
  if (segments.length < 2) return null;

  const matches: LocalCommand[] = [];
  for (const segment of segments) {
    const match = matchLocalCommand(segment);
    if (!match) return null; // one non-local segment → AI gets the whole utterance
    matches.push(match);
  }
  return matches;
}
