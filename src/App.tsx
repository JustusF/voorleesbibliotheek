import { lazy, Suspense, useState } from 'react'
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom'
import { motion, AnimatePresence, MotionConfig } from 'framer-motion'
import { HomePage } from './pages/HomePage'
import { AppProvider, useSyncStatus, useSyncErrors } from './context/AppContext'
import { ErrorBoundary } from './components/ErrorBoundary'
import { StorageWarning } from './components/StorageWarning'
import { RealtimeNotifier } from './components/RealtimeNotifier'
import { ToastProvider } from './components/ui'
import { isSupabaseConfigured } from './lib/supabase'
import { syncPendingProgress } from './lib/storage'

// Lazy-load pages that aren't immediately needed
const ListenPage = lazy(() => import('./pages/ListenPage').then(m => ({ default: m.ListenPage })))
const ReadPage = lazy(() => import('./pages/ReadPage').then(m => ({ default: m.ReadPage })))
const AdminPage = lazy(() => import('./pages/AdminPage').then(m => ({ default: m.AdminPage })))

function PageLoader() {
  return (
    <div className="min-h-screen flex items-center justify-center">
      <motion.div
        animate={{ rotate: 360 }}
        transition={{ duration: 1, repeat: Infinity, ease: 'linear' }}
        className="w-10 h-10 border-4 border-honey border-t-transparent rounded-full"
      />
    </div>
  )
}

type SyncStatus = 'idle' | 'syncing' | 'success' | 'error' | 'offline'

function SyncIndicator({ status, isOnline }: { status: SyncStatus; isOnline: boolean }) {
  const displayStatus = !isOnline ? 'offline' : status

  // Alleen melden wat iemand moet weten. "Gesynchroniseerd" bij elke pagina
  // zegt een voorlezer niets en dekt de onderste knop af.
  if (displayStatus !== 'error' && displayStatus !== 'offline') return null

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: 20 }}
        className="fixed bottom-4 right-4 z-50"
        role="status"
        aria-live="polite"
      >
        <div className={`
          flex items-center gap-2 px-4 py-2 rounded-full shadow-soft text-sm
          ${displayStatus === 'error' ? 'bg-sunset text-white' : ''}
          ${displayStatus === 'offline' ? 'bg-cream-dark text-cocoa-light' : ''}
        `}>
          {displayStatus === 'error' && (
            <>
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
              </svg>
              <span>Sync mislukt</span>
            </>
          )}
          {displayStatus === 'offline' && (
            <>
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M18.364 5.636a9 9 0 010 12.728m0 0l-2.829-2.829m2.829 2.829L21 21M15.536 8.464a5 5 0 010 7.072m0 0l-2.829-2.829m-4.243 2.829a4.978 4.978 0 01-1.414-2.83m-1.414 5.658a9 9 0 01-2.167-9.238m7.824 2.167a1 1 0 111.414 1.414m-1.414-1.414L3 3m8.293 8.293l1.414 1.414" />
              </svg>
              <span>Offline modus</span>
            </>
          )}
        </div>
      </motion.div>
    </AnimatePresence>
  )
}

function SyncErrorBanner() {
  const { syncErrors, clearSyncErrors } = useSyncErrors()
  const { isOnline } = useSyncStatus()
  const [retrying, setRetrying] = useState(false)
  const canRetry = syncErrors.some(error => error.table === 'progress' && error.operation === 'upsert')

  if (syncErrors.length === 0) return null

  const retry = async () => {
    setRetrying(true)
    try {
      await syncPendingProgress()
    } finally {
      setRetrying(false)
    }
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: -20 }}
      animate={{ opacity: 1, y: 0 }}
      className="sync-error-notice fixed top-[max(1rem,env(safe-area-inset-top))] left-4 right-4 z-50 max-w-md mx-auto"
    >
      <div className="bg-sunset-light text-ink rounded-2xl shadow-lifted px-4 py-3 flex flex-wrap items-center gap-x-3 gap-y-1">
        <div className="text-sm flex-1 basis-full" role="status">
          {syncErrors.map(error => <p key={error.message}>{error.message}</p>)}
        </div>
        {canRetry && (
          <button
            type="button"
            onClick={retry}
            disabled={!isOnline || retrying}
            className="min-h-11 underline font-semibold text-sm disabled:opacity-70"
          >
            {retrying ? 'Bezig met bijwerken…' : 'Nu bijwerken'}
          </button>
        )}
        <button
          type="button"
          onClick={clearSyncErrors}
          className="min-h-11 ml-auto px-1 text-sm font-medium"
          aria-label="Melding sluiten"
        >
          Sluiten
        </button>
      </div>
    </motion.div>
  )
}

function AppContent() {
  const { isOnline, syncStatus, isLoading } = useSyncStatus()
  // On a device that has never opened the app there is nothing in localStorage
  // yet. Wait for the first sync, otherwise a personal reader link opens on
  // "Wie ben jij?" because the reader is not known yet.
  const [firstVisit] = useState(
    () => isSupabaseConfigured && localStorage.getItem('voorleesbibliotheek_books') === null
  )

  if (firstVisit && isLoading) return <PageLoader />

  // First visit and the library could not be fetched: say so. Showing the
  // screens anyway gives an empty bookshelf and placeholder names, and a
  // reader who then adds "the missing book" creates a duplicate.
  if (firstVisit && localStorage.getItem('voorleesbibliotheek_books') === null) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6">
        <div className="max-w-sm text-center">
          <h1 className="font-display text-2xl text-cocoa mb-3">De bibliotheek laadt niet</h1>
          <p className="text-cocoa-light mb-6">
            {isOnline
              ? 'We krijgen de boeken nu niet binnen. Probeer het zo nog een keer.'
              : 'Je hebt geen internet. Maak verbinding en probeer het opnieuw.'}
          </p>
          <button
            onClick={() => window.location.reload()}
            className="px-6 py-3 rounded-xl bg-honey text-ink font-medium hover:bg-honey-dark transition-colors"
          >
            Opnieuw proberen
          </button>
        </div>
      </div>
    )
  }

  return (
    <>
      <Suspense fallback={<PageLoader />}>
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/luisteren" element={<ListenPage />} />
          <Route path="/voorlezen" element={<ReadPage />} />
          <Route path="/beheer" element={<AdminPage />} />
          {/* Onbekend adres (typfout, oude link): naar de startpagina, geen leeg scherm */}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
      <SyncErrorBanner />
      <SyncIndicator status={syncStatus} isOnline={isOnline} />
      <RealtimeNotifier />
    </>
  )
}

function App() {
  return (
    <ErrorBoundary>
      <MotionConfig reducedMotion="user">
      <AppProvider>
        <ToastProvider>
          <BrowserRouter>
            <StorageWarning />
            <AppContent />
          </BrowserRouter>
        </ToastProvider>
      </AppProvider>
      </MotionConfig>
    </ErrorBoundary>
  )
}

export default App
