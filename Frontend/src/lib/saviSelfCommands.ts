/**
 * SAVI's *own* voice controls ("Stop speaking", "Repeat that", "Close SAVI").
 *
 * These run before every other matcher so a command aimed at the assistant
 * itself can never be mistaken for a page interaction or an AI question.
 * Every pattern is anchored to the whole utterance and — for close/minimize/
 * restore — requires SAVI to be named, so a bare "close" still closes the
 * *modal the user is looking at* (handled by `uiActions`) rather than killing
 * the voice session.
 *
 * Pure: no DOM, no React — the component maps each command onto its existing
 * handlers (speech stop, re-arm, open/close).
 */

export type SelfCommand =
  | { kind: 'stop-speaking' }
  | { kind: 'repeat' }
  | { kind: 'louder' }
  | { kind: 'stop-listening' }
  | { kind: 'start-listening' }
  | { kind: 'close' }
  | { kind: 'minimize' }
  | { kind: 'restore' };

const STOP_SPEAKING =
  /^(?:please\s+)?(?:stop|halt|pause|end)\s+(?:speaking|talking|your\s+(?:voice|speech|reply))\s*[.!]?$/i;
const REPEAT =
  /^(?:please\s+)?(?:repeat(?:\s+(?:that|this|it|the\s+(?:last|previous)\s+(?:one|answer|reply)))?|say\s+(?:that|it)\s+again|come\s+again|once\s+more)\s*[.!]?$/i;
const LOUDER =
  /^(?:please\s+)?(?:speak\s+louder|louder|turn\s+(?:it\s+)?up|increase\s+(?:the\s+)?volume|volume\s+up)\s*[.!]?$/i;
const STOP_LISTENING =
  /^(?:please\s+)?(?:stop|halt|pause|end)\s+(?:listening|the\s+mic(?:rophone)?|voice\s+input)\s*[.!]?$/i;
const START_LISTENING =
  /^(?:please\s+)?(?:start|resume|begin|turn\s+on)\s+(?:listening|the\s+mic(?:rophone)?|voice\s+input)\s*[.!]?$/i;
const CLOSE =
  /^(?:please\s+)?(?:close|shut\s+(?:down|off)|exit|deactivate|quit|kill)\s+(?:savi|yourself|you|this\s+(?:assistant|voice\s+assistant))\s*[.!]?$/i;
const MINIMIZE =
  /^(?:please\s+)?(?:minimize|hide|collapse|fold)\s+(?:savi|yourself|you|this\s+(?:assistant|voice\s+assistant))\s*[.!]?$/i;
const RESTORE =
  /^(?:please\s+)?(?:restore|reopen|expand|unminimize|bring\s+back|show)\s+(?:savi|yourself|you|this\s+(?:assistant|voice\s+assistant))\s*[.!]?$/i;

/**
 * Decide whether an utterance is a command *about SAVI itself*.
 *
 * @returns the command, or `null` so the utterance continues through the
 *          page-command and AI pipelines.
 */
export function matchSelfCommand(transcript: string): SelfCommand | null {
  const text = String(transcript || '').trim();
  if (!text) return null;

  // Order matters: "stop listening" and "stop speaking" are both "stop …".
  if (STOP_LISTENING.test(text)) return { kind: 'stop-listening' };
  if (STOP_SPEAKING.test(text)) return { kind: 'stop-speaking' };
  if (START_LISTENING.test(text)) return { kind: 'start-listening' };
  if (REPEAT.test(text)) return { kind: 'repeat' };
  if (LOUDER.test(text)) return { kind: 'louder' };
  if (CLOSE.test(text)) return { kind: 'close' };
  if (MINIMIZE.test(text)) return { kind: 'minimize' };
  if (RESTORE.test(text)) return { kind: 'restore' };
  return null;
}

/** Phrases that answer a spoken clarification ("which one?") with "never mind". */
export function isClarificationCancel(transcript: string): boolean {
  return /^(?:never\s*mind|forget\s+(?:it|that)|cancel|stop\s+that|nope?|nothing)\b/i.test(
    String(transcript || '').trim(),
  );
}
