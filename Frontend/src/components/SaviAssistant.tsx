import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  Languages,
  Loader2,
  Mic,
  MicOff,
  Send,
  Square,
  X,
} from 'lucide-react';
import { aiAPI } from '../lib/api';
import { notifyFinanceDataChanged } from '../lib/financeEvents';
import { matchVoiceNavigation } from '../lib/voiceNavigation';
import { useVoiceRecognition } from '../hooks/useVoiceRecognition';
import type { RecognitionErrorCode } from '../hooks/useVoiceRecognition';
import { useSpeechSynthesis, toSpeechText } from '../hooks/useSpeechSynthesis';

/**
 * SAVI — SpendWise AI for Value & Intelligence.
 *
 * A persistent, global voice layer that sits *on top of* the existing AI brain.
 * It never invents answers: every question (and every mutation) is sent to the
 * same authenticated `POST /api/ai/chat` endpoint the text chatbot uses, and the
 * spoken reply is exactly the backend's response — so a mutation is only ever
 * announced as done when the backend actually confirms it.
 *
 * Design constraints honoured here:
 *  - Mounted globally (see App.tsx) so the voice session survives route changes.
 *  - Launcher is fixed bottom-centre; opening enlarges the logo in the centre.
 *    No separate page and no full-screen takeover — the existing chatbot at the
 *    bottom-right keeps working alongside it.
 *  - One recognition instance (from `useVoiceRecognition`) makes duplicate
 *    listeners/submissions impossible.
 *  - Hands-free: opening SAVI starts a listening session, and once a reply has
 *    finished speaking the mic re-arms automatically (with a silence cap), so it
 *    feels like an assistant you talk to rather than a mic you keep pressing.
 *  - It never listens while it is speaking: the mic is aborted before every
 *    reply and only re-armed by the re-arm effect once the turn is fully over, so
 *    SAVI can't transcribe its own voice.
 */

type SaviLanguage = 'auto' | 'en' | 'hi' | 'hinglish';
type SaviPhase = 'inactive' | 'idle' | 'listening' | 'processing' | 'speaking' | 'muted';

interface SaviMessage {
  id: string;
  role: 'user' | 'ai';
  content: string;
  isError?: boolean;
}

const SAVI_INTRO =
  "Hi, I'm SAVI — your SpendWise voice assistant. Ask me to add or edit a transaction, check your spending, or open any page.";

const LANGUAGE_OPTIONS: Array<{ value: SaviLanguage; label: string }> = [
  { value: 'auto', label: 'Auto' },
  { value: 'en', label: 'English' },
  { value: 'hi', label: 'हिन्दी' },
  { value: 'hinglish', label: 'Hinglish' },
];

