import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Loader2, Mic, X } from 'lucide-react';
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
import {
  clampPosition,
  loadSaviPosition,
  saveSaviPosition,
  type SaviPosition,
} from '../lib/saviPosition';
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
 *  - SAVI is English only (`en-IN` for both recognition and speech).
 *  - The active state is a compact floating card: the robot animation as the
 *    visual identity, one prominent mic button and one secondary close button.
 *
 * Design constraints honoured here:
 *  - Mounted globally (see App.tsx) so the voice session survives route changes.
 *  - The launcher and the active card are draggable with pointer events (mouse
 *    and touch), clamped to the viewport, and remember their last position in
 *    `localStorage` — so SAVI can always be moved out of the way and comes back
 *    where the user left it. Buttons never start a drag, so the mic and close
 *    stay reliably clickable.
 *  - The card is small and has no backdrop, blur layer or modal overlay: the
 *    page — and the bottom-right text chatbot — stay fully usable at all times.
 *    (The text chatbot is a separate component and is never touched here.)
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
 *  - Spoken replies use the browser's default available voice for English
 *    (browser-native `speechSynthesis`; see `useSpeechSynthesis`).
 */

type SaviPhase = 'inactive' | 'idle' | 'listening' | 'processing' | 'speaking';

/** SAVI speaks and understands English only — one locale for both directions. */
const ENGLISH_LOCALE = 'en-IN';

/** Pointer travel (px) before a press turns into a drag instead of a click. */
const DRAG_THRESHOLD = 5;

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
  idle: 'Ready',
  listening: 'Listening…',
  processing: 'Processing…',
  speaking: 'Speaking…',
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
function navigationReply(label: string): string {
  return `Opening ${label}.`;
}

/** Spoken confirmation for a scroll command. */
function scrollReply(command: ScrollCommand): string {
  if (command.direction === 'bottom') return 'Scrolling to the end of the page.';
  if (command.direction === 'top') return 'Scrolling to the top of the page.';
  if (command.direction === 'up') return command.small ? 'Scrolling up a little.' : 'Scrolling up.';
  return command.small ? 'Scrolling down a little.' : 'Scrolling down.';
}

/** Spoken when the requested control isn't on the current page. */
function uiActionUnavailableReply(label: string): string {
  return `${label} isn't available on this page.`;
}

/** Ask for a repeat when the recogniser wasn't confident enough to act. */
function repeatReply(): string {
  return "I'm not sure I heard that correctly. Please say it again.";
}

