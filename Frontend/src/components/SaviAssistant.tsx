import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Languages, Loader2, Mic, MicOff, Square, X } from 'lucide-react';
import { aiAPI } from '../lib/api';
import { notifyFinanceDataChanged } from '../lib/financeEvents';
import { matchVoiceNavigation } from '../lib/voiceNavigation';
import { matchScrollCommand, executeScroll, type ScrollCommand } from '../lib/scrollCommand';
import {
  findUiActionElement,
  matchUiAction,
  waitForUiActionElement,
  type UiActionMatch,
} from '../lib/uiActions';
import { formatHeardCaption } from '../lib/saviVoice';
import { useVoiceRecognition } from '../hooks/useVoiceRecognition';
import type { RecognitionErrorCode } from '../hooks/useVoiceRecognition';
import { useSpeechSynthesis, toSpeechText } from '../hooks/useSpeechSynthesis';

/**
 * SAVI — SpendWise AI for Value & Intelligence.
 *
 * A persistent, global *voice* assistant that sits on top of the existing AI
 * brain. It never invents answers: every question (and every mutation) is sent to
 * the same authenticated `POST /api/ai/chat` endpoint the text chatbot uses, and
 * the spoken reply is exactly the backend's response — so a mutation is only ever
 * announced as done when the backend actually confirms it.
 *
 * It is deliberately NOT a chatbot:
 *  - No conversation panel, chat bubbles, text input or visible transcription.
 *  - The user only speaks; SAVI listens, acts and answers out loud.
 *  - The animation stays centred while active, with just mute + deactivate
 *    controls (plus a language picker: English — the default — and Hindi).
 *
 * Design constraints honoured here:
 *  - Mounted globally (see App.tsx) so the voice session survives route changes.
 *  - The launcher is fixed bottom-centre and enlarges into the central animation
 *    when active. The overlay ignores pointer events, so the page — and the
 *    bottom-right text chatbot — stay fully usable. (The text chatbot is a
 *    separate component and is never touched here.)
 *  - One recognition instance (from `useVoiceRecognition`) makes duplicate
 *    listeners/submissions impossible.
 *  - Hands-free: opening SAVI starts a listening session, and once a reply has
 *    finished speaking the mic re-arms automatically (with a silence cap), so it
 *    feels like an assistant you talk to rather than a mic you keep pressing.
 *  - It never listens while it is speaking: the mic is aborted before every reply
 *    and only re-armed by the re-arm effect once the turn is fully over, so SAVI
 *    can't transcribe its own voice.
 *  - Deterministic local actions run before the AI: spoken clicks, page
 *    scrolling ("scroll down", "scroll to the last") and route navigation are
 *    resolved here, so they can never be misread as a business request.
 *  - Spoken replies use the browser's default available voice for the reply's
 *    language (browser-native `speechSynthesis`; see `useSpeechSynthesis`).
 */

type SaviLanguage = 'en' | 'hi';
type SaviPhase = 'inactive' | 'idle' | 'listening' | 'processing' | 'speaking' | 'muted';

const LANGUAGE_OPTIONS: Array<{ value: SaviLanguage; label: string }> = [
  { value: 'en', label: 'English' },
  { value: 'hi', label: 'हिन्दी' },
];

/** Recogniser locale per selected language (English is the default). */
const RECOGNITION_LANG: Record<SaviLanguage, string> = {
  en: 'en-IN',
  hi: 'hi-IN',
};

/** Mutation action types that require the dashboard to refetch its data. */
const MUTATION_TYPES = [
  'expense_created',
  'transaction_updated',
  'transaction_deleted',
  'transaction_undone',
  'transaction_redone',
  'recurring_updated',
];

/**
 * How many silent turns hands-free listening tolerates before it hands control
 * back to the user. This keeps SAVI from listening (and holding the mic) forever
 * when a user walks away mid-session.
 */
const MAX_SILENT_TURNS = 3;

/** The new SAVI animation (portrait, white background) lives in `public/`. */
const SAVI_ANIMATION = '/SAVI Chatbot.mp4';

const PHASE_LABEL: Record<SaviPhase, string> = {
  inactive: '',
  idle: '',
  listening: 'Listening…',
  processing: 'Thinking…',
  speaking: 'Speaking…',
  muted: 'Microphone muted',
};

/** Shown the moment SAVI starts listening — before any speech has arrived. */
const ACTIVATION_CAPTION = "I'm listening. Speak your command.";

