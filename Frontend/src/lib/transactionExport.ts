/**
 * Shared transaction-export logic for BOTH download formats (CSV and Excel).
 *
 * Everything that decides what a transaction exports as lives here so the two
 * files can never drift apart:
 *
 *  - fixed column order: Date, Type, Description, Category, Amount, Notes
 *  - dates always ISO `YYYY-MM-DD` (e.g. `2026-11-30`), never shifted by the
 *    viewer's timezone and never rendered as Excel's `#######`
 *  - Type comes from the stored `transaction_type` ('income' | 'expense') —
 *    never inferred from the category or description
 *  - amounts are always positive numbers; no +/− signs anywhere
 *  - Notes is the separate notes field only: empty when the transaction has
 *    none, and NEVER a copy of the Description
 *
 * `getExpenses` returns only the authenticated user's rows, so an export built
 * here contains exactly the transactions it is handed (callers pass the list
 * they are already showing, filters included).
 */
import type { Workbook } from 'exceljs';
import { toCSV } from './csvExport.ts';
import type { Transaction } from './api';

/** Final export column order — Date, Type, Description, Category, Amount, Notes. */
export const TRANSACTION_EXPORT_COLUMNS = [
  'Date',
  'Type',
  'Description',
  'Category',
  'Amount',
  'Notes',
] as const;

/** One exported transaction as raw cell values (date already ISO-formatted). */
export type TransactionExportRow = (string | number)[];

export interface TransactionExportOptions {
  /**
   * Fallback category-name lookup for callers whose rows may not carry
   * `category_name` (defaults to the field the API returns).
   */
  getCategoryName?: (transaction: Transaction) => string;
}

const PLAIN_ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Excel can't render a date narrower than its own `YYYY-MM-DD` text. */
const MIN_COLUMN_WIDTH = 10;
const MAX_COLUMN_WIDTH = 60;
const DATE_NUM_FMT = 'yyyy-mm-dd';
const AMOUNT_NUM_FMT = '0.00';

type ExcelJSNamespace = typeof import('exceljs');

/**
 * exceljs ships as CommonJS: Node's ESM interop exposes it as `default` while
 * bundlers hand back the named exports directly — support both shapes.
 */
async function loadExcelJS(): Promise<ExcelJSNamespace> {
  const mod = await import('exceljs');
  if (mod.Workbook) return mod;
  return (mod as unknown as { default?: ExcelJSNamespace }).default ?? mod;
}

/**
 * Format any transaction date as ISO `YYYY-MM-DD` without timezone shifts.
 *
 * - `2026-11-30` is passed through (validated as a real calendar date).
 * - Anything else (e.g. the serialised local-midnight `Date` that mysql2
 *   returns for DATE columns) is reduced to the **local** calendar day, which
 *   is exactly what the rest of the app displays for that transaction.
 * - Unparseable input yields an empty cell rather than a bogus date.
 */