export function SaviAssistant() {
  const navigate = useNavigate();

  const [open, setOpen] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [recognitionError, setRecognitionError] = useState<RecognitionErrorCode | null>(null);
  // Last final transcript, held briefly so the user can see exactly what SAVI
  // heard (and spot a mis-hearing) before the caption clears for the next turn.
  const [lastHeard, setLastHeard] = useState('');

  // ── Dragging (pointer events → mouse, touch and pen) ──
  // One shared position for the launcher and the active card: activating SAVI
  // opens the card where the launcher stood, and closing puts the launcher back.
  const [position, setPosition] = useState<SaviPosition | null>(() => loadSaviPosition());
  const positionRef = useRef<SaviPosition | null>(position);
  const [isDragging, setIsDragging] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startTop: number;
    startLeft: number;
    moved: boolean;
    lastPos: SaviPosition;
  } | null>(null);
  // Set when a drag consumed the gesture, so the click browsers fire after
  // pointerup can't also open the assistant.
  const suppressClickRef = useRef(false);

  const cardRef = useRef<HTMLDivElement>(null);
  const launcherRef = useRef<HTMLButtonElement>(null);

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
      speakText(toSpeechText(reply), ENGLISH_LOCALE);
    },
    [speakText],
  );

  // ── Position helpers ──────────────────────────────────────────────────────
  const applyPosition = useCallback((next: SaviPosition, persist: boolean) => {
    positionRef.current = next;
    setPosition(next);
    if (persist) saveSaviPosition(next);
  }, []);

  // ── Pointer-event drag handlers (shared by launcher and card) ──
  const handleDragStart = useCallback((event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return; // primary button only (touch/pen report 0)
    const element = event.currentTarget;
    // The mic and close buttons must never start a drag — they stay clickable.
    const interactive = (event.target as HTMLElement).closest('button');
    if (interactive && interactive !== element) return;

    event.preventDefault(); // no text selection, no competing touch scroll
    try {
      element.setPointerCapture(event.pointerId);
    } catch {
      /* capture is best-effort (e.g. synthetic events in tests) */
    }
    const rect = element.getBoundingClientRect();
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTop: rect.top,
      startLeft: rect.left,
      moved: false,
      lastPos: { top: rect.top, left: rect.left },
    };
    suppressClickRef.current = false;
  }, []);

  const handleDragMove = useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      const drag = dragRef.current;
      if (!drag || event.pointerId !== drag.pointerId) return;

      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (!drag.moved) {
        if (Math.abs(dx) + Math.abs(dy) < DRAG_THRESHOLD) return; // still a press
        drag.moved = true;
        setIsDragging(true);
      }

      const element = event.currentTarget;
      const next = clampPosition(
        { top: drag.startTop + dy, left: drag.startLeft + dx },
        { width: element.offsetWidth, height: element.offsetHeight },
        { width: window.innerWidth, height: window.innerHeight },
      );
      drag.lastPos = next;
      positionRef.current = next;
      setPosition(next);
    },
    [],
  );

  const handleDragEnd = useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      const drag = dragRef.current;
      if (!drag) return;
      if (event.pointerId === drag.pointerId) {
        try {
          event.currentTarget.releasePointerCapture(event.pointerId);
        } catch {
          /* already released automatically */
        }
      }
      dragRef.current = null;
      setIsDragging(false);
      if (drag.moved) {
        // Swallow the click browsers fire after a drag, then remember the spot.
        suppressClickRef.current = true;
        saveSaviPosition(drag.lastPos);
      }
    },
    [],
  );

  // ── Viewport safety ───────────────────────────────────────────────────────
  // Opening: a position remembered on a bigger window may be out of bounds on
  // the current one — pull it back before the user interacts with the card.
  useLayoutEffect(() => {
    if (!open) return;
    const element = cardRef.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const next = clampPosition(
      { top: rect.top, left: rect.left },
      { width: rect.width, height: rect.height },
      { width: window.innerWidth, height: window.innerHeight },
    );
    if (next.top !== rect.top || next.left !== rect.left) {
      applyPosition(next, true);
    }
  }, [open, applyPosition]);

  // Resizing: keep whatever is on screen fully inside the new viewport.
  useEffect(() => {
    const clampToViewport = () => {
      const element = open ? cardRef.current : launcherRef.current;
      const current = positionRef.current;
      if (!element || !current) return; // the default placement always fits
      const next = clampPosition(
        current,
        { width: element.offsetWidth, height: element.offsetHeight },
        { width: window.innerWidth, height: window.innerHeight },
      );
      if (next.top !== current.top || next.left !== current.left) {
        applyPosition(next, true);
      }
    };
    window.addEventListener('resize', clampToViewport);
    return () => window.removeEventListener('resize', clampToViewport);
  }, [open, applyPosition]);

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
          const reply = navigationReply(action.label);
          pushHistory('ai', reply);
          speakReply(reply);
          return;
        }
        const reply = uiActionUnavailableReply(action.label);
        pushHistory('ai', reply);
        speakReply(reply);
      } finally {
        processingRef.current = false;
        setIsProcessing(false);
      }
    },
    [navigate, pushHistory, speakReply],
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
        const reply = scrollReply(scroll);
        pushHistory('ai', reply);
        speakReply(reply);
        return;
      }

      // 2) Pure navigation → move between existing routes while staying active.
      const nav = matchVoiceNavigation(text);
      if (nav) {
        pushHistory('user', text);
        const reply = navigationReply(nav.label);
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
    [navigate, pushHistory, runUiAction, speakReply, stopSpeech],
  );

  const recognition = useVoiceRecognition({
    lang: ENGLISH_LOCALE,
    onFinalTranscript: (transcript, confidence) => {
      silentTurnsRef.current = 0;
      // Show exactly what was recognised — this is how a mis-hearing (e.g.
      // "Singer" for "Zinger") becomes immediately visible to the user.
      setLastHeard(formatHeardCaption(transcript));
      // Too unsure to act? Ask for a repeat instead of running the wrong thing.
      if (confidence > 0 && confidence < LOW_CONFIDENCE_THRESHOLD) {
        pushHistory('user', transcript);
        const reply = repeatReply();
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
      // user can tap the mic to try again.
      if (code === 'not-allowed' || code === 'audio-capture' || code === 'network') {
        continuousRef.current = false;
      }
    },
  });

  useEffect(() => {
    abortRecognitionRef.current = recognition.abort;
    startRecognitionRef.current = recognition.start;
  }, [recognition.abort, recognition.start]);

  // Hands-free re-arm. When SAVI is open and idle (not listening, not thinking,
  // not speaking) it re-opens the mic by itself — but only once the current turn
  // is fully over. The short delay lets any residual speech audio die out first,
  // which is what guarantees it never transcribes its own reply. `continuousRef`
  // gates this so a deliberate stop sticks.
  useEffect(() => {
    if (!open || !continuousRef.current || !recognition.supported) return;
    if (recognition.listening || speaking || isProcessing) return;
    const timer = window.setTimeout(() => startRecognitionRef.current(), 250);
    return () => window.clearTimeout(timer);
  }, [open, recognition.listening, recognition.supported, speaking, isProcessing]);

  // Clear the held caption the moment a fresh turn starts listening, so the
  // previous command never lingers over the next one.
  useEffect(() => {
    if (recognition.listening) setLastHeard('');
  }, [recognition.listening]);

  // ── Controls ───────────────────────────────────────────────────────────────
  const handleOpen = useCallback(() => {
    if (open) return;
    setOpen(true);
    setRecognitionError(null);
    // Unsupported browsers (e.g. Firefox) can't listen at all.
    if (!recognition.supported) return;
    // Begin the first listening session immediately; the browser prompts for
    // microphone permission here, and `onstart` marks SAVI as listening.
    silentTurnsRef.current = 0;
    continuousRef.current = true;
    recognition.start();
  }, [open, recognition]);

  const handleClose = useCallback(() => {
    continuousRef.current = false;
    stopSpeech();
    abortRecognitionRef.current();
    setOpen(false);
  }, [stopSpeech]);

  const handleMicClick = useCallback(() => {
    if (!recognition.supported) return;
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
  }, [recognition, speaking, stopSpeech]);

  // The launcher opens on click. Pointer drags set `suppressClickRef`, so the
  // click browsers fire after a drag is discarded; keyboard activation (Enter /
  // Space → detail 0) always opens.
  const handleLauncherClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      if (event.detail !== 0 && suppressClickRef.current) {
        suppressClickRef.current = false;
        return;
      }
      handleOpen();
    },
    [handleOpen],
  );

  // Escape deactivates SAVI. No outside-click close: the card only captures
  // pointer events on itself, so a stray page click must never end the session.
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
      ? 'ring-rose-300/70 shadow-[0_0_36px_-8px_rgba(244,63,94,0.55)]'
      : phase === 'processing'
        ? 'ring-violet-200 shadow-[0_0_34px_-10px_rgba(109,40,217,0.5)]'
        : phase === 'speaking'
          ? 'ring-violet-300/70 shadow-[0_0_36px_-8px_rgba(139,92,246,0.55)]'
          : 'ring-violet-100 savi-breathe shadow-[0_0_30px_-10px_rgba(109,40,217,0.45)]',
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
      : phase === 'idle' && recognition.supported
        ? 'Tap the mic to start listening.'
        : '');

  return (
    <>
      {/* Inactive launcher — the small draggable SAVI animation. Default
          placement is bottom-centre; a saved position wins so it comes back
          where the user left it. */}
      <button
        ref={launcherRef}
        type="button"
        onPointerDown={handleDragStart}
        onPointerMove={handleDragMove}
        onPointerUp={handleDragEnd}
        onPointerCancel={handleDragEnd}
        onClick={handleLauncherClick}
        aria-label="Activate SAVI voice assistant"
        title="SAVI — SpendWise AI for Value & Intelligence"
        style={position ? { top: position.top, left: position.left } : undefined}
        className={`fixed z-[70] flex items-center justify-center w-16 h-16 rounded-2xl bg-white ring-1 ring-violet-200 savi-glow-pulse hover:scale-105 active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-500 transition-[opacity,transform] duration-300 cursor-grab active:cursor-grabbing touch-none select-none ${
          position ? '' : 'bottom-6 left-1/2 -translate-x-1/2'
        } ${open ? 'scale-0 opacity-0 pointer-events-none' : 'scale-100 opacity-100'}`}
      >
        <video
          src={SAVI_ANIMATION}
          autoPlay
          loop
          muted
          playsInline
          preload="auto"
          aria-hidden="true"
          className="w-full h-full object-contain rounded-2xl pointer-events-none"
        />
      </button>

      {/* Active SAVI — compact floating card: drag it anywhere (the whole card
          is the handle; the mic and close buttons are exempt), no backdrop, so
          the dashboard underneath stays fully usable. */}
      {open && (
        <div
          ref={cardRef}
          onPointerDown={handleDragStart}
          onPointerMove={handleDragMove}
          onPointerUp={handleDragEnd}
          onPointerCancel={handleDragEnd}
          style={position ? { top: position.top, left: position.left } : undefined}
          className={`fixed z-[70] cursor-grab active:cursor-grabbing touch-none select-none ${
            position ? '' : 'bottom-6 left-1/2 -translate-x-1/2'
          } ${isDragging ? 'cursor-grabbing' : ''}`}
        >
          <div
            className={`flex w-[19rem] max-w-[calc(100vw-1.5rem)] flex-col items-center rounded-3xl bg-white/95 px-4 pb-4 pt-3 backdrop-blur-xl savi-panel-in transition-shadow duration-300 ${
              isDragging
                ? 'ring-1 ring-violet-200 shadow-[0_24px_60px_-16px_rgba(76,29,149,0.55)]'
                : 'ring-1 ring-black/5 shadow-[0_18px_50px_-16px_rgba(76,29,149,0.45)]'
            }`}
          >
            {/* Drag handle: grip bar + robot animation + status + waveform. */}
            <div className="flex w-full flex-col items-center gap-1">
              <span aria-hidden="true" className="mb-1 h-1 w-9 rounded-full bg-violet-200" />

              <div className="relative flex h-28 w-28 items-center justify-center">
                {/* Soft purple glow behind the animation. */}
                <span
                  aria-hidden="true"
                  className="absolute h-24 w-24 rounded-full bg-violet-500/15 blur-2xl"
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

              <p
                aria-live="polite"
                className={`text-xs font-semibold tracking-wide ${
                  phase === 'listening' ? 'text-rose-600' : 'text-violet-600'
                }`}
              >
                {statusLabel}
              </p>

              {/* Subtle visualiser while SAVI is listening or speaking. The
                  wrapper keeps its height so the card never jumps around. */}
              <div className="flex h-5 items-end justify-center gap-1" aria-hidden="true">
                {(phase === 'listening' || phase === 'speaking') &&
                  Array.from({ length: 7 }).map((_, index) => (
                    <span
                      key={index}
                      className={`savi-wave-bar w-1 h-5 rounded-full ${
                        phase === 'listening'
                          ? 'bg-rose-400'
                          : 'bg-gradient-to-t from-violet-600 to-violet-300'
                      }`}
                    />
                  ))}
              </div>
            </div>

            {/* Live speech-recognition caption — the only text SAVI shows. It is
                not chat: no bubbles, history, input or send button. */}
            <div className="mt-1 flex w-full flex-col items-center gap-2 text-center">
              <div className="flex min-h-[1.5rem] w-full items-center justify-center px-1">
                <p
                  aria-live="polite"
                  className={`line-clamp-2 text-xs font-medium tracking-tight text-violet-700 transition-opacity duration-300 ${
                    captionText ? 'opacity-100' : 'opacity-0'
                  }`}
                >
                  {captionText || '\u00A0'}
                </p>
              </div>

              {errorMessage && (
                <p className="w-full text-[11px] text-amber-800 bg-amber-50 ring-1 ring-amber-200 rounded-xl px-3 py-2">
                  {errorMessage}
                </p>
              )}

              {!recognition.supported && (
                <p className="w-full text-[11px] text-amber-800 bg-amber-50 ring-1 ring-amber-200 rounded-xl px-3 py-2">
                  Voice input isn&apos;t supported in this browser. Try Chrome, Edge or Safari to
                  talk to SAVI.
                </p>
              )}
            </div>

            {/* Controls: one prominent mic (the visual focus) + one secondary
                close. No language picker, no separate mute toggle — the mic
                itself communicates and controls every voice state. */}
            <div className="mt-2 flex w-full items-center justify-center gap-3">
              <button
                type="button"
                onClick={handleMicClick}
                disabled={isProcessing || !recognition.supported}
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
                className={`relative flex items-center justify-center w-14 h-14 rounded-full text-white cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-500 transition-all duration-300 disabled:opacity-40 disabled:cursor-not-allowed ${
                  recognition.listening || speaking
                    ? 'bg-gradient-to-br from-rose-500 to-rose-700 scale-105 shadow-[0_10px_30px_-8px_rgba(244,63,94,0.7)]'
                    : 'bg-gradient-to-br from-violet-600 to-violet-800 shadow-[0_10px_30px_-8px_rgba(109,40,217,0.7)] hover:scale-105 active:scale-95'
                }`}
              >
                {isProcessing ? (
                  <Loader2 className="w-6 h-6 savi-spin" aria-hidden="true" />
                ) : speaking ? (
                  <span className="flex h-5 items-end gap-0.5" aria-hidden="true">
                    <span className="savi-wave-bar w-1 h-5 rounded-full bg-white" />
                    <span className="savi-wave-bar w-1 h-3 rounded-full bg-white/85" />
                    <span className="savi-wave-bar w-1 h-5 rounded-full bg-white" />
                  </span>
                ) : (
                  <Mic
                    className={`w-6 h-6 ${recognition.listening ? 'animate-pulse' : ''}`}
                    aria-hidden="true"
                  />
                )}
              </button>

              <button
                type="button"
                onClick={handleClose}
                aria-label="Deactivate SAVI"
                title="Deactivate SAVI"
                className="flex items-center justify-center w-9 h-9 rounded-full bg-black/5 text-black/60 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-500 hover:bg-black/10 hover:text-black transition-colors"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
