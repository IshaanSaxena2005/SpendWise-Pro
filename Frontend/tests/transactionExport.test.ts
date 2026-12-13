import test from 'node:test';
import assert from 'node:assert/strict';
import type { Workbook, Worksheet } from 'exceljs';
import type { Transaction } from '../src/lib/api.ts';
import {
  TRANSACTION_EXPORT_COLUMNS,
  buildTransactionCSV,
  buildTransactionRows,
  buildTransactionWorkbook,
  toISODate,
} from '../src/lib/transactionExport.ts';

/**
 * Transaction export contract (CSV + Excel).
 *
 * Both formats are produced by the same row builder, so these tests lock down
 * the six-column structure once and then verify the two files cannot drift
 * apart: same transactions, same values, only the container differs.
 */

// ── fixtures ────────────────────────────────────────────────────────────────

let nextId = 1;

function makeTransaction(overrides: Partial<Transaction> = {}): Transaction {
  return {
    id: nextId++,
    user_id: 1,
    category_id: 10,
    category_name: 'Bills',
    amount: 176,
    expense_date: '2026-11-30',
    note: 'Water Can',
    transaction_type: 'expense',
    created_at: '2026-11-30T00:00:00.000Z',
    updated_at: '2026-11-30T00:00:00.000Z',
    ...overrides,
  };
}

