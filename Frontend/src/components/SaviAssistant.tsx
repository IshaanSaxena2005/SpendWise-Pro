import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Loader2, Mic, X } from 'lucide-react';
import { aiAPI } from '../lib/api';
import { notifyFinanceDataChanged } from '../lib/financeEvents';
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
import { matchCommandChain, matchLocalCommand, type LocalCommand } from '../lib/saviCommands';
import {
  executeScroll,
  startRepeatScroll,
  stopScrolling,
  type ScrollCommand,
} from '../lib/scrollCommand';
import {
  parseOrdinal,
  resolveUiActionElement,
  waitForUiActionElement,
  type UiActionMatch,
  type UiActionOrdinal,
} from '../lib/uiActions';
import { executeFormCommand } from '../lib/formCommands';
import { executeFilterCommand, type FilterCommand } from '../lib/filterCommands';
import { executeBrowserCommand } from '../lib/browserCommands';
import { isClarificationCancel, type SelfCommand } from '../lib/saviSelfCommands';
import { countOpenOverlays, waitFor } from '../lib/saviDom';
import type { VoiceNavigationMatch } from '../lib/voiceNavigation';

/**
 * SAVI — SpendWise AI for Value & Intelligence.
 *
 * A persistent, global *voice* assistant that sits on top of the existing AI
 * brain. It never invents answers: every question (and every mutation) is sent to
 * the same authenticated `POST /api/ai/chat` endpoint the text chatbot uses, and
 * the spoken reply is exactly the backend's response — so a mutation is only ever
 * announced as done when the backend actually confirms it.
 *
 * On top of that brain sits a deterministic *website-control* layer: scrolling
 * (page and named containers, three distances, repeating until stopped), route
 * navigation, spoken clicks, form/input editing, search & filters, browser-style
 * keys and SAVI's own controls. All of it is resolved by the pure matchers in
 * `src/lib/saviCommands.ts` (priority: self → form → ui → filter → browser →
 * scroll → nav); anything they don't claim goes to the AI unchanged. Sequential
 * utterances ("open transactions, search for Zinger, and scroll down a little")
 * are split and executed in order — but only when *every* segment is local, so a
 * chained command can never half-execute.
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
 *    Minimizing SAVI keeps that session alive; only closing tears it down.
 *  - It never listens while it is speaking: the mic is aborted before every reply
 *    and only re-armed by the re-arm effect once the turn is fully over, so SAVI
 *    can't transcribe its own voice.
 *  - No false confirmations: every local action verifies the result (route
 *    changed, overlay opened/closed, rows removed, value read back) before SAVI
 *    says it happened — otherwise it says plainly that it didn't. When several
 *    controls match a spoken click, SAVI asks which one instead of guessing.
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

/** Ask for a repeat when the recogniser wasn't confident enough to act. */
function repeatReply(): string {
  return "I'm not sure I heard that correctly. Please say it again.";
}

// ── Click verification ───────────────────────────────────────────────────────
// SAVI must never announce success it can't see. Every spoken click takes a
// snapshot of what it can observe (route, open overlays, table rows, the
// control's own label), presses the control, then waits for a real change.

interface UiSnapshot {
  path: string;
  overlays: number;
  rows: number | null;
  controlText: string | null;
}

/** Visible data rows of any table on the page (`null` when there is no table). */
function countDataRows(): number | null {
  if (typeof document === 'undefined') return null;
  const rows = Array.from(document.querySelectorAll('table tbody tr'));
  if (rows.length === 0) return null;
  // The "no results" placeholder is a single-cell row — not a data row.
  return rows.filter((row) => row.querySelectorAll('td').length > 1).length;
}

function takeSnapshot(target?: HTMLElement | null): UiSnapshot {
  if (typeof document === 'undefined') return { path: '', overlays: 0, rows: null, controlText: null };
  return {
    path: window.location.pathname,
    overlays: countOpenOverlays(),
    rows: countDataRows(),
    controlText: target ? (target.textContent ?? '').replace(/\s+/g, ' ').trim() : null,
  };
}