/** Recogniser locale per selected language (`auto` defaults to Indian English). */
const RECOGNITION_LANG: Record<SaviLanguage, string> = {
  auto: 'en-IN',
  en: 'en-IN',
  hi: 'hi-IN',
  hinglish: 'en-IN',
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

const PHASE_LABEL: Record<SaviPhase, string> = {
  inactive: '',
  idle: 'Tap the microphone to speak',
  listening: 'Listening…',
  processing: 'Thinking…',
  speaking: 'Speaking…',
  muted: 'Microphone muted',
};

const RECOGNITION_ERROR_MESSAGE: Record<RecognitionErrorCode, string> = {
  'not-allowed':
    'Microphone access was blocked. Allow it in your browser settings, or type your message below.',
  'no-speech': "I didn't catch that — please try again.",
  'audio-capture': 'No microphone was found. You can type your message below instead.',
  network: 'The speech service is unreachable right now. Please type your message below.',
  aborted: '',
  unknown: 'Voice input failed. Please try again or type your message below.',
};

/** Pick a natural spoken reply for a navigation command. */
function navigationReply(label: string, language: SaviLanguage): string {
  if (language === 'hi') return `ठीक है, ${label} खोल रही हूँ।`;
  if (language === 'hinglish') return `Theek hai, ${label} khol rahi hoon.`;
  return `Opening ${label}.`;
}

/** BCP-47 tag for speech synthesis (auto-detects Devanagari responses). */
function speechLangFor(language: SaviLanguage, text: string): string {
  if (language === 'hi') return 'hi-IN';
  if (language === 'auto' && /[\u0900-\u097F]/.test(text)) return 'hi-IN';
  return 'en-IN';
}

export function SaviAssistant() {
  const navigate = useNavigate();

  const [open, setOpen] = useState(false);
  const [muted, setMuted] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [language, setLanguage] = useState<SaviLanguage>('auto');
  const [input, setInput] = useState('');
  const [messages, setMessages] = useState<SaviMessage[]>([
    { id: 'savi-intro', role: 'ai', content: SAVI_INTRO },
  ]);
  const [recognitionError, setRecognitionError] = useState<RecognitionErrorCode | null>(null);

  const historyRef = useRef<Array<{ role: 'user' | 'ai'; content: string }>>([]);
  const pendingRef = useRef<{ text: string; idempotencyKey: string } | null>(null);
  const processingRef = useRef(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const transcriptEndRef = useRef<HTMLDivElement>(null);
  const abortRecognitionRef = useRef<() => void>(() => {});
  const startRecognitionRef = useRef<() => void>(() => {});

  // Hands-free control. `continuousRef` is the single source of truth for whether
  // SAVI should re-arm the mic by itself; `silentTurnsRef` caps how long it keeps
  // listening into silence so it never holds the mic indefinitely.
  const continuousRef = useRef(false);
  const silentTurnsRef = useRef(0);

  const synth = useSpeechSynthesis();
  const { speak: speakText, stop: stopSpeech, speaking } = synth;

  const pushMessage = useCallback((role: 'user' | 'ai', content: string, isError = false) => {
    setMessages((prev) => [...prev, { id: crypto.randomUUID(), role, content, isError }]);
    if (!isError) {
      historyRef.current = [...historyRef.current, { role, content }].slice(-12);
    }
  }, []);

  const speakReply = useCallback(
    (reply: string) => {
      speakText(toSpeechText(reply), speechLangFor(language, reply));
    },
    [speakText, language],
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
      setInput('');

      // 1) Pure navigation → move between existing routes while staying active.
      const nav = matchVoiceNavigation(text);
      if (nav) {
        pushMessage('user', text);
        const reply = navigationReply(nav.label, language);
        pushMessage('ai', reply);
        speakReply(reply);
        navigate(nav.path);
        return;
      }

      // 2) Everything else flows through the existing AI pipeline unchanged.
      processingRef.current = true;
      setIsProcessing(true);

      const history = historyRef.current.slice(-6);
      pushMessage('user', text);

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
        pushMessage('ai', reply);

        const action = data.actionExecuted;
        if (action && MUTATION_TYPES.includes(action.type)) {
          notifyFinanceDataChanged();
        }
        speakReply(reply);
      } catch {
        const reply = "Sorry, I couldn't process that right now. Please try again.";
        pushMessage('ai', reply, true);
        speakReply(reply);
      } finally {
        processingRef.current = false;
        setIsProcessing(false);
      }
    },
    [language, navigate, pushMessage, speakReply, stopSpeech],
  );

  const recognition = useVoiceRecognition({
    lang: RECOGNITION_LANG[language],
    onFinalTranscript: (transcript) => {
      silentTurnsRef.current = 0;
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
      // user can still tap the mic or use the text fallback.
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

  // ── Controls ───────────────────────────────────────────────────────────────
  const handleOpen = useCallback(() => {
    setOpen(true);
    setRecognitionError(null);
    // Unsupported browsers (e.g. Firefox) keep the text fallback only.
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

  const handleInputSubmit = useCallback(
    (event: FormEvent) => {
      event.preventDefault();
      const text = input.trim();
      if (!text) return;
      void handleSubmit(text);
    },
    [input, handleSubmit],
  );

  // ── Outside-click + Escape close (no blocking backdrop → chatbot still works)
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (panelRef.current && target && !panelRef.current.contains(target)) {
        handleClose();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') handleClose();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, handleClose]);

  // Keep the newest message in view.
  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [messages, isProcessing]);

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
    'relative flex items-center justify-center w-24 h-24 rounded-full overflow-hidden bg-white ring-4 transition-all duration-300',
    phase === 'listening'
      ? 'ring-rose-300/70 shadow-[0_0_40px_-4px_rgba(244,63,94,0.55)]'
      : phase === 'processing'
        ? 'ring-violet-200 shadow-[0_0_36px_-6px_rgba(109,40,217,0.5)]'
        : phase === 'speaking'
          ? 'ring-violet-300/70 shadow-[0_0_40px_-4px_rgba(139,92,246,0.55)]'
          : phase === 'muted'
            ? 'ring-gray-200'
            : 'ring-violet-100 savi-breathe shadow-[0_0_30px_-8px_rgba(109,40,217,0.45)]',
  ].join(' ');

  const errorMessage = recognitionError ? RECOGNITION_ERROR_MESSAGE[recognitionError] : '';

  const statusLabel =
    phase === 'idle' && !recognition.supported
      ? 'Voice unavailable — type below'
      : PHASE_LABEL[phase];

  const phaseHint =
    phase === 'listening'
      ? "I'm ready — speak your next command."
      : phase === 'speaking'
        ? 'Tap the red button to stop me.'
        : phase === 'idle' && recognition.supported && !muted
          ? 'Tap the mic to start talking.'
          : '';

  return (
    <>
      {/* Inactive launcher — fixed at the bottom centre of the app. */}
      <button
        type="button"
        onClick={handleOpen}
        aria-label="Open SAVI voice assistant"
        title="SAVI — SpendWise AI for Value & Intelligence"
        className={`fixed bottom-6 left-1/2 -translate-x-1/2 z-[70] flex items-center justify-center w-16 h-16 rounded-full bg-white ring-1 ring-violet-200 savi-glow-pulse hover:scale-105 active:scale-95 transition-transform duration-300 ${
          open ? 'scale-0 opacity-0 pointer-events-none' : 'scale-100 opacity-100'
        }`}
      >
        <img
          src="/savi-voice-logo.gif"
          alt="SAVI"
          className="w-full h-full object-cover rounded-full"
        />
      </button>

      {/* Active panel — centred logo + controls. Never a full-screen takeover:
          the wrapper ignores pointer events so the page (and the bottom-right
          chatbot) stay interactive. */}
      {open && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center px-4 py-6 pointer-events-none">
          <div
            ref={panelRef}
            role="dialog"
            aria-label="SAVI voice assistant"
            className="pointer-events-auto savi-panel-in relative w-full max-w-[420px] max-h-[calc(100dvh-48px)] flex flex-col rounded-3xl bg-white/95 backdrop-blur-xl border border-black/10 ring-1 ring-black/5 shadow-[0_30px_80px_-20px_rgba(76,29,149,0.5)] overflow-hidden"
          >
            {/* Header */}
            <div className="relative overflow-hidden bg-gradient-to-r from-violet-600 to-violet-800 px-4 py-3 flex items-center justify-between shrink-0">
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 bg-[radial-gradient(130%_130%_at_0%_0%,rgba(255,255,255,0.22),transparent_58%)]"
              />
              <div className="relative flex items-center gap-3">
                <div className="w-9 h-9 rounded-2xl overflow-hidden ring-1 ring-white/30 shadow-inner bg-white/10 shrink-0">
                  <img
                    src="/savi-voice-logo.gif"
                    alt=""
                    className="w-full h-full object-cover"
                  />
                </div>
                <div className="leading-tight">
                  <h2 className="text-white font-bold tracking-tight">SAVI</h2>
                  <p className="text-[10px] text-white/75 font-medium uppercase tracking-widest">
                    Voice Assistant
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleClose}
                aria-label="Close SAVI"
                className="relative w-8 h-8 flex items-center justify-center rounded-full text-white/80 hover:text-white hover:bg-white/15 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Body */}
            <div className="flex-1 overflow-y-auto px-4 py-4 bg-gradient-to-b from-violet-50/60 to-white">
              <div className="flex flex-col items-center">
                <div className="relative flex items-center justify-center w-32 h-32">
                  {phase === 'listening' && (
                    <>
                      <span className="absolute inset-0 rounded-full border-2 border-rose-400/50 savi-ring" />
                      <span className="absolute inset-0 rounded-full border-2 border-rose-400/35 savi-ring savi-ring-delay-1" />
                      <span className="absolute inset-0 rounded-full border-2 border-rose-400/20 savi-ring savi-ring-delay-2" />
                    </>
                  )}
                  {phase === 'processing' && (
                    <span className="absolute inset-2 rounded-full border-[3px] border-violet-100 border-t-violet-600 savi-spin" />
                  )}
                  <div className={orbClass}>
                    <img
                      src="/savi-voice-logo.gif"
                      alt="SAVI"
                      className="w-full h-full object-cover"
                    />
                  </div>
                </div>

                <p
                  aria-live="polite"
                  className={`mt-2 text-xs font-semibold tracking-wide ${
                    phase === 'listening'
                      ? 'text-rose-600'
                      : phase === 'muted'
                        ? 'text-gray-500'
                        : 'text-violet-600'
                  }`}
                >
                  {statusLabel}
                </p>

                {phaseHint && (
                  <p className="mt-1 text-[11px] text-gray-400">{phaseHint}</p>
                )}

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
              </div>

              {/* Conversation */}
              <div className="mt-4 space-y-2">
                {messages.map((message) => (
                  <div
                    key={message.id}
                    className={`flex ${message.role === 'user' ? 'justify-end' : 'justify-start'}`}
                  >
                    <div
                      className={`max-w-[85%] rounded-2xl px-3 py-2 text-sm leading-relaxed ${
                        message.role === 'user'
                          ? 'bg-gradient-to-br from-gray-900 to-black text-white shadow-sm'
                          : message.isError
                            ? 'bg-rose-50 text-rose-700 ring-1 ring-rose-200'
                            : 'bg-white text-gray-800 ring-1 ring-black/5 shadow-sm'
                      }`}
                    >
                      {message.isError && (
                        <AlertCircle className="inline w-3.5 h-3.5 mr-1 -mt-0.5" />
                      )}
                      {message.content}
                    </div>
                  </div>
                ))}

                {isProcessing && (
                  <div className="flex justify-start">
                    <div className="rounded-2xl bg-white ring-1 ring-black/5 shadow-sm px-3 py-2 flex items-center gap-1">
                      <span className="w-1.5 h-1.5 rounded-full bg-violet-400 animate-bounce" />
                      <span className="w-1.5 h-1.5 rounded-full bg-violet-400 animate-bounce [animation-delay:120ms]" />
                      <span className="w-1.5 h-1.5 rounded-full bg-violet-400 animate-bounce [animation-delay:240ms]" />
                    </div>
                  </div>
                )}
                <div ref={transcriptEndRef} />
              </div>

              {recognition.listening && recognition.interimTranscript && (
                <p className="mt-2 text-xs italic text-violet-500">
                  “{recognition.interimTranscript}”
                </p>
              )}

              {errorMessage && (
                <p className="mt-3 text-[11px] text-amber-800 bg-amber-50 ring-1 ring-amber-200 rounded-xl px-3 py-2">
                  {errorMessage}
                </p>
              )}

              {!recognition.supported && (
                <p className="mt-3 text-[11px] text-amber-800 bg-amber-50 ring-1 ring-amber-200 rounded-xl px-3 py-2">
                  Voice input isn&apos;t supported in this browser (try Chrome, Edge or Safari).
                  You can still type to SAVI below.
                </p>
              )}
            </div>

            {/* Controls */}
            <div className="shrink-0 border-t border-black/5 bg-white px-4 py-3 space-y-3">
              <div className="flex items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={handleToggleMute}
                  aria-pressed={muted}
                  aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
                  title={muted ? 'Unmute microphone' : 'Mute microphone'}
                  className={`flex items-center gap-1.5 rounded-full px-3 h-10 text-xs font-semibold transition-colors ${
                    muted
                      ? 'bg-gray-100 text-gray-500 ring-1 ring-gray-200 hover:bg-gray-200'
                      : 'bg-violet-50 text-violet-700 ring-1 ring-violet-200 hover:bg-violet-100'
                  }`}
                >
                  {muted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
                  {muted ? 'Muted' : 'Mic on'}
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

                <label
                  className="flex items-center gap-1.5"
                  title="SAVI language"
                >
                  <Languages className="w-4 h-4 text-violet-500" />
                  <select
                    value={language}
                    onChange={(event) => setLanguage(event.target.value as SaviLanguage)}
                    aria-label="SAVI language"
                    className="h-10 rounded-full bg-violet-50 px-2 text-xs font-semibold text-violet-800 ring-1 ring-violet-200 focus:outline-none focus:ring-2 focus:ring-violet-400"
                  >
                    {LANGUAGE_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              {/* Text fallback (always available; essential on Firefox/unsupported). */}
              <form onSubmit={handleInputSubmit} className="flex items-center gap-2">
                <input
                  value={input}
                  onChange={(event) => setInput(event.target.value)}
                  placeholder={
                    recognition.supported ? 'Or type a message…' : 'Type your message…'
                  }
                  aria-label="Message SAVI"
                  className="flex-1 min-w-0 rounded-full border border-black/10 bg-[#F8F9FA] px-4 py-2.5 text-sm text-gray-800 placeholder:text-gray-400 focus:outline-none focus:border-violet-300 focus:ring-4 focus:ring-violet-500/10"
                />
                <button
                  type="submit"
                  disabled={!input.trim() || isProcessing}
                  aria-label="Send to SAVI"
                  className="flex items-center justify-center w-10 h-10 shrink-0 rounded-full bg-gradient-to-br from-violet-600 to-violet-800 text-white shadow-[0_4px_12px_-4px_rgba(109,40,217,0.75)] disabled:opacity-40 disabled:shadow-none hover:from-violet-500 hover:to-violet-700 active:scale-95 transition-all"
                >
                  <Send className="w-4 h-4" />
                </button>
              </form>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
