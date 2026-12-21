/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { lazy, Suspense, useEffect, useState } from 'react';
import { Navbar, NavTab } from './components/Navbar';
import { IdentitiesView } from './components/IdentitiesView';
import { MatrixRain } from './components/MatrixRain';

// Medicare and the copilot are separate tabs: load them on first open instead
// of shipping their code (and the Gemini SDK) to every visitor. IdentitiesView
// stays eager because it is the landing tab.
const MedicareView = lazy(() => import('./components/MedicareView').then((m) => ({ default: m.MedicareView })));
const GeminiChatbot = lazy(() => import('./components/GeminiChatbot').then((m) => ({ default: m.GeminiChatbot })));
const CriticalFieldsReviewPanel = lazy(() =>
  import('./components/CriticalFieldsReviewPanel').then((m) => ({ default: m.CriticalFieldsReviewPanel })),
);
import { ErrorBoundary } from './components/ErrorBoundary';
import type { DocumentCountResponse, JobCountResponse, ServiceAvailabilityResponse } from './types';

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTab>('identities');
  // Tabs mount on first open, then stay mounted (see the JSX comment below).
  const [openedTabs, setOpenedTabs] = useState<ReadonlySet<NavTab>>(() => new Set<NavTab>(['identities']));
  useEffect(() => {
    setOpenedTabs((prev) => (prev.has(activeTab) ? prev : new Set(prev).add(activeTab)));
  }, [activeTab]);

  const [statusBar, setStatusBar] = useState({
    dgxWorkerAvailable: false,
    documentCount: 0,
    queuedJobs: 0,
    processingJobs: 0,
  });
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusLoaded, setStatusLoaded] = useState(false);
  const [criticalInvalid, setCriticalInvalid] = useState(0);
  const [criticalReviewOpen, setCriticalReviewOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;

    const fetchStatusBarData = async () => {
      const [servicesResponse, documentsResponse, jobsResponse] = await Promise.all([
        fetch('/api/services/status'),
        fetch('/api/documents/count'),
        fetch('/api/jobs/count'),
      ]);
      if (!servicesResponse.ok || !documentsResponse.ok || !jobsResponse.ok) {
        throw new Error(
          `status request failed (${servicesResponse.status}/${documentsResponse.status}/${jobsResponse.status})`,
        );
      }
      const services = (await servicesResponse.json()) as ServiceAvailabilityResponse[];
      const documents = (await documentsResponse.json()) as DocumentCountResponse;
      const jobs = (await jobsResponse.json()) as JobCountResponse;
      const dgxWorker = services.find((service) => service.service === 'dgx_worker');

      if (!cancelled) {
        setStatusBar({
          dgxWorkerAvailable: Boolean(dgxWorker?.available),
          documentCount: typeof documents.count === 'number' ? documents.count : 0,
          queuedJobs: typeof jobs.queued === 'number' ? jobs.queued : 0,
          processingJobs: typeof jobs.processing === 'number' ? jobs.processing : 0,
        });
        setStatusError(null);
        setStatusLoaded(true);
        setCriticalInvalid(typeof documents.criticalInvalid === 'number' ? documents.criticalInvalid : 0);
      }
    };

    fetchStatusBarData().catch((error) => {
      console.error('Failed to fetch application status:', error);
      if (!cancelled) setStatusError(error instanceof Error ? error.message : 'Status unavailable');
    });
    const refresh = () => {
      fetchStatusBarData().catch((error) => {
        console.error('Failed to refresh application status:', error);
        if (!cancelled) setStatusError(error instanceof Error ? error.message : 'Status unavailable');
      });
    };
    // Skip the poll while the tab is hidden -- nobody can see a stale status
    // bar in a background tab, and the refetch on return covers freshness.
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      refresh();
    }, 60_000);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  return (
    <div className="min-h-screen bg-void text-slate-300 flex flex-col font-mono selection:bg-matrix-500 selection:text-black relative">
      <MatrixRain />
      <div className="relative z-10 flex flex-col min-h-screen">
        <Navbar activeTab={activeTab} setActiveTab={setActiveTab} />

        {/* Live Status Bar */}
        <div className="bg-black/70 backdrop-blur-sm border-b border-matrix-500/15 py-1.5 px-3 sm:px-4 text-[9px] sm:text-[10px] font-mono tracking-wider sm:tracking-widest uppercase">
          <div className="max-w-screen-2xl mx-auto flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
            <div className="flex items-center gap-4 flex-wrap">
              <span
                className={`flex items-center gap-1.5 font-bold ${!statusLoaded ? 'text-slate-400' : statusBar.dgxWorkerAvailable ? 'text-matrix-400 text-glow-green' : 'text-amber-400'}`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full glow-pulse ${!statusLoaded ? 'bg-slate-500' : statusBar.dgxWorkerAvailable ? 'bg-matrix-500' : 'bg-amber-400'}`}
                />
                DGX WORKER: {!statusLoaded ? 'CHECKING' : statusBar.dgxWorkerAvailable ? 'LIVE' : 'UNCONFIGURED'}
              </span>
            </div>

            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-cyan-400 font-bold text-glow-cyan">
              <span>{statusLoaded ? `${statusBar.documentCount} DOCUMENTS` : 'STATUS CHECK…'}</span>
              {statusLoaded && (statusBar.queuedJobs > 0 || statusBar.processingJobs > 0) && (
                <span className="text-amber-300" title="Jobs still waiting for or running in the OCR worker">
                  {statusBar.queuedJobs} QUEUED · {statusBar.processingJobs} PROCESSING
                </span>
              )}
              {criticalInvalid > 0 && (
                <button
                  type="button"
                  onClick={() => setCriticalReviewOpen(true)}
                  className="text-amber-300 normal-case tracking-normal text-left underline underline-offset-2 hover:text-amber-200"
                  title="Malformed critical fields are retained for human review"
                >
                  {criticalInvalid} critical values need review
                </button>
              )}
              {statusError && (
                <span className="text-rose-300 normal-case tracking-normal" title={statusError}>
                  status unavailable
                </span>
              )}
            </div>
          </div>
        </div>

        <main className="flex-1 w-full min-w-0 max-w-screen-2xl mx-auto px-3 py-4 sm:px-6 sm:py-6 lg:px-8">
          <ErrorBoundary resetKey={activeTab}>
            <Suspense
              fallback={<div className="p-10 text-center text-xs font-mono text-slate-500">Loading module...</div>}
            >
              {/* One-time render per tab the first time it is opened, then the
                  tab stays mounted (CSS-hidden) when inactive -- the Copilot's
                  message history and the Identities view's selected detail used
                  to be destroyed by every tab switch. display:contents keeps the
                  layout identical to the previous conditional rendering, and the
                  lazy() imports still fire only on first open. */}
              <div className={activeTab === 'identities' ? 'contents' : 'hidden'}>
                <IdentitiesView />
              </div>
              {openedTabs.has('medicare') && (
                <div className={activeTab === 'medicare' ? 'contents' : 'hidden'}>
                  <MedicareView />
                </div>
              )}
              {openedTabs.has('copilot') && (
                <div className={activeTab === 'copilot' ? 'contents' : 'hidden'}>
                  <GeminiChatbot />
                </div>
              )}
            </Suspense>
          </ErrorBoundary>
        </main>
        {criticalReviewOpen && (
          <Suspense fallback={null}>
            <CriticalFieldsReviewPanel onClose={() => setCriticalReviewOpen(false)} />
          </Suspense>
        )}
      </div>
    </div>
  );
}
