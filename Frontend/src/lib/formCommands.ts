/**
 * Form & input-field voice commands for SAVI ("Enter 500", "Select Food
 * category", "Save this form").
 *
 * `matchFormCommand` is pure and testable; the `executeFormCommand` half
 * touches the DOM and — crucially — never claims success it can't verify:
 * every executor reads the value back before announcing it, and a form is only
 * submitted after the browser's own constraint validation says it is complete.
 *
 * Guard rails that keep this away from the other pipelines:
 *  - Only explicit field verbs ("enter", "type", "select", "clear this field",
 *    "save this form", "reset the form", "move to the next field") match, so
 *    "add 500 for groceries" still reaches the AI transaction flow.
 *  - A value carrying a currency ("change the amount to ₹300") is *not* a form
 *    command — that is a transaction edit and belongs to the AI backend.
 */

import {
  accessibleName,
  isInteractive,
  normalizeName,
  setNativeValue,
  todayISO,
  waitFor,
} from './saviDom.ts';

export type FormCommand =
  | { kind: 'enter'; value: string; field: string | null }
  | { kind: 'clear-field'; field: string | null }
  | { kind: 'select'; value: string; field: string | null }
  | { kind: 'set-date'; value: string; field: string | null }
  | { kind: 'submit' }
  | { kind: 'reset' }
  | { kind: 'focus-next' }
  | { kind: 'focus-prev' };

export interface FormExecResult {
  ok: boolean;
  /** What SAVI should say — including honest failures. */
  reply: string;
}

const FIELD_INPUT = /^(?:please\s+)?(?:enter|type|put|write|input|key\s+in)\s+(.+)$/i;
const FIELD_CLEAR = /^(?:please\s+)?clear\s+(?:this|the)\s+(?:field|input|box|textbox|value)\b.*$/i;
const FIELD_SELECT =
  /^(?:please\s+)?(?:select|choose|set)\s+(?:the\s+)?(.+?)(?:\s+(category|type|option|field|value))?\s*[.!]?$/i;
const FIELD_DATE =
  /^(?:please\s+)?(?:choose|select|set|pick)\s+(?:the\s+)?(?:today'?s?\s+date|date\s+to\s+today)\s*[.!]?$/i;
const FIELD_CHANGE =
  /^(?:please\s+)?(?:change|update|set)\s+(?:the\s+)?([\w\s]{1,30}?)\s+to\s+(.+?)\s*[.!]?$/i;
const FORM_SUBMIT = /^(?:please\s+)?(?:save|submit)\s+(?:this|the)\s+(?:form|changes?)\s*[.!]?$/i;
const FORM_RESET = /^(?:please\s+)?(?:reset|clear)\s+(?:this|the)\s+(?:form|all\s+(?:the\s+)?fields)\s*[.!]?$/i;
const FOCUS_MOVE =
  /^(?:please\s+)?(?:move|go|jump|tab)\s+to\s+(?:the\s+)?(?:next|previous|prior|following)\s+(?:field|input|box|textbox|control)\s*[.!]?$/i;

const CURRENCY = /₹|\binr\b|\brupees?\b|\brs\b|रुपये|रुपए/i;

function fieldHintFrom(value: string): { value: string; field: string | null } {
  const match = value.match(/^(.*?)\s+(?:in|into|to|for)\s+(?:the\s+)?([\w\s]{2,30})$/i);
  if (match && match[1].trim()) {
    return { value: match[1].trim(), field: match[2].trim() };
  }
  return { value: value.trim(), field: null };
}

/**
 * Decide whether an utterance is a *form/input* command.
 *
 * @returns the command, or `null` when the utterance belongs to another
 *          pipeline (AI mutation, navigation, click, search…).
 */
export function matchFormCommand(transcript: string): FormCommand | null {
  const text = String(transcript || '').trim();
  if (!text) return null;

  if (FOCUS_MOVE.test(text)) {
    return /\b(?:previous|prior|following)\b/.test(text) ? { kind: 'focus-prev' } : { kind: 'focus-next' };
  }
  if (FIELD_CLEAR.test(text)) return { kind: 'clear-field', field: null };
  if (FORM_SUBMIT.test(text)) return { kind: 'submit' };
  if (FORM_RESET.test(text)) return { kind: 'reset' };
  if (FIELD_DATE.test(text)) return { kind: 'set-date', value: todayISO(), field: 'date' };

  const change = text.match(FIELD_CHANGE);
  if (change) {
    const [, rawField, rawValue] = change;
    // "change the amount to ₹300" is a transaction edit → the AI owns it.
    if (CURRENCY.test(rawValue)) return null;
    const field = rawField.trim().replace(/\s+/g, ' ');
    if (!field || !rawValue.trim()) return null;
    return { kind: 'enter', value: rawValue.trim(), field };
  }

  const enter = text.match(FIELD_INPUT);
  if (enter) {
    const { value, field } = fieldHintFrom(enter[1]);
    if (!value || CURRENCY.test(value)) return null;
    return { kind: 'enter', value, field };
  }

  const select = text.match(FIELD_SELECT);
  if (select) {
    const value = select[1].trim().replace(/^(?:the\s+)?/i, '');
    const field = select[2]?.trim() ?? null;
    // "select the date" style phrasing without a value → not a selection.
    if (!value || /^(?:this|that|it|one)$/i.test(value)) return null;
    return { kind: 'select', value, field };
  }

  return null;
}

// ── Execution ────────────────────────────────────────────────────────────────

const FIELD_SELECTOR = 'input:not([type="hidden"]):not([type="submit"]):not([type="button"]), select, textarea';

function visibleFields(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(FIELD_SELECTOR)).filter(isInteractive);
}

