import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  SAVI_PREVIEW_LANG,
  SAVI_SAMPLE_SENTENCES,
  getSavedSaviVoiceURI,
  setSavedSaviVoiceURI,
  subscribeSaviVoice,
  toSaviVoiceOption,
  type SaviPreviewLanguage,
  type SaviVoiceOption,
} from '../lib/saviVoice';

/**
 * Browser-native text-to-speech (`speechSynthesis`) wrapper used by SAVI.
 *
 * Speech synthesis runs locally in the browser, so spoken replies cost nothing and
 * no audio leaves the device. The hook exposes a tiny, stable surface so the SAVI
 * component can swap in a cloud provider later without touching its own logic.
 *
 * It also owns voice discovery and selection: the browser's voice list loads
 * asynchronously (`getVoices()` is often empty on first call, then `voiceschanged`
 * fires), and the user-selected default voice is shared app-wide through the
 * `saviVoice` store.
 */

export interface UseSpeechSynthesisOptions {
  /** Called when an utterance finishes (normally or via error). */
  onEnd?: () => void;
}

export interface UseSpeechSynthesisResult {
  supported: boolean;
  speaking: boolean;
  /** Every voice the browser currently reports (never a fabricated list). */
  voices: SaviVoiceOption[];
  /** True once the asynchronous voice list has been loaded at least once. */
  voicesReady: boolean;
  /** Currently saved default voice URI (`''` = automatic). */
  selectedVoiceURI: string;
  /** Save (`''` to reset) SAVI's default voice. */
  selectVoice: (voiceURI: string) => void;
  speak: (text: string, lang?: string) => void;
  /** Speak the shared sample sentence with a specific voice, for comparison. */
  previewVoice: (voiceURI: string, language: SaviPreviewLanguage) => void;
  stop: () => void;
}

/**
 * Strip Markdown/emoji so a chat-style reply reads naturally out loud.
 * Exported for reuse and testing.
 */
