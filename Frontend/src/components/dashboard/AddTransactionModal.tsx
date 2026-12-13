import { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { X, ArrowRight, Repeat2 } from 'lucide-react';
import { expenseAPI, categoryAPI, recurringAPI, aiAPI, goalsAPI, type Transaction, type Category, type Goal } from '../../lib/api';
import { AddCategoryModal } from './AddCategoryModal';
import { CategorySelect } from './CategorySelect';
import { notifyFinanceDataChanged } from '../../lib/financeEvents';
import { formatDateForInput, getCurrentDateForInput } from '../../lib/dateUtils';
import {
  memoizedDetectCategory,
  preloadKeywordCache,
  getConfidenceLevel,
  levenshteinDistance,
  type CategoryDetectionResult,
  type ConfidenceLevel,
} from '../../lib/categoryMatcher';
import { CATEGORY_ALIASES } from '../../data/categoryKeywords';
import { getCategoryIcon } from '../../lib/categoryIcons';
import { CategoryEmoji } from './CategoryEmoji';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  editTxn?: Transaction | null;
  anchorRect?: DOMRect | null;
  onTransactionChanged?: () => void;
  /** Pre-fill the date field in add mode (e.g. 1st of a month selected on the History page). */
  defaultDate?: string;
}

interface FormProps {
  editTxn?: Transaction | null;
  categories: Category[];
  catId: string;
  setCatId: (id: string) => void;
  onClose: () => void;
  onAddCategory: () => void;
  /** Per-option cross in CategorySelect — deletes the category after user confirmation. */
  onDeleteCategory?: (id: number) => Promise<void>;
  /** Category currently being deleted (spinner on its ✕). */
  deletingCategoryId?: number | null;
  onTransactionChanged?: () => void;
  /** Pre-fill the date field in add mode (edit mode always keeps the transaction's own date). */
  defaultDate?: string;
}

const DEBOUNCE_MS = 300;
// Auto-select + badge when confidence >= 70. Informational badge only — no Accept/Reject.
const AUTO_SELECT_THRESHOLD = 70;
const SHOW_BADGE_THRESHOLD = 70;