export function toISODate(value: string | null | undefined): string {
  if (value == null) return '';
  const raw = String(value).trim();
  if (!raw) return '';

  const plain = PLAIN_ISO_DATE.exec(raw);
  if (plain) {
    const [, yearText, monthText, dayText] = plain;
    const year = Number(yearText);
    const month = Number(monthText);
    const day = Number(dayText);
    // Round-trip through Date.UTC to reject impossible dates (2026-02-30).
    const probe = new Date(Date.UTC(year, month - 1, day));
    const isValid =
      probe.getUTCFullYear() === year &&
      probe.getUTCMonth() === month - 1 &&
      probe.getUTCDate() === day;
    return isValid ? `${yearText}-${monthText}-${dayText}` : '';
  }

  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return '';
  const year = parsed.getFullYear();
  const month = String(parsed.getMonth() + 1).padStart(2, '0');
  const day = String(parsed.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** `Income` or `Expense`, straight from the stored transaction type. */
export function transactionTypeLabel(
  transaction: Pick<Transaction, 'transaction_type'>,
): 'Income' | 'Expense' {
  return transaction.transaction_type === 'income' ? 'Income' : 'Expense';
}

/** Amounts are always exported as positive numbers, rounded to 2 decimals. */
export function toPositiveAmount(amount: unknown): number {
  const numeric = Math.abs(Number(amount));
  if (!Number.isFinite(numeric)) return 0;
  return Math.round(numeric * 100) / 100;
}

/** The user's notes, or an empty string — never the description. */
export function transactionNotes(transaction: Pick<Transaction, 'notes'>): string {
  return transaction.notes ?? '';
}

/** The transaction's description (stored in `note`), or an empty string. */
export function transactionDescription(transaction: Pick<Transaction, 'note'>): string {
  return transaction.note ?? '';
}

/**
 * Build the six-column rows shared by the CSV and XLSX exports.
 * Rows are produced in the order of `TRANSACTION_EXPORT_COLUMNS`.
 */
export function buildTransactionRows(
  transactions: readonly Transaction[],
  options: TransactionExportOptions = {},
): TransactionExportRow[] {
  const getCategoryName =
    options.getCategoryName ?? ((transaction: Transaction) => transaction.category_name ?? '');

  return transactions.map((transaction) => [
    toISODate(transaction.expense_date),
    transactionTypeLabel(transaction),
    transactionDescription(transaction),
    getCategoryName(transaction) ?? '',
    toPositiveAmount(transaction.amount),
    transactionNotes(transaction),
  ]);
}

/** Serialize the given transactions as the six-column CSV file contents. */
export function buildTransactionCSV(
  transactions: readonly Transaction[],
  options: TransactionExportOptions = {},
): string {
  return toCSV([...TRANSACTION_EXPORT_COLUMNS], buildTransactionRows(transactions, options));
}

/** Convert an ISO `YYYY-MM-DD` string into a timezone-safe Excel date value. */
function toExcelDate(isoDate: string): Date | null {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!parts) return null;
  const [, year, month, day] = parts;
  // Excel serial dates carry no timezone, so anchor at UTC midnight: the value
  // round-trips to exactly this calendar day wherever the workbook is opened.
  return new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
}

/**
 * Fit each column to its widest cell (headers included), padded so Excel never
 * clips the last character. The floor of 10 characters keeps the Date column
 * wide enough for `YYYY-MM-DD`, so Excel cannot collapse it into `#######`.
 */
function fitColumnWidths(rows: readonly TransactionExportRow[]): number[] {
  return TRANSACTION_EXPORT_COLUMNS.map((header, index) => {
    let widest = [...header].length;
    for (const row of rows) {
      const text = row[index] == null ? '' : String(row[index]);
      widest = Math.max(widest, [...text].length);
    }
    return Math.min(Math.max(widest + 2, MIN_COLUMN_WIDTH), MAX_COLUMN_WIDTH);
  });
}

/**
 * Build the formatted Excel workbook for the given transactions.
 *
 * Formatting (deliberately restrained): bold header, frozen first row, filters
 * over all six columns, ISO-formatted real date cells, numeric Amount cells
 * with two decimals, and genuinely empty Notes cells.
 */
export async function buildTransactionWorkbook(
  transactions: readonly Transaction[],
  options: TransactionExportOptions = {},
): Promise<Workbook> {
  const ExcelJS = await loadExcelJS();
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Transactions', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  const rows = buildTransactionRows(transactions, options);

  const headerRow = sheet.addRow([...TRANSACTION_EXPORT_COLUMNS]);
  headerRow.eachCell((cell) => {
    cell.font = { bold: true };
  });

  for (const row of rows) {
    const [isoDate, type, description, category, amount, notes] = row;
    const dataRow = sheet.addRow([
      toExcelDate(String(isoDate)),
      type,
      description,
      category,
      amount,
      notes === '' ? null : notes,
    ]);
    // Real Excel dates with an explicit format — never `#######`.
    dataRow.getCell(1).numFmt = DATE_NUM_FMT;
    // Amount stays a positive numeric value shown with two decimals.
    dataRow.getCell(5).numFmt = AMOUNT_NUM_FMT;
  }

  // Filters over all six columns (header row only — Excel extends the range).
  sheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: TRANSACTION_EXPORT_COLUMNS.length },
  };

  fitColumnWidths(rows).forEach((width, index) => {
    sheet.getColumn(index + 1).width = width;
  });

  return workbook;
}

/** Trigger a browser download of the workbook as an `.xlsx` file. */
export async function downloadXLSX(filename: string, workbook: Workbook): Promise<void> {
  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buffer as BlobPart], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
