/**
 * Voice → route parser for SAVI.
 *
 * SAVI is a *global* assistant, so a spoken command like "open my transactions"
 * must move the user between the existing dashboard routes without leaving the
 * page (and without round-tripping to the AI backend). This module is the small,
 * deterministic piece that decides whether an utterance is a pure navigation
 * command and, if so, which existing route it maps to.
 *
 * Design rules (important — these keep real queries away from the router):
 *  - It is *pure*: no React, no DOM, no network. That makes it trivially testable.
 *  - It must never swallow financial questions or mutations. Anything that looks
 *    like a spend question ("how much did I spend"), a mutation ("add 200 for
 *    food", "mera last transaction 500 kar do") or a knowledge question
 *    ("explain SIP") returns `null` so the normal AI pipeline handles it.
 *  - Only routes that already exist in the app are returned.
 */

export interface VoiceNavigationMatch {
  /** Existing dashboard route to navigate to. */
  path: string;
  /** Human-friendly name used in SAVI's spoken confirmation. */
  label: string;
}

interface Destination {
  path: string;
  label: string;
  /** Phrases (word sequences) that identify this destination. */
  keywords: string[];
}

/** Every target is an existing route from `App.tsx`. */
const DESTINATIONS: Destination[] = [
  {
    path: '/dashboard',
    label: 'Dashboard',
    keywords: ['dashboard', 'home', 'overview', 'main page', 'main screen', 'डैशबोर्ड'],
  },
  {
    path: '/dashboard/history',
    label: 'History',
    keywords: ['history', 'itihaas', 'इतिहास'],
  },
  {
    path: '/dashboard/transactions',
    label: 'Transactions',
    keywords: ['transaction', 'transactions', 'expense', 'expenses', 'kharcha', 'खर्च', 'खर्चा'],
  },
  {
    path: '/dashboard/budgets',
    label: 'Budgets',
    keywords: ['budget', 'budgets', 'budgeting', 'बजट'],
  },
  {
    path: '/dashboard/analytics',
    label: 'Analytics',
    keywords: ['analytics', 'analysis', 'charts', 'chart', 'graph', 'graphs', 'reports', 'report'],
  },
  {
    path: '/dashboard/insights',
    label: 'Insights',
    keywords: ['insights', 'insight'],
  },
  {
    path: '/dashboard/goals',
    label: 'Goals',
    keywords: ['goal', 'goals', 'savings goals', 'लक्ष्य'],
  },
  {
    path: '/dashboard/profile',
    label: 'Profile',
    keywords: ['profile', 'account', 'my account'],
  },
  {
    path: '/dashboard/settings',
    label: 'Settings',
    keywords: ['settings', 'setting', 'preferences', 'preference', 'सेटिंग', 'सेटिंग्स'],
  },
];

/** Verbs that explicitly signal "take me somewhere". */
const NAV_VERBS: string[] = [
  // English
  'open',
  'go to',
  'goto',
  'navigate',
  'take me',
  'take me to',
  'show',
  'show me',
  'bring up',
  'view',
  'switch to',
  'jump to',
  'display',
  'return',
  'return to',
  // Romanised Hindi (transliterated speech recognised as English)
  'dikhao',
  'dikha do',
  'dikha',
  'kholo',
  'khol',
  'khol do',
  'le chalo',
  'chalo',
  'chale',
  'jao',
  'ja',
  // Hindi
  'दिखाओ',
  'खोलो',
  'खोल',
];

/**
 * If any of these appear, the utterance is NOT treated as navigation — it is a
 * mutation, a spend/analysis question, or a general knowledge question, and must
 * flow to the AI backend instead.
 */
const BLOCKED_PHRASES: string[] = [
  // Spend / analysis questions
  'how much',
  'how many',
  'kitna',
  'kitne',
  'kitni',
  'spend',
  'spent',
  'spending',
  'kharch kiya',
  'kharcha kiya',
  'total',
  'balance',
  'remaining',
  'left',
  'summary',
  'summarize',
  'summarise',
  'analyze',
  'analyse',
  'breakdown',
  // Mutations / actions
  'add',
  'create',
  'insert',
  'new expense',
  'delete',
  'remove',
  'edit',
  'update',
  'change',
  'set',
  'undo',
  'redo',
  'restore',
  'kar do',
  'kardo',
  'kar de',
  'lagao',
  'jodo',
  'hatao',
  'hata do',
  'badal',
  'badlo',
  'wapas',
  // Knowledge / explanation
  'explain',
  'define',
  'meaning',
  'matlab',
  'kya hai',
  'kya h',
  'what is',
  "what's",
  'forecast',
  'predict',
  'prediction',
  'trend',
];

/** Short filler words that may wrap a bare destination ("my transactions page"). */
const FILLER_WORDS = new Set([
  'please',
  'plz',
  'my',
  'the',
  'a',
  'an',
  'me',
  'page',
  'screen',
  'section',
  'tab',
  'mera',
  'meri',
  'mere',
  'par',
  'pe',
  'ka',
  'ki',
  'ke',
]);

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
  if (phraseTokens.length === 0) return false;
  if (phraseTokens.length > tokens.length) return false;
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

/** Non-filler tokens only — used to detect a bare destination phrase. */
function coreTokens(tokens: string[]): string[] {
  return tokens.filter((token) => !FILLER_WORDS.has(token));
}

/**
 * Decide whether a spoken utterance is a pure navigation command.
 *
 * @returns the matching route + label, or `null` when the utterance should be
 *          handled as a normal AI query.
 */
export function matchVoiceNavigation(transcript: string): VoiceNavigationMatch | null {
  const tokens = tokenize(transcript);
  if (tokens.length === 0) return null;

  // Any digit usually means an amount ("add 200 for food") → not navigation.
  if (tokens.some((token) => /[0-9]/.test(token))) return null;

  // Blocked intents always win so we never hijack a real query/mutation.
  if (BLOCKED_PHRASES.some((phrase) => containsPhrase(tokens, phrase))) return null;

  const destination = DESTINATIONS.find((candidate) =>
    candidate.keywords.some((keyword) => containsPhrase(tokens, keyword)),
  );
  if (!destination) return null;

  // Only navigate when we're confident it's a navigation request: either an
  // explicit navigation verb is present, or the utterance is a short, bare
  // destination ("transactions", "mera budget page").
  const hasNavVerb = NAV_VERBS.some((verb) => containsPhrase(tokens, verb));
  const core = coreTokens(tokens);
  const isBareDestination =
    core.length > 0 &&
    core.length <= 3 &&
    destination.keywords.some((keyword) => containsPhrase(core, keyword));

  if (!hasNavVerb && !isBareDestination) return null;

  return { path: destination.path, label: destination.label };
}

/** All routes SAVI can navigate to (used for tests / documentation). */
export function getSavableRoutes(): VoiceNavigationMatch[] {
  return DESTINATIONS.map(({ path, label }) => ({ path, label }));
}