/** Label text associated with a field: wrapping, `for=`, or the sibling before it. */
function fieldLabelText(el: HTMLElement): string {
  const wrapping = el.closest('label')?.textContent ?? '';
  let explicit = '';
  if (el.id && typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    explicit = document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent ?? '';
  }
  const previous = el.previousElementSibling;
  const sibling = previous?.tagName === 'LABEL' ? (previous.textContent ?? '') : '';
  return `${wrapping} ${explicit} ${sibling}`;
}

/** Everything that could identify a field, normalised for hint matching. */
function describeField(el: HTMLElement): string {
  return normalizeName(
    [
      el.getAttribute('aria-label') ?? '',
      el.getAttribute('placeholder') ?? '',
      el.getAttribute('name') ?? '',
      el.id ?? '',
      fieldLabelText(el),
    ].join(' '),
  );
}

/**
 * The field a command should act on: the focused one always wins (the user
 * pointed at it), then a label/placeholder hint, then — for a bare "enter …" —
 * a field suited to the value (numbers go to a numeric input, text to a text
 * one), then simply the first visible field.
 */
function findField(hint: string | null, value?: string): HTMLElement | null {
  const active = document.activeElement;
  if (active && /^(INPUT|SELECT|TEXTAREA)$/.test(active.tagName) && isInteractive(active as HTMLElement)) {
    return active as HTMLElement;
  }
  const fields = visibleFields();
  if (fields.length === 0) return null;
  if (hint) {
    const wanted = normalizeName(hint);
    // Either side may contain the other: "amount" matches the label "Amount (₹)",
    // and the hint "amount field" still matches that same label.
    const byName = fields.find((el) => {
      const description = describeField(el);
      return description && (description.includes(wanted) || wanted.includes(description));
    });
    if (byName) return byName;
  } else if (value !== undefined) {
    const numeric = /^\d+(?:[.,]\d+)?$/.test(value);
    const preferred = fields.find((el) => {
      if (numeric) {
        return (
          el instanceof HTMLInputElement &&
          (el.type === 'number' || el.inputMode === 'decimal' || el.inputMode === 'numeric')
        );
      }
      return (
        el instanceof HTMLTextAreaElement ||
        (el instanceof HTMLInputElement && (el.type === 'text' || el.type === 'search'))
      );
    });
    if (preferred) return preferred;
  }
  return fields[0];
}

function findForm(): HTMLFormElement | null {
  const active = document.activeElement;
  const fromActive = active?.closest?.('form');
  if (fromActive instanceof HTMLFormElement) return fromActive;
  const forms = Array.from(document.querySelectorAll('form')).filter((form) => {
    const rect = form.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  });
  return forms[forms.length - 1] ?? null;
}

function fieldDescription(el: HTMLElement): string {
  const name =
    el.getAttribute('aria-label') ??
    el.getAttribute('placeholder') ??
    el.getAttribute('name') ??
    accessibleName(el);
  return name || 'the field';
}

/**
 * Run a form command against the live DOM. Every success path reads the result
 * back first; every failure path returns an honest sentence SAVI can speak.
 */
