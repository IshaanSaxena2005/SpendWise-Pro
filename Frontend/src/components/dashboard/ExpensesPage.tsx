import { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { LoadingSpinner } from './LoadingSpinner';
import { Search, X, Edit2, Trash2, ChevronLeft, ChevronRight, Receipt, Repeat2 } from 'lucide-react';
import { expenseAPI, categoryAPI, analyticsAPI, recurringAPI, budgetAPI, type Transaction, type Category, type Budget } from '../../lib/api';
import { formatCategoryLabel, getCategoryIcon, getCategoryBadgeClasses } from '../../lib/categoryIcons';
import { CategoryEmoji } from './CategoryEmoji';
import { AddTransactionModal } from './AddTransactionModal';
import { RecurringManagementModal } from './RecurringManagementModal';
import { subscribeFinanceDataChanged, notifyFinanceDataChanged } from '../../lib/financeEvents';
import { toAmount } from '../../lib/budgetUtils';
import { formatDate } from '../../lib/dateUtils';
import { matchesTransactionSearch } from '../../lib/transactionSearch';
import { downloadCSV } from '../../lib/csvExport';
import { buildTransactionCSV, buildTransactionWorkbook, downloadXLSX } from '../../lib/transactionExport';
import { ExportMenu } from './ExportMenu';
import { useAuth } from '../../context/AuthContext';
import { DEMO_EMAIL } from '../../lib/constants';
import { BUTTON_VARIANTS } from './DashboardOverview';

const PAGE_SIZE = 30;

function fmt(n: number) { return '₹' + Math.floor(toAmount(n)).toLocaleString('en-IN'); }

export function ExpensesPage() {
  const [categories, setCategories] = useState<Category[]>([]);
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [budgets, setBudgets] = useState<Budget[]>([]);
  const [dashboardSummary, setDashboardSummary] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [catFilter, setCatFilter] = useState('all');
  const [dateFrom, setDateFrom] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
  });
  const [dateTo, setDateTo] = useState(() => {
    const now = new Date();
    const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(lastDay.getDate()).padStart(2, '0')}`;
  });
  const [page, setPage] = useState(1);
  const [editTxn, setEditTxn] = useState<Transaction | null>(null);
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);
  const [readOnlyMessage, setReadOnlyMessage] = useState(false);
  const [recurringModalOpen, setRecurringModalOpen] = useState(false);
  const [upcomingRecurring, setUpcomingRecurring] = useState<any[]>([]);

  const { user } = useAuth();
  const isDemoUser = user?.email === DEMO_EMAIL;
  const requestIdRef = useRef(0);

  // Clear state when user changes
  useEffect(() => {
    setTransactions([]);
    setCategories([]);
    setDashboardSummary(null);
    setBudgets([]);
    setUpcomingRecurring([]);
  }, [user?.id]);

  const fetchFinanceData = useCallback(async () => {
    const currentRequestId = requestIdRef.current;
    const [txRes, catRes, summaryRes, budRes] = await Promise.all([
      expenseAPI.getAllExpenses(),
      categoryAPI.getAllCategories(),
      analyticsAPI.getDashboardSummary(),
      budgetAPI.getAllBudgets(),
    ]);
    if (currentRequestId !== requestIdRef.current) return;
    setTransactions(txRes.data.expenses || []);
    setCategories(catRes.data.categories || []);
    setDashboardSummary(summaryRes.data.summary || null);
    setBudgets(budRes.data.budgets || []);
  }, []);

  const fetchUpcomingRecurring = useCallback(async () => {
    const currentRequestId = requestIdRef.current;
    try {
      const res = await recurringAPI.getAll();
      if (currentRequestId !== requestIdRef.current) return;
      const allRecurring = res.data.recurring_transactions || [];
      
      // Filter for active recurring transactions
      const activeRecurring = allRecurring.filter((r: any) => r.is_active);
      
      // Upcoming = still pending within the CURRENT calendar month (IST).
      // Uses the app's existing Asia/Kolkata convention (same as the backend's
      // recurringExecutionService.js getIstDate() and the row rendering below):
      // a plain YYYY-MM-DD calendar-date comparison, no UTC Date arithmetic.
      // Condition: next_execution_date >= today AND same YYYY-MM as today, so
      // past dates and next-month occurrences (e.g. after an execution advances
      // the date) stay hidden until that month becomes current.
      const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
      const currentMonth = todayStr.slice(0, 7); // YYYY-MM
      const upcoming = activeRecurring
        .filter((r: any) => {
          const nextDay = String(r.next_execution_date ?? '').split('T')[0]; // YYYY-MM-DD
          return nextDay.length >= 10 && nextDay >= todayStr && nextDay.slice(0, 7) === currentMonth;
        })
        .sort((a: any, b: any) => new Date(a.next_execution_date).getTime() - new Date(b.next_execution_date).getTime())
        .slice(0, 5);
      
      setUpcomingRecurring(upcoming);
    } catch (err) {
      console.error('Error fetching upcoming recurring:', err);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const currentRequestId = ++requestIdRef.current;

    void (async () => {
      try {
        setLoading(true);
        await fetchFinanceData();
        if (!cancelled && currentRequestId === requestIdRef.current) {
          await fetchUpcomingRecurring();
        }
      } catch (err) {
        console.error('Error loading data:', err);
      } finally {
        if (!cancelled && currentRequestId === requestIdRef.current) {
          setLoading(false);
        }
      }
    })();

    const unsubscribe = subscribeFinanceDataChanged(() => {
      void fetchFinanceData().catch((err) => {
        console.error('Error refreshing data:', err);
      });
      void fetchUpcomingRecurring().catch((err) => {
        console.error('Error refreshing recurring:', err);
      });
    });

    // Re-fetch upcoming recurring when the IST calendar day changes (e.g. the
    // month rolls over while the page stays open) so the current-month list
    // updates automatically.
    const getIstDay = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    let lastIstDay = getIstDay();
    const dayTimer = window.setInterval(() => {
      const nowDay = getIstDay();
      if (nowDay !== lastIstDay) {
        lastIstDay = nowDay;
        void fetchUpcomingRecurring().catch((err) => {
          console.error('Error refreshing recurring:', err);
        });
      }
    }, 60_000);

    return () => {
      cancelled = true;
      unsubscribe();
      window.clearInterval(dayTimer);
    };
  }, [user?.id, fetchFinanceData, fetchUpcomingRecurring]);

  // --- Filtering ---
  const filtered = useMemo(() => {
    return transactions.filter((t) => {
      const matchSearch = matchesTransactionSearch(t, search);
      const matchCat = catFilter === 'all' || t.category_id === Number(catFilter);
      const matchFrom = !dateFrom || t.expense_date >= dateFrom;
      const matchTo = !dateTo || t.expense_date <= dateTo;
      return matchSearch && matchCat && matchFrom && matchTo;
    });
  }, [transactions, search, catFilter, dateFrom, dateTo]);

  // For summary cards, only use date filters (not search/category) to match Dashboard
  const summaryFiltered = useMemo(() => {
    return transactions.filter((t) => {
      const matchFrom = !dateFrom || t.expense_date >= dateFrom;
      const matchTo = !dateTo || t.expense_date <= dateTo;
      return matchFrom && matchTo;
    });
  }, [transactions, dateFrom, dateTo]);

  // Category Spending Summary — respects date filters, category filter, and counts only expense transactions
  const categorySummary = useMemo(() => {
    const dateFiltered = transactions.filter((t) => {
      const matchFrom = !dateFrom || t.expense_date >= dateFrom;
      const matchTo = !dateTo || t.expense_date <= dateTo;
      return matchFrom && matchTo;
    });

    if (catFilter === 'all') {
      const totalSpent = dateFiltered
        .filter((t) => t.transaction_type === 'expense')
        .reduce((sum, t) => sum + Number(t.amount), 0);
      return { mode: 'all' as const, totalSpent };
    }

    const targetCatId = Number(catFilter);
    const totalSpent = dateFiltered
      .filter((t) => t.transaction_type === 'expense' && t.category_id === targetCatId)
      .reduce((sum, t) => sum + Number(t.amount), 0);

    const category = categories.find((c) => c.id === targetCatId);

    const matchingBudget = budgets.find((b) => b.category_id === targetCatId);
    const budgetLimit = matchingBudget ? Number(matchingBudget.amount_limit) : null;

    return {
      mode: 'single' as const,
      categoryName: category?.name || 'Category',
      categoryIcon: category,
      totalSpent,
      budget: budgetLimit,
      remaining: budgetLimit !== null ? budgetLimit - totalSpent : null,
    };
  }, [transactions, categories, budgets, catFilter, dateFrom, dateTo]);

  const totalPages = Math.ceil(filtered.length / PAGE_SIZE);
  const paginated = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const handleDelete = async (id: number) => {
    if (isDemoUser) {
      setReadOnlyMessage(true);
      setTimeout(() => setReadOnlyMessage(false), 3000);
      return;
    }
    if (confirm('Delete this transaction?')) {
      try {
        await expenseAPI.deleteExpense(id);
        notifyFinanceDataChanged();
      } catch (err) {
        console.error('Error deleting transaction:', err);
      }
    }
  };

  // Exports honour the active filters/date range: they serialize `filtered`.
  const exportOptions = {
    getCategoryName: (t: Transaction) =>
      categories.find((c) => c.id === t.category_id)?.name ?? t.category_name ?? '',
  };

  const exportCSV = () => {
    downloadCSV('transactions.csv', buildTransactionCSV(filtered, exportOptions));
  };

  const exportXLSX = async () => {
    const workbook = await buildTransactionWorkbook(filtered, exportOptions);
    await downloadXLSX('transactions.xlsx', workbook);
  };

  if (loading) {
    return (
      <LoadingSpinner label="Loading transactions" className="min-h-screen" />
    );
  }

  const handleEdit = (txn: Transaction, event: React.MouseEvent<HTMLButtonElement>) => {
    if (isDemoUser) {
      setReadOnlyMessage(true);
      setTimeout(() => setReadOnlyMessage(false), 3000);
      return;
    }
    const rect = event.currentTarget.closest('tr')?.getBoundingClientRect() || null;
    setEditTxn(txn);
    setAnchorRect(rect);
  };

  return (
    <div className="space-y-4 max-w-7xl mx-auto">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold text-black tracking-tight">Transactions</h1>
          <p className="text-sm text-black/50">Manage and track every transaction</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setRecurringModalOpen(true)}
            data-savi-action="manage-recurring"
            aria-label="Manage Recurring"
            className={BUTTON_VARIANTS.secondary}
          >
            <Repeat2 className="w-4 h-4" /> Manage Recurring
          </button>
        </div>
      </div>

      {readOnlyMessage && (
        <div className="bg-amber-50 border border-amber-200 text-amber-800 px-4 py-3 rounded-xl text-sm font-medium">
          Demo mode is read-only. Create your own account to manage personal finances.
        </div>
      )}

      {/* Upcoming Recurring Section */}
      {upcomingRecurring.length > 0 && (
        <div className="bg-white rounded-2xl border border-black/5 shadow-sm p-4">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <Repeat2 className="w-4 h-4 text-black/60" />
              <h2 className="text-sm font-semibold text-black">Upcoming Recurring</h2>
            </div>
            <button
              onClick={() => setRecurringModalOpen(true)}
              className="text-xs font-medium text-black/60 hover:text-black transition-colors"
            >
              View all
            </button>
          </div>
          <div className="space-y-2">
            {upcomingRecurring.map((item) => {
              // IST-aware date comparison: parse next_execution_date and current
              // date both as IST calendar dates to avoid UTC 5.5-hour shift.
              const nextStr = String(item.next_execution_date).split('T')[0];
              const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
              const [ny, nm, nd] = nextStr.split('-').map(Number);
              const [ty, tm, td] = todayStr.split('-').map(Number);
              const nextMs = Date.UTC(ny, nm - 1, nd);
              const todayMs = Date.UTC(ty, tm - 1, td);
              const diffDays = Math.round((nextMs - todayMs) / (1000 * 60 * 60 * 24));
              
              let timeLabel = '';
              if (diffDays === 0) timeLabel = 'Today';
              else if (diffDays === 1) timeLabel = 'Tomorrow';
              else if (diffDays < 7) timeLabel = `In ${diffDays} days`;
              else timeLabel = formatDate(item.next_execution_date);

              return (
                <div key={item.id} className="flex items-center justify-between py-2 px-3 rounded-lg bg-[#F5F5F5]">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${item.type === 'income' ? 'bg-emerald-50' : 'bg-rose-50'}`}>
                      <Repeat2 className={`w-4 h-4 ${item.type === 'income' ? 'text-emerald-600' : 'text-rose-600'}`} />
                    </div>
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-black truncate">
                        {String(item.note || '').trim() || item.category_name || 'Transaction'}
                      </div>
                      <div className="text-xs text-black/60 truncate">
                        {[item.category_name, item.frequency].filter(Boolean).join(' · ')}
                      </div>
                    </div>
                  </div>
                  <div className="text-right">
                    <div className={`text-sm font-semibold ${item.type === 'income' ? 'text-emerald-600' : 'text-black'}`}>
                      {item.type === 'income' ? '+' : '-'}₹{item.amount.toLocaleString('en-IN')}
                    </div>
                    <div className="text-xs text-black/40">{timeLabel}</div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Filters */}
      <div className="bg-white rounded-2xl border border-black/5 shadow-sm p-4">
        <div className="flex flex-wrap gap-3 items-center">
          <div className="relative flex-1 min-w-[180px]">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-black/30" />
            <input
              className="w-full bg-[#F5F5F5] rounded-xl pl-9 pr-9 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-black/10"
              placeholder="Search transactions..."
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              aria-label="Search transactions"
            />
            {search && (
              <button
                type="button"
                onClick={() => {
                  setSearch('');
                  setPage(1);
                }}
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 rounded-full text-black/30 hover:text-black/70 hover:bg-black/5 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
          <select
            className="bg-[#F5F5F5] rounded-xl px-3 py-2 text-sm focus:outline-none cursor-pointer min-w-[140px]"
            value={catFilter}
            onChange={(e) => {
              setCatFilter(e.target.value);
              setPage(1);
            }}
          >
            <option value="all">All Categories</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {formatCategoryLabel(c)}
              </option>
            ))}
          </select>
          <div className="flex items-center bg-[#F5F5F5] rounded-xl px-3 py-2 text-sm">
            <span className="text-black/40 mr-2 text-xs font-medium">From</span>
            <input
              type="date"
              className="bg-transparent focus:outline-none"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
            />
          </div>
          <div className="flex items-center bg-[#F5F5F5] rounded-xl px-3 py-2 text-sm">
            <span className="text-black/40 mr-2 text-xs font-medium">To</span>
            <input
              type="date"
              className="bg-transparent focus:outline-none"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
            />
          </div>
          <ExportMenu
            onExportCSV={exportCSV}
            onExportXLSX={exportXLSX}
            triggerClassName={BUTTON_VARIANTS.ghost}
          />
        </div>
      </div>

      {/* Category Spending Summary */}
      <div className="bg-white rounded-2xl border border-black/5 shadow-sm p-4 md:p-5">
        {categorySummary.mode === 'all' ? (
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="w-11 h-11 rounded-xl bg-gradient-to-br from-violet-100 to-indigo-100 flex items-center justify-center shrink-0 border border-black/5">
                <Receipt className="w-5 h-5 text-violet-600" />
              </div>
              <div>
                <div className="text-xs font-semibold text-black/40 tracking-widest uppercase mb-0.5">
                  All Categories
                </div>
                <div className="text-sm text-black/60">Total expenses within date range</div>
              </div>
            </div>
            <div className="flex items-baseline gap-2">
              <span className="text-xs font-semibold text-black/40">Total Spent</span>
              <span className="text-2xl font-bold text-black tracking-tight">
                {fmt(categorySummary.totalSpent)}
              </span>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex items-center gap-3">
              <div className={`w-11 h-11 rounded-xl flex items-center justify-center shrink-0 border border-black/5 ${getCategoryBadgeClasses(categorySummary.categoryName).split(' ')[0]}`}>
                <CategoryEmoji icon={getCategoryIcon(categorySummary.categoryIcon)} className="w-5 h-5" />
              </div>
              <div>
                <div className="text-sm font-bold text-black tracking-tight flex items-center gap-1.5">
                  <CategoryEmoji icon={getCategoryIcon(categorySummary.categoryIcon)} className="w-4 h-4" />
                  {categorySummary.categoryName}
                </div>
                <div className="text-xs text-black/50">
                  {categorySummary.budget !== null ? 'Budgeted category' : 'No budget set'}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="bg-[#F5F5F5] rounded-xl p-3">
                <div className="text-[10px] font-bold text-black/40 tracking-widest uppercase mb-1">
                  Total Spent
                </div>
                <div className="text-xl font-bold text-black tracking-tight">
                  {fmt(categorySummary.totalSpent)}
                </div>
              </div>
              {categorySummary.budget !== null && (
                <>
                  <div className="bg-[#F5F5F5] rounded-xl p-3">
                    <div className="text-[10px] font-bold text-black/40 tracking-widest uppercase mb-1">
                      Budget
                    </div>
                    <div className="text-xl font-bold text-black tracking-tight">
                      {fmt(categorySummary.budget)}
                    </div>
                  </div>
                  <div className="rounded-xl p-3 border border-black/5 bg-white">
                    <div className="text-[10px] font-bold text-black/40 tracking-widest uppercase mb-1">
                      Remaining
                    </div>
                    <div
                      className={`text-xl font-bold tracking-tight ${
                        (categorySummary.remaining ?? 0) >= 0
                          ? 'text-emerald-600'
                          : 'text-rose-500'
                      }`}
                    >
                      {(categorySummary.remaining ?? 0) >= 0 ? '' : '-'}
                      {fmt(Math.abs(categorySummary.remaining ?? 0))}
                    </div>
                  </div>
                </>
              )}
            </div>

            {categorySummary.budget !== null && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[10px] font-medium text-black/50">
                  <span>Budget Usage</span>
                  <span>
                    {Math.min(
                      100,
                      categorySummary.budget > 0
                        ? Math.round((categorySummary.totalSpent / categorySummary.budget) * 100)
                        : 0
                    )}
                    %
                  </span>
                </div>
                <div className="h-2 bg-[#F5F5F5] rounded-full overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-500 ${
                      (categorySummary.remaining ?? 0) >= 0
                        ? 'bg-gradient-to-r from-emerald-400 to-violet-500'
                        : 'bg-gradient-to-r from-rose-500 to-rose-600'
                    }`}
                    style={{
                      width: `${Math.min(
                        100,
                        Math.max(
                          0,
                          categorySummary.budget > 0
                            ? (categorySummary.totalSpent / categorySummary.budget) * 100
                            : 0
                        )
                      )}%`,
                    }}
                  />
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Summary Cards */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        {[
          { label: 'Transactions This Month', value: summaryFiltered.length, color: 'text-black' },
          {
            label: 'Expenses This Month',
            value: fmt(dashboardSummary?.current_month_spending || 0),
            color: 'text-rose-500',
          },
          {
            label: 'Income This Month',
            value: fmt(dashboardSummary?.current_month_income || 0),
            color: 'text-green-600',
          },
          {
            label: 'Monthly Savings',
            value: (() => {
              const income = dashboardSummary?.current_month_income || 0;
              const expense = dashboardSummary?.current_month_spending || 0;
              const net = income - expense;
              return (net >= 0 ? '+' : '-') + fmt(Math.abs(net));
            })(),
            color: (() => {
              const income = dashboardSummary?.current_month_income || 0;
              const expense = dashboardSummary?.current_month_spending || 0;
              return income - expense >= 0 ? 'text-violet-600' : 'text-rose-500';
            })(),
          },
        ].map((card, idx) => (
          <div
            key={idx}
            className="bg-white rounded-2xl p-4 border border-black/5 shadow-sm hover:-translate-y-0.5 hover:shadow-md transition-all duration-200"
          >
            <span className="text-xs font-medium text-black/40 mb-2 block">{card.label}</span>
            <div className={`text-xl font-bold tracking-tight ${card.color}`}>{card.value}</div>
          </div>
        ))}
      </div>

      {/* Table */}
      <div className="bg-white rounded-2xl border border-black/5 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className="sticky top-0 z-10 bg-white/95 backdrop-blur-md shadow-sm">
              <tr className="border-b border-black/5">
                {['Date', 'Description', 'Category', 'Amount', 'Actions'].map((h) => (
                  <th
                    key={h}
                    className="text-left text-[10px] font-bold text-black/50 tracking-widest uppercase px-5 py-3.5"
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-black/5">
              {paginated.length === 0 ? (
                <tr>
                  <td colSpan={5} className="text-center py-20">
                    <div className="flex flex-col items-center justify-center">
                      <div className="w-16 h-16 bg-[#F5F5F5] rounded-2xl flex items-center justify-center mb-4 border border-black/5">
                        <Receipt className="w-8 h-8 text-black/20" />
                      </div>
                      <p className="text-base font-semibold text-black mb-1.5">
                        {search.trim() ? 'No matching transactions' : 'No transactions found'}
                      </p>
                      <p className="text-sm text-black/40 max-w-[300px] leading-relaxed mx-auto">
                        {search.trim()
                          ? `No transactions match “${search.trim()}”. Try a different search or clear the filters.`
                          : 'No expenses found. Add your first expense.'}
                      </p>
                    </div>
                  </td>
                </tr>
              ) : (
                paginated.map((t) => {
                  const cat = categories.find((c) => c.id === t.category_id);
                  return (
                    <tr key={t.id} className="hover:bg-[#F5F5F5]/50 transition-colors group">
                      <td className="px-5 py-3 text-sm text-black/50">{formatDate(t.expense_date)}</td>
                      <td className="px-5 py-3 text-sm font-medium text-black">
                        <div className="flex items-center gap-2">
                          <CategoryEmoji icon={getCategoryIcon(cat)} className="mr-1.5" />
                          {t.note || 'Expense'}
                          {!!(t as any).is_recurring && (
                            <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-md bg-violet-50 text-violet-600 border border-violet-100">
                              <Repeat2 className="w-3 h-3" />
                              Recurring
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-5 py-3">
                        <span
                          className={`inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1 rounded-full ${getCategoryBadgeClasses(cat?.name)}`}
                        >
                          <CategoryEmoji icon={getCategoryIcon(cat)} />
                          {cat?.name || 'Unknown'}
                        </span>
                      </td>
                      <td
                        className={`px-5 py-3 text-sm font-semibold ${
                          t.transaction_type === 'income' ? 'text-green-600' : 'text-gray-900'
                        }`}
                      >
                        {t.transaction_type === 'income' ? '+' : '-'}{fmt(t.amount)}
                      </td>
                      <td className="px-5 py-3">
                        <div className="flex gap-1">
                          <button
                            onClick={(e) => handleEdit(t, e)}
                            disabled={isDemoUser}
                            data-savi-action="edit-transaction"
                            aria-label="Edit transaction"
                            className="p-2.5 text-black/60 hover:text-black hover:bg-black/5 rounded-lg transition-colors disabled:opacity-30 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-600"
                          >
                            <Edit2 className="w-4 h-4" />
                          </button>
                          <button
                            onClick={() => handleDelete(t.id)}
                            disabled={isDemoUser}
                            aria-label="Delete transaction"
                            className="p-2.5 text-black/60 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors disabled:opacity-30 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-500"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="flex items-center justify-between px-5 py-3 border-t border-black/5">
            <span className="text-xs text-black/40">
              Showing {(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, filtered.length)} of {filtered.length}
            </span>
            <div className="flex items-center gap-1">
              <button
                onClick={() => setPage((p) => Math.max(p - 1, 1))}
                disabled={page === 1}
                aria-label="Previous page"
                className="p-1.5 rounded-lg text-black/40 hover:text-black disabled:opacity-30"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              {Array.from({ length: totalPages }, (_, i) => i + 1).map((p) => (
                <button
                  key={p}
                  onClick={() => setPage(p)}
                  className={`w-7 h-7 rounded-lg text-xs font-medium transition-colors ${
                    p === page ? 'bg-black text-white' : 'text-black/50 hover:bg-black/5'
                  }`}
                >
                  {p}
                </button>
              ))}
              <button
                onClick={() => setPage((p) => Math.min(p + 1, totalPages))}
                disabled={page === totalPages}
                aria-label="Next page"
                className="p-1.5 rounded-lg text-black/40 hover:text-black disabled:opacity-30"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}
      </div>

      <AddTransactionModal
        isOpen={!!editTxn}
        onClose={() => {
          setEditTxn(null);
          setAnchorRect(null);
        }}
        editTxn={editTxn}
        anchorRect={anchorRect}
        onTransactionChanged={notifyFinanceDataChanged}
      />

      <RecurringManagementModal
        isOpen={recurringModalOpen}
        onClose={() => setRecurringModalOpen(false)}
      />
    </div>
  );
}