/**
 * Below this recogniser confidence (0–1) SAVI asks for a repeat instead of
 * acting. Browsers that don't report a confidence send `0`, which never trips it.
 */
const LOW_CONFIDENCE_THRESHOLD = 0.6;

const RECOGNITION_ERROR_MESSAGE: Record<RecognitionErrorCode, string> = {
  'not-allowed': 'Microphone access was blocked. Allow it in your browser settings, then tap the mic.',
  'no-speech': "I didn't catch that — please try again.",
  'audio-capture': 'No microphone was found on this device.',
  network: 'The speech service is unreachable right now. Please try again.',
  aborted: '',
  unknown: 'Voice input failed. Please try again.',
};

/** Pick a natural spoken reply for a navigation command. */
function navigationReply(label: string, language: SaviLanguage): string {
  if (language === 'hi') return `ठीक है, ${label} खोल रही हूँ।`;
  return `Opening ${label}.`;
}

/** Spoken confirmation for a scroll command (Hindi is read by a Hindi voice). */
function scrollReply(command: ScrollCommand, language: SaviLanguage): string {
  if (language === 'hi') {
    if (command.direction === 'bottom') return 'पेज के अंत तक स्क्रॉल कर रही हूँ।';
    if (command.direction === 'top') return 'पेज के शीर्ष तक स्क्रॉल कर रही हूँ।';
    if (command.direction === 'up') {
      return command.small ? 'थोड़ा ऊपर स्क्रॉल कर रही हूँ।' : 'ऊपर स्क्रॉल कर रही हूँ।';
    }
    return command.small ? 'थोड़ा नीचे स्क्रॉल कर रही हूँ।' : 'नीचे स्क्रॉल कर रही हूँ।';
  }
  if (command.direction === 'bottom') return 'Scrolling to the end of the page.';
  if (command.direction === 'top') return 'Scrolling to the top of the page.';
  if (command.direction === 'up') {
    return command.small ? 'Scrolling up a little.' : 'Scrolling up.';
  }
  return command.small ? 'Scrolling down a little.' : 'Scrolling down.';
}

/** Spoken when the requested control isn't on the current page. */
function uiActionUnavailableReply(label: string, language: SaviLanguage): string {
  if (language === 'hi') return `इस पेज पर ${label} उपलब्ध नहीं है।`;
  return `${label} isn't available on this page.`;
}

/** Ask for a repeat when the recogniser wasn't confident enough to act. */
function repeatReply(language: SaviLanguage): string {
  if (language === 'hi') return 'मुझे ठीक से सुनाई नहीं दिया — कृपया दोबारा बोलिए।';
  return "I'm not sure I heard that correctly. Please say it again.";
}

/**
 * BCP-47 tag for speech synthesis. Hindi is explicit; a Devanagari reply (the
 * backend can mirror a Hindi request) is also spoken with a Hindi voice so it
 * is never read aloud by an English-only one.
 */
function speechLangFor(language: SaviLanguage, text: string): string {
  if (language === 'hi') return 'hi-IN';
  if (/[\u0900-\u097F]/.test(text)) return 'hi-IN';
  return 'en-IN';
}