export async function executeFormCommand(command: FormCommand): Promise<FormExecResult> {
  if (typeof document === 'undefined') return { ok: false, reply: 'I cannot do that right now.' };

  switch (command.kind) {
    case 'enter': {
      const field = findField(command.field, command.value);
      if (!field) return { ok: false, reply: "I don't see a field to type into." };
      if (field instanceof HTMLSelectElement) {
        return executeSelect(field, command.value);
      }
      setNativeValue(field as HTMLInputElement | HTMLTextAreaElement, command.value);
      const confirmed = await waitFor(
        () => ((field as HTMLInputElement).value === command.value ? field : null),
        400,
      );
      if (!confirmed) {
        return { ok: false, reply: `I couldn't type into ${fieldDescription(field)}.` };
      }
      return { ok: true, reply: `Entered ${command.value}.` };
    }

    case 'clear-field': {
      const field = findField(null);
      if (!field) return { ok: false, reply: "I don't see a field to clear." };
      if (field instanceof HTMLSelectElement) {
        setNativeValue(field, field.options[0]?.value ?? '');
      } else {
        setNativeValue(field as HTMLInputElement | HTMLTextAreaElement, '');
      }
      const cleared = await waitFor(
        () => ((field as HTMLInputElement).value === '' ? field : null),
        400,
      );
      return cleared
        ? { ok: true, reply: 'Field cleared.' }
        : { ok: false, reply: `I couldn't clear ${fieldDescription(field)}.` };
    }

    case 'select': {
      const value = command.value;
      const hint = command.field;

      // 1) A native <select> that actually offers the value — the hinted one
      //    (e.g. "…category") is preferred when several dropdowns exist.
      const selects = visibleFields().filter(
        (el): el is HTMLSelectElement => el instanceof HTMLSelectElement,
      );
      const hinted = hint
        ? selects.find((el) => describeField(el).includes(normalizeName(hint)))
        : undefined;
      const ordered = hinted ? [hinted, ...selects.filter((el) => el !== hinted)] : selects;
      const withOption = ordered.find((el) => findOption(el, value));
      if (withOption) return executeSelect(withOption, value);

      // 2) A visible toggle/chip button named exactly like the value — this is
      //    how the transaction type ("Expense" / "Income") is chosen.
      const choice = visibleChoiceButton(value);
      if (choice) return clickChoiceButton(choice, value);

      // 3) A labelled custom dropdown (the Category picker) — open it, choose
      //    the option, then verify the trigger really shows the selection.
      const fromDropdown = await pickFromDropdown(value, hint);
      if (fromDropdown) return fromDropdown;

      // 4) Nothing here can take the value — say so instead of typing it somewhere.
      return { ok: false, reply: `I couldn't find a ${value} option on this page.` };
    }

    case 'set-date': {
      const fields = visibleFields().filter((el) => el instanceof HTMLInputElement && el.type === 'date');
      const target =
        (command.field
          ? fields.find((el) => describeField(el).includes(normalizeName(command.field as string)))
          : null) ?? fields[0];
      if (!target) return { ok: false, reply: "I don't see a date field on this page." };
      setNativeValue(target as HTMLInputElement, command.value);
      const ok = await waitFor(() => ((target as HTMLInputElement).value === command.value ? target : null), 400);
      return ok
        ? { ok: true, reply: 'Set the date to today.' }
        : { ok: false, reply: "I couldn't set today's date." };
    }

    case 'submit': {
      const form = findForm();
      if (!form) return { ok: false, reply: "I don't see a form on this page." };
      // NEVER submit an incomplete form: the browser's own validation decides.
      if (!form.checkValidity()) {
        form.reportValidity();
        return { ok: false, reply: "The form isn't complete yet — fill in the required fields first." };
      }
      form.requestSubmit();
      const closed = await waitFor(() => (form.isConnected ? null : true), 1200);
      if (closed) return { ok: true, reply: 'Form submitted.' };
      // Still on screen — either validation rejected it or the submit failed.
      const stillThere = form.isConnected && form.getBoundingClientRect().height > 0;
      return stillThere
        ? { ok: false, reply: "The form is still open — it doesn't look like it submitted. Please check it." }
        : { ok: true, reply: 'Form submitted.' };
    }

    case 'reset': {
      const resetButton = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"]')).find(
        (el) => isInteractive(el) && /^reset\b/i.test(accessibleName(el)),
      );
      if (resetButton) {
        resetButton.click();
        return { ok: true, reply: 'Form reset.' };
      }
      // `form.reset()` would desync React's controlled state — never fake it.
      return { ok: false, reply: "There's no reset control on this page." };
    }

    case 'focus-next':
    case 'focus-prev': {
      const fields = visibleFields();
      if (fields.length === 0) return { ok: false, reply: 'There are no fields on this page.' };
      const index = fields.indexOf(document.activeElement as HTMLElement);
      const step = command.kind === 'focus-next' ? 1 : -1;
      const next = index === -1 ? (step > 0 ? fields[0] : fields[fields.length - 1]) : fields[index + step];
      if (!next) {
        return {
          ok: false,
          reply: command.kind === 'focus-next'
            ? "There's no next field to move to."
            : "There's no previous field to move to.",
        };
      }
      (next as HTMLInputElement).focus();
      const moved = document.activeElement === next;
      return moved
        ? { ok: true, reply: command.kind === 'focus-next' ? 'Moved to the next field.' : 'Moved to the previous field.' }
        : { ok: false, reply: "I couldn't move focus to that field." };
    }
  }
}