/** Minimal RFC 4180 reader so assertions can parse real CSV output. */
function parseCSV(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < csv.length; i++) {
    const char = csv[i];
    if (inQuotes) {
      if (char === '"') {
        if (csv[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\r' && csv[i + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i++;
    } else if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += char;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

async function loadExcelJS(): Promise<typeof import('exceljs')> {
  const mod = await import('exceljs');
  if (mod.Workbook) return mod;
  return (mod as unknown as { default?: typeof import('exceljs') }).default ?? mod;
}

/** Round-trip a workbook through a real .xlsx file and return its sheet. */
async function roundTripSheet(workbook: Workbook): Promise<Worksheet> {
  const ExcelJS = await loadExcelJS();
  const buffer = await workbook.xlsx.writeBuffer();
  const reopened = new ExcelJS.Workbook();
  await reopened.xlsx.load(buffer);
  return reopened.getWorksheet('Transactions');
}

/** Cell value rendered the way the exported file presents it. */
function cellToText(value: unknown): string {
  if (value == null) return '';
  if (value instanceof Date) {
    const year = value.getUTCFullYear();
    const month = String(value.getUTCMonth() + 1).padStart(2, '0');
    const day = String(value.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  return String(value);
}

function sheetRows(sheet: Worksheet): string[][] {
  const rows: string[][] = [];
  sheet.eachRow((row) => {
    const cells: string[] = [];
    for (let column = 1; column <= TRANSACTION_EXPORT_COLUMNS.length; column++) {
      cells.push(cellToText(row.getCell(column).value));
    }
    rows.push(cells);
  });
  return rows;
}

// ── 1–2. income and expense exports ─────────────────────────────────────────

test('exports an income transaction with all six columns', () => {
  const income = makeTransaction({
    expense_date: '2026-11-29',
    transaction_type: 'income',
    category_name: 'Income',
    amount: 5000,
    note: 'Freelance Payment',
    notes: 'Project payment',
  });

  const rows = buildTransactionRows([income]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], [
    '2026-11-29',
    'Income',
    'Freelance Payment',
    'Income',
    5000,
    'Project payment',
  ]);

  const csvRows = parseCSV(buildTransactionCSV([income]));
  assert.deepEqual(csvRows[0], [...TRANSACTION_EXPORT_COLUMNS]);
  assert.deepEqual(csvRows[1], ['2026-11-29', 'Income', 'Freelance Payment', 'Income', '5000', 'Project payment']);
});

test('exports an expense transaction with all six columns', () => {
  const expense = makeTransaction({
    expense_date: '2026-11-28',
    category_name: 'Food',
    amount: 195,
    note: 'Momos',
    notes: 'Shared with friend',
  });

  const csvRows = parseCSV(buildTransactionCSV([expense]));
  assert.deepEqual(csvRows[0], [...TRANSACTION_EXPORT_COLUMNS]);
  assert.deepEqual(csvRows[1], ['2026-11-28', 'Expense', 'Momos', 'Food', '195', 'Shared with friend']);
});

// ── 3. Type column ──────────────────────────────────────────────────────────

test('Type comes from the stored transaction type, never from category or description', () => {
  const incomeInBillsCategory = makeTransaction({
    transaction_type: 'income',
    category_name: 'Bills',
    note: 'Expense reimbursement',
  });
  const expenseInSalaryCategory = makeTransaction({
    transaction_type: 'expense',
    category_name: 'Salary',
    note: 'Salary withdrawal',
  });

  const rows = buildTransactionRows([incomeInBillsCategory, expenseInSalaryCategory]);
  assert.equal(rows[0][1], 'Income');
  assert.equal(rows[1][1], 'Expense');

  const csvRows = parseCSV(buildTransactionCSV([incomeInBillsCategory, expenseInSalaryCategory]));
  assert.equal(csvRows[0][1], 'Type');
  assert.deepEqual(
    csvRows.slice(1).map((row) => row[1]),
    ['Income', 'Expense'],
  );
});

// ── 4. positive amounts ─────────────────────────────────────────────────────

test('amounts are always exported as positive numbers for both types', () => {
  const income = makeTransaction({ transaction_type: 'income', amount: 5000 });
  const expense = makeTransaction({ amount: 176 });
  const negative = makeTransaction({ amount: -42.5 });

  const rows = buildTransactionRows([income, expense, negative]);
  for (const row of rows) {
    assert.equal(typeof row[4], 'number');
    assert.ok(Number(row[4]) > 0, `amount must be positive, got ${String(row[4])}`);
    assert.ok(!/^[+-]/.test(String(row[4])), 'no sign may prefix an amount');
  }
  assert.equal(rows[0][4], 5000);
  assert.equal(rows[1][4], 176);
  assert.equal(rows[2][4], 42.5);

  // The stored amount is never rewritten — only the exported copy is signed.
  assert.equal(negative.amount, -42.5);
});

// ── 5. empty Notes ──────────────────────────────────────────────────────────

test('a transaction without notes exports an empty Notes cell', () => {
  const withoutNotes = makeTransaction({ note: 'Water Can' });
  assert.equal(withoutNotes.notes, undefined);

  const rows = buildTransactionRows([withoutNotes]);
  assert.equal(rows[0][5], '');

  const csvRows = parseCSV(buildTransactionCSV([withoutNotes]));
  assert.equal(csvRows[1][5], '');
  // The raw CSV keeps a real (empty) quoted field rather than the description.
  assert.ok(
    buildTransactionCSV([withoutNotes]).trimEnd().endsWith('"176",""'),
    'the Notes field must be an empty quoted cell at the end of the row',
  );
});

// ── 6. Description vs Notes ─────────────────────────────────────────────────

test('Description and Notes keep their own distinct values', () => {
  const transaction = makeTransaction({
    note: 'Water Can',
    notes: 'Shared with friend',
  });

  const [row] = buildTransactionRows([transaction]);
  assert.equal(row[2], 'Water Can');
  assert.equal(row[5], 'Shared with friend');
  assert.notEqual(row[2], row[5]);

  // The description is never copied into Notes for any fixture.
  const csvRows = parseCSV(buildTransactionCSV([transaction]));
  assert.equal(csvRows[1][2], 'Water Can');
  assert.equal(csvRows[1][5], 'Shared with friend');
});

// ── 7. ISO dates ────────────────────────────────────────────────────────────

test('dates are exported as ISO YYYY-MM-DD without timezone shifts', () => {
  assert.equal(toISODate('2026-11-30'), '2026-11-30');

  // mysql2 returns DATE columns as a Date at local midnight; serialising it
  // must still export the same calendar day in any timezone.
  const localMidnight = new Date(2026, 10, 30);
  assert.equal(toISODate(localMidnight.toISOString()), '2026-11-30');

  // Invalid or missing input never produces a bogus date.
  assert.equal(toISODate('2026-02-30'), '');
  assert.equal(toISODate('not-a-date'), '');
  assert.equal(toISODate(''), '');
  assert.equal(toISODate(null), '');
  assert.equal(toISODate(undefined), '');

  const rows = buildTransactionRows([
    makeTransaction({ expense_date: '2026-11-30' }),
    makeTransaction({ expense_date: localMidnight.toISOString() }),
  ]);
  assert.deepEqual(
    rows.map((row) => row[0]),
    ['2026-11-30', '2026-11-30'],
  );
});

// ── 8. Unicode ──────────────────────────────────────────────────────────────

test('Unicode descriptions and notes survive the CSV export', () => {
  const transaction = makeTransaction({
    note: 'स्विगी ऑर्डर 🍜',
    notes: 'दोस्तों के साथ — ₹450',
    category_name: 'खाना',
  });

  const [row] = buildTransactionRows([transaction]);
  assert.equal(row[2], 'स्विगी ऑर्डर 🍜');
  assert.equal(row[5], 'दोस्तों के साथ — ₹450');
  assert.equal(row[3], 'खाना');

  const csvRows = parseCSV(buildTransactionCSV([transaction]));
  assert.equal(csvRows[1][2], 'स्विगी ऑर्डर 🍜');
  assert.equal(csvRows[1][5], 'दोस्तों के साथ — ₹450');
});

// ── 9. CSV escaping ─────────────────────────────────────────────────────────

test('commas and quotation marks are escaped correctly in CSV fields', () => {
  const transaction = makeTransaction({
    note: 'He said "hi", then left',
    notes: 'Line with, a comma',
  });

  const csv = buildTransactionCSV([transaction]);
  // Internal quotes are doubled and the field is quoted as a whole.
  assert.ok(csv.includes('"He said ""hi"", then left"'));
  assert.ok(csv.includes('"Line with, a comma"'));

  const csvRows = parseCSV(csv);
  assert.equal(csvRows[1][2], 'He said "hi", then left');
  assert.equal(csvRows[1][5], 'Line with, a comma');
});

// ── 10. XLSX column order + cross-format consistency ────────────────────────

test('XLSX has the same six columns and identical values as the CSV', async () => {
  const transactions = [
    makeTransaction({
      expense_date: '2026-11-30',
      category_name: 'Bills',
      amount: 176,
      note: 'Water Can',
      notes: '',
    }),
    makeTransaction({
      expense_date: '2026-11-29',
      transaction_type: 'income',
      category_name: 'Income',
      amount: 5000,
      note: 'Freelance Payment',
      notes: 'Project payment',
    }),
    makeTransaction({
      expense_date: '2026-11-28',
      category_name: 'Food',
      amount: 195.5,
      note: 'Momos, extra cheese',
      notes: 'Shared with "friend"',
    }),
  ];

  const workbook = await buildTransactionWorkbook(transactions);
  const sheet = await roundTripSheet(workbook);
  const xlsxRows = sheetRows(sheet);
  const csvRows = parseCSV(buildTransactionCSV(transactions));

  // Same header, same row count — nothing missing, nothing duplicated.
  assert.deepEqual(xlsxRows[0], [...TRANSACTION_EXPORT_COLUMNS]);
  assert.equal(xlsxRows.length, csvRows.length);
  assert.equal(xlsxRows.length, transactions.length + 1);
  assert.deepEqual(xlsxRows, csvRows);

  // Amount cells stay numeric in Excel (not text), the Type column stays text.
  const amountCell = sheet.getRow(2).getCell(5);
  assert.equal(typeof amountCell.value, 'number');
  assert.equal(sheet.getRow(2).getCell(2).value, 'Expense');
  assert.equal(sheet.getRow(3).getCell(2).value, 'Income');

  // Empty Notes cells are genuinely empty — not "", not the description.
  const emptyNotes = sheet.getRow(2).getCell(6);
  assert.ok(emptyNotes.value == null, `expected an empty Notes cell, got ${JSON.stringify(emptyNotes.value)}`);
  assert.notEqual(emptyNotes.value, sheet.getRow(2).getCell(3).value);
});

// ── 11. XLSX date formatting and column widths ──────────────────────────────

test('XLSX stores real Excel dates with a readable format and a wide Date column', async () => {
  const workbook = await buildTransactionWorkbook([
    makeTransaction({ expense_date: '2026-11-30' }),
  ]);
  const sheet = await roundTripSheet(workbook);

  const dateCell = sheet.getRow(2).getCell(1);
  assert.ok(dateCell.value instanceof Date, 'date cells must hold a real date value');
  assert.equal(dateCell.numFmt, 'yyyy-mm-dd');
  assert.equal(cellToText(dateCell.value), '2026-11-30');

  // Wide enough for `YYYY-MM-DD`, so Excel can never collapse it to #######.
  const dateWidth = Number(sheet.getColumn(1).width);
  assert.ok(dateWidth >= 10, `Date column width ${dateWidth} is too narrow`);

  // Every column is fitted to its contents (no zero/auto widths left behind).
  for (let column = 1; column <= TRANSACTION_EXPORT_COLUMNS.length; column++) {
    const width = Number(sheet.getColumn(column).width);
    assert.ok(Number.isFinite(width) && width >= 10, `column ${column} width is ${width}`);
  }

  // Amount formatting: numeric with two decimals where necessary.
  const amountCell = sheet.getRow(2).getCell(5);
  assert.equal(typeof amountCell.value, 'number');
  assert.equal(amountCell.numFmt, '0.00');
});

// ── 12. filters, frozen header, bold header ─────────────────────────────────

test('XLSX freezes the header row, bolds it and enables filters on all six columns', async () => {
  const all = [
    makeTransaction({ expense_date: '2026-11-01', amount: 100, note: 'November bill' }),
    makeTransaction({ expense_date: '2026-10-05', amount: 200, note: 'October bill' }),
  ];
  // The caller passes the transactions its active filters already selected —
  // the export must respect exactly that selection.
  const filtered = all.filter((t) => t.expense_date.startsWith('2026-11'));

  const workbook = await buildTransactionWorkbook(filtered);
  const sheet = await roundTripSheet(workbook);
  const rows = sheetRows(sheet);

  assert.equal(rows.length, 2, 'only the filtered transaction may be exported');
  assert.equal(rows[1][2], 'November bill');
  assert.ok(
    !rows.some((row) => row.includes('October bill')),
    'transactions outside the active filter must not leak into the export',
  );

  // Frozen first row.
  const view = (sheet.views ?? [])[0];
  assert.equal(view?.state, 'frozen');
  assert.equal(Number(view?.ySplit), 1);

  // Bold header.
  assert.equal(sheet.getRow(1).getCell(1).font?.bold, true);
  assert.equal(sheet.getRow(1).getCell(6).font?.bold, true);

  // Filters across all six columns. exceljs reports the range either as an
  // A1-style string or as the { from, to } object it was written with.
  const autoFilter = sheet.autoFilter as unknown;
  assert.ok(autoFilter, 'the sheet must declare an autofilter');
  const ref =
    typeof autoFilter === 'string'
      ? autoFilter
      : (() => {
          const range = autoFilter as {
            from: { row: number; column: number };
            to: { row: number; column: number };
          };
          const columnLetter = (n: number) => String.fromCharCode(64 + n);
          return `${columnLetter(range.from.column)}${range.from.row}:${columnLetter(range.to.column)}${range.to.row}`;
        })();
  assert.equal(ref, 'A1:F1');
});

// ── 13. empty export ────────────────────────────────────────────────────────

test('exporting no transactions produces a header-only file in both formats', async () => {
  const csv = buildTransactionCSV([]);
  const csvRows = parseCSV(csv);
  assert.deepEqual(csvRows, [[...TRANSACTION_EXPORT_COLUMNS]]);

  const workbook = await buildTransactionWorkbook([]);
  const sheet = await roundTripSheet(workbook);
  const rows = sheetRows(sheet);
  assert.deepEqual(rows, [[...TRANSACTION_EXPORT_COLUMNS]]);
});

// ── 14. user data isolation ─────────────────────────────────────────────────

test('an export only ever contains the transactions it is given (user isolation)', () => {
  const mine = [
    makeTransaction({ user_id: 1, note: 'My groceries', amount: 420 }),
    makeTransaction({ user_id: 1, note: 'My salary', transaction_type: 'income', amount: 90000 }),
  ];
  const theirs = [
    makeTransaction({ user_id: 2, note: 'Their rent', amount: 15000 }),
    makeTransaction({ user_id: 2, note: 'Their refund', transaction_type: 'income', amount: 700 }),
  ];

  // `getExpenses` is already scoped to the authenticated user; the export must
  // not add, merge or re-discover anything beyond the rows it receives.
  const myRows = buildTransactionRows(mine);
  assert.equal(myRows.length, mine.length);
  const serialized = JSON.stringify(myRows);
  assert.ok(!serialized.includes('Their rent'));
  assert.ok(!serialized.includes('Their refund'));
  assert.ok(myRows.every((row) => row.length === TRANSACTION_EXPORT_COLUMNS.length));

  const theirCsv = parseCSV(buildTransactionCSV(theirs));
  assert.equal(theirCsv.length, theirs.length + 1);
  assert.ok(theirCsv.slice(1).every((row) => !serialized.includes(row[2] ?? '')));
  assert.deepEqual(
    theirCsv.slice(1).map((row) => row[2]),
    ['Their rent', 'Their refund'],
  );
});
