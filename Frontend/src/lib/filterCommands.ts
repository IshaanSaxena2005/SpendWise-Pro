/**
 * Search / filter / sort voice commands for SAVI ("Search for groceries",
 * "Filter by Food", "Show this month's transactions", "Remove all filters").
 *
 * `matchFilterCommand` is pure and testable; `executeFilterCommand` drives the
 * real controls (search inputs, category selects, From/To date inputs, period
 * selects) and verifies the result before SAVI announces anything. When the
 * current page simply has no such control (amount filters, sorting), the
 * executor fails honestly instead of pretending — SAVI never claims a filter
 * was applied when nothing changed.
 *
 * Ordering matters in the dispatcher: this module runs *before* navigation so
 * "show today's transactions" applies a date filter instead of just routing to
 * the Transactions page, while "show my transactions" (no filter keyword)
 * returns `null` and still navigates.
 */

import { isInteractive, monthBoundsISO, setNativeValue, todayISO, waitFor } from './saviDom.ts';

export type DateRange = 'today' | 'yesterday' | 'this-month' | 'last-month' | 'this-year';

export type FilterCommand =
  | { kind: 'search'; query: string }
  | { kind: 'clear-search' }
  | { kind: 'category'; value: string }
  | { kind: 'type'; value: 'income' | 'expense' }
  | { kind: 'date-range'; range: DateRange }
  | { kind: 'amount-above'; value: number }
  | { kind: 'sort'; key: 'date' | 'amount'; dir: 'asc' | 'desc' }
  | { kind: 'reset-filters' };

export interface FilterExecResult {
  ok: boolean;
  /** What SAVI should say — including honest failures. */
  reply: string;
  /**
   * The control wasn't found here but might exist on the Transactions page —
   * the dispatcher may navigate there and retry once.
   */
  retryOnTransactions?: boolean;
}

const SEARCH = /^(?:please\s+)?(?:search(?:\s+for)?|find|look\s+for|look\s+up|query)\s+(.+)$/i;
const CLEAR_SEARCH =
  /^(?:please\s+)?clear\s+(?:the\s+)?search(?:\s+(?:box|input|field))?\s*[.!]?$/i;
const RESET_FILTERS =
  /^(?:please\s+)?(?:remove|clear|reset|drop)\s+(?:all\s+)?(?:the\s+)?(?:filters?|search\s+and\s+filters?)\s*[.!]?$/i;
const SORT =
  /\bsort\s+(?:by\s+)?(?:the\s+)?(newest|oldest|highest|lowest|date|amount|price|recent)(?:\s+(?:first|last|order|descending|ascending))?\b|\b(?:descending|ascending)\s+(?:by\s+)?(?:date|amount)/i;
const AMOUNT_ABOVE =
  /\b(?:above|over|more\s+than|greater\s+than|over\s+₹|over\s+rs)\s*₹?\s*([\d][\d,]*)/i;