function snapshotChanged(before: UiSnapshot, after: UiSnapshot): boolean {
  return (
    after.path !== before.path ||
    after.overlays !== before.overlays ||
    after.rows !== before.rows ||
    after.controlText !== before.controlText
  );
}

/**
 * Poll until the page shows the effect of a click (or the timeout expires).
 * `isDone` lets a caller wait for its *specific* outcome — e.g. a delete waits
 * for rows to disappear, not for any random change.
 */
async function waitForUiOutcome(
  before: UiSnapshot,
  timeoutMs: number,
  target?: HTMLElement | null,
  isDone?: (after: UiSnapshot) => boolean,
): Promise<UiSnapshot> {
  const startedAt = Date.now();
  let after = takeSnapshot(target);
  const settled = () => (isDone ? isDone(after) : snapshotChanged(before, after));
  while (!settled() && Date.now() - startedAt < timeoutMs) {
    await new Promise((resolve) => window.setTimeout(resolve, 100));
    after = takeSnapshot(target);
  }
  return after;
}

/** Turn an observed click result into an honest spoken sentence. */
function describeUiResult(action: UiActionMatch, before: UiSnapshot, after: UiSnapshot): string {
  const pathChanged = before.path !== after.path;
  const overlayDelta = after.overlays - before.overlays;
  const rowsDelta = before.rows !== null && after.rows !== null ? after.rows - before.rows : null;
  const controlChanged =
    before.controlText !== null && after.controlText !== null && before.controlText !== after.controlText;
  const changed = snapshotChanged(before, after);
  const aboutBudgets = before.path.includes('budget');

  switch (action.id) {
    case 'delete':
      if (rowsDelta !== null && rowsDelta < 0) {
        return aboutBudgets ? 'Budget deleted.' : 'Transaction deleted.';
      }
      return aboutBudgets ? "The budget wasn't deleted." : "The transaction wasn't deleted.";
    case 'save':
      if (overlayDelta < 0 || pathChanged || controlChanged) return 'Saved.';
      return "The form is still open — it may be incomplete, so I didn't submit it.";
    case 'cancel':
    case 'close':
      if (overlayDelta < 0) return 'Closed.';
      if (before.overlays === 0) return "There's nothing open to close.";
      return "I couldn't close it.";
    case 'add-transaction':
      if (overlayDelta > 0) return 'Opened the Add Transaction form.';
      break;
    case 'manage-recurring':
      if (overlayDelta > 0) return 'Opened recurring transactions management.';
      break;
    case 'new-goal':
      if (overlayDelta > 0) return 'Opened the New Goal form.';
      break;
    case 'notifications':
      if (overlayDelta > 0) return 'Opened notifications.';
      break;
    case 'edit':
    case 'edit-transaction':
      if (overlayDelta > 0) return 'Opened the edit form.';
      break;
    case 'view-all':
      if (overlayDelta > 0) return 'Opened the full list.';
      break;
    case 'next':
    case 'previous':
      if (rowsDelta !== null && rowsDelta !== 0) return `Moved to the ${action.id} page.`;
      break;
    case 'clear':
      if (changed) return 'Cleared.';
      break;
    default:
      break;
  }

  if (pathChanged) return navigationReply(action.label);
  if (changed) return `Pressed ${action.label}.`;
  if (action.id === 'export-csv') return 'Pressed Export CSV — your download should start now.';
  if (action.id === 'apply') return 'Pressed Apply.';
  return `I pressed ${action.label}, but nothing changed on screen.`;
}