export function toSpeechText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ') // fenced code
    .replace(/`([^`]*)`/g, '$1') // inline code
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ') // images
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // links → label
    .replace(/[*_#>|~]/g, ' ') // emphasis / headings / tables
    .replace(/^\s*[-•]\s*/gm, ' ') // bullets
    .replace(/\p{Extended_Pictographic}/gu, '') // emoji
    .replace(/\s+/g, ' ')
    .trim();
}

/** Locale family (`en-IN` → `en`). */
function languageFamily(lang: string): string {
  return lang.toLowerCase().split(/[-_]/)[0];
}

export function useSpeechSynthesis(
  options: UseSpeechSynthesisOptions = {},
): UseSpeechSynthesisResult {
  const supported = useMemo(
    () =>
      typeof window !== 'undefined' &&
      typeof window.speechSynthesis !== 'undefined' &&
      typeof window.SpeechSynthesisUtterance !== 'undefined',
    [],
  );

  const [speaking, setSpeaking] = useState(false);
  const [voices, setVoices] = useState<SaviVoiceOption[]>([]);
  const [voicesReady, setVoicesReady] = useState(false);
  const [selectedVoiceURI, setSelectedVoiceURI] = useState(() => getSavedSaviVoiceURI());

  const voicesRef = useRef<SpeechSynthesisVoice[]>([]);
  const onEndRef = useRef(options.onEnd);
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null);

  useEffect(() => {
    onEndRef.current = options.onEnd;
  });

  // Detach the current utterance's handlers so a deliberate stop can never look
  // like a natural "finished speaking" event to the caller.
  const detachUtterance = useCallback(() => {
    const current = utteranceRef.current;
    if (current) {
      current.onend = null;
      current.onerror = null;
      utteranceRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!supported) return;
    let cancelled = false;

    const apply = (raw: SpeechSynthesisVoice[]) => {
      if (cancelled) return;
      voicesRef.current = raw;
      setVoices(raw.map(toSaviVoiceOption));
      setVoicesReady(true);
    };

    const loadVoices = () => {
      const raw = window.speechSynthesis.getVoices();
      if (raw.length) apply(raw);
    };

    loadVoices();

    // The list is populated asynchronously in most browsers: `getVoices()` is
    // often empty on the first call and `voiceschanged` may fire late (or not at
    // all), so also poll briefly until it appears instead of showing an empty
    // list. After ~3s we settle on whatever the browser reports (even if empty).
    let attempts = 0;
    const poll = window.setInterval(() => {
      attempts += 1;
      const raw = window.speechSynthesis.getVoices();
      if (raw.length || attempts >= 12) {
        window.clearInterval(poll);
        apply(raw);
      }
    }, 250);

    window.speechSynthesis.addEventListener('voiceschanged', loadVoices);
    return () => {
      cancelled = true;
      window.clearInterval(poll);
      window.speechSynthesis.removeEventListener('voiceschanged', loadVoices);
      detachUtterance();
      window.speechSynthesis.cancel();
    };
  }, [supported, detachUtterance]);

  // Follow the shared default-voice store (e.g. a change made in Settings).
  useEffect(() => subscribeSaviVoice(setSelectedVoiceURI), []);

  const stop = useCallback(() => {
    if (!supported) return;
    detachUtterance();
    window.speechSynthesis.cancel();
    setSpeaking(false);
  }, [supported, detachUtterance]);

  const speakWith = useCallback(
    (text: string, lang: string, overrideVoiceURI?: string) => {
      if (!supported || !text.trim()) {
        onEndRef.current?.();
        return;
      }
      // Replace any in-flight utterance so replies never overlap.
      detachUtterance();
      window.speechSynthesis.cancel();

      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = lang;
      utterance.rate = 1;
      utterance.pitch = 1;

      const available = voicesRef.current.length
        ? voicesRef.current
        : window.speechSynthesis.getVoices();

      // A preview always uses the requested voice. A normal reply prefers the
      // saved default voice, but only when it speaks the reply's language —
      // otherwise it falls back to a matching voice so Hindi isn't read by an
      // English-only voice (and vice versa).
      const requestedURI = overrideVoiceURI ?? getSavedSaviVoiceURI();
      const requested = requestedURI
        ? available.find((v) => v.voiceURI === requestedURI)
        : undefined;

      let voice: SpeechSynthesisVoice | undefined;
      if (requested && (overrideVoiceURI || languageFamily(requested.lang) === languageFamily(lang))) {
        voice = requested;
      }
      if (!voice) {
        const prefix = languageFamily(lang);
        voice =
          available.find((v) => v.lang.toLowerCase() === lang.toLowerCase()) ??
          available.find((v) => languageFamily(v.lang) === prefix);
      }
      if (voice) utterance.voice = voice;

      utterance.onend = () => {
        utteranceRef.current = null;
        setSpeaking(false);
        onEndRef.current?.();
      };
      utterance.onerror = () => {
        utteranceRef.current = null;
        setSpeaking(false);
        onEndRef.current?.();
      };

      utteranceRef.current = utterance;
      window.speechSynthesis.speak(utterance);
      // Some browsers don't fire `start` reliably; reflect state optimistically.
      setSpeaking(true);
    },
    [supported, detachUtterance],
  );

  const speak = useCallback(
    (text: string, lang = 'en-IN') => speakWith(text, lang),
    [speakWith],
  );

  const previewVoice = useCallback(
    (voiceURI: string, language: SaviPreviewLanguage) =>
      speakWith(SAVI_SAMPLE_SENTENCES[language], SAVI_PREVIEW_LANG[language], voiceURI),
    [speakWith],
  );

  const selectVoice = useCallback((voiceURI: string) => setSavedSaviVoiceURI(voiceURI), []);

  return useMemo(
    () => ({
      supported,
      speaking,
      voices,
      voicesReady,
      selectedVoiceURI,
      selectVoice,
      speak,
      previewVoice,
      stop,
    }),
    [
      supported,
      speaking,
      voices,
      voicesReady,
      selectedVoiceURI,
      selectVoice,
      speak,
      previewVoice,
      stop,
    ],
  );
}
