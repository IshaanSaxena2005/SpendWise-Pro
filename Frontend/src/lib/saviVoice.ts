/**
 * SAVI voice catalogue — discovery, description and persistence helpers for the
 * browser's speech-synthesis voices.
 *
 * The Web Speech API never exposes a `gender` field, so gender is *inferred* from
 * the voice name using well-known Apple / Google / Microsoft TTS voice names.
 * Anything that can't be classified is surfaced as `unknown` rather than guessed,
 * and the UI only ever shows voices that the browser actually reports.
 *
 * The chosen voice is remembered in `localStorage` under `sw_savi_voice` (same
 * `sw_` convention as the rest of the app) and broadcast through a tiny
 * module-level store so every `useSpeechSynthesis` instance picks the change up
 * live — including the always-mounted SAVI assistant.
 */

export type VoiceGender = 'female' | 'male' | 'unknown';

/** Languages a voice can be previewed in. */
export type SaviPreviewLanguage = 'en' | 'hi' | 'hinglish';

export interface SaviVoiceOption {
  voiceURI: string;
  name: string;
  lang: string;
  gender: VoiceGender;
  localService: boolean;
  isDefault: boolean;
}

const STORAGE_KEY = 'sw_savi_voice';

/**
 * One shared sample sentence per preview language. Every voice speaks the exact
 * same text for a given language, so voices can be compared fairly.
 */
export const SAVI_SAMPLE_SENTENCES: Record<SaviPreviewLanguage, string> = {
  en: 'Hello, I am SAVI, your SpendWise voice assistant. I can add, edit and delete your transactions for you.',
  hi: 'नमस्ते, मैं सावी हूँ, आपकी स्पेंडवाइज़ वॉइस असिस्टेंट। मैं आपके लेन-देन जोड़, बदल और हटा सकती हूँ।',
  hinglish:
    'Hi, main SAVI hoon, aapki SpendWise voice assistant. Main aapke transactions add, edit aur delete kar sakti hoon.',
};

/** BCP-47 locale used to speak each preview language. */
export const SAVI_PREVIEW_LANG: Record<SaviPreviewLanguage, string> = {
  en: 'en-IN',
  hi: 'hi-IN',
  hinglish: 'en-IN',
};

/** Locale family (`en-IN` → `en`). */
function languageFamily(lang: string): string {
  return lang.toLowerCase().split(/[-_]/)[0];
}

/**
 * Whether a voice's locale can reasonably speak the given preview language.
 * Hinglish is written in Latin script, so it is spoken by an English voice.
 */
export function voiceSupportsLanguage(lang: string, language: SaviPreviewLanguage): boolean {
  const family = languageFamily(lang);
  if (language === 'hi') return family === 'hi';
  return family === 'en';
}

/**
 * Light cosmetic cleanup of a recognised transcript for SAVI's live caption.
 *
 * Only spoken currency is reformatted ("100 rupees" → "₹100"). The recognised
 * words themselves are kept verbatim, so a mis-hearing (e.g. "Singer" for
 * "Zinger") stays immediately visible to the user — that visibility is the whole
 * point of the caption.
 */
export function formatHeardCaption(transcript: string): string {
  return transcript
    .replace(/\b(?:rs\.?|inr)\s*(\d[\d,]*)/gi, '₹$1')
    .replace(
      /\b(\d[\d,]*)\s*(?:rupees|rupee|rupaye|rupaya|rupaiya|रुपये|रुपए|रुपया)\b/gi,
      '₹$1',
    )
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Known female TTS voice names across Apple, Google, Microsoft and common
 * Linux engines (including Indian English/Hindi voices).
 */
const FEMALE_HINTS = [
  'female',
  'samantha',
  'victoria',
  'karen',
  'moira',
  'tessa',
  'fiona',
  'serena',
  'allison',
  'susan',
  'zoe',
  'zira',
  'hazel',
  'heera',
  'neerja',
  'raveena',
  'kalpana',
  'swara',
  'ananya',
  'sangeeta',
  'aditi',
  'priya',
  'amelie',
  'anna',
  'alice',
  'monica',
  'vanessa',
  'sonia',
  'emma',
  'nicole',
  'joana',
  'lucia',
  'paulina',
  'yelda',
  'catherine',
  'martha',
  'leka',
  'google हिन्दी',
];

/** Known male TTS voice names. */
const MALE_HINTS = [
  'male',
  'alex',
  'daniel',
  'fred',
  'oliver',
  'rishi',
  'ravi',
  'aarav',
  'vikram',
  'arun',
  'hemant',
  'david',
  'mark',
  'george',
  'james',
  'ryan',
  'nathan',
  'aaron',
  'diego',
  'jorge',
  'thomas',
  'maged',
  'xander',
  'reed',
  'eddy',
  'grandpa',
  'microsoft ravi',
  'google uk english male',
];

/**
 * Infer a voice's gender from its human-readable name. `female` is checked first
 * because the substring "male" appears inside "female".
 */
export function inferVoiceGender(name: string): VoiceGender {
  const normalized = name.toLowerCase();
  if (FEMALE_HINTS.some((hint) => normalized.includes(hint))) return 'female';
  if (MALE_HINTS.some((hint) => normalized.includes(hint))) return 'male';
  return 'unknown';
}

/** Map a raw `SpeechSynthesisVoice` into the shape SAVI's UI consumes. */
export function toSaviVoiceOption(voice: SpeechSynthesisVoice): SaviVoiceOption {
  return {
    voiceURI: voice.voiceURI,
    name: voice.name,
    lang: voice.lang,
    gender: inferVoiceGender(voice.name),
    localService: voice.localService,
    isDefault: voice.default,
  };
}

// ── Persistence store ────────────────────────────────────────────────────────
// Kept in a module-level variable so the always-mounted assistant and the
// settings preview share a single source of truth without extra context.

function readStoredVoice(): string {
  if (typeof localStorage === 'undefined') return '';
  try {
    return localStorage.getItem(STORAGE_KEY) ?? '';
  } catch {
    // Storage can be unavailable (private mode / disabled cookies).
    return '';
  }
}

let currentVoiceURI = readStoredVoice();
const listeners = new Set<(voiceURI: string) => void>();

/** The currently saved voice URI, or `''` for the browser's automatic pick. */
export function getSavedSaviVoiceURI(): string {
  return currentVoiceURI;
}

/** Save (or clear, with `''`) SAVI's default voice and notify subscribers. */
export function setSavedSaviVoiceURI(voiceURI: string): void {
  currentVoiceURI = voiceURI;
  if (typeof localStorage !== 'undefined') {
    try {
      if (voiceURI) localStorage.setItem(STORAGE_KEY, voiceURI);
      else localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore write failures — the in-memory value still applies this session.
    }
  }
  listeners.forEach((listener) => listener(currentVoiceURI));
}

/** Subscribe to voice changes. Returns an unsubscribe function. */
export function subscribeSaviVoice(listener: (voiceURI: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
