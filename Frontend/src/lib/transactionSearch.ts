/**
 * Shared transaction search predicates.
 *
 * The Transactions page and the History page load the user's full transaction
 * set (the APIs have no server-side pagination) and filter it in memory, so
 * search is applied client-side. The matching rule lives here so every box
 * behaves identically:
 *   - case-insensitive
 *   - partial / substring match
 *   - plural-insensitive: "grocery" matches the category "Groceries"
 *     (a plain substring check fails — "groceries" does not contain "grocery")
 *
 * Three predicates are exported:
 *   - matchesTransactionSearch   — name OR category (Transactions page box)
 *   - matchesTransactionName     — description only (History page name box)
 *   - matchesTransactionCategory — category only (History page category box)
 *
 * The canonical description column is `note` — there is no `title` column in
 * the `expenses` table, so `title` is intentionally not consulted here.
 */

/**
 * Every plural spelling of a word: the word itself plus stems like
 * "groceries" → "grocery" / "groceri", "vegetables" → "vegetable",
 * "boxes" → "box". Short stems are skipped so tiny queries ("as") cannot
 * match unrelated words ("cat").
 */
function stemCandidates(word: string): string[] {
  const candidates = [word];
  const add = (stem: string) => {
    if (stem.length >= 3 && !candidates.includes(stem)) candidates.push(stem);
  };
  if (word.endsWith('ies') && word.length > 3) add(`${word.slice(0, -3)}y`);
  if (word.endsWith('es') && word.length > 2) add(word.slice(0, -2));
  if (word.endsWith('s') && word.length > 1) add(word.slice(0, -1));
  return candidates;
}

/** One query token matches one text word (substring, plural-tolerant). */
function wordMatches(word: string, token: string): boolean {
  if (word.includes(token)) return true;
  // The text word carries the plural ("groceries" for a "grocery" query)…
  if (stemCandidates(word).some((stem) => stem.includes(token))) return true;
  // …or the query token does ("veggies" for a "veggie" transaction).
  return stemCandidates(token).some((stem) => word.includes(stem));
}

/**
 * Substring match that also tolerates plurals.
 *
 * The exact-substring fast path preserves the original behaviour for every
 * query that already matched; otherwise each whitespace-separated query token
 * must match some word of the text (order-independent), so "grocery" finds
 * the "Groceries" category and "credit salary" finds "salary credit".
 */
function containsIgnoringPlural(text: string, query: string): boolean {
  if (text.includes(query)) return true;

  const words = text.split(/\s+/).filter(Boolean);
  const tokens = query.split(/\s+/).filter(Boolean);
  return tokens.every((token) => words.some((word) => wordMatches(word, token)));
}

export function matchesTransactionSearch(
  txn: { note?: string | null; category_name?: string | null },
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;

  const note = (txn.note ?? '').toLowerCase();
  const category = (txn.category_name ?? '').toLowerCase();

  return containsIgnoringPlural(note, q) || containsIgnoringPlural(category, q);
}

/**
 * Transaction-NAME-only predicate (History page's first search box).
 *
 * Matches the description (`note`) exclusively — the category name is
 * deliberately NOT consulted, so the name box and the category box stay
 * independent filters instead of duplicating each other's results.
 * An empty/whitespace query matches everything (no filtering).
 */
export function matchesTransactionName(
  txn: { note?: string | null },
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;

  return containsIgnoringPlural((txn.note ?? '').toLowerCase(), q);
}

/**
 * CATEGORY-only predicate (History page's second search box).
 *
 * Matches the category name exclusively — searching "grocery" surfaces every
 * transaction filed under a Groceries-like category, regardless of what the
 * transaction itself is called. An empty query matches everything.
 */
export function matchesTransactionCategory(
  txn: { category_name?: string | null },
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;

  return containsIgnoringPlural((txn.category_name ?? '').toLowerCase(), q);
}