function ConfidenceBadge({ level }: { level: ConfidenceLevel }) {
  const config: Record<ConfidenceLevel, { emoji: string; label: string; classes: string }> = {
    High: {
      emoji: '🟢',
      label: 'High Confidence',
      classes: 'text-emerald-700 bg-emerald-50 border-emerald-100',
    },
    Medium: {
      emoji: '🟡',
      label: 'Medium Confidence',
      classes: 'text-amber-700 bg-amber-50 border-amber-100',
    },
    Low: {
      emoji: '⚪',
      label: 'Low Confidence',
      classes: 'text-gray-600 bg-gray-50 border-gray-200',
    },
  };
  const c = config[level];
  return (
    <span
      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border ${c.classes}`}
    >
      <span>{c.emoji}</span>
      {c.label}
    </span>
  );
}

function getSourceLabel(source: CategoryDetectionResult['source']): string {
  switch (source) {
    case 'learning': return 'Learned from your history';
    case 'embedding': return 'Detected using AI Similarity';
    case 'ai': return 'Detected using Gemini AI';
    case 'keyword': return 'Detected using Keywords';
    default: return 'Detected automatically';
  }
}

function AutoDetectedCard({
  detection,
  category,
  isSuggestionOnly,
}: {
  detection: CategoryDetectionResult;
  category: Category | undefined;
  isSuggestionOnly?: boolean;
}) {
  if (!detection.categoryName) return null;

  const level = detection.confidenceLevel;
  // A valid backend suggestion that couldn't be mapped to one of the user's
  // categories (categoryId null) still renders, using the canonical name.
  const displayCategory = category ?? { name: detection.categoryName, icon: undefined };
  const sourceLabel = getSourceLabel(detection.source);

  if (isSuggestionOnly) {
    // Low confidence: just show a suggestion pill — don't auto-select
    return (
      <div className="auto-detect-in mt-2 px-3 py-2 rounded-xl border border-gray-100 bg-gray-50 flex items-center gap-2">
        <span className="text-xs text-gray-500">Suggested:</span>
        <CategoryEmoji icon={getCategoryIcon(displayCategory)} className="text-sm" />
        <span className="text-xs font-medium text-gray-700">{detection.categoryName}</span>
        <span className="ml-auto text-xs text-gray-400">{detection.confidence}%</span>
      </div>
    );
  }

  return (
    <div className="auto-detect-in mt-2 rounded-xl border border-violet-100 bg-gradient-to-r from-violet-50 to-indigo-50 px-4 py-3">
      <div className="flex items-center justify-between mb-1.5">
        <span className="text-xs font-semibold text-violet-700">
          ✨ Auto Detected
        </span>
        <span className="text-xs font-bold text-violet-700">{detection.confidence}%</span>
      </div>
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <CategoryEmoji icon={getCategoryIcon(displayCategory)} className="text-base" />
          <span className="text-sm font-medium text-black">{detection.categoryName}</span>
        </div>
        <ConfidenceBadge level={level} />
      </div>
      <div className="mt-1.5 text-xs text-violet-500/80">{sourceLabel}</div>
    </div>
  );
}

function TransactionForm({
  editTxn,
  categories,
  catId,
  setCatId,
  onClose,
  onAddCategory,
  onTransactionChanged,
  defaultDate,
  onDeleteCategory,
  deletingCategoryId,
}: FormProps) {
  const [title, setTitle] = useState(() => editTxn?.note || '');
  const [amount, setAmount] = useState(() => (editTxn ? String(editTxn.amount) : ''));
  const [date, setDate] = useState(() => formatDateForInput(editTxn?.expense_date) || defaultDate || getCurrentDateForInput());
  // Notes are a separate field from the description: they prefill from the
  // transaction's stored notes (not from its description).
  const [notes, setNotes] = useState(() => editTxn?.notes || '');
  const [transactionType, setTransactionType] = useState<'expense' | 'income'>(() => {
    if (editTxn?.transaction_type === 'income') return 'income';
    if (editTxn?.transaction_type === 'expense') return 'expense';
    return 'expense';
  });
  const [isRecurring, setIsRecurring] = useState(() => Boolean(editTxn?.recurring_transaction_id));
  const [frequency, setFrequency] = useState('monthly');
  const [startDate, setStartDate] = useState(() => formatDateForInput(editTxn?.expense_date) || defaultDate || getCurrentDateForInput());
  const [endDate, setEndDate] = useState('');
  const [neverEnds, setNeverEnds] = useState(true);

  const [goals, setGoals] = useState<Goal[]>([]);
  const [goalId, setGoalId] = useState<string>(() =>
    editTxn?.goal_id != null ? String(editTxn.goal_id) : '');

  const [loading, setLoading] = useState(false);

  const [detection, setDetection] = useState<CategoryDetectionResult | null>(null);
  const [detectLoading, setDetectLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void goalsAPI.getAll()
      .then((res) => {
        if (cancelled) return;
        // Only offer active (not-yet-completed) goals to link against.
        setGoals((res.data.goals || []).filter((g) => !g.is_completed));
      })
      .catch((err) => {
        console.error('Error loading goals:', err);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!editTxn?.recurring_transaction_id) return;

    let cancelled = false;
    void recurringAPI.getAll()
      .then((res) => {
        if (cancelled) return;
        const recurring = res.data.recurring_transactions?.find(
          (item: { id: number }) => item.id === editTxn.recurring_transaction_id,
        );
        if (!recurring) return;
        setFrequency(recurring.frequency);
        setStartDate(formatDateForInput(recurring.start_date) || formatDateForInput(editTxn.expense_date) || getCurrentDateForInput());
        setEndDate(formatDateForInput(recurring.end_date) || '');
        setNeverEnds(Boolean(recurring.never_ends));
      })
      .catch((err) => console.error('Error loading recurring transaction:', err));

    return () => {
      cancelled = true;
    };
  }, [editTxn?.recurring_transaction_id]);

  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const aiRequestRef = useRef<number>(0);
  // Use refs to avoid stale closures in async callbacks
  const isUserLockedRef = useRef(Boolean(editTxn));
  const detectionRef = useRef<CategoryDetectionResult | null>(null);

  useEffect(() => {
    preloadKeywordCache();
  }, []);

  const handleCategoryNameToId = useCallback(
    (categoryName: string | null): number | null => {
      if (!categoryName) return null;
      const target = categoryName.trim().toLowerCase();
      const exact = categories.find((c) => c.name.trim().toLowerCase() === target);
      if (exact) return exact.id;
      // Canonical-name aliases (CATEGORY_ALIASES, shared with the local
      // matcher): backend "Fuel" also resolves to a user "Petrol" category.
      for (const alias of CATEGORY_ALIASES[categoryName.trim()] || []) {
        const aliasMatch = categories.find(
          (c) => c.name.trim().toLowerCase() === alias.trim().toLowerCase(),
        );
        if (aliasMatch) return aliasMatch.id;
      }
      for (const cat of categories) {
        const cn = cat.name.trim().toLowerCase();
        if (cn.includes(target) || target.includes(cn)) return cat.id;
        const sim =
          target.length >= 4 && cn.length >= 4
            ? 1 - levenshteinDistance(cn, target) / Math.max(cn.length, target.length)
            : 0;
        if (sim >= 0.7) return cat.id;
      }
      return null;
    },
    [categories],
  );

  const applyDetectionToCatId = useCallback(
    (result: CategoryDetectionResult) => {
      if (isUserLockedRef.current) return;
      if (result.categoryId) {
        setCatId(String(result.categoryId));
      }
    },
    [setCatId],
  );

  const runDetection = useCallback(
    async (description: string) => {
      if (isUserLockedRef.current) return;
      if (!description || !description.trim()) {
        setDetection(null);
        detectionRef.current = null;
        return;
      }

      // Step 1: Instantly apply local keyword result as a low-latency preview
      const localResult = memoizedDetectCategory(description, categories);
      if (localResult.confidence >= SHOW_BADGE_THRESHOLD) {
        setDetection(localResult);
        detectionRef.current = localResult;
        if (localResult.confidence >= AUTO_SELECT_THRESHOLD) {
          applyDetectionToCatId(localResult);
        }
      }

      // Step 2: Call backend (which now checks user learning DB + aliases + AI)
      setDetectLoading(true);
      const requestId = ++aiRequestRef.current;
      try {
        const resp = await aiAPI.categorize(description);
        if (requestId !== aiRequestRef.current) return;
        if (!resp?.data?.success) return;

        const { category, confidence, source, matched_text } = resp.data;
        if (!category) return;

        // Resolve the backend's canonical name against the user's categories.
        // May legitimately be null (no canonical category and no alias match):
        // the suggestion still displays — it is never silently discarded.
        const resolvedId = handleCategoryNameToId(category);

        const finalConfidence = Number(confidence) || 0;
        const apiResult: CategoryDetectionResult = {
          categoryId: resolvedId,
          categoryName: category,
          confidence: finalConfidence,
          matchedKeyword: resp.data.matchedKeyword || null,
          matched_text: matched_text || null,
          source: source || 'ai',
          confidenceLevel: getConfidenceLevel(finalConfidence),
        };

        // The backend is the authoritative categorization decision (learning →
        // alias → fuzzy learning → keyword/ML arbitration → Gemini fallbacks).
        // The local matcher above is an instant preview only, so once a valid
        // backend result arrives it always supersedes the preview. Comparing raw
        // confidences across different scoring systems (keyword heuristic vs
        // calibrated sources) previously let a stale local preview beat better
        // backend results.
        setDetection(apiResult);
        detectionRef.current = apiResult;
        // Auto-select only when the suggestion maps to one of the user's
        // categories (null categoryId is display-only). applyDetectionToCatId
        // already refuses to override an explicit user pick.
        if (resolvedId && finalConfidence >= SHOW_BADGE_THRESHOLD) {
          applyDetectionToCatId(apiResult);
        }
      } catch (err) {
        void err;
      } finally {
        if (requestId === aiRequestRef.current) {
          setDetectLoading(false);
        }
      }
    },
    [
      categories,
      applyDetectionToCatId,
      handleCategoryNameToId,
    ],
  );

  const onTitleChange = useCallback(
    (value: string) => {
      setTitle(value);
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = setTimeout(() => {
        void runDetection(value);
      }, DEBOUNCE_MS);
    },
    [runDetection],
  );

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
    };
  }, []);

  const handleUserCategoryChange = useCallback(
    (id: string) => {
      isUserLockedRef.current = true;
      setDetection(null);       // clear badge when user overrides
      detectionRef.current = null;
      setCatId(id);
    },
    [setCatId],
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    
    const numAmount = Number(amount);
    if (numAmount <= 0) {
      alert('Amount must be greater than 0');
      return;
    }
    if (numAmount > 100000000) {
      alert('Amount cannot exceed ₹10 Crore');
      return;
    }
    
    if (transactionType === 'income' && numAmount > 2000000) {
      if (numAmount > 10000000) {
        const confirmed = confirm(`This is an unusually high monthly income (₹${(numAmount / 100000).toFixed(1)} Crore). Are you sure this is correct?`);
        if (!confirmed) return;
      } else if (numAmount > 2000000) {
        const confirmed = confirm(`This is a high monthly income (₹${(numAmount / 100000).toFixed(2)} Lakh). Please verify the amount.`);
        if (!confirmed) return;
      }
    }
    
    try {
      setLoading(true);
      
      if (editTxn) {
        const hasExistingRecurring = Boolean(editTxn.recurring_transaction_id);

        if (hasExistingRecurring && isRecurring) {
          // Existing recurring → still recurring: UPDATE the existing recurring record
          const recurringId = editTxn.recurring_transaction_id!;
          await recurringAPI.update(recurringId, {
            type: transactionType,
            amount: numAmount,
            category_id: Number(catId),
            note: notes.trim() || title,
            frequency: frequency as 'daily' | 'weekly' | 'monthly' | 'yearly',
            start_date: startDate,
            end_date: endDate || undefined,
            never_ends: neverEnds,
            is_active: true,
          });
          await expenseAPI.updateExpense(editTxn.id, {
            title,
            category_id: Number(catId),
            amount: numAmount,
            expense_date: date,
            note: title,
            notes: notes.trim(),
            transaction_type: transactionType,
            goal_id: goalId ? Number(goalId) : null,
          });
        } else if (hasExistingRecurring && !isRecurring) {
          // Existing recurring → now non-recurring: PAUSE the recurring record, clear link
          const recurringId = editTxn.recurring_transaction_id!;
          await recurringAPI.pause(recurringId);
          await expenseAPI.updateExpense(editTxn.id, {
            title,
            category_id: Number(catId),
            amount: numAmount,
            expense_date: date,
            note: title,
            notes: notes.trim(),
            transaction_type: transactionType,
            goal_id: goalId ? Number(goalId) : null,
            is_recurring: false,
            recurring_transaction_id: null,
          });
        } else if (!hasExistingRecurring && isRecurring) {
          // Non-recurring → now recurring: CREATE new recurring record, link to transaction.
          // The transaction being edited IS the first occurrence, so the rule is told
          // not to schedule (and the backend must not create) a duplicate of it.
          const recurringResponse = await recurringAPI.add({
            type: transactionType,
            amount: numAmount,
            category_id: Number(catId),
            note: notes.trim() || title,
            frequency: frequency as 'daily' | 'weekly' | 'monthly' | 'yearly',
            start_date: startDate,
            end_date: endDate || undefined,
            never_ends: neverEnds,
            skip_first_transaction: true,
          });
          await expenseAPI.updateExpense(editTxn.id, {
            title,
            category_id: Number(catId),
            amount: numAmount,
            expense_date: date,
            note: title,
            notes: notes.trim(),
            transaction_type: transactionType,
            goal_id: goalId ? Number(goalId) : null,
            is_recurring: true,
            recurring_transaction_id: recurringResponse.data.id,
          });
        } else {
          // Non-recurring → still non-recurring: just update the transaction
          await expenseAPI.updateExpense(editTxn.id, {
            title,
            category_id: Number(catId),
            amount: numAmount,
            expense_date: date,
            note: title,
            notes: notes.trim(),
            transaction_type: transactionType,
            goal_id: goalId ? Number(goalId) : null,
          });
        }
      } else if (isRecurring) {
        // The backend creates the schedule AND its first occurrence: it stores
        // the rule with the first occurrence due and, when that date has
        // arrived, creates the transaction itself and advances the rule to the
        // following occurrence. Creating it here as well would double-charge
        // the user, so only the schedule is requested here.
        await recurringAPI.add({
          type: transactionType,
          amount: numAmount,
          category_id: Number(catId),
          note: notes.trim() || title,
          title: title.trim() || undefined,
          goal_id: goalId ? Number(goalId) : undefined,
          frequency: frequency as 'daily' | 'weekly' | 'monthly' | 'yearly',
          start_date: startDate,
          // This transaction is the first occurrence; the recurring rule's own
          // Start Date stays as entered.
          first_transaction_date: date,
          end_date: endDate || undefined,
          never_ends: neverEnds,
        });
      } else {
        await expenseAPI.addExpense({
          title,
          category_id: Number(catId),
          amount: numAmount,
          expense_date: date,
          note: title,
          notes: notes.trim(),
          transaction_type: transactionType,
          goal_id: goalId ? Number(goalId) : null,
        });
      }

      onTransactionChanged?.();
      notifyFinanceDataChanged();
      onClose();
    } catch (err) {
      console.error('Error saving transaction:', err);
      alert('Failed to save transaction. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const detectedCategory = detection?.categoryId
    ? categories.find((c) => c.id === detection.categoryId)
    : undefined;

  return (
    <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain space-y-4 p-6">
        <div>
          <label className="block text-xs font-medium text-black/60 mb-1.5">Transaction Type</label>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setTransactionType('expense')}
              className={`flex-1 py-2.5 rounded-xl text-sm font-medium transition-all duration-200 active:scale-[0.97] ${
                transactionType === 'expense'
                  ? 'bg-rose-50 text-rose-600 border-2 border-rose-200'
                  : 'bg-[#F5F5F5] text-black/60 border-2 border-transparent hover:bg-black/5'
              }`}
            >
              Expense
            </button>
            <button
              type="button"
              onClick={() => setTransactionType('income')}
              className={`flex-1 py-2.5 rounded-xl text-sm font-medium transition-all duration-200 active:scale-[0.97] ${
                transactionType === 'income'
                  ? 'bg-emerald-50 text-emerald-600 border-2 border-emerald-200'
                  : 'bg-[#F5F5F5] text-black/60 border-2 border-transparent hover:bg-black/5'
              }`}
            >
              Income
            </button>
          </div>
        </div>
        <div>
          <label className="block text-xs font-medium text-black/60 mb-1.5">Description</label>
          <input
            className="w-full bg-[#F5F5F5] rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-black/20 transition-all duration-200"
            placeholder="e.g. Swiggy Order"
            value={title}
            onChange={(e) => onTitleChange(e.target.value)}
            required
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-black/60 mb-1.5">Amount (₹)</label>
          <input
            type="number"
            min="1"
            step="any"
            className="w-full bg-[#F5F5F5] rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-black/20 transition-all duration-200"
            placeholder="0"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            required
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-black/60 mb-1.5">Category</label>
          <CategorySelect
            categories={categories}
            value={catId}
            onChange={handleUserCategoryChange}
            onAddCategory={onAddCategory}
            onDeleteCategory={onDeleteCategory}
            deletingCategoryId={deletingCategoryId}
          />
          {detection && !editTxn && (
            <AutoDetectedCard
              detection={detection}
              category={detectedCategory}
              isSuggestionOnly={detection.confidence < SHOW_BADGE_THRESHOLD}
            />
          )}
          {detectLoading && !detection && !editTxn && (
            <div className="auto-detect-in mt-2 rounded-xl border border-gray-100 bg-gray-50 px-4 py-3 flex items-center gap-2">
              <div className="w-3 h-3 rounded-full border-2 border-violet-400 border-t-transparent animate-spin" />
              <span className="text-xs text-gray-500">Detecting category…</span>
            </div>
          )}
        </div>
        <div>
          <label className="block text-xs font-medium text-black/60 mb-1.5">Date</label>
          <input
            type="date"
            className="w-full bg-[#F5F5F5] rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-black/20 transition-all duration-200"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            required
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-black/60 mb-1.5">Notes (optional)</label>
          <textarea
            rows={2}
            className="w-full bg-[#F5F5F5] rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-black/20 resize-none transition-all duration-200"
            placeholder="Details..."
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </div>

        {goals.length > 0 && (
          <div>
            <label className="block text-xs font-medium text-black/60 mb-1.5">Link to Goal (optional)</label>
            <select
              value={goalId}
              onChange={(e) => setGoalId(e.target.value)}
              className="w-full bg-[#F5F5F5] rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-black/20"
            >
              <option value="">No goal</option>
              {goals.map((g) => (
                <option key={g.id} value={String(g.id)}>
                  {g.icon ? `${g.icon} ` : ''}{g.title || g.name}
                </option>
              ))}
            </select>
            <p className="mt-1.5 text-xs text-black/40">
              Counts this amount toward the goal's progress.
            </p>
          </div>
        )}

        <div className="border-t border-black/10 pt-4">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={isRecurring}
                onChange={(e) => setIsRecurring(e.target.checked)}
                className="w-4 h-4 rounded border-black/20 text-black focus:ring-black/20"
              />
              <span className="text-sm font-medium text-black flex items-center gap-1.5">
                <Repeat2 className="w-4 h-4" />
                {editTxn?.recurring_transaction_id ? 'Recurring transaction' : 'Make this recurring'}
              </span>
            </label>

            {isRecurring && (
              <div className="mt-4 space-y-3 pl-6">
                <div>
                  <label className="block text-xs font-medium text-black/60 mb-1.5">Frequency</label>
                  <select
                    value={frequency}
                    onChange={(e) => setFrequency(e.target.value)}
                    className="w-full bg-[#F5F5F5] rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-black/20"
                  >
                    <option value="daily">Daily</option>
                    <option value="weekly">Weekly</option>
                    <option value="monthly">Monthly</option>
                    <option value="yearly">Yearly</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-black/60 mb-1.5">Start Date</label>
                  <input
                    type="date"
                    value={startDate}
                    onChange={(e) => setStartDate(e.target.value)}
                    className="w-full bg-[#F5F5F5] rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-black/20"
                  />
                </div>

                <div>
                  <label className="flex items-center gap-2 cursor-pointer mb-2">
                    <input
                      type="checkbox"
                      checked={neverEnds}
                      onChange={(e) => setNeverEnds(e.target.checked)}
                      className="w-4 h-4 rounded border-black/20 text-black focus:ring-black/20"
                    />
                    <span className="text-sm text-black">Never Ends</span>
                  </label>

                  {!neverEnds && (
                    <div>
                      <label className="block text-xs font-medium text-black/60 mb-1.5">End Date</label>
                      <input
                        type="date"
                        value={endDate}
                        onChange={(e) => setEndDate(e.target.value)}
                        className="w-full bg-[#F5F5F5] rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-black/20"
                      />
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
      </div>

      <div className="flex shrink-0 gap-3 border-t border-black/10 bg-white p-4 sm:px-6">
        <button type="button" onClick={onClose} className="flex-1 py-2.5 rounded-xl border border-black/10 text-sm font-medium text-black/60 hover:bg-black/5 active:scale-[0.98] transition-all duration-200">
          Cancel
        </button>
        <button
          type="submit"
          disabled={loading || !catId}
          className="flex-1 py-2.5 rounded-xl bg-black text-white text-sm font-medium flex items-center justify-center gap-2 hover:bg-gray-800 active:scale-[0.98] transition-all duration-200 disabled:opacity-60 disabled:active:scale-100"
        >
          {loading ? 'Saving...' : editTxn ? 'Save Changes' : 'Save'}
          {!loading && <ArrowRight className="w-4 h-4" />}
        </button>
      </div>
    </form>
  );
}

export function AddTransactionModal({ isOpen, onClose, editTxn, anchorRect, onTransactionChanged, defaultDate }: Props) {
  const [categories, setCategories] = useState<Category[]>([]);
  const [catId, setCatId] = useState('');
  const [showAddCategory, setShowAddCategory] = useState(false);
  const [deletingCategoryId, setDeletingCategoryId] = useState<number | null>(null);
  const [closing, setClosing] = useState(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [isMobile, setIsMobile] = useState(false);

  useEffect(() => {
    const checkMobile = () => setIsMobile(window.innerWidth < 640);
    checkMobile();
    window.addEventListener('resize', checkMobile);
    return () => window.removeEventListener('resize', checkMobile);
  }, []);

  // Play the exit animation, then invoke the real onClose. Skips the delay
  // entirely when the user prefers reduced motion.
  const handleClose = useCallback(() => {
    const prefersReduced = typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (prefersReduced) {
      onClose();
      return;
    }
    setClosing(true);
    closeTimerRef.current = setTimeout(() => {
      setClosing(false);
      onClose();
    }, 180);
  }, [onClose]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        handleClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, handleClose]);

  useEffect(() => {
    if (!isOpen) return;
    const previousOverflow = document.body.style.overflow;
    const previousPaddingRight = document.body.style.paddingRight;
    const scrollbarWidth = window.innerWidth - document.documentElement.clientWidth;
    document.body.style.overflow = 'hidden';
    if (scrollbarWidth > 0) document.body.style.paddingRight = `${scrollbarWidth}px`;

    return () => {
      document.body.style.overflow = previousOverflow;
      document.body.style.paddingRight = previousPaddingRight;
    };
  }, [isOpen]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!isOpen) return;

    let cancelled = false;
    void categoryAPI.getAllCategories()
      .then((res) => {
        if (cancelled) return;
        const cats = res.data.categories || [];
        setCategories(cats);
        if (editTxn) {
          setCatId(String(editTxn.category_id));
        } else if (cats.length > 0) {
          setCatId(String(cats[0].id));
        } else {
          setCatId('');
        }
      })
      .catch((err) => {
        console.error('Error loading categories:', err);
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, editTxn]);

  const handleCategoryCreated = (category: Category) => {
    setCategories((prev) => {
      const exists = prev.some((c) => c.id === category.id);
      if (exists) {
        return prev.map((c) => (c.id === category.id ? category : c));
      }
      return [...prev, category].sort((a, b) => a.name.localeCompare(b.name));
    });
    setCatId(String(category.id));
    setShowAddCategory(false);
  };

  // Per-option cross in CategorySelect: delete an unwanted category (default or user-created).
  // Backend rejects categories still referenced by expenses/budgets and returns a message.
  const handleCategoryDeleted = async (id: number) => {
    const target = categories.find((c) => c.id === id);
    if (!target) return;
    if (!confirm(`Delete the "${target.name}" category? This cannot be undone.`)) return;
    setDeletingCategoryId(id);
    try {
      await categoryAPI.deleteCategory(id);
      setCategories((prev) => prev.filter((c) => c.id !== id));
      if (catId === String(id)) setCatId('');
      notifyFinanceDataChanged();
    } catch (err) {
      const apiMessage = (err as { response?: { data?: { message?: string } } })?.response?.data?.message;
      alert(apiMessage || 'Could not delete category. It may still be in use.');
    } finally {
      setDeletingCategoryId(null);
    }
  };

  if (!isOpen) return null;

  const isPopover = editTxn && anchorRect && !isMobile;

  const modalContainerClass = isPopover
    ? "fixed inset-0 z-[100] overflow-hidden pointer-events-none"
    : "modal-motion fixed inset-0 z-[100] flex items-center justify-center p-4";

  const backdropClass = isPopover
    ? `absolute inset-0 bg-black/10 backdrop-blur-[1px] pointer-events-auto ${closing ? 'modal-backdrop-out' : 'modal-backdrop-in'}`
    : `absolute inset-0 bg-black/40 backdrop-blur-sm pointer-events-auto ${closing ? 'modal-backdrop-out' : 'modal-backdrop-in'}`;

  // Positioning calculations
  const popoverWidth = 448;
  const popoverHeight = 520; // typical height of the edit form
  let leftPos = (window.innerWidth - popoverWidth) / 2;
  let showBelow = true;
  let maxHeight = 600;
  let arrowLeft = 224;
  let topPos: number | undefined = undefined;
  let bottomPos: number | undefined = undefined;
  let isCenteredVertically = false;

  if (isPopover && anchorRect) {
    const buttonCenterX = anchorRect.left + anchorRect.width / 2;
    arrowLeft = Math.max(24, Math.min(popoverWidth - 24, buttonCenterX - leftPos));

    const spaceBelow = window.innerHeight - anchorRect.bottom;
    const spaceAbove = anchorRect.top;

    // Check if it fits below (with a small safety margin)
    if (spaceBelow >= popoverHeight + 20) {
      showBelow = true;
      topPos = anchorRect.bottom + 12;
      maxHeight = spaceBelow - 24;
    }
    // Check if it fits above (with a small safety margin)
    else if (spaceAbove >= popoverHeight + 20) {
      showBelow = false;
      bottomPos = window.innerHeight - anchorRect.top + 12;
      maxHeight = spaceAbove - 24;
    }
    // Doesn't fit comfortably either above or below - center it vertically.
    // Clamp the height to the viewport and center that clamped height so the
    // panel (including the footer action buttons) never extends past the
    // bottom of the screen.
    else {
      isCenteredVertically = true;
      const centeredHeight = Math.min(popoverHeight, window.innerHeight - 32);
      maxHeight = centeredHeight;
      topPos = Math.max(16, (window.innerHeight - centeredHeight) / 2);
    }
  }

  const mobileSheetClass = isMobile && editTxn && anchorRect
    ? `fixed bottom-0 left-0 right-0 w-full max-h-[85vh] bg-white rounded-t-2xl flex flex-col shadow-2xl pointer-events-auto z-[101] ${closing ? 'bottom-sheet-out' : 'bottom-sheet-in'}`
    : null;

  const panelStyle: React.CSSProperties = isPopover
    ? {
        position: 'fixed',
        left: `${leftPos}px`,
        top: topPos !== undefined ? `${topPos}px` : undefined,
        bottom: bottomPos !== undefined ? `${bottomPos}px` : undefined,
        maxHeight: `${maxHeight}px`,
        height: `${maxHeight}px`,
        width: `${popoverWidth}px`,
        maxWidth: 'calc(100vw - 32px)',
      }
    : {};

  const panelClass = mobileSheetClass
    ? mobileSheetClass
    : `relative h-[min(720px,calc(100vh-32px))] w-full max-w-md flex flex-col rounded-2xl bg-white shadow-2xl pointer-events-auto ${closing ? 'modal-panel-out' : 'modal-panel-in'}`;

  return createPortal(
    <div className={modalContainerClass}>
      <div
        className={backdropClass}
        onClick={handleClose}
      />
      <div
        style={panelStyle}
        className={panelClass}
      >
        {isPopover && !isCenteredVertically && (
          <div
            style={{
              position: 'absolute',
              left: `${arrowLeft}px`,
              transform: 'translateX(-50%)',
              width: '0',
              height: '0',
              borderLeft: '8px solid transparent',
              borderRight: '8px solid transparent',
              borderBottom: showBelow ? '8px solid white' : undefined,
              borderTop: !showBelow ? '8px solid white' : undefined,
              top: showBelow ? '-8px' : undefined,
              bottom: !showBelow ? '-8px' : undefined,
              zIndex: 10,
            }}
          />
        )}
        <div className="flex items-center justify-between p-6 border-b border-black/10 shrink-0">
          <h3 className="text-lg font-semibold text-black">{editTxn ? 'Edit Transaction' : 'Add Transaction'}</h3>
          <button onClick={handleClose} aria-label="Close" className="text-black/40 hover:text-black active:scale-90 transition-all duration-150">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <TransactionForm
            key={editTxn?.id ?? 'new'}
            editTxn={editTxn}
            defaultDate={defaultDate}
            categories={categories}
            catId={catId}
            setCatId={setCatId}
            onDeleteCategory={handleCategoryDeleted}
            deletingCategoryId={deletingCategoryId}
            onClose={handleClose}
            onAddCategory={() => setShowAddCategory(true)}
            onTransactionChanged={onTransactionChanged}
          />
        </div>
      </div>

      {showAddCategory && (
        <AddCategoryModal
          onClose={() => setShowAddCategory(false)}
          onCreated={handleCategoryCreated}
        />
      )}
    </div>,
    document.body
  );
}
