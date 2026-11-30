import { useState, useRef, useEffect, useCallback } from 'react';
import { X, Send, User, ArrowUpRight, ArrowDownRight, ChevronRight } from 'lucide-react';
import { aiAPI } from '../../lib/api';
import ReactMarkdown from 'react-markdown';
import { useAuth } from '../../context/AuthContext';
import { notifyFinanceDataChanged } from '../../lib/financeEvents';

interface TransactionItem {
  id: number | string;
  amount: number;
  description: string;
  category_name: string;
  transaction_type: 'expense' | 'income';
  expense_date: string;
}

interface CategoryBreakdownItem {
  category_name: string;
  transaction_type: string;
  total_amount: number;
  transaction_count: number;
  average_amount: number;
}

interface SearchSummary {
  total_expense?: number;
  total_income?: number;
  net_savings?: number;
  total_transaction_count?: number;
  overall_average_amount?: number;
  highest_spending_category?: { category_name: string; amount: number; count: number } | null;
  lowest_spending_category?: { category_name: string; amount: number; count: number } | null;
  category_breakdown?: CategoryBreakdownItem[];
  monthly_comparison?: Array<{ month: string; total_expense: number; total_income: number; net: number; transaction_count: number }>;
}

interface SearchData {
  transactions: TransactionItem[];
  summary: SearchSummary;
  pagination: {
    page: number;
    limit: number;
    total_count: number;
    total_pages: number;
    has_more: boolean;
  };
  applied_filters: Record<string, any>;
}

interface Message {
  id: string;
  role: 'user' | 'ai';
  content: string;
  isError?: boolean;
  retryText?: string;
  retryKey?: string;
  searchData?: SearchData;
  deleteConfirm?: {
    confirmToken: string;
    transaction: TransactionItem;
  };
}

interface PendingRequest {
  text: string;
  idempotencyKey: string;
}

const PREDEFINED_PROMPTS = [
  "💰 How much did I spend this month?",
  "🔍 Show my food expenses",
  "📉 How can I save more next month?",
  "📊 Show my recent transactions",
];

const WELCOME_MESSAGE: Message = {
  id: '1',
  role: 'ai',
  content: "Hey there! 👋 I'm **SpendWise AI** — your personal finance assistant.\n\nI can help you with:\n- 💰 **Spending analysis** — where your money goes\n- 🔍 **Transaction search** — filter by category, date, or amount\n- 📊 **Budget tracking** — are you on track?\n- 💡 **Savings tips** — practical ways to save more\n- 🧠 **General questions** — ask me anything!\n\nYou can ask in English, Hindi, or Hinglish — whatever feels natural!"
};

interface AskSpendWiseAIProps {
  position: { top: number; left: number } | null;
  onPositionChange: (pos: { top: number; left: number } | null) => void;
}

