/**
 * Shared transaction search predicate.
 *
 * Both the Transactions page and the History page load the user's full
 * transaction set (the APIs have no server-side pagination) and filter it in
 * memory, so search is applied client-side. Keeping the matching rule in one
 * place guarantees identical semantics on both pages:
 *   - case-insensitive
 *   - partial / substring match
 *   - matches the transaction description (the canonical `note` column) and,
 *     as a convenience, the category name (e.g. "food", "shopping")
 *
 * The canonical description column is `note` — there is no `title` column in
 * the `expenses` table, so `title` is intentionally not consulted here.
 */
export function matchesTransactionSearch(
  txn: { note?: string | null; category_name?: string | null },
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;

  const note = (txn.note ?? '').toLowerCase();
  const category = (txn.category_name ?? '').toLowerCase();

  return note.includes(q) || category.includes(q);
}