const TYPE_ONLY = /^only\s+(income|expenses?)\b/i;
const DATE_WORDS: Array<[RegExp, DateRange]> = [
  [/\btoday'?s?\b|\b(?:on\s+)?today\b/, 'today'],
  [/\byesterday\b/, 'yesterday'],
  [/\bthis\s+month\b|\bcurrent\s+month\b/, 'this-month'],
  [/\blast\s+month\b|\bprevious\s+month\b/, 'last-month'],
  [/\bthis\s+year\b|\bcurrent\s+year\b|\byear'?s?\s+records\b/, 'this-year'],
];

/** Words that mark a "show …" utterance as a filter rather than navigation. */
const SHOW_FILTER_HINT =
  /\b(?:today|yesterday|this\s+month|last\s+month|this\s+year|only|above|over|more\s+than|greater\s+than|income|expenses?|records)\b/i;

function cleanQuery(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:my|the|all)\s+/i, '')
    .replace(/\s+(?:transactions?|records?|entries|items|list)$/i, '')
    .replace(/^(?:my|the)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Decide whether an utterance is a *search/filter/sort* command.
 *
 * @returns the command, or `null` so the utterance can continue to the
 *          navigation or AI pipelines ("show my transactions" → navigation).
 */
export function matchFilterCommand(transcript: string): FilterCommand | null {
  const text = String(transcript || '').trim();
  if (!text) return null;

  if (CLEAR_SEARCH.test(text)) return { kind: 'clear-search' };
  if (RESET_FILTERS.test(text)) return { kind: 'reset-filters' };

  const sort = text.match(SORT);
  if (sort) {
    const what = (sort[1] ?? '').toLowerCase();
    const explicitDesc = /\b(?:descending|newest|highest|recent)\b/.test(text);
    const explicitAsc = /\b(?:ascending|oldest|lowest)\b/.test(text);
    const key: 'date' | 'amount' = /\b(?:amount|price|highest|lowest)\b/.test(what) ? 'amount' : 'date';
    const dir: 'asc' | 'desc' =
      explicitAsc && !explicitDesc
        ? 'asc'
        : explicitDesc && !explicitAsc
          ? 'desc'
          : /\blowest\b|\boldest\b/.test(what)
            ? 'asc'
            : 'desc'; // "newest first" / "highest amount" / plain "sort by date"
    return { kind: 'sort', key, dir };
  }

  const above = text.match(AMOUNT_ABOVE);
  if (above) {
    const value = Number.parseInt(above[1].replace(/[,\s]/g, ''), 10);
    if (Number.isFinite(value)) return { kind: 'amount-above', value };
  }

  const search = text.match(SEARCH);
  if (search) {
    const query = cleanQuery(search[1]);
    // Questions and analysis phrases ("find out how much I spent") are not
    // searches — they must keep flowing to the AI pipeline.
    const SEARCH_BLOCK =
      /\b(?:how|much|many|what|why|when|where|who|which|out|kitna|kitne|kitni|spend|spent|spending|total|balance|did|does|do)\b/i;
    if (!query || SEARCH_BLOCK.test(query)) return null;
    if (!DATE_WORDS.some(([re]) => re.test(query)) && !TYPE_ONLY.test(query)) {
      return { kind: 'search', query };
    }
  }

  // "show …" with an explicit filter keyword → apply a filter, don't just route.
  const show = text.match(/^(?:please\s+)?show\s+(?:me\s+)?(?:only\s+)?(.+)$/i);
  if (show && SHOW_FILTER_HINT.test(show[1])) {
    const rest = show[1];
    const type = rest.match(TYPE_ONLY);
    if (type) return { kind: 'type', value: type[1].toLowerCase().startsWith('in') ? 'income' : 'expense' };
    const onlyIncome = /^only\s+income\b/i.test(rest);
    if (onlyIncome) return { kind: 'type', value: 'income' };
    for (const [re, range] of DATE_WORDS) {
      if (re.test(rest)) return { kind: 'date-range', range };
    }
    const cat = rest.match(/^(?:the\s+)?category\s+(.+)$/i);
    if (cat) return { kind: 'category', value: cat[1].trim() };
    const aboveRest = rest.match(AMOUNT_ABOVE);
    if (aboveRest) {
      const value = Number.parseInt(aboveRest[1].replace(/[,\s]/g, ''), 10);
      if (Number.isFinite(value)) return { kind: 'amount-above', value };
    }
    const typeRest = rest.match(/^(income|expenses?)\b/i);
    if (typeRest) return { kind: 'type', value: typeRest[1].toLowerCase().startsWith('in') ? 'income' : 'expense' };
    return null;
  }

  // "filter by Food" / "filter by last month" / "filter by income".
  const filterBy = text.match(/^(?:please\s+)?filter\s+(?:by\s+|on\s+|to\s+)?(.+)$/i);
  if (filterBy) {
    const rest = filterBy[1].trim();
    for (const [re, range] of DATE_WORDS) {
      if (re.test(rest)) return { kind: 'date-range', range };
    }
    const type = rest.match(/^(income|expenses?)\b/i);
    if (type) return { kind: 'type', value: type[1].toLowerCase().startsWith('in') ? 'income' : 'expense' };
    const aboveRest = rest.match(AMOUNT_ABOVE);
    if (aboveRest) {
      const value = Number.parseInt(aboveRest[1].replace(/[,\s]/g, ''), 10);
      if (Number.isFinite(value)) return { kind: 'amount-above', value };
    }
    const cat = rest.match(/^(?:the\s+)?category\s+(.+)$/i);
    return { kind: 'category', value: (cat ? cat[1] : rest).trim() };
  }

  return null;
}

// ── Execution ────────────────────────────────────────────────────────────────

function findSearchInput(): HTMLInputElement | null {
  const selectors = [
    'input[type="search"]',
    'input[aria-label*="search" i]',
    'input[placeholder*="search" i]',
  ];
  for (const selector of selectors) {
    const el = Array.from(document.querySelectorAll<HTMLInputElement>(selector)).find(isInteractive);
    if (el) return el;
  }
  return null;
}

function visibleDateInputs(): HTMLInputElement[] {
  return Array.from(document.querySelectorAll<HTMLInputElement>('input[type="date"]')).filter(
    (el) => isInteractive(el),
  );
}

function visibleSelects(): HTMLSelectElement[] {
  return Array.from(document.querySelectorAll<HTMLSelectElement>('select')).filter((el) =>
    isInteractive(el),
  );
}

function selectWithValue(wanted: string): { select: HTMLSelectElement; option: HTMLOptionElement } | null {
  const wantedName = wanted.toLowerCase().trim();
  for (const select of visibleSelects()) {
    const option = Array.from(select.options).find((opt) => {
      const label = opt.text.toLowerCase().trim();
      return label === wantedName || label.includes(wantedName) || wantedName.includes(label);
    });
    if (option) return { select, option };
  }
  return null;
}

function countResultRows(): number | null {
  const rows = Array.from(document.querySelectorAll('table tbody tr'));
  if (rows.length === 0) return null;
  return rows.filter((row) => row.querySelectorAll('td').length > 1).length;
}

function describeRange(range: DateRange): { from: string; to: string; label: string } {
  const today = todayISO();
  switch (range) {
    case 'today':
      return { from: today, to: today, label: 'today' };
    case 'yesterday':
      return { from: todayISO(-1), to: todayISO(-1), label: 'yesterday' };
    case 'this-month': {
      const b = monthBoundsISO(0);
      return { ...b, label: 'this month' };
    }
    case 'last-month': {
      const b = monthBoundsISO(-1);
      return { ...b, label: 'last month' };
    }
    case 'this-year':
      return { from: `${new Date().getFullYear()}-01-01`, to: today, label: 'this year' };
  }
}

/**
 * Run a search/filter/sort command against the live DOM, verifying every
 * change. Failures are honest and, when the control might live on the
 * Transactions page, flagged so the dispatcher can navigate and retry once.
 */
export async function executeFilterCommand(command: FilterCommand): Promise<FilterExecResult> {
  if (typeof document === 'undefined') return { ok: false, reply: 'I cannot do that right now.' };

  switch (command.kind) {
    case 'search': {
      // Give React a moment when we just navigated to the page.
      const input = await waitFor(findSearchInput, 1000);
      if (!input) {
        return { ok: false, reply: "I couldn't find a search box on this page.", retryOnTransactions: true };
      }
      input.focus();
      setNativeValue(input, command.query);
      const confirmed = await waitFor(() => (input.value === command.query ? input : null), 500);
      if (!confirmed) return { ok: false, reply: "I couldn't type into the search box." };
      await new Promise((resolve) => window.setTimeout(resolve, 250)); // let the list re-render
      const rows = countResultRows();
      if (rows === null) return { ok: true, reply: `Searched for ${command.query}.` };
      if (rows === 0) return { ok: true, reply: `No results match ${command.query}.` };
      return {
        ok: true,
        reply: `Found ${rows} result${rows === 1 ? '' : 's'} for ${command.query}.`,
      };
    }

    case 'clear-search': {
      const input = findSearchInput();
      if (!input || input.value === '') return { ok: true, reply: 'The search box is already empty.' };
      const clearButton = Array.from(document.querySelectorAll<HTMLElement>('button')).find(
        (el) => isInteractive(el) && /clear search/i.test(el.getAttribute('aria-label') ?? ''),
      );
      if (clearButton) clearButton.click();
      else setNativeValue(input, '');
      const cleared = await waitFor(() => (input.value === '' ? input : null), 500);
      return cleared
        ? { ok: true, reply: 'Search cleared.' }
        : { ok: false, reply: "I couldn't clear the search box." };
    }

    case 'category': {
      const match = selectWithValue(command.value);
      if (!match) {
        return {
          ok: false,
          reply: `I couldn't find a ${command.value} filter on this page.`,
          retryOnTransactions: true,
        };
      }
      const { select, option } = match;
      setNativeValue(select, option.value);
      const ok = await waitFor(() => (select.value === option.value ? select : null), 500);
      return ok
        ? { ok: true, reply: `Filtered by ${option.text.trim()}.` }
        : { ok: false, reply: `I couldn't apply the ${command.value} filter.` };
    }

    case 'type': {
      const wanted = command.value === 'income' ? 'income' : 'expense';
      const match = selectWithValue(wanted);
      if (!match) {
        return {
          ok: false,
          reply: `I couldn't find a ${command.value} filter on this page.`,
          retryOnTransactions: true,
        };
      }
      const { select, option } = match;
      setNativeValue(select, option.value);
      const ok = await waitFor(() => (select.value === option.value ? select : null), 500);
      return ok
        ? { ok: true, reply: `Showing only ${command.value} entries.` }
        : { ok: false, reply: `I couldn't apply the ${command.value} filter.` };
    }

    case 'date-range': {
      const range = describeRange(command.range);
      const dates = visibleDateInputs();
      if (dates.length >= 2) {
        setNativeValue(dates[0], range.from);
        setNativeValue(dates[1], range.to);
        const ok = await waitFor(
          () => (dates[0].value === range.from && dates[1].value === range.to ? dates : null),
          500,
        );
        if (ok) return { ok: true, reply: `Showing records from ${range.from} to ${range.to}.` };
        return { ok: false, reply: "I couldn't apply the date filter." };
      }
      // Fall back to a period dropdown ("This Month", "This Year", …).
      const periodLabels: Record<DateRange, string[]> = {
        today: ['today'],
        yesterday: ['yesterday'],
        'this-month': ['this month', 'current month'],
        'last-month': ['last month', 'previous month'],
        'this-year': ['this year', 'current year'],
      };
      const wanted = periodLabels[command.range].find((label) => selectWithValue(label));
      if (wanted) {
        const match = selectWithValue(wanted);
        if (match) {
          const { select, option } = match;
          setNativeValue(select, option.value);
          const ok = await waitFor(() => (select.value === option.value ? select : null), 500);
          if (ok) return { ok: true, reply: `Showing ${range.label} records.` };
        }
      }
      return {
        ok: false,
        reply: `I couldn't find a ${range.label} date filter on this page.`,
        retryOnTransactions: true,
      };
    }

    case 'amount-above':
      // No amount-filter control exists anywhere in the app — say so plainly.
      return { ok: false, reply: 'Amount filtering is not available on this page yet.' };

    case 'sort':
      // No sort control exists anywhere in the app — say so plainly.
      return { ok: false, reply: 'Sorting is not available on this page yet.' };

    case 'reset-filters': {
      let touched = 0;
      const input = findSearchInput();
      if (input && input.value !== '') {
        setNativeValue(input, '');
        touched += 1;
      }
      for (const select of visibleSelects()) {
        const allOption = Array.from(select.options).find((opt) => /^all\b/i.test(opt.text.trim()));
        if (allOption && select.value !== allOption.value) {
          setNativeValue(select, allOption.value);
          touched += 1;
        }
      }
      for (const date of visibleDateInputs()) {
        if (date.value !== '') {
          setNativeValue(date, '');
          touched += 1;
        }
      }
      await new Promise((resolve) => window.setTimeout(resolve, 250));
      if (touched === 0) return { ok: true, reply: 'There are no active filters to clear.' };
      const stillActive =
        (input?.value ?? '') !== '' ||
        visibleSelects().some((s) => /^all\b/i.test(s.options[0]?.text ?? '') && s.value !== s.options[0]?.value) ||
        visibleDateInputs().some((d) => d.value !== '');
      return stillActive
        ? { ok: false, reply: "I couldn't clear every filter." }
        : { ok: true, reply: 'All filters cleared.' };
    }
  }
}