export function SaviAssistant() {
  const navigate = useNavigate();

  const [open, setOpen] = useState(false);
  const [muted, setMuted] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [language, setLanguage] = useState<SaviLanguage>('en');
  const [recognitionError, setRecognitionError] = useState<RecognitionErrorCode | null>(null);
  // Last final transcript, held briefly so the user can see exactly what SAVI
  // heard (and spot a mis-hearing) before the caption clears for the next turn.
  const [lastHeard, setLastHeard] = useState('');

  const historyRef = useRef<Array<{ role: 'user' | 'ai'; content: string }>>([]);
  const pendingRef = useRef<{ text: string; idempotencyKey: string } | null>(null);
  const processingRef = useRef(false);
  const abortRecognitionRef = useRef<() => void>(() => {});
  const startRecognitionRef = useRef<() => void>(() => {});

  // Hands-free control. `continuousRef` is the single source of truth for whether
  // SAVI should re-arm the mic by itself; `silentTurnsRef` caps how long it keeps
  // listening into silence so it never holds the mic indefinitely.
  const continuousRef = useRef(false);
  const silentTurnsRef = useRef(0);

  const synth = useSpeechSynthesis();
  const { speak: speakText, stop: stopSpeech, speaking } = synth;

  // Keep the AI conversation context (used by the backend) without rendering it.
  const pushHistory = useCallback((role: 'user' | 'ai', content: string) => {
    historyRef.current = [...historyRef.current, { role, content }].slice(-12);
  }, []);

  const speakReply = useCallback(
    (reply: string) => {
      speakText(toSpeechText(reply), speechLangFor(language, reply));
    },
    [speakText, language],
  );

  // Operate the real UI for a spoken click command ("click on Add Transaction").
  // Resolves the control (stable `data-savi-action` first, then accessible name),
  // navigates to the page that owns it when it isn't on screen, and then clicks
  // it exactly like a user would — never creating or mutating any data.
  const runUiAction = useCallback(
    async (action: UiActionMatch) => {
      processingRef.current = true;
      setIsProcessing(true);
      try {
        let element = findUiActionElement(action);
        if (!element && action.fallbackRoute && window.location.pathname !== action.fallbackRoute) {
          navigate(action.fallbackRoute);
          element = await waitForUiActionElement(action);
        }
        if (element) {
          element.click();
          const reply = navigationReply(action.label, language);
          pushHistory('ai', reply);
          speakReply(reply);
          return;
        }
        const reply = uiActionUnavailableReply(action.label, language);
        pushHistory('ai', reply);
        speakReply(reply);
      } finally {
        processingRef.current = false;
        setIsProcessing(false);
      }
    },
    [language, navigate, pushHistory, speakReply],
  );

  const handleSubmit = useCallback(
    async (rawText: string) => {
      const text = rawText.trim();
      if (!text || processingRef.current) return;

      // Take the mic down before we work or talk, so SAVI can never capture its
      // own spoken reply (the mic is only re-armed once the turn is fully over).
      stopSpeech();
      abortRecognitionRef.current();
      setRecognitionError(null);

      // 0) Spoken UI actions come FIRST: "click on Add Transaction" must press the
      //    button, never be misread as a request to create a transaction.
      const uiAction = matchUiAction(text);
      if (uiAction) {
        pushHistory('user', text);
        await runUiAction(uiAction);
        return;
      }

      // 1) Page scrolling happens here, deterministically: "scroll down" or
      //    "scroll to the last" moves the page in place — it is neither a UI
      //    click nor a route change, and must never reach the AI pipeline.
      const scroll = matchScrollCommand(text);
      if (scroll) {
        pushHistory('user', text);
        executeScroll(scroll);
        const reply = scrollReply(scroll, language);
        pushHistory('ai', reply);
        speakReply(reply);
        return;
      }

      // 2) Pure navigation → move between existing routes while staying active.
      const nav = matchVoiceNavigation(text);
      if (nav) {
        pushHistory('user', text);
        const reply = navigationReply(nav.label, language);
        pushHistory('ai', reply);
        speakReply(reply);
        navigate(nav.path);
        return;
      }

      // 3) Everything else flows through the existing AI pipeline unchanged.
      processingRef.current = true;
      setIsProcessing(true);

      const history = historyRef.current.slice(-6);
      pushHistory('user', text);

      let idempotencyKey: string;
      if (pendingRef.current && pendingRef.current.text === text) {
        idempotencyKey = pendingRef.current.idempotencyKey;
      } else {
        idempotencyKey = crypto.randomUUID();
      }
      pendingRef.current = { text, idempotencyKey };

      try {
        const { data } = await aiAPI.chat(text, history, idempotencyKey);
        pendingRef.current = null;

        const reply = data.response?.trim() || "I'm not sure how to help with that yet.";
        pushHistory('ai', reply);

        const action = data.actionExecuted;
        if (action && MUTATION_TYPES.includes(action.type)) {
          notifyFinanceDataChanged();
        }
        speakReply(reply);
      } catch {
        const reply = "Sorry, I couldn't process that right now. Please try again.";
        speakReply(reply);
      } finally {
        processingRef.current = false;
        setIsProcessing(false);
      }
    },
    [language, navigate, pushHistory, runUiAction, speakReply, stopSpeech],
  );

  const recognition = useVoiceRecognition({
    lang: RECOGNITION_LANG[language],
    onFinalTranscript: (transcript, confidence) => {
      silentTurnsRef.current = 0;
      // Show exactly what was recognised — this is how a mis-hearing (e.g.
      // "Singer" for "Zinger") becomes immediately visible to the user.
      setLastHeard(formatHeardCaption(transcript));
      // Too unsure to act? Ask for a repeat instead of running the wrong thing.
      if (confidence > 0 && confidence < LOW_CONFIDENCE_THRESHOLD) {
        pushHistory('user', transcript);
        const reply = repeatReply(language);
        pushHistory('ai', reply);
        speakReply(reply);
        return;
      }
      void handleSubmit(transcript);
    },
    onError: (code) => {
      setRecognitionError(code);

      if (code === 'no-speech') {
        // A silent turn. The re-arm effect will resume listening a few more
        // times; past the cap we hand control back so SAVI never keeps the mic
        // open while nobody is talking.
        silentTurnsRef.current += 1;
        if (silentTurnsRef.current > MAX_SILENT_TURNS) {
          continuousRef.current = false;
          setRecognitionError(null);
        }
        return;
      }

      // Permission denial, no mic, or a service failure → stop auto-retrying; the
      // user can still tap the mic to try again.
      if (code === 'not-allowed' || code === 'audio-capture' || code === 'network') {
        continuousRef.current = false;
      }
    },
  });

  useEffect(() => {
    abortRecognitionRef.current = recognition.abort;
    startRecognitionRef.current = recognition.start;
  }, [recognition.abort, recognition.start]);

  // Hands-free re-arm. When SAVI is open, unmuted and idle (not listening, not
  // thinking, not speaking) it re-opens the mic by itself — but only once the
  // current turn is fully over. The short delay lets any residual speech audio
  // die out first, which is what guarantees it never transcribes its own reply.
  // `continuousRef` gates this so a deliberate stop sticks.
  useEffect(() => {
    if (!open || muted || !continuousRef.current || !recognition.supported) return;
    if (recognition.listening || speaking || isProcessing) return;
    const timer = window.setTimeout(() => startRecognitionRef.current(), 250);
    return () => window.clearTimeout(timer);
  }, [open, muted, recognition.listening, recognition.supported, speaking, isProcessing]);

  // Clear the held caption the moment a fresh turn starts listening, so the
  // previous command never lingers over the next one.
  useEffect(() => {
    if (recognition.listening) setLastHeard('');
  }, [recognition.listening]);

  // ── Controls ───────────────────────────────────────────────────────────────
  const handleOpen = useCallback(() => {
    setOpen(true);
    setRecognitionError(null);
    // Unsupported browsers (e.g. Firefox) can't listen at all.
    if (!recognition.supported || muted) return;
    // Begin the first listening session immediately; the browser prompts for
    // microphone permission here, and `onstart` marks SAVI as listening.
    silentTurnsRef.current = 0;
    continuousRef.current = true;
    recognition.start();
  }, [recognition, muted]);

  const handleClose = useCallback(() => {
    continuousRef.current = false;
    stopSpeech();
    abortRecognitionRef.current();
    setOpen(false);
  }, [stopSpeech]);

  const handleMicClick = useCallback(() => {
    if (muted || !recognition.supported) return;
    // Obvious stop: if SAVI is talking, silence it and pause hands-free listening.
    if (speaking) {
      continuousRef.current = false;
      stopSpeech();
      return;
    }
    // Obvious stop: if the mic is live, end this session (user re-activates it).
    if (recognition.listening) {
      continuousRef.current = false;
      silentTurnsRef.current = 0;
      recognition.stop();
      return;
    }
    // Start (or resume) hands-free listening.
    silentTurnsRef.current = 0;
    continuousRef.current = true;
    recognition.start();
  }, [muted, recognition, speaking, stopSpeech]);

  const handleToggleMute = useCallback(() => {
    const nextMuted = !muted;
    setMuted(nextMuted);
    if (nextMuted) {
      // Muting stops the mic and any speech immediately.
      continuousRef.current = false;
      abortRecognitionRef.current();
      stopSpeech();
      return;
    }
    // Unmuting restarts hands-free listening while SAVI is open.
    continuousRef.current = true;
    silentTurnsRef.current = 0;
    if (open && recognition.supported) startRecognitionRef.current();
  }, [muted, open, recognition.supported, stopSpeech]);

  // Escape deactivates SAVI. No outside-click close: the overlay is transparent
  // to pointer events, so a stray page click must never end the session.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') handleClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, handleClose]);

  const phase: SaviPhase = !open
    ? 'inactive'
    : muted
      ? 'muted'
      : recognition.listening
        ? 'listening'
        : isProcessing
          ? 'processing'
          : speaking
            ? 'speaking'
            : 'idle';

  const orbClass = [
    'relative flex items-center justify-center w-40 h-40 rounded-full overflow-hidden bg-white ring-4 transition-all duration-300',
    phase === 'listening'
      ? 'ring-rose-300/70 shadow-[0_0_48px_-6px_rgba(244,63,94,0.55)]'
      : phase === 'processing'
        ? 'ring-violet-200 shadow-[0_0_44px_-8px_rgba(109,40,217,0.5)]'
        : phase === 'speaking'
          ? 'ring-violet-300/70 shadow-[0_0_48px_-6px_rgba(139,92,246,0.55)]'
          : phase === 'muted'
            ? 'ring-gray-200 shadow-[0_0_30px_-10px_rgba(0,0,0,0.25)]'
            : 'ring-violet-100 savi-breathe shadow-[0_0_38px_-8px_rgba(109,40,217,0.45)]',
  ].join(' ');

  const errorMessage = recognitionError ? RECOGNITION_ERROR_MESSAGE[recognitionError] : '';

  const statusLabel =
    phase === 'idle' && !recognition.supported ? 'Voice unavailable' : PHASE_LABEL[phase];

  // Live speech-recognition caption. It prefers the interim words while the user
  // is still speaking, then holds the final sentence through processing/speaking.
  const liveHeard = recognition.interimTranscript.trim()
    ? formatHeardCaption(recognition.interimTranscript)
    : '';
  const captionText =
    liveHeard ||
    lastHeard ||
    (phase === 'listening'
      ? ACTIVATION_CAPTION
      : phase === 'idle' && recognition.supported && !muted
        ? 'Tap the mic to start listening.'
        : '');

  return (
    <>
      {/* Inactive launcher — the new SAVI animation, fixed bottom-centre. */}
      <button
        type="button"
        onClick={handleOpen}
        aria-label="Activate SAVI voice assistant"
        title="SAVI — SpendWise AI for Value & Intelligence"
        className={`fixed bottom-6 left-1/2 -translate-x-1/2 z-[70] flex items-center justify-center w-16 h-16 rounded-2xl bg-white ring-1 ring-violet-200 savi-glow-pulse hover:scale-105 active:scale-95 transition-all duration-300 ${
          open ? 'scale-0 opacity-0 pointer-events-none' : 'scale-100 opacity-100'
        }`}
      >
        <video
          src={SAVI_ANIMATION}
          autoPlay
          loop
          muted
          playsInline
          preload="auto"
          aria-hidden="true"
          className="w-full h-full object-contain rounded-2xl"
        />
      </button>

      {/* Active SAVI — centred animation + minimal controls. The wrapper ignores
          pointer events so the page (and the bottom-right text chatbot) stay
          interactive; only the control pill captures clicks. */}
      {open && (
        <div className="fixed inset-0 z-[70] flex flex-col items-center justify-center gap-5 px-4 pointer-events-none">
          <div className="relative flex items-center justify-center w-44 h-44">
            {/* Soft purple glow behind the animation. */}
            <span
              aria-hidden="true"
              className="absolute w-40 h-40 rounded-full bg-violet-500/20 blur-3xl"
            />
            {phase === 'listening' && (
              <>
                <span className="absolute inset-0 rounded-full border-2 border-rose-400/50 savi-ring" />
                <span className="absolute inset-0 rounded-full border-2 border-rose-400/35 savi-ring savi-ring-delay-1" />
                <span className="absolute inset-0 rounded-full border-2 border-rose-400/20 savi-ring savi-ring-delay-2" />
              </>
            )}
            {phase === 'processing' && (
              <span className="absolute inset-1 rounded-full border-[3px] border-violet-100 border-t-violet-600 savi-spin" />
            )}
            <div className={orbClass}>
              <video
                src={SAVI_ANIMATION}
                autoPlay
                loop
                muted
                playsInline
                preload="auto"
                aria-hidden="true"
                className="w-full h-full object-contain"
              />
            </div>
          </div>

          <div className="flex flex-col items-center text-center">
            <p
              aria-live="polite"
              className={`text-sm font-semibold tracking-wide ${
                phase === 'listening'
                  ? 'text-rose-600'
                  : phase === 'muted'
                    ? 'text-gray-500'
                    : 'text-violet-600'
              }`}
            >
              {statusLabel}
            </p>
            {/* Live speech-recognition caption — the only text SAVI shows. It is
                not chat: no bubbles, history, input or send button. The opacity
                transition gives a smooth swap between interim and final text. */}
            <div className="mt-2 flex min-h-[1.5rem] max-w-sm items-center justify-center px-1">
              <p
                aria-live="polite"
                className={`text-sm font-medium tracking-tight text-violet-600 transition-opacity duration-300 ${
                  captionText ? 'opacity-100' : 'opacity-0'
                }`}
              >
                {captionText || '\u00A0'}
              </p>
            </div>

            {phase === 'speaking' && (
              <div className="mt-3 flex items-end gap-1 h-6" aria-hidden="true">
                {Array.from({ length: 7 }).map((_, index) => (
                  <span
                    key={index}
                    className="savi-wave-bar w-1 h-6 rounded-full bg-gradient-to-t from-violet-600 to-violet-300"
                  />
                ))}
              </div>
            )}

            {errorMessage && (
              <p className="mt-3 max-w-sm text-xs text-amber-800 bg-amber-50 ring-1 ring-amber-200 rounded-xl px-3 py-2">
                {errorMessage}
              </p>
            )}

            {!recognition.supported && (
              <p className="mt-3 max-w-sm text-xs text-amber-800 bg-amber-50 ring-1 ring-amber-200 rounded-xl px-3 py-2">
                Voice input isn&apos;t supported in this browser. Try Chrome, Edge or Safari to talk
                to SAVI.
              </p>
            )}
          </div>

          {/* Controls */}
          <div className="pointer-events-auto flex items-center gap-2 rounded-full bg-white/90 px-2.5 py-2 ring-1 ring-black/5 shadow-[0_18px_50px_-16px_rgba(76,29,149,0.45)] backdrop-blur-xl">
            <label className="flex items-center gap-1.5 pl-1.5" title="SAVI language">
              <Languages className="w-4 h-4 text-violet-500" />
              <select
                value={language}
                onChange={(event) => setLanguage(event.target.value as SaviLanguage)}
                aria-label="SAVI language"
                className="h-9 rounded-full bg-violet-50 px-2 text-xs font-semibold text-violet-800 ring-1 ring-violet-200 focus:outline-none focus:ring-2 focus:ring-violet-400"
              >
                {LANGUAGE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>

            <button
              type="button"
              onClick={handleToggleMute}
              aria-pressed={muted}
              aria-label={muted ? 'Unmute SAVI' : 'Mute SAVI'}
              title={muted ? 'Unmute SAVI' : 'Mute SAVI'}
              className={`flex items-center justify-center w-10 h-10 rounded-full transition-colors ${
                muted
                  ? 'bg-gray-100 text-gray-500 ring-1 ring-gray-200 hover:bg-gray-200'
                  : 'bg-violet-50 text-violet-700 ring-1 ring-violet-200 hover:bg-violet-100'
              }`}
            >
              {muted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
            </button>

            <button
              type="button"
              onClick={handleMicClick}
              disabled={muted || !recognition.supported || isProcessing}
              aria-pressed={recognition.listening}
              aria-label={
                speaking
                  ? 'Stop SAVI speaking'
                  : recognition.listening
                    ? 'Stop listening'
                    : 'Start listening'
              }
              title={
                speaking
                  ? 'Stop SAVI speaking'
                  : recognition.listening
                    ? 'Stop listening'
                    : 'Start listening'
              }
              className={`relative flex items-center justify-center w-14 h-14 rounded-full text-white transition-all duration-300 disabled:opacity-40 disabled:cursor-not-allowed ${
                recognition.listening || speaking
                  ? 'bg-gradient-to-br from-rose-500 to-rose-700 scale-105 shadow-[0_10px_30px_-8px_rgba(244,63,94,0.7)]'
                  : 'bg-gradient-to-br from-violet-600 to-violet-800 shadow-[0_10px_30px_-8px_rgba(109,40,217,0.7)] hover:scale-105 active:scale-95'
              }`}
            >
              {isProcessing ? (
                <Loader2 className="w-6 h-6 savi-spin" />
              ) : recognition.listening || speaking ? (
                <Square className="w-5 h-5" />
              ) : (
                <Mic className="w-6 h-6" />
              )}
            </button>

            <button
              type="button"
              onClick={handleClose}
              aria-label="Deactivate SAVI"
              title="Deactivate SAVI"
              className="flex items-center justify-center w-10 h-10 rounded-full bg-black/5 text-black/60 hover:bg-black/10 hover:text-black transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>
      )}
    </>
  );
}