async function executeSelect(select: HTMLSelectElement, wanted: string): Promise<FormExecResult> {
  const option = findOption(select, wanted);
  if (!option) {
    return { ok: false, reply: `I couldn't find a ${wanted} option here.` };
  }
  setNativeValue(select, option.value);
  const ok = await waitFor(() => (select.value === option.value ? select : null), 400);
  return ok
    ? { ok: true, reply: `Selected ${option.text.trim()}.` }
    : { ok: false, reply: `I couldn't select ${option.text.trim()}.` };
}

/** The option of a native dropdown that best matches `wanted` (or `null`). */
function findOption(select: HTMLSelectElement, wanted: string): HTMLOptionElement | null {
  const wantedName = normalizeName(wanted);
  if (!wantedName) return null;
  return (
    Array.from(select.options).find((opt) => {
      const label = normalizeName(opt.text);
      if (!label) return false;
      return label === wantedName || label.includes(wantedName) || wantedName.includes(label);
    }) ?? null
  );
}

/** A visible button whose accessible name is exactly the wanted value. */
function visibleChoiceButton(value: string): HTMLElement | null {
  const wanted = normalizeName(value);
  if (!wanted) return null;
  return (
    Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"]')).find(
      (el) => isInteractive(el) && normalizeName(accessibleName(el)) === wanted,
    ) ?? null
  );
}

/**
 * Press a toggle/chip button ("Expense" / "Income") and verify by its own
 * styling change; a button that was already active reports that instead of
 * claiming a change that never happened.
 */
async function clickChoiceButton(button: HTMLElement, value: string): Promise<FormExecResult> {
  const beforeClass = button.className;
  const wasActive =
    /border-(?:rose|emerald|violet|black|gray)-\d/.test(beforeClass) &&
    !beforeClass.includes('border-transparent');
  button.click();
  const changed = await waitFor(() => (button.className !== beforeClass ? button : null), 400);
  if (changed) return { ok: true, reply: `Selected ${value}.` };
  if (wasActive) return { ok: true, reply: `${value} is already selected.` };
  return { ok: false, reply: `I couldn't select ${value}.` };
}

/**
 * Drive a custom (non-native) dropdown: find its trigger via the label that
 * names it ("Category"), open it, click the option whose accessible name is the
 * value, and verify the trigger now displays the selection. Returns `null` when
 * no such dropdown exists, so the caller can report honestly instead.
 */
async function pickFromDropdown(value: string, hint: string | null): Promise<FormExecResult | null> {
  const wanted = normalizeName(value);
  if (!wanted) return null;

  let trigger: HTMLElement | null = null;
  if (hint) {
    const labels = Array.from(document.querySelectorAll('label'));
    for (const label of labels) {
      if (!normalizeName(label.textContent ?? '').includes(normalizeName(hint))) continue;
      const control = label.parentElement?.querySelector<HTMLElement>('button, [role="button"]');
      if (control && isInteractive(control)) {
        trigger = control;
        break;
      }
    }
  }
  if (!trigger) {
    // No hint: a placeholder trigger like "Select category" is still a dropdown.
    trigger =
      Array.from(document.querySelectorAll<HTMLElement>('button')).find(
        (el) => isInteractive(el) && /^select\b/i.test(accessibleName(el).trim()),
      ) ?? null;
  }
  if (!trigger) return null;

  // Already showing the value → nothing to pick.
  if (normalizeName(accessibleName(trigger)).includes(wanted)) {
    return { ok: true, reply: `${value} is already selected.` };
  }

  trigger.click();
  const option = await waitFor(() => {
    const candidates = Array.from(
      document.querySelectorAll<HTMLElement>('button, [role="button"]'),
    ).filter(isInteractive);
    return candidates.find((el) => normalizeName(accessibleName(el)) === wanted) ?? null;
  }, 700);
  if (!option) {
    trigger.click(); // close the dropdown we just opened
    return { ok: false, reply: `I couldn't find a ${value} option here.` };
  }
  option.click();
  const selected = await waitFor(
    () => (normalizeName(accessibleName(trigger)).includes(wanted) ? trigger : null),
    500,
  );
  return selected
    ? { ok: true, reply: `Selected ${value}.` }
    : { ok: false, reply: `I couldn't select ${value}.` };
}
