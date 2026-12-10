import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/**
 * Browser-native text-to-speech (`speechSynthesis`) wrapper used by SAVI.
 *
 * Speech synthesis runs locally in the browser, so spoken replies cost nothing and
 * no audio leaves the device. SAVI always uses the browser's default available
 * voice for the requested language: the utterance only carries a BCP-47 `lang`
 * tag and never a hand-picked voice, and there is no voice list, preview,
 * gender inference or persisted voice selection anywhere in the app.
 */

export interface UseSpeechSynthesisResult {
  speaking: boolean;
  /** `volume` (0–1) lets SAVI honour "speak louder"; defaults to full volume. */
  speak: (text: string, lang?: string, volume?: number) => void;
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

export function useSpeechSynthesis(): UseSpeechSynthesisResult {
  const supported = useMemo(
    () =>
      typeof window !== 'undefined' &&
      typeof window.speechSynthesis !== 'undefined' &&
      typeof window.SpeechSynthesisUtterance !== 'undefined',
    [],
  );

  const [speaking, setSpeaking] = useState(false);
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null);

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
    return () => {
      detachUtterance();
      if (supported) window.speechSynthesis.cancel();
    };
  }, [supported, detachUtterance]);

  const stop = useCallback(() => {
    if (!supported) return;
    detachUtterance();
    window.speechSynthesis.cancel();
    setSpeaking(false);
  }, [supported, detachUtterance]);

  const speak = useCallback(
    (text: string, lang = 'en-IN', volume = 1) => {
      if (!supported || !text.trim()) {
        setSpeaking(false);
        return;
      }
      // Replace any in-flight utterance so replies never overlap.
      detachUtterance();
      window.speechSynthesis.cancel();

      const utterance = new SpeechSynthesisUtterance(text);
      // Only the language tag is set — the browser picks its default available
      // voice for that language (no voice is ever hand-selected).
      utterance.lang = lang;
      utterance.rate = 1;
      utterance.pitch = 1;
      utterance.volume = Math.min(1, Math.max(0, volume));

      utterance.onend = () => {
        utteranceRef.current = null;
        setSpeaking(false);
      };
      utterance.onerror = () => {
        utteranceRef.current = null;
        setSpeaking(false);
      };

      utteranceRef.current = utterance;
      window.speechSynthesis.speak(utterance);
      // Some browsers don't fire `start` reliably; reflect state optimistically.
      setSpeaking(true);
    },
    [supported, detachUtterance],
  );

  return useMemo(() => ({ speaking, speak, stop }), [speaking, speak, stop]);
}
