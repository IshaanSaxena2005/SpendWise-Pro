import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/**
 * Browser-native text-to-speech (`speechSynthesis`) wrapper used by SAVI.
 *
 * Speech synthesis runs locally in the browser, so spoken replies cost nothing and
 * no audio leaves the device. The hook exposes a tiny, stable surface so the SAVI
 * component can swap in a cloud provider later without touching its own logic.
 */

export interface UseSpeechSynthesisOptions {
  /** Called when an utterance finishes (normally or via error). */
  onEnd?: () => void;
}

export interface UseSpeechSynthesisResult {
  supported: boolean;
  speaking: boolean;
  speak: (text: string, lang?: string) => void;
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
    const loadVoices = () => {
      voicesRef.current = window.speechSynthesis.getVoices();
    };
    loadVoices();
    // Voice list is populated asynchronously in most browsers.
    window.speechSynthesis.addEventListener('voiceschanged', loadVoices);
    return () => {
      window.speechSynthesis.removeEventListener('voiceschanged', loadVoices);
      detachUtterance();
      window.speechSynthesis.cancel();
    };
  }, [supported, detachUtterance]);

  const stop = useCallback(() => {
    if (!supported) return;
    detachUtterance();
    window.speechSynthesis.cancel();
    setSpeaking(false);
  }, [supported, detachUtterance]);

  const speak = useCallback(
    (text: string, lang = 'en-IN') => {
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

      const voices = voicesRef.current.length
        ? voicesRef.current
        : window.speechSynthesis.getVoices();
      const prefix = lang.split('-')[0].toLowerCase();
      const voice =
        voices.find((v) => v.lang.toLowerCase() === lang.toLowerCase()) ??
        voices.find((v) => v.lang.toLowerCase().startsWith(prefix));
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

  return useMemo(() => ({ supported, speaking, speak, stop }), [supported, speaking, speak, stop]);
}