/** Press an already-resolved control and report what actually happened. */
async function pressAndVerify(action: UiActionMatch, element: HTMLElement): Promise<string> {
  const before = takeSnapshot(element);
  if (action.id === 'export-csv' && element.hasAttribute('data-savi-menu-trigger')) {
    // The export control is a menu trigger: "export csv" means "download the
    // CSV", so open the menu and pick the CSV option instead of leaving the
    // user staring at an open dropdown.
    element.click();
    await new Promise((resolve) => setTimeout(resolve, 60));
    document.querySelector<HTMLElement>('[data-export-option="csv"]')?.click();
  } else {
    element.click();
  }
  let after: UiSnapshot;
  if (action.id === 'save') {
    // Saving is async (request + modal close) — wait for the close specifically,
    // then fall back to the submit button's own label change ("Save" → "Saved!").
    after = await waitForUiOutcome(
      before,
      1500,
      element,
      (snap) => snap.path !== before.path || snap.overlays < before.overlays,
    );
  } else if (action.id === 'delete') {
    // Deletion goes through a native confirm() (which blocks inside `click()`)
    // and then an API round-trip — wait for the row to actually disappear.
    after = await waitForUiOutcome(
      before,
      3000,
      element,
      (snap) => before.rows !== null && snap.rows !== null && snap.rows < before.rows,
    );
  } else {
    after = await waitForUiOutcome(before, 900, element);
  }
  return describeUiResult(action, before, after);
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
  const supportedRef = useRef(false);

  // Hands-free control. `continuousRef` is the single source of truth for whether
  // SAVI should re-arm the mic by itself; `silentTurnsRef` caps how long it keeps
  // listening into silence so it never holds the mic indefinitely.
  const continuousRef = useRef(false);
  const silentTurnsRef = useRef(0);

  // Website-control state: the last reply SAVI spoke (for "repeat that"), the
  // speech volume (for "speak louder") and an unanswered "which one?" question.
  const lastReplyRef = useRef('');
  const volumeRef = useRef(1);
  const pendingClarificationRef = useRef<{
    match: UiActionMatch;
    candidates: number;
  } | null>(null);

  const synth = useSpeechSynthesis();
  const { speak: speakText, stop: stopSpeech, speaking } = synth;

  // Keep the AI conversation context (used by the backend) without rendering it.
  const pushHistory = useCallback((role: 'user' | 'ai', content: string) => {
    historyRef.current = [...historyRef.current, { role, content }].slice(-12);
  }, []);

  const speakReply = useCallback(
    (reply: string) => {
      lastReplyRef.current = reply;
      speakText(toSpeechText(reply), ENGLISH_LOCALE, volumeRef.current);
    },
    [speakText],
  );

  /**
   * Begin a listening turn. The previous turn's held caption is dropped right
   * here — in the action that starts the turn — so the stale command never
   * lingers over the next one (and no effect has to push state).
   */
  const beginListening = useCallback(() => {
    setLastHeard('');
    startRecognitionRef.current();
  }, []);

  // ── Controls (defined early: the command executors close/minimize SAVI) ──
  const handleClose = useCallback(() => {
    continuousRef.current = false;
    stopScrolling();
    stopSpeech();
    abortRecognitionRef.current();
    setOpen(false);
  }, [stopSpeech]);

  const handleOpen = useCallback(() => {
    if (open) return;
    setOpen(true);
    setRecognitionError(null);
    // Unsupported browsers (e.g. Firefox) can't listen at all.
    if (!supportedRef.current) return;
    // Begin the first listening session immediately; the browser prompts for
    // microphone permission here, and `onstart` marks SAVI as listening.
    // (`start()` itself ignores the call when the mic is already live.)
    silentTurnsRef.current = 0;
    continuousRef.current = true;
    beginListening();
  }, [beginListening, open]);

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

  // ── Website-control command executors ─────────────────────────────────────

  /**
   * "Click Add Budget" → the Create Budget form is inline on the budgets page
   * (always visible), so the right end state is *focused*, not clicked: pressing
   * its submit with an empty form would only trip native validation.
   */
  const focusAddBudgetForm = useCallback(async (): Promise<string> => {
    if (window.location.pathname !== '/dashboard/budgets') {
      navigate('/dashboard/budgets');
      const moved = await waitFor(() => window.location.pathname === '/dashboard/budgets', 1500);
      if (!moved) return "I couldn't open the Budgets page.";
      await new Promise((resolve) => window.setTimeout(resolve, 400));
    }
    const form = document.getElementById('create-budget-form');
    if (!(form instanceof HTMLFormElement)) {
      return "The Create Budget form isn't available on this page.";
    }
    form.scrollIntoView({ block: 'center', behavior: 'smooth' });
    const firstField = form.querySelector<HTMLElement>('input, select, textarea');
    firstField?.focus();
    return document.activeElement === firstField
      ? "The Create Budget form is ready — say 'enter 5000' for the limit, then 'save this form'."
      : 'The Create Budget form is open on this page.';
  }, [navigate]);

  /**
   * Resolve → (ask which one, when several match) → navigate to the page that
   * owns the control, if needed → press it → verify → reply honestly.
   */
  const runUiAction = useCallback(
    async (action: UiActionMatch): Promise<string> => {
      if (action.id === 'add-budget') return focusAddBudgetForm();

      let resolution = resolveUiActionElement(action);
      if (
        resolution.status === 'not-found' &&
        action.fallbackRoute &&
        window.location.pathname !== action.fallbackRoute
      ) {
        navigate(action.fallbackRoute);
        resolution = await waitForUiActionElement(action);
      }
      if (resolution.status === 'not-found') {
        return `${action.label} isn't available on this page.`;
      }
      if (resolution.status === 'ambiguous') {
        // Several controls match — ask instead of guessing (spec: clarification).
        pendingClarificationRef.current = { match: action, candidates: resolution.candidates };
        const count = resolution.candidates;
        const noun = `${action.label} button${count === 1 ? '' : 's'}`;
        return `There ${count === 1 ? 'is' : 'are'} ${count} ${noun} here. Which one — first, second, or last?`;
      }
      return pressAndVerify(action, resolution.element);
    },
    [focusAddBudgetForm, navigate],
  );

  /** Answer a pending "which one?" with a spoken ordinal ("second", "2", "last"). */
  const answerClarification = useCallback(
    async (
      pending: { match: UiActionMatch; candidates: number },
      ordinal: UiActionOrdinal,
    ): Promise<string> => {
      const resolution = resolveUiActionElement({ ...pending.match, ordinal });
      if (resolution.status === 'ambiguous') {
        // Out of range ("the fifth" with three rows) — ask again, never guess.
        pendingClarificationRef.current = pending;
        const count = resolution.candidates;
        const noun = `${pending.match.label} button${count === 1 ? '' : 's'}`;
        return `There ${count === 1 ? 'is' : 'are'} only ${count} ${noun} here. Which one — first, second, or last?`;
      }
      if (resolution.status === 'not-found') {
        return `${pending.match.label} isn't available on this page anymore.`;
      }
      return pressAndVerify(pending.match, resolution.element);
    },
    [],
  );

  /** Commands aimed at SAVI itself; `null` means "don't say anything". */
  const runSelfCommand = useCallback(
    (command: SelfCommand): string | null => {
      switch (command.kind) {
        case 'stop-speaking':
          // Silence is the confirmation — replying out loud would defeat it.
          stopSpeech();
          return null;
        case 'repeat':
          return lastReplyRef.current || "I don't have a previous reply to repeat yet.";
        case 'louder':
          if (volumeRef.current >= 1) return "I'm already at the loudest volume.";
          volumeRef.current = Math.min(1, volumeRef.current + 0.15);
          return 'Speaking louder from now on.';
        case 'stop-listening':
          continuousRef.current = false;
          silentTurnsRef.current = 0;
          abortRecognitionRef.current();
          return "Stopped listening. SAVI is still active — say 'start listening' when you're ready.";
        case 'start-listening':
          if (!supportedRef.current) return "Voice input isn't supported in this browser.";
          silentTurnsRef.current = 0;
          continuousRef.current = true;
          beginListening();
          return "I'm listening.";
        case 'close':
          handleClose();
          return 'Closing SAVI.';
        case 'minimize':
          // Minimize keeps the hands-free session alive (the re-arm effect is
          // gated by `continuousRef`, not by the card's visibility).
          setOpen(false);
          return "Minimized — I'm still listening. Say 'restore yourself' to bring me back.";
        case 'restore':
          if (open) return 'SAVI is already open.';
          setOpen(true);
          return 'SAVI is back.';
      }
    },
    [beginListening, handleClose, open, stopSpeech],
  );

  /** Search/filter/sort — retrying once on the Transactions page when relevant. */
  const runFilter = useCallback(
    async (command: FilterCommand): Promise<string> => {
      let result = await executeFilterCommand(command);
      if (
        !result.ok &&
        result.retryOnTransactions &&
        window.location.pathname !== '/dashboard/transactions'
      ) {
        navigate('/dashboard/transactions');
        const moved = await waitFor(
          () => window.location.pathname === '/dashboard/transactions',
          1500,
        );
        if (moved) {
          await new Promise((resolve) => window.setTimeout(resolve, 350)); // let the page render
          result = await executeFilterCommand(command);
        }
      }
      return result.reply;
    },
    [navigate],
  );

  /** Route navigation — verified by watching the path actually change. */
  const runNav = useCallback(
    async (match: VoiceNavigationMatch): Promise<string> => {
      if (window.location.pathname === match.path) return `You're already on ${match.label}.`;
      navigate(match.path);
      const moved = await waitFor(() => window.location.pathname === match.path, 1500);
      return moved ? navigationReply(match.label) : `I couldn't open ${match.label}.`;
    },
    [navigate],
  );

  /** Scrolling — including repeating loops and honest edge/container failures. */
  const runScroll = useCallback(async (command: ScrollCommand): Promise<string> => {
    if (command.mode === 'stop') {
      return stopScrolling() ? 'Stopped scrolling.' : 'Nothing was scrolling.';
    }
    if (command.mode === 'repeat') {
      if (!startRepeatScroll(command)) {
        return command.container
          ? `I couldn't find the ${command.container} to scroll.`
          : "This page can't scroll any further in that direction.";
      }
      const direction = command.direction === 'up' ? 'up' : 'down';
      return `Keep scrolling ${direction} — say 'stop scrolling' when you want me to stop.`;
    }
    const outcome = await executeScroll(command);
    if (!outcome.ok) {
      if (outcome.reason === 'container-not-found') {
        return `I couldn't find the ${command.container} on this page, so I didn't scroll.`;
      }
      return "This page doesn't scroll any further.";
    }
    if (!outcome.moved) {
      if (command.direction === 'top' || command.direction === 'bottom' || command.direction === 'middle') {
        return `I'm already at the ${command.direction}.`;
      }
      return `I couldn't scroll ${command.direction} — already at the edge.`;
    }
    const container = outcome.target === 'container' && command.container;
    if (
      command.direction === 'top' ||
      command.direction === 'bottom' ||
      command.direction === 'middle'
    ) {
      return container
        ? `Scrolled the ${command.container} to the ${command.direction}.`
        : `Scrolled to the ${command.direction}.`;
    }
    const distance = command.slow
      ? 'slowly'
      : command.amount === 'small'
        ? 'a little'
        : command.amount === 'medium'
          ? 'a bit more'
          : 'a lot';
    return `Scrolled ${command.direction} ${distance}${container ? ` in the ${command.container}` : ''}.`;
  }, []);

  /**
   * Run one local command. Any command other than *starting* a repeating
   * scroll (and other than "stop scrolling", which must find the loop still
   * running to end it) ends a background scroll first, so a loop can never
   * outlive the user's next instruction — or keep scrolling a page we just
   * navigated away from.
   */
  const executeLocal = useCallback(
    async (command: LocalCommand): Promise<string | null> => {
      const keepsScrolling =
        command.kind === 'scroll' &&
        (command.command.mode === 'repeat' || command.command.mode === 'stop');
      if (!keepsScrolling) stopScrolling();
      switch (command.kind) {
        case 'self':
          return runSelfCommand(command.command);
        case 'form': {
          const result = await executeFormCommand(command.command);
          return result.reply;
        }
        case 'ui':
          return runUiAction(command.match);
        case 'filter':
          // `runFilter` owns the execute → (maybe) navigate to Transactions →
          // re-execute retry loop, so a filter control that lives only on the
          // Transactions page still works from anywhere.
          return runFilter(command.command);
        case 'browser': {
          const result = await executeBrowserCommand(command.command);
          return result.reply;
        }
        case 'scroll':
          return runScroll(command.command);
        case 'nav':
          return runNav(command.match);
      }
    },
    [runFilter, runNav, runScroll, runSelfCommand, runUiAction],
  );

  /** Execute a sequential command one segment at a time, speaking once at the end. */
  const runChain = useCallback(
    async (commands: LocalCommand[]): Promise<void> => {
      const replies: string[] = [];
      for (let index = 0; index < commands.length; index += 1) {
        if (index > 0) {
          // A short beat lets navigation and re-renders settle between steps.
          await new Promise((resolve) => window.setTimeout(resolve, 300));
        }
        const reply = await executeLocal(commands[index]);
        if (reply) replies.push(reply);
      }
      const joined = replies.join(' ');
      if (joined) {
        pushHistory('ai', joined);
        speakReply(joined);
      }
    },
    [executeLocal, pushHistory, speakReply],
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

      // 0) A spoken answer to a pending "which one?" question comes first —
      //    "second", "the last one", or "never mind" to cancel it.
      const pending = pendingClarificationRef.current;
      if (pending) {
        if (isClarificationCancel(text)) {
          pendingClarificationRef.current = null;
          pushHistory('user', text);
          const reply = 'Okay, cancelled.';
          pushHistory('ai', reply);
          speakReply(reply);
          return;
        }
        const ordinal = parseOrdinal(text);
        if (ordinal !== null) {
          pendingClarificationRef.current = null;
          pushHistory('user', text);
          processingRef.current = true;
          setIsProcessing(true);
          try {
            const reply = await answerClarification(pending, ordinal);
            pushHistory('ai', reply);
            speakReply(reply);
          } finally {
            processingRef.current = false;
            setIsProcessing(false);
          }
          return;
        }
        // Not an answer — drop the question and treat it as a fresh command.
        pendingClarificationRef.current = null;
      }

      // 1) Sequential commands: "open transactions, search for Zinger, and scroll
      //    down a little". Only when EVERY segment is a local command — otherwise
      //    the whole utterance goes to the AI untouched (no half-execution).
      const chain = matchCommandChain(text);
      if (chain) {
        pushHistory('user', text);
        processingRef.current = true;
        setIsProcessing(true);
        try {
          await runChain(chain);
        } finally {
          processingRef.current = false;
          setIsProcessing(false);
        }
        return;
      }

      // 2) Deterministic website-control commands run here — scrolling, route
      //    navigation, spoken clicks, forms, filters, browser keys and SAVI's
      //    own controls. They can never be misread as a business request, and
      //    a business request can never be misread as one of them.
      const local = matchLocalCommand(text);
      if (local) {
        pushHistory('user', text);
        processingRef.current = true;
        setIsProcessing(true);
        try {
          const reply = await executeLocal(local);
          if (reply) {
            pushHistory('ai', reply);
            speakReply(reply);
          }
        } finally {
          processingRef.current = false;
          setIsProcessing(false);
        }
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
    [answerClarification, executeLocal, pushHistory, runChain, speakReply, stopSpeech],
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
    supportedRef.current = recognition.supported;
  }, [recognition.abort, recognition.start, recognition.supported]);

  // Hands-free re-arm. When SAVI has an active session and is idle (not
  // listening, not thinking, not speaking) it re-opens the mic by itself — but
  // only once the current turn is fully over. The short delay lets any residual
  // speech audio die out first, which is what guarantees it never transcribes
  // its own reply. `continuousRef` gates this so a deliberate stop sticks, and
  // deliberately NOT the card's visibility: minimizing keeps the session alive.
  useEffect(() => {
    if (!continuousRef.current || !recognition.supported) return;
    if (recognition.listening || speaking || isProcessing) return;
    const timer = window.setTimeout(() => beginListening(), 250);
    return () => window.clearTimeout(timer);
  }, [beginListening, recognition.listening, recognition.supported, speaking, isProcessing]);

  // A repeating scroll must never outlive the component.
  useEffect(
    () => () => {
      stopScrolling();
    },
    [],
  );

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
    beginListening();
  }, [beginListening, recognition, speaking, stopSpeech]);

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
  // Voice-initiated Escape is synthetic (`isTrusted === false`): it closes the
  // app's popups via the browser commands but must never close SAVI itself —
  // only a real key press from the user does that.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.isTrusted) return;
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
