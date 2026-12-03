import { BrowserRouter as Router, Routes, Route, useSearchParams, useLocation, Navigate } from 'react-router-dom';
import { useState, useEffect } from 'react';
import { trackPageView } from './lib/analytics';
import { useAuth } from './context/AuthContext';

// Component to handle tracking page views on route change
function AnalyticsTracker() {
  const location = useLocation();

  useEffect(() => {
    trackPageView(location.pathname + location.search);
  }, [location]);

  return null;
}


// Landing page components
import { Navbar }            from './components/Navbar';
import { Hero }              from './components/Hero';
import { DashboardCarousel } from './components/DashboardCarousel';
import { AIIntelligence }    from './components/AIIntelligence';
import { About }             from './components/About';
import { ProjectHighlights } from './components/ProjectHighlights';
import { Footer }            from './components/Footer';
import { AuthModal }         from './components/AuthModal';

// Dashboard layout
import { DashboardLayout }   from './components/dashboard/DashboardLayout';
import { ProtectedRoute }    from './components/ProtectedRoute';

// Global voice assistant (mounted at app level so it survives route changes)
import { SaviAssistant }     from './components/SaviAssistant';

// Dashboard pages
import { DashboardOverview } from './components/dashboard/DashboardOverview';
import { ExpensesPage } from './components/dashboard/ExpensesPage';
import { BudgetsPage } from './components/dashboard/BudgetsPage';
import { AnalyticsPage } from './components/dashboard/AnalyticsPage';
import { InsightsPage } from './components/dashboard/InsightsPage';
import { ProfilePage } from './components/dashboard/ProfilePage';
import { SettingsPage } from './components/dashboard/SettingsPage';
import { HistoryPage } from './components/dashboard/HistoryPage';
import { GoalsPage } from './components/dashboard/GoalsPage';

// Legal pages
import PrivacyPage from './pages/PrivacyPage';
import TermsPage from './pages/TermsPage';


// ─── Landing Page ────────────────────────────────────────────────────────────
function LandingPage() {
  const { isAuthenticated, isLoading } = useAuth();
  const [isAuthOpen, setIsAuthOpen] = useState(false);
  const [authView, setAuthView]     = useState<'login' | 'signup' | 'forgot-password' | 'reset-password'>('login');
  const [searchParams, setSearchParams] = useSearchParams();
  const [verificationSuccess, setVerificationSuccess] = useState(false);
  const [deletedToast, setDeletedToast] = useState(false);

  useEffect(() => {
    let shouldUpdateParams = false;

    if (searchParams.get('verified') === 'true') {
      setTimeout(() => {
      setAuthView('login');
      setVerificationSuccess(true);
      setIsAuthOpen(true);
    }, 0);
    searchParams.delete('verified');
    shouldUpdateParams = true;
    }

    if (searchParams.has('reset_token')) {
      // Delay state updates to avoid React warning about synchronous setState in useEffect
      setTimeout(() => {
        setAuthView('reset-password');
        setIsAuthOpen(true);
      }, 0);
    }

    // Protected routes redirect here with ?login=1 when the session is expired
    // or the user is signed out — auto-open the login modal so they land in the
    // auth flow instead of silently staring at the marketing page.
    if (searchParams.get('login') === '1') {
      setTimeout(() => {
        setAuthView('login');
        setIsAuthOpen(true);
      }, 0);
      searchParams.delete('login');
      shouldUpdateParams = true;
    }



    if (searchParams.get('deleted') === 'true') {
      setTimeout(() => setDeletedToast(true), 0);
      searchParams.delete('deleted');
      shouldUpdateParams = true;
      setTimeout(() => setDeletedToast(false), 5000);
    }

    if (shouldUpdateParams) {
      setSearchParams(searchParams, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  // Redirect already-authenticated users straight to the dashboard.
  // Only redirect once the session check is complete (isLoading === false).
  // This must come AFTER every hook: an early return above the useEffect
  // made the hook order depend on auth state (rules-of-hooks violation,
  // and a crash for signed-in users landing on "/").
  if (!isLoading && isAuthenticated) {
    return <Navigate to="/dashboard" replace />;
  }

  const openAuth = (view: 'login' | 'signup' | 'forgot-password' | 'reset-password') => {
    setAuthView(view);
    setIsAuthOpen(true);
    setVerificationSuccess(false);
  };

  return (
    <div className="flex flex-col bg-white min-h-screen relative">
      {/* Deleted Account Toast */}
      {deletedToast && (
        <div className="fixed top-24 left-1/2 -translate-x-1/2 z-[200] bg-emerald-50 border border-emerald-200 text-emerald-800 px-6 py-3 rounded-full shadow-xl flex items-center gap-3 animate-in fade-in slide-in-from-top-4 duration-300">
          <svg className="w-5 h-5 text-emerald-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
          </svg>
          <span className="font-medium text-sm">Your account and all associated data have been permanently deleted.</span>
        </div>
      )}

      {/* 1. Navbar */}
      <div className="h-screen flex flex-col overflow-hidden relative">
        <Navbar onOpenAuth={openAuth} />
        {/* 2. Hero Section */}
        <Hero />
      </div>

      {/* 3. Dashboard Preview Section */}
      <DashboardCarousel />

      {/* 4. AI Insights Section */}
      <AIIntelligence />

      {/* 5. How SpendWise Works Section */}
      <About />

      {/* 6. Project Highlights Section */}
      <ProjectHighlights />

      {/* 7. Footer */}
      <Footer />

      <AuthModal
        isOpen={isAuthOpen}
        onClose={() => {
          setIsAuthOpen(false);
          // Clean up reset_token from URL on close if present
          if (searchParams.has('reset_token')) {
            searchParams.delete('reset_token');
            searchParams.delete('email');
            setSearchParams(searchParams, { replace: true });
          }
        }}
        initialView={authView}
        verificationSuccess={verificationSuccess}
        resetToken={searchParams.get('reset_token')}
      />
    </div>
  );
}

// ─── App Router ──────────────────────────────────────────────────────────────
function App() {
  const { isAuthenticated, isLoading } = useAuth();

  return (
    <Router>
      <AnalyticsTracker />
      <Routes>
        {/* Landing page */}
        <Route path="/" element={<LandingPage />} />

        {/* Legal pages */}
        <Route path="/privacy" element={<PrivacyPage />} />
        <Route path="/terms" element={<TermsPage />} />

        {/* Dashboard — all inner pages nested under shared layout */}
        <Route path="/dashboard" element={
          <ProtectedRoute>
            <DashboardLayout />
          </ProtectedRoute>
        }>
          <Route index                   element={<DashboardOverview />} />
          <Route path="transactions"     element={<ExpensesPage />} />
          {/* Old path kept working: bookmarks and shared links land on the new URL. */}
          <Route path="expenses"         element={<Navigate to="/dashboard/transactions" replace />} />
          <Route path="budgets"          element={<BudgetsPage />} />
          <Route path="analytics"        element={<AnalyticsPage />} />
          <Route path="insights"         element={<InsightsPage />} />
          <Route path="history"          element={<HistoryPage />} />
          <Route path="goals"            element={<GoalsPage />} />
          <Route path="profile"          element={<ProfilePage />} />
          <Route path="settings"         element={<SettingsPage />} />
        </Route>
      </Routes>

      {/* Global voice assistant — outside <Routes> so the voice session is not
          reset when navigating between dashboard pages. Signed-in users only. */}
      {!isLoading && isAuthenticated && <SaviAssistant />}
    </Router>
  );
}

export default App;
