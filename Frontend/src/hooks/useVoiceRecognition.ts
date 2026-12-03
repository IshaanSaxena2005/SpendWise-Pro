import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/**
 * Browser-native speech recognition (Web Speech API) wrapper used by SAVI.
 *
 * Only the surface we actually consume is declared, because `webkitSpeechRecognition`
 * is not part of `lib.dom` and the API is still vendor-prefixed everywhere. Nothing
 * here talks to SpendWise — it only turns microphone audio into a final transcript,
 * which the caller then feeds into the existing authenticated AI pipeline.
 *
 * Design notes:
 *  - A single `SpeechRecognition` instance is created per mount and reused, so we can
 *    never end up with two live microphone listeners.
 *  - `continuous` stays `false`: one activation == one utterance. This keeps the mic
 *    from recording in the background (SAVI's privacy rule) and makes duplicate
 *    submissions impossible.
 *  - The final transcript is emitted exactly once per utterance (guarded by
 *    `isFinal`), so a repeated mic event can never create a duplicate transaction.
 */

interface SpeechRecognitionAlternativeLike {
  readonly transcript: string;
  readonly confidence: number;
}

interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionResultListLike {
  readonly length: number;
  readonly [index: number]: SpeechRecognitionResultLike;
}

interface SpeechRecognitionEventLike extends Event {
  readonly resultIndex: number;
  readonly results: SpeechRecognitionResultListLike;
}

interface SpeechRecognitionErrorEventLike extends Event {
  readonly error: string;
  readonly message: string;
}

interface SpeechRecognitionLike extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onstart: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

function getRecognitionConstructor(): SpeechRecognitionConstructor | null {
  if (typeof window === 'undefined') return null;
  const scoped = window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  };
  return scoped.SpeechRecognition ?? scoped.webkitSpeechRecognition ?? null;
}

export type RecognitionErrorCode =
  | 'not-allowed'
  | 'no-speech'
  | 'audio-capture'
  | 'network'
  | 'aborted'
  | 'unknown';

function normalizeRecognitionError(raw: string): RecognitionErrorCode {
  switch (raw) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'not-allowed';
    case 'no-speech':
      return 'no-speech';
    case 'audio-capture':
      return 'audio-capture';
    case 'network':
      return 'network';
    case 'aborted':
      return 'aborted';
    default:
      return 'unknown';
  }
}

export interface UseVoiceRecognitionOptions {
  /** BCP-47 tag applied to the recogniser (e.g. `en-IN`, `hi-IN`). */
  lang?: string;
  /**
   * Called once per finalized utterance. `confidence` is the recogniser's own
   * 0–1 score (or `0` when the browser doesn't report one), so the caller can
   * ask the user to repeat a low-confidence command instead of acting on it.
   */
  onFinalTranscript?: (transcript: string, confidence: number) => void;
  /** Called for real recognition failures (never for our own `abort()`). */
  onError?: (code: RecognitionErrorCode) => void;
}

export interface UseVoiceRecognitionResult {
  supported: boolean;
  listening: boolean;
  interimTranscript: string;
  error: RecognitionErrorCode | null;
  clearError: () => void;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

export function useVoiceRecognition(
  options: UseVoiceRecognitionOptions = {},
): UseVoiceRecognitionResult {
  const supported = useMemo(() => getRecognitionConstructor() !== null, []);

  const [listening, setListening] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState('');
  const [error, setError] = useState<RecognitionErrorCode | null>(null);

  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const listeningRef = useRef(false);
  const langRef = useRef(options.lang ?? 'en-IN');
  const onFinalRef = useRef(options.onFinalTranscript);
  const onErrorRef = useRef(options.onError);

  // Keep the latest callbacks/lang without rebuilding the recognition instance.
  useEffect(() => {
    langRef.current = options.lang ?? 'en-IN';
    onFinalRef.current = options.onFinalTranscript;
    onErrorRef.current = options.onError;
  });

  useEffect(() => {
    const Constructor = getRecognitionConstructor();
    if (!Constructor) return;

    const recognition = new Constructor();
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    recognition.lang = langRef.current;

    recognition.onstart = () => {
      listeningRef.current = true;
      setListening(true);
      setError(null);
    };

    recognition.onresult = (event) => {
      let finalText = '';
      let interimText = '';
      let finalConfidence = 0;
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        const alternative = result[0];
        if (!alternative) continue;
        if (result.isFinal) {
          finalText += alternative.transcript;
          finalConfidence = alternative.confidence;
        } else {
          interimText += alternative.transcript;
        }
      }
      if (interimText) setInterimTranscript(interimText);
      const trimmed = finalText.trim();
      if (trimmed) {
        setInterimTranscript('');
        onFinalRef.current?.(trimmed, finalConfidence);
      }
    };

    recognition.onerror = (event) => {
      const code = normalizeRecognitionError(event.error);
      // `aborted` is our own deliberate stop — not a failure to surface.
      if (code !== 'aborted') {
        setError(code);
        onErrorRef.current?.(code);
      }
      listeningRef.current = false;
      setListening(false);
    };

    recognition.onend = () => {
      listeningRef.current = false;
      setListening(false);
      setInterimTranscript('');
    };

    recognitionRef.current = recognition;

    return () => {
      recognition.onstart = null;
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
      try {
        recognition.abort();
      } catch {
        // abort() throws if the recogniser is already idle on some browsers.
      }
      recognitionRef.current = null;
      listeningRef.current = false;
    };
  }, []);

  const start = useCallback(() => {
    const recognition = recognitionRef.current;
    if (!recognition) return;
    // Guard against duplicate microphone listeners / duplicate submissions.
    if (listeningRef.current) return;
    recognition.lang = langRef.current;
    setError(null);
    listeningRef.current = true;
    setListening(true);
    try {
      recognition.start();
    } catch {
      // Already started (InvalidStateError) — leave the existing session running.
      listeningRef.current = false;
      setListening(false);
    }
  }, []);

  const stop = useCallback(() => {
    try {
      recognitionRef.current?.stop();
    } catch {
      // ignore
    }
  }, []);

  const abort = useCallback(() => {
    try {
      recognitionRef.current?.abort();
    } catch {
      // ignore
    }
    listeningRef.current = false;
    setListening(false);
    setInterimTranscript('');
  }, []);

  const clearError = useCallback(() => setError(null), []);

  return useMemo(
    () => ({ supported, listening, interimTranscript, error, clearError, start, stop, abort }),
    [supported, listening, interimTranscript, error, clearError, start, stop, abort],
  );
}