function SearchResultCard({ data, onPageSelect }: { data: SearchData; onPageSelect?: (page: number) => void }) {
  const { transactions = [], summary = {}, pagination } = data;
  const [showAllBreakdown, setShowAllBreakdown] = useState(false);

  const totalExpense = summary.total_expense ?? 0;
  const totalIncome = summary.total_income ?? 0;
  const totalCount = pagination?.total_count ?? transactions.length;
  const breakdown = summary.category_breakdown || [];
  const visibleBreakdown = showAllBreakdown ? breakdown : breakdown.slice(0, 3);

  return (
    <div className="mt-2.5 bg-violet-50/70 rounded-xl p-2.5 border border-violet-100 text-xs space-y-2.5">
      {/* Summary KPI Banner */}
      <div className="grid grid-cols-2 gap-1.5">
        {totalExpense > 0 && (
          <div className="bg-white p-2 rounded-lg border border-black/5 shadow-2xs">
            <span className="text-[10px] uppercase font-semibold text-gray-700">Total Spent</span>
            <div className="text-sm font-bold text-rose-600">
              ₹{totalExpense.toLocaleString('en-IN')}
            </div>
          </div>
        )}
        {totalIncome > 0 && (
          <div className="bg-white p-2 rounded-lg border border-black/5 shadow-2xs">
            <span className="text-[10px] uppercase font-semibold text-gray-700">Total Income</span>
            <div className="text-sm font-bold text-emerald-600">
              ₹{totalIncome.toLocaleString('en-IN')}
            </div>
          </div>
        )}
        <div className="bg-white p-2 rounded-lg border border-black/5 shadow-2xs">
          <span className="text-[10px] uppercase font-semibold text-gray-700">Transactions</span>
          <div className="text-sm font-bold text-gray-800">
            {totalCount}
          </div>
        </div>
        {summary.highest_spending_category && (
          <div className="bg-white p-2 rounded-lg border border-black/5 shadow-2xs">
            <span className="text-[10px] uppercase font-semibold text-gray-700">Top Category</span>
            <div className="text-xs font-bold text-violet-700 truncate" title={summary.highest_spending_category.category_name}>
              {summary.highest_spending_category.category_name} (₹{summary.highest_spending_category.amount.toLocaleString('en-IN')})
            </div>
          </div>
        )}
      </div>

      {/* Category Breakdown Chips */}
      {breakdown.length > 0 && (
        <div className="space-y-1">
          <div className="flex items-center justify-between text-[10px] font-semibold text-gray-700 uppercase">
            <span>Category Breakdown</span>
            {breakdown.length > 3 && (
              <button
                type="button"
                onClick={() => setShowAllBreakdown(!showAllBreakdown)}
                className="text-violet-600 hover:text-violet-800 font-medium lowercase flex items-center gap-0.5 cursor-pointer"
              >
                {showAllBreakdown ? 'less' : `+${breakdown.length - 3} more`}
              </button>
            )}
          </div>
          <div className="flex flex-wrap gap-1">
            {visibleBreakdown.map((cat, idx) => (
              <span
                key={idx}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white text-gray-700 border border-violet-200 font-medium text-[10px]"
              >
                <span>{cat.category_name}:</span>
                <span className={cat.transaction_type === 'income' ? 'text-emerald-600 font-semibold' : 'text-gray-900 font-semibold'}>
                  ₹{cat.total_amount.toLocaleString('en-IN')}
                </span>
                <span className="text-[9px] text-gray-600 font-normal">({cat.transaction_count})</span>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Transactions List */}
      {transactions.length > 0 ? (
        <div className="space-y-1 pt-0.5">
          <div className="text-[10px] font-semibold text-gray-700 uppercase">
            Transactions ({transactions.length}{pagination?.total_count && pagination.total_count > transactions.length ? ` of ${pagination.total_count}` : ''})
          </div>
          <div className="space-y-1 max-h-44 overflow-y-auto pr-0.5">
            {transactions.map((t) => {
              const isIncome = t.transaction_type === 'income';
              return (
                <div
                  key={t.id}
                  className="flex items-center justify-between p-1.5 bg-white rounded-lg border border-black/5 hover:border-violet-200 transition-colors"
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <div className={`w-4 h-4 rounded-full flex items-center justify-center shrink-0 ${isIncome ? 'bg-emerald-100 text-emerald-600' : 'bg-rose-100 text-rose-600'}`}>
                      {isIncome ? <ArrowUpRight className="w-2.5 h-2.5" /> : <ArrowDownRight className="w-2.5 h-2.5" />}
                    </div>
                    <div className="min-w-0">
                      <p className="text-[11px] font-medium text-gray-800 truncate leading-tight">
                        {t.description || t.category_name}
                      </p>
                      <div className="flex items-center gap-1 text-[9px] text-gray-600">
                        <span>{t.expense_date}</span>
                        <span>•</span>
                        <span className="bg-gray-100 px-1 rounded text-gray-600 font-medium">
                          {t.category_name}
                        </span>
                      </div>
                    </div>
                  </div>
                  <div className={`text-[11px] font-bold shrink-0 ml-1.5 ${isIncome ? 'text-emerald-600' : 'text-gray-900'}`}>
                    {isIncome ? '+' : '-'}₹{t.amount.toLocaleString('en-IN')}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="text-center py-2 text-gray-600 text-[11px]">
          No matching transactions found.
        </div>
      )}

      {/* Pagination Bar */}
      {pagination && pagination.total_pages > 1 && (
        <div className="flex items-center justify-between pt-1 border-t border-violet-100 text-[10px] text-gray-600">
          <span>
            Page {pagination.page} of {pagination.total_pages}
          </span>
          {pagination.has_more && onPageSelect && (
            <button
              type="button"
              onClick={() => onPageSelect(pagination.page + 1)}
              className="text-violet-600 hover:text-violet-800 font-semibold flex items-center gap-0.5 cursor-pointer"
            >
              Next page <ChevronRight className="w-3 h-3" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Default bottom-right position: 40px inset keeps the 64px button clear of card */
/** edges and chart gutters on dashboard pages; users can still drag it anywhere. */
const DEFAULT_BOTTOM = 40;
const DEFAULT_RIGHT = 40;
const BTN_SIZE = 64;
const DRAG_THRESHOLD = 5; // px — below this, treat as click

export function AskSpendWiseAI({ position, onPositionChange }: AskSpendWiseAIProps) {
  const { user } = useAuth();
  const [isOpen, setIsOpen] = useState(false);
  const [messages, setMessages] = useState<Message[]>([WELCOME_MESSAGE]);

  // Clear messages when user changes (login/logout/demo switch)
  useEffect(() => {
    setMessages([WELCOME_MESSAGE]);
  }, [user?.id]);
  const [input, setInput] = useState('');
  const [isTyping, setIsTyping] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const pendingRequestRef = useRef<PendingRequest | null>(null);

  // ── Drag state (kept in refs to avoid re-renders during drag) ──
  const isDraggingRef = useRef(false);
  const dragStartRef = useRef<{ px: number; py: number; bx: number; by: number } | null>(null);
  const didDragRef = useRef(false);

  /** Convert the stored top/left position to bottom/right for the button style. */
  const getButtonStyle = (): React.CSSProperties => {
    if (position) {
      return { top: position.top, left: position.left };
    }
    return { bottom: DEFAULT_BOTTOM, right: DEFAULT_RIGHT };
  };

  /** Clamp a top/left position so the 64px button stays fully inside the viewport. */
  const clampToViewport = useCallback((top: number, left: number) => {
    const maxTop = window.innerHeight - BTN_SIZE;
    const maxLeft = window.innerWidth - BTN_SIZE;
    return {
      top: Math.max(0, Math.min(top, maxTop)),
      left: Math.max(0, Math.min(left, maxLeft)),
    };
  }, []);

  // ── Pointer-event drag handlers ──
  const handlePointerDown = useCallback((e: React.PointerEvent) => {
    // Only left button
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();

    // Capture pointer so we receive events even outside the button
    (e.target as HTMLElement).setPointerCapture(e.pointerId);

    const rect = (e.target as HTMLElement).getBoundingClientRect();
    dragStartRef.current = {
      px: e.clientX,
      py: e.clientY,
      bx: rect.left,
      by: rect.top,
    };
    didDragRef.current = false;
  }, []);

  const handlePointerMove = useCallback((e: React.PointerEvent) => {
    const start = dragStartRef.current;
    if (!start) return;

    const dx = e.clientX - start.px;
    const dy = e.clientY - start.py;

    // Only start visually dragging after exceeding threshold
    if (!isDraggingRef.current) {
      if (Math.abs(dx) + Math.abs(dy) < DRAG_THRESHOLD) return;
      isDraggingRef.current = true;
      didDragRef.current = true;
    }

    const clamped = clampToViewport(start.by + dy, start.bx + dx);
    onPositionChange(clamped);
  }, [clampToViewport, onPositionChange]);

  const handlePointerUp = useCallback((e: React.PointerEvent) => {
    if (dragStartRef.current) {
      (e.target as HTMLElement).releasePointerCapture(e.pointerId);
    }

    const wasDrag = didDragRef.current;
    isDraggingRef.current = false;
    dragStartRef.current = null;
    didDragRef.current = false;

    // If user didn't drag (or barely moved), treat as a click to open chat
    if (!wasDrag) {
      setIsOpen(true);
    }
  }, []);

  // ── Viewport resize: clamp position so button stays visible ──
  useEffect(() => {
    const handleResize = () => {
      if (!position) return;
      const clamped = clampToViewport(position.top, position.left);
      if (clamped.top !== position.top || clamped.left !== position.left) {
        onPositionChange(clamped);
      }
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [position, clampToViewport, onPositionChange]);

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  useEffect(() => {
    scrollToBottom();
  }, [messages, isTyping]);

  const handleSend = async (text: string, retryKey?: string) => {
    if (!text.trim() || isTyping) return; // block duplicate sends while a reply is in flight

    // Determine request UUID:
    // 1. Explicit retryKey from "Try again" button
    // 2. Or reuse pending UUID if the exact same text is being re-sent after failure/timeout
    // 3. Otherwise generate a brand new UUID v4 for the new logical request
    let requestKey: string;
    if (retryKey) {
      requestKey = retryKey;
    } else if (pendingRequestRef.current && pendingRequestRef.current.text === text) {
      requestKey = pendingRequestRef.current.idempotencyKey;
    } else {
      requestKey = crypto.randomUUID();
    }

    // Preserve the pending request state until definitive outcome
    pendingRequestRef.current = { text, idempotencyKey: requestKey };

    const userMsg: Message = { id: crypto.randomUUID(), role: 'user', content: text };
    setMessages(prev => [...prev, userMsg]);
    setInput('');
    setIsTyping(true);

    try {
      // Send conversation history for multi-turn context
      const historyToSend = messages.slice(-6).map(m => ({
        role: m.role as 'user' | 'ai',
        content: m.content
      }));
      const response = await aiAPI.chat(text, historyToSend, requestKey);
      const responseData = response.data;

      // Definitive outcome reached: clear preserved pending request
      pendingRequestRef.current = null;

      const action = responseData.actionExecuted;
      const aiMsg: Message = { 
        id: crypto.randomUUID(), 
        role: 'ai', 
        content: responseData.response || '',
        searchData: action?.type === 'transaction_search'
          ? action.data as SearchData
          : undefined,
        deleteConfirm: action?.type === 'delete_confirmation_required'
          ? {
              confirmToken: (action.data as any)?.confirm_token,
              transaction: (action.data as any)?.transaction,
            }
          : undefined,
      };
      setMessages(prev => [...prev, aiMsg]);
      // Notify dashboard to refresh data after confirmed mutations
      const mutationTypes = ['expense_created', 'transaction_updated', 'transaction_deleted', 'recurring_updated'];
      if (action && mutationTypes.includes(action.type)) {
        notifyFinanceDataChanged();
      }
    } catch {
      // Keep pendingRequestRef.current preserved so re-sending or clicking retry reuses requestKey
      const errorMsg: Message = {
        id: crypto.randomUUID(),
        role: 'ai',
        content: "Sorry, I couldn't process that right now. Please try again in a moment! 🔄",
        isError: true,
        retryText: text,
        retryKey: requestKey,
      };
      setMessages(prev => [...prev, errorMsg]);
    } finally {
      setIsTyping(false);
    }
  };

  return (
    <>
      {/* Floating Button — draggable */}
      <button
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        className={`fixed z-[60] flex items-center justify-center w-16 h-16 bg-black text-white rounded-full shadow-lg hover:scale-105 hover:bg-gray-800 transition-[opacity,transform] duration-300 touch-none select-none ${
          isOpen ? 'scale-0 opacity-0 pointer-events-none' : 'scale-100 opacity-100'
        }`}
        style={getButtonStyle()}
        aria-label="Open Ask SpendWise AI chat"
        title="Ask SpendWise AI"
      >
        <img src="/chatbot.png" alt="Chatbot" className="w-full h-full object-cover rounded-full pointer-events-none" />
      </button>

      {/* Chat Window — fixed bottom-right on all breakpoints. Mobile: viewport-safe
          width/height (12px edge margins, dvh-based height) so it can never overflow
          horizontally; desktop: 24px inset, same 380×600 cap as before.
          Closed state hides via opacity only — the previous `scale-50` made the always-mounted
          380px dialog measure exactly ~190px wide to layout audits / getBoundingClientRect,
          which is where the reported "190px chat" came from. `inert` keeps the hidden
          dialog out of the a11y tree and tab order. */}
      <div role="dialog" aria-label="Ask SpendWise AI" inert={!isOpen} className={`fixed bottom-3 right-3 sm:bottom-6 sm:right-6 w-[calc(100vw-24px)] sm:w-[380px] max-w-[calc(100vw-24px)] h-[min(600px,calc(100dvh-48px))] bg-white rounded-3xl shadow-2xl border border-black/10 flex flex-col overflow-hidden z-[60] transition-opacity duration-300 ${isOpen ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}>
        
        {/* Header */}
        <div className="bg-gradient-to-r from-violet-600 to-violet-800 p-4 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-white/20 rounded-xl flex items-center justify-center backdrop-blur-sm overflow-hidden shrink-0">
              <img src="/chatbot.png" alt="SpendWise AI" className="w-full h-full object-cover rounded-xl" />
            </div>
            <div>
              <h3 className="font-bold text-white tracking-tight">Ask SpendWise AI</h3>
              <div className="flex items-center gap-1.5 mt-0.5">
                <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
                <span className="text-[10px] text-white/80 font-medium uppercase tracking-widest">Online</span>
              </div>
            </div>
          </div>
          <button onClick={() => setIsOpen(false)} aria-label="Close chat" className="w-8 h-8 flex items-center justify-center rounded-full hover:bg-white/10 text-white/80 hover:text-white transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white">
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Chat Area */}
        <div className="flex-1 overflow-y-auto p-4 space-y-4 bg-[#F8F9FA]">
          {messages.map((msg) => (
            <div key={msg.id} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
              <div className={`flex gap-3 ${msg.searchData ? 'max-w-[95%]' : 'max-w-[85%]'} ${msg.role === 'user' ? 'flex-row-reverse' : 'flex-row'}`}>
                <div className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 ${msg.role === 'user' ? 'bg-[#F5F5F5] border border-black/5' : 'bg-violet-100 text-violet-600 overflow-hidden'}`}>
                  {msg.role === 'user' ? <User className="w-4 h-4 text-black/50" /> : <img src="/chatbot.png" alt="SpendWise AI" className="w-full h-full object-cover rounded-full" />}
                </div>
                <div className={`p-3 rounded-2xl text-sm ${msg.role === 'user' ? 'bg-black text-white rounded-tr-sm' : 'bg-white border border-black/5 text-black/80 rounded-tl-sm shadow-sm'}`}>
                  {msg.role === 'ai' ? (
                    <>
                      {msg.content && (
                        <ReactMarkdown
                          components={{
                            p: ({ children }) => <p className="mb-1 last:mb-0">{children}</p>,
                            strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
                            em: ({ children }) => <em className="italic">{children}</em>,
                            ul: ({ children }) => <ul className="list-disc list-inside mb-1">{children}</ul>,
                            ol: ({ children }) => <ol className="list-decimal list-inside mb-1">{children}</ol>,
                            li: ({ children }) => <li className="ml-1">{children}</li>,
                          }}
                        >
                          {msg.content}
                        </ReactMarkdown>
                      )}
                      {/* Search result card for transaction_search responses */}
                      {msg.searchData && (
                        <SearchResultCard data={msg.searchData} />
                      )}

                      {/* Explicit Delete Confirmation Widget */}
                      {msg.deleteConfirm && (
                        <div className="mt-3 p-3 bg-red-50/80 border border-red-200/80 rounded-xl space-y-2">
                          <p className="text-xs text-red-800 font-medium">
                            Delete confirmation requested:
                          </p>
                          <div className="flex gap-2">
                            <button
                              type="button"
                              onClick={async () => {
                                if (deleting) return;
                                setDeleting(true);
                                try {
                                  const res = await aiAPI.confirmDelete(msg.deleteConfirm!.confirmToken);
                                  if (res.data.success) {
                                    const successMsg = {
                                      id: crypto.randomUUID(),
                                      role: 'ai' as const,
                                      content: `✅ Transaction #${msg.deleteConfirm!.transaction.id} deleted.`,
                                    };
                                    setMessages((prev) => [...prev, successMsg]);
                                    notifyFinanceDataChanged();
                                  } else {
                                    const failMsg = {
                                      id: crypto.randomUUID(),
                                      role: 'ai' as const,
                                      content: res.data.message || 'Failed to delete transaction.',
                                      isError: true,
                                    };
                                    setMessages((prev) => [...prev, failMsg]);
                                  }
                                } catch (e: any) {
                                  const errMsg = {
                                    id: crypto.randomUUID(),
                                    role: 'ai' as const,
                                    content: e?.response?.data?.message || e?.response?.data?.error || 'Failed to delete transaction.',
                                    isError: true,
                                  };
                                  setMessages((prev) => [...prev, errMsg]);
                                } finally {
                                  setDeleting(false);
                                }
                              }}
                              disabled={deleting}
                              className="px-3 py-1.5 text-xs font-semibold bg-red-600 text-white rounded-lg hover:bg-red-700 transition cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                            >
                              {deleting ? 'Deleting…' : 'Yes, Delete'}
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                if (cancelling) return;
                                setCancelling(true);
                                try {
                                  const res = await aiAPI.cancelDelete(msg.deleteConfirm!.confirmToken);
                                  if (res.data.success) {
                                    const cancelMsg = {
                                      id: crypto.randomUUID(),
                                      role: 'ai' as const,
                                      content: 'Deletion cancelled.',
                                    };
                                    setMessages((prev) => [...prev, cancelMsg]);
                                  } else {
                                    const failMsg = {
                                      id: crypto.randomUUID(),
                                      role: 'ai' as const,
                                      content: res.data.message || 'Failed to cancel deletion.',
                                      isError: true,
                                    };
                                    setMessages((prev) => [...prev, failMsg]);
                                  }
                                } catch (e: any) {
                                  const errMsg = {
                                    id: crypto.randomUUID(),
                                    role: 'ai' as const,
                                    content: e?.response?.data?.message || e?.response?.data?.error || 'Failed to cancel deletion.',
                                    isError: true,
                                  };
                                  setMessages((prev) => [...prev, errMsg]);
                                } finally {
                                  setCancelling(false);
                                }
                              }}
                              disabled={cancelling}
                              className="px-3 py-1.5 text-xs font-medium bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 transition cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                            >
                              {cancelling ? 'Cancelling…' : 'Cancel'}
                            </button>
                          </div>
                        </div>
                      )}
                      {msg.isError && msg.retryKey && msg.retryText && (
                        <button
                          type="button"
                          onClick={() => handleSend(msg.retryText!, msg.retryKey)}
                          className="mt-2 text-xs font-semibold text-violet-600 hover:text-violet-800 underline flex items-center gap-1 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-600"
                        >
                          Try again
                        </button>
                      )}
                    </>
                  ) : (
                    msg.content
                  )}
                </div>
              </div>
            </div>
          ))}

          {isTyping && (
            <div className="flex justify-start">
              <div className="flex gap-3 max-w-[85%] flex-row">
                <div className="w-8 h-8 rounded-full bg-violet-100 text-violet-600 flex items-center justify-center shrink-0 overflow-hidden">
                  <img src="/chatbot.png" alt="SpendWise AI" className="w-full h-full object-cover rounded-full" />
                </div>
                <div className="p-4 rounded-2xl bg-white border border-black/5 rounded-tl-sm shadow-sm flex items-center gap-1">
                  <span className="w-1.5 h-1.5 bg-black/30 rounded-full animate-bounce"></span>
                  <span className="w-1.5 h-1.5 bg-black/30 rounded-full animate-bounce" style={{ animationDelay: '150ms' }}></span>
                  <span className="w-1.5 h-1.5 bg-black/30 rounded-full animate-bounce" style={{ animationDelay: '300ms' }}></span>
                </div>
              </div>
            </div>
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* Suggested Prompts */}
        {messages.length === 1 && (
          <div className="px-4 pb-3 bg-[#F8F9FA]">
            <p className="text-[10px] text-black/30 font-medium uppercase tracking-wider mb-2">Try asking</p>
            <div className="grid grid-cols-2 gap-2">
              {PREDEFINED_PROMPTS.map((prompt, i) => (
                <button
                  key={i}
                  onClick={() => handleSend(prompt)}
                  className="text-left text-[11px] leading-snug text-black/70 bg-white hover:bg-violet-50 hover:text-violet-700 border border-black/10 hover:border-violet-200 px-3.5 py-3 min-h-[40px] rounded-xl transition-all duration-200 shadow-sm hover:shadow-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-600"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Input Area */}
        <div className="p-4 bg-white border-t border-black/5 shrink-0">
          <form
            onSubmit={(e) => { e.preventDefault(); handleSend(input); }}
            className="flex items-center gap-2 bg-[#F5F5F5] px-1.5 py-2 rounded-full border border-black/5 focus-within:border-black/20 focus-within:bg-white transition-all shadow-sm"
          >
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask me anything..."
              aria-label="Message Ask SpendWise AI"
              className="flex-1 min-h-[38px] bg-transparent px-3 text-sm focus:outline-none text-black placeholder:text-black/40"
            />
            <button
              type="submit"
              disabled={!input.trim() || isTyping}
              className="w-9 h-9 bg-black text-white rounded-full flex items-center justify-center shrink-0 disabled:opacity-50 disabled:cursor-not-allowed hover:bg-gray-800 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-600"
            >
              <Send className="w-3.5 h-3.5 -ml-0.5" />
            </button>
          </form>
        </div>
      </div>
    </>
  );
}
