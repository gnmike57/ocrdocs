/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Medicare index — the full archive PHI extraction as a reviewable page.
 *
 * Every deduplicated patient in the corpus (GET /api/medicare/patients), with
 * their Medicare number, checksum verdict, DOB, expiry dates and the source
 * documents each value came from. Search, filter and sort all happen in SQLite
 * so the whole corpus is navigable without shipping it to the browser.
 *
 * Two things this page is deliberately honest about:
 *  - `medicare_valid`: a verified checksum is strong evidence the digits are a
 *    real Medicare number; 'failed' and blank are surfaced, not hidden.
 *  - `name_status`: where the extractor only caught a form heading or a piece of
 *    prose, the name is shown as unavailable rather than passed off as a
 *    patient. Those rows are still searchable by Medicare number / DOB.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  RefreshCw,
  Search,
  FileSpreadsheet,
  ShieldCheck,
  ShieldAlert,
  ShieldQuestion,
  UserRound,
  X,
  ChevronLeft,
  ChevronRight,
  ArrowUpDown,
  AlertTriangle,
  Database,
  ListFilter,
  UserX,
  Copy,
  Check,
  ClipboardCheck,
  CheckCircle2,
  Undo2,
} from 'lucide-react';
import type {
  MedicareAfterpayRecord,
  MedicareAfterpayState,
  MedicarePatient,
  MedicareQueryResponse,
  MedicareSummary,
} from '../types';
// The owner's expiry rule, imported so the UI and the importer cannot disagree about
// which value is real. Lives in src/utils because both the browser bundle and the
// server use it. See src/utils/medicareExpiry.ts.
import { displayExpiry, monthsUntilExpiry } from '../utils/medicareExpiry';
import { errorMessage, isAbortError } from '../utils/errorText';

const PAGE_SIZES = [25, 50, 100, 200];

interface Filters {
  q: string;
  expiry_state: string;
  sex: string;
  state: string;
  afterpay_state: string;
}

const EMPTY_FILTERS: Filters = {
  q: '',
  expiry_state: 'all',
  sex: '',
  state: '',
  afterpay_state: 'all',
};

function buildQuery(filters: Filters, sort: string, dir: string, limit: number, offset: number): string {
  const p = new URLSearchParams();
  if (filters.q.trim()) p.set('q', filters.q.trim());
  if (filters.expiry_state !== 'all') p.set('expiry_state', filters.expiry_state);
  if (filters.sex) p.set('sex', filters.sex);
  if (filters.state) p.set('state', filters.state);
  if (filters.afterpay_state !== 'all') p.set('afterpay_state', filters.afterpay_state);
  p.set('sort', sort);
  p.set('dir', dir);
  p.set('limit', String(limit));
  p.set('offset', String(offset));
  return p.toString();
}

function formatAfterpayUsedAt(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

/** Full address when any part is available; empty string when none is on file. */
function displayFullAddress(row: {
  address_full?: string;
  suburb?: string;
  state?: string;
  postcode?: string;
}): string {
  const street = String(row.address_full ?? '').trim();
  const suburb = String(row.suburb ?? '').trim();
  const state = String(row.state ?? '').trim();
  const postcode = String(row.postcode ?? '').trim();
  if (street) {
    const hasSuburb = suburb ? street.toLowerCase().includes(suburb.toLowerCase()) : true;
    const hasPostcode = postcode ? street.includes(postcode) : true;
    if (hasSuburb && hasPostcode) return street;
  }
  const tail = [suburb, [state, postcode].filter(Boolean).join(' ')].filter(Boolean).join(' ');
  return [street, tail].filter(Boolean).join(', ');
}

/** Verdict badge for the Medicare checksum. */
function MedicareBadge({ row }: { row: MedicarePatient }) {
  if (!row.medicare_number) {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] font-mono uppercase text-slate-600 border border-slate-700/60 rounded px-1.5 py-0.5">
        <UserX className="w-3 h-3" /> none
      </span>
    );
  }
  if (row.medicare_valid === 1) {
    return (
      <span
        className="inline-flex items-center gap-1 text-[10px] font-mono uppercase text-matrix-400 text-glow-green border border-matrix-500/40 bg-matrix-900/30 rounded px-1.5 py-0.5"
        title="Australian Medicare checksum verified (mod 10)"
      >
        <ShieldCheck className="w-3 h-3" /> verified
      </span>
    );
  }
  if (row.medicare_valid === 0) {
    return (
      <span
        className="inline-flex items-center gap-1 text-[10px] font-mono uppercase text-rose-400 border border-rose-500/40 bg-rose-950/30 rounded px-1.5 py-0.5"
        title="Checksum failed — the digits are probably an OCR misread"
      >
        <ShieldAlert className="w-3 h-3" /> failed
      </span>
    );
  }
  return (
    <span
      className="inline-flex items-center gap-1 text-[10px] font-mono uppercase text-amber-300 border border-amber-500/40 bg-amber-950/30 rounded px-1.5 py-0.5"
      title="No verifiable checksum on this number length"
    >
      <ShieldQuestion className="w-3 h-3" /> unchecked
    </span>
  );
}

function NameCell({ row }: { row: MedicarePatient }) {
  if (row.name_status === 'ok' && row.name_display) {
    return <span className="text-slate-200">{row.name_display}</span>;
  }
  return (
    <span
      className="text-slate-500 italic"
      title={
        row.name_status === 'form_label'
          ? 'Extractor captured a form heading, not a person — match by Medicare number or DOB'
          : row.name_status === 'missing'
            ? 'No name was captured for this patient — match by Medicare number or DOB'
            : 'Extracted name looks like a sentence fragment — verify against the source document'
      }
    >
      name unavailable
    </span>
  );
}

/**
 * Whole months from now until the expiry month, or null when unusable.
 *
 * Deliberately NOT a day count: the owner's rule is MM/YY, and the stored day is a
 * synthetic 01, so counting days from it would report a card expiring "09/2026" as
 * expired on 3 September. The rule itself lives in src/utils/medicareExpiry.ts.
 */
function monthsUntil(iso: string): number | null {
  return monthsUntilExpiry(iso);
}

/** Friendly Australian date display: API keeps ISO YYYY-MM-DD, the UI shows DD/MM/YYYY. */
function displayDob(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
  return m ? `${m[3]}/${m[2]}/${m[1]}` : iso || '—';
}

function expiryMonthsLabel(m: number): string {
  return m < 0 ? `expired ${Math.abs(m)}mo ago` : m === 0 ? 'this month' : `in ${m}mo`;
}

function ExpiryCell({ row }: { row: MedicarePatient }) {
  // OWNER RULE: the expiry is only ever MM/YY or MM/YYYY inside 09/2026..09/2031. The
  // importer has already cleared anything else, and displayExpiry re-checks defensively,
  // so a rejected value can never reach the screen -- not even as a raw tooltip.
  const display = displayExpiry(row.expiry_best_date);
  if (!display) {
    return (
      <span className="text-slate-600" title="No expiry inside the accepted 09/2026 - 09/2031 window">
        —
      </span>
    );
  }
  // Measured in whole MONTHS, not days: the owner defines the expiry at month
  // granularity and the stored day is a synthetic 01, so a day count would claim false
  // precision (a "09/2026" card reading as expired on the 3rd).
  const m = monthsUntil(row.expiry_best_date);
  const tone = m === null ? 'text-slate-400' : m < 0 ? 'text-rose-400' : m <= 3 ? 'text-amber-300' : 'text-slate-300';
  return (
    <span className={tone} title={`Valid expiry ${display} (accepted 09/2026 - 09/2031)`}>
      {display}
      {m !== null && (
        <span className="text-[10px] opacity-70">{' · '}{expiryMonthsLabel(m)}</span>
      )}
    </span>
  );
}

function StatCard({
  label,
  value,
  tone = 'matrix',
  hint,
  onClick,
  active,
}: {
  label: string;
  value: number | string;
  tone?: 'matrix' | 'amber' | 'rose' | 'cyan' | 'fuchsia';
  hint?: string;
  onClick?: () => void;
  active?: boolean;
}) {
  const tones: Record<string, string> = {
    matrix: 'text-matrix-400 text-glow-green border-matrix-500/15',
    amber: 'text-amber-400 border-amber-500/15',
    rose: 'text-rose-400 border-rose-500/15',
    cyan: 'text-cyan-300 border-cyan-500/15',
    fuchsia: 'text-fuchsia-300 border-fuchsia-500/15',
  };
  return (
    <button
      onClick={onClick}
      disabled={!onClick}
      className={`min-w-0 p-2.5 sm:p-3 bg-black/40 rounded-lg border text-left w-full transition-colors ${
        tones[tone]
      } ${active ? 'ring-1 ring-current' : ''} ${onClick ? 'hover:bg-white/[0.04] cursor-pointer' : 'cursor-default'}`}
      title={hint}
    >
      <div className="text-[9px] sm:text-[10px] font-mono font-bold text-slate-500 uppercase tracking-wider sm:tracking-widest leading-tight">{label}</div>
      <div className="text-lg sm:text-2xl font-bold mt-0.5 font-mono truncate">{value}</div>
    </button>
  );
}

export const MedicareView: React.FC = () => {
  const [summary, setSummary] = useState<MedicareSummary | null>(null);
  const [data, setData] = useState<MedicareQueryResponse | null>(null);
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [searchInput, setSearchInput] = useState('');
  // Default ordering: expiry-featured rows first (soonest expiry first), no-expiry last.
  const [sort, setSort] = useState('expiry_best_date');
  const [dir, setDir] = useState<'asc' | 'desc'>('asc');
  const [limit, setLimit] = useState(50);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(false);
  const [randomLoading, setRandomLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<MedicarePatient | null>(null);
  const [copied, setCopied] = useState('');
  const [afterpay, setAfterpay] = useState<MedicareAfterpayState>({ used: 0, available: 0, records: [] });
  const [afterpayPick, setAfterpayPick] = useState<MedicarePatient | null>(null);
  const [markingAfterpay, setMarkingAfterpay] = useState(false);
  const [afterpayMessage, setAfterpayMessage] = useState('');
  const rowsRequest = useRef(0);
  const rowsAbort = useRef<AbortController | null>(null);
  const afterpayPanelRef = useRef<HTMLDivElement | null>(null);

  const loadSummary = useCallback(async () => {
    try {
      const res = await fetch('/api/medicare/summary', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setSummary(await res.json());
      setError(null);
    } catch (err) {
      setError(errorMessage(err) || 'Failed to load Medicare index summary');
    }
  }, []);

  const loadAfterpay = useCallback(async () => {
    try {
      const res = await fetch('/api/medicare/afterpay/used', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setAfterpay((await res.json()) as MedicareAfterpayState);
    } catch (err) {
      setError(errorMessage(err) || 'Failed to load Tracked Afterpay Use');
    }
  }, []);

  const loadRows = useCallback(async () => {
    const requestId = ++rowsRequest.current;
    rowsAbort.current?.abort();
    const controller = new AbortController();
    rowsAbort.current = controller;
    setLoading(true);
    try {
      const qs = buildQuery(filters, sort, dir, limit, page * limit);
      const res = await fetch(`/api/medicare/patients?${qs}`, { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const next = await res.json();
      if (requestId !== rowsRequest.current) return;
      setData(next);
      setError(null);
    } catch (err) {
      if (isAbortError(err) || requestId !== rowsRequest.current) return;
      setError(errorMessage(err) || 'Failed to load patients');
    } finally {
      if (requestId === rowsRequest.current) setLoading(false);
    }
  }, [filters, sort, dir, limit, page]);

  useEffect(() => () => rowsAbort.current?.abort(), []);

  useEffect(() => {
    loadSummary();
    void loadAfterpay();
  }, [loadSummary, loadAfterpay]);

  useEffect(() => {
    loadRows();
  }, [loadRows]);

  // Debounce the free-text search so typing does not fire a query per keystroke.
  useEffect(() => {
    const t = window.setTimeout(() => {
      setFilters((f) => (f.q === searchInput ? f : { ...f, q: searchInput }));
      setPage(0);
    }, 250);
    return () => window.clearTimeout(t);
  }, [searchInput]);

  const setFilter = (patch: Partial<Filters>) => {
    setFilters((f) => ({ ...f, ...patch }));
    setPage(0);
  };

  const toggleSort = (column: string) => {
    if (sort === column) {
      setDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSort(column);
      setDir('asc');
    }
    setPage(0);
  };

  const total = data?.total ?? 0;
  const rows = data?.rows ?? [];
  const pageCount = Math.max(1, Math.ceil(total / limit));
  const activeFilterCount = useMemo(
    () => Object.entries(filters).filter(([k, v]) => k !== 'q' && v !== '' && v !== 'all').length + (filters.q ? 1 : 0),
    [filters],
  );

  const exportHref = `/api/medicare/export.csv?${buildQuery(filters, sort, dir, limit, 0).replace(
    /&?(limit|offset)=[^&]*/g,
    '',
  )}`;

  const copy = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
      window.setTimeout(() => setCopied(''), 1200);
    } catch {
      /* clipboard may be blocked; the value is visible on screen anyway */
    }
  };

  /** Tracked Afterpay Use picker: choose a random unused, checksum-verified
   *  complete patient and display only the details needed for the Afterpay
   *  step (full name, DOB, Medicare, expiry, optional address). */
  const pickAfterpay = useCallback(async () => {
    setRandomLoading(true);
    setAfterpayMessage('');
    try {
      const res = await fetch('/api/medicare/afterpay/next', { cache: 'no-store' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      setAfterpayPick(body as MedicarePatient);
      setError(null);
      window.setTimeout(() => {
        afterpayPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 60);
    } catch (err) {
      setError(errorMessage(err) || 'Failed to pick an unused Medicare record');
    } finally {
      setRandomLoading(false);
    }
  }, []);

  /** Mark the current (or detail-view) patient as used for Afterpay and refresh
   *  the tracker, summary counts and table badges. */
  const markAfterpay = useCallback(
    async (patientId: string) => {
      setMarkingAfterpay(true);
      setAfterpayMessage('');
      try {
        const res = await fetch('/api/medicare/afterpay/mark', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ patientId }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        const record = body.record as MedicareAfterpayRecord | undefined;
        if (record) {
          setAfterpayPick((prev) =>
            prev && prev.patient_id === patientId
              ? { ...prev, afterpay_used: true, afterpay_used_at: record.used_at }
              : prev,
          );
          setSelected((prev) =>
            prev && prev.patient_id === patientId
              ? { ...prev, afterpay_used: true, afterpay_used_at: record.used_at }
              : prev,
          );
        }
        setAfterpayMessage(body.alreadyUsed ? 'Already marked as used for Afterpay.' : 'Marked as used for Afterpay.');
        setError(null);
        await Promise.all([loadAfterpay(), loadSummary(), loadRows()]);
      } catch (err) {
        setError(errorMessage(err) || 'Failed to mark as used for Afterpay');
      } finally {
        setMarkingAfterpay(false);
      }
    },
    [loadAfterpay, loadSummary, loadRows],
  );

  const unmarkAfterpay = useCallback(
    async (patientId: string) => {
      setMarkingAfterpay(true);
      setAfterpayMessage('');
      try {
        const res = await fetch(`/api/medicare/afterpay/mark/${encodeURIComponent(patientId)}`, {
          method: 'DELETE',
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        setAfterpayPick((prev) =>
          prev && prev.patient_id === patientId
            ? { ...prev, afterpay_used: false, afterpay_used_at: null }
            : prev,
        );
        setSelected((prev) =>
          prev && prev.patient_id === patientId
            ? { ...prev, afterpay_used: false, afterpay_used_at: null }
            : prev,
        );
        setAfterpayMessage(body.removed ? 'Afterpay mark removed.' : 'No Afterpay mark existed.');
        setError(null);
        await Promise.all([loadAfterpay(), loadSummary(), loadRows()]);
      } catch (err) {
        setError(errorMessage(err) || 'Failed to remove Afterpay mark');
      } finally {
        setMarkingAfterpay(false);
      }
    },
    [loadAfterpay, loadSummary, loadRows],
  );

  const sexOptions = useMemo(() => Object.keys(summary?.sexBreakdown ?? {}).filter((k) => k !== '(blank)'), [summary]);
  const stateOptions = useMemo(
    () => Object.keys(summary?.stateBreakdown ?? {}).filter((k) => k !== '(blank)'),
    [summary],
  );

  const SortHeader: React.FC<{ column: string; label: string; className?: string }> = ({
    column,
    label,
    className = '',
  }) => (
    <th
      className={`px-2.5 py-2 text-left font-mono font-bold uppercase tracking-widest text-[10px] whitespace-nowrap ${className}`}
    >
      <button
        onClick={() => toggleSort(column)}
        className={`inline-flex items-center gap-1 hover:text-matrix-400 transition-colors ${
          sort === column ? 'text-matrix-400' : 'text-slate-500'
        }`}
        title={`Sort by ${label}`}
      >
        {label}
        <ArrowUpDown className="w-3 h-3" />
      </button>
    </th>
  );

  const selectedExpiry = selected ? displayExpiry(selected.expiry_best_date) : '';

  if (selected) {
    return (
      <div className="space-y-6">
        <button
          onClick={() => setSelected(null)}
          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-mono font-bold uppercase tracking-wider text-matrix-400 bg-black/50 hover:bg-matrix-900/40 border border-matrix-500/30 rounded-lg transition-colors"
        >
          <ChevronLeft className="w-3.5 h-3.5" /> Back to index
        </button>

        <div className="neon-card rounded-xl p-4 sm:p-6 relative overflow-hidden">
          <div className="absolute inset-0 crt-scanlines" />
          <div className="relative">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 mb-2">
                  <span className="px-2 py-0.5 text-[10px] font-mono font-bold uppercase tracking-widest bg-cyan-950/40 text-cyan-300 border border-cyan-500/30 rounded">
                    {selected.patient_id}
                  </span>
                  <MedicareBadge row={selected} />
                  {selected.needs_review === 1 && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-mono font-bold uppercase text-amber-300 bg-amber-950/40 border border-amber-500/30 rounded">
                      <AlertTriangle className="w-3 h-3" /> needs review
                    </span>
                  )}
                </div>
                <h1
                  data-testid="medicare-detail-name"
                  className="text-xl sm:text-2xl font-bold tracking-wide text-slate-100 font-mono flex items-center gap-2 break-words"
                >
                  <UserRound className="w-5 h-5 sm:w-6 sm:h-6 text-matrix-400 shrink-0" />
                  <NameCell row={selected} />
                </h1>
                {selected.name_status !== 'ok' && (
                  <p className="text-[11px] font-mono text-amber-300/80 mt-1 max-w-2xl">
                    {selected.full_name ? (
                      <>
                        Raw extraction was <span className="text-slate-400">“{selected.full_name}”</span> — that is{' '}
                        {selected.name_status === 'form_label'
                          ? 'a form heading'
                          : selected.name_status === 'missing'
                            ? 'empty'
                            : 'a sentence fragment'}
                        , not a name.
                      </>
                    ) : (
                      <>No name was captured from the source document.</>
                    )}{' '}
                    Verify against the source document below.
                  </p>
                )}
              </div>
            </div>

            <div
              data-testid="medicare-detail-afterpay"
              className="mt-4 rounded-lg border border-amber-500/25 bg-amber-950/10 p-3 flex flex-wrap items-center justify-between gap-3"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-[10px] font-mono font-bold uppercase tracking-widest text-amber-300">
                  <ClipboardCheck className="w-3.5 h-3.5" /> Tracked Afterpay Use
                </div>
                <div className="text-xs font-mono text-slate-300 mt-1">
                  {selected.afterpay_used
                    ? `Marked as used for Afterpay · ${formatAfterpayUsedAt(selected.afterpay_used_at)}`
                    : 'Not marked as used for Afterpay yet.'}
                </div>
              </div>
              {selected.afterpay_used ? (
                <span
                  data-testid="medicare-detail-afterpay-used"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[10px] font-mono font-bold uppercase tracking-wider text-amber-300 bg-amber-950/40 border border-amber-500/30 rounded-lg"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" /> Used for Afterpay
                </span>
              ) : selectedExpiry ? (
                <button
                  type="button"
                  data-testid="medicare-detail-mark-afterpay"
                  onClick={() => void markAfterpay(selected.patient_id)}
                  disabled={markingAfterpay}
                  className="inline-flex min-h-10 items-center justify-center gap-1.5 px-3.5 py-2 text-[11px] font-mono font-bold uppercase tracking-wider text-black bg-amber-400 hover:bg-amber-300 rounded-lg transition-colors disabled:opacity-50"
                >
                  <ClipboardCheck className="w-3.5 h-3.5" />
                  {markingAfterpay ? 'Marking...' : 'Mark as used for Afterpay'}
                </button>
              ) : (
                <span className="text-[10px] font-mono text-slate-500">
                  No valid expiry on file — not eligible to mark
                </span>
              )}
            </div>

            {selectedExpiry && (
              <div
                data-testid="medicare-correlated-expiry"
                className="mt-4 rounded-lg border border-amber-400/50 bg-amber-950/20 p-3"
              >
                <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono font-bold uppercase tracking-widest text-amber-300">
                  <ShieldCheck className="w-3.5 h-3.5" /> Correlated expiry — name, DOB &amp; Medicare
                </div>
                <div className="grid grid-cols-1 min-[420px]:grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-1.5 mt-2 text-xs font-mono">
                  <div className="min-w-0">
                    <div className="text-[9px] uppercase tracking-widest text-slate-500">Name</div>
                    <div className="text-slate-100 break-words">{selected.name_display || selected.full_name}</div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[9px] uppercase tracking-widest text-slate-500">DOB</div>
                    <div className="text-slate-200">{displayDob(selected.dob_iso)}</div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[9px] uppercase tracking-widest text-slate-500">Medicare</div>
                    <div className="text-cyan-200">{selected.medicare_number || '—'}</div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[9px] uppercase tracking-widest text-slate-500">Expiry</div>
                    <div className="text-amber-300">{selectedExpiry}</div>
                  </div>
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-5 pt-5 border-t border-matrix-500/10">
              <StatCard label="Medicare" value={selected.medicare_number || '—'} tone="cyan" />
              <StatCard label="DOB" value={displayDob(selected.dob_iso)} />
              <StatCard label="Sex" value={selected.sex || '—'} />
              <StatCard label="Records" value={selected.record_count} />
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mt-4">
              <DetailBlock title="Medicare & identifiers">
                <DetailRow
                  label="Medicare number"
                  value={selected.medicare_number}
                  mono
                  copyable
                  onCopy={() => copy('med', selected.medicare_number)}
                  copied={copied === 'med'}
                />
                <DetailRow label="Checksum" value={selected.medicare_flags || '—'} mono />
                <DetailRow label="MRN" value={selected.mrn || '—'} mono />
                <DetailRow label="Phone" value={selected.phone || '—'} mono />
                <DetailRow label="Email" value={selected.email || '—'} mono />
              </DetailBlock>

              <DetailBlock title="Expiry dates">
                {/* Only an in-window MM/YYYY value is shown. A rejected detection is not
                    rendered raw, per the owner's rule. */}
                <DetailRow label="Best date" value={displayExpiry(selected.expiry_best_date) || '—'} mono />
                <DetailRow
                  label="Status"
                  value={(() => {
                    const m = displayExpiry(selected.expiry_best_date) ? monthsUntil(selected.expiry_best_date) : null;
                    return m === null ? '—' : expiryMonthsLabel(m);
                  })()}
                />
                <DetailRow label="Precision" value={selected.expiry_best_precision || '—'} />
                {/* Raw expiry tokens are deliberately NOT rendered: rejected detections are
                    cleared by the owner's rule and must never be displayed. */}
              </DetailBlock>

              <DetailBlock title="Address">
                <DetailRow label="Street" value={selected.address_full || '—'} />
                <DetailRow label="Suburb" value={selected.suburb || '—'} />
                <DetailRow
                  label="State / postcode"
                  value={[selected.state, selected.postcode].filter(Boolean).join(' ') || '—'}
                />
              </DetailBlock>

              <DetailBlock title="Clinical / provenance">
                <DetailRow label="Referrer" value={selected.referrer || '—'} />
                <DetailRow label="Tests" value={selected.tests || '—'} />
                <DetailRow label="Diagnoses" value={selected.diagnoses || '—'} />
                <DetailRow label="Confidence" value={selected.confidence_best || '—'} />
                <DetailRow label="Doc dates" value={selected.doc_dates_range || '—'} />
                <DetailRow label="Completeness" value={`${selected.completeness}/6 fields`} />
              </DetailBlock>
            </div>

            <div className="mt-4">
              <div className="text-[10px] font-mono font-bold text-slate-500 uppercase tracking-widest mb-2">
                Source documents // {selected.sources.length}
              </div>
              <div className="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto">
                {selected.sources.length === 0 && (
                  <span className="text-xs font-mono text-slate-600">No source files recorded.</span>
                )}
                {selected.sources.map((s) => (
                  <span
                    key={s}
                    className="px-2 py-1 text-[10px] font-mono text-slate-400 bg-black/50 border border-matrix-500/20 rounded break-all"
                  >
                    {s}
                  </span>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="neon-card rounded-xl p-4 sm:p-6 relative overflow-hidden">
        <div className="absolute inset-0 crt-scanlines" />
        <div className="relative flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2 mb-2">
              <span className="px-2 py-0.5 text-[10px] font-mono font-bold uppercase tracking-widest bg-cyan-950/40 text-cyan-300 border border-cyan-500/30 rounded flex items-center gap-1">
                <Database className="w-3 h-3" /> Archive PHI extraction
              </span>
              {summary && (
                <span className="px-2 py-0.5 text-[10px] font-mono font-bold uppercase tracking-widest bg-black/50 text-slate-400 border border-slate-600/40 rounded">
                  loaded {summary.loadedAt ? new Date(summary.loadedAt + 'Z').toLocaleString() : '—'}
                </span>
              )}
            </div>
            <h1 className="glitch-heading text-xl sm:text-3xl font-bold tracking-wide text-cyan-300 uppercase flex items-center gap-2">
              <ShieldCheck className="w-5 h-5 sm:w-6 sm:h-6 shrink-0" />
              Medicare Index
            </h1>
            <p className="text-[11px] sm:text-sm text-slate-400 mt-2 max-w-3xl font-mono leading-relaxed">
              Only patients that carry <span className="text-cyan-300">all of a Medicare number, a DOB and a real full name</span>{' '}
              are listed; form-label artifacts are stripped from names and incomplete or label-only rows are excluded. Patients
              with a correlated <span className="text-cyan-300">expiry</span> are featured first (soonest expiry first) with
              their name and DOB shown alongside, and patients without an expiry are listed last. Only an{' '}
              <span className="text-cyan-300">MM/YY or MM/YYYY</span> date between{' '}
              <span className="text-cyan-300">09/2026 and 09/2031</span> is accepted; every other detected expiry is
              cleared as incorrect — the rejected count is shown above, the values are not.
            </p>
          </div>

          <div className="grid w-full grid-cols-2 gap-2.5 sm:flex sm:w-auto sm:flex-wrap sm:items-center">
            <button
              type="button"
              data-testid="medicare-afterpay-use"
              onClick={() => void pickAfterpay()}
              disabled={randomLoading || summary?.afterpayAvailable === 0}
              className="col-span-2 sm:col-span-1 inline-flex min-h-10 items-center justify-center gap-1.5 px-3.5 py-2 text-[11px] sm:text-xs font-mono font-bold uppercase tracking-wider text-amber-300 bg-black/50 hover:bg-amber-950/40 border border-amber-500/30 rounded-lg transition-colors disabled:opacity-50"
              title="Tracked Afterpay Use — pick an unused checksum-verified Medicare record"
            >
              <ClipboardCheck className={`w-3.5 h-3.5 ${randomLoading ? 'animate-pulse' : ''}`} />
              Tracked Afterpay Use
            </button>
            <button
              onClick={() => {
                loadSummary();
                loadRows();
              }}
              disabled={loading}
              className="inline-flex min-h-10 w-full sm:w-auto items-center justify-center gap-1.5 px-3.5 py-2 text-[11px] sm:text-xs font-mono font-bold uppercase tracking-wider text-matrix-400 bg-black/50 hover:bg-matrix-900/40 border border-matrix-500/30 rounded-lg transition-colors disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
            <a
              href={exportHref}
              className="inline-flex min-h-10 w-full sm:w-auto items-center justify-center gap-1.5 px-3.5 py-2 text-[11px] sm:text-xs font-mono font-bold uppercase tracking-wider text-cyan-300 bg-black/50 hover:bg-cyan-950/40 border border-cyan-500/30 rounded-lg transition-colors"
              title="Download the current filter as CSV"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" />
              Export CSV
            </a>
          </div>
        </div>

        {error && (
          <div className="relative mt-4 p-3 bg-rose-950/30 border border-rose-500/30 rounded-lg text-xs font-mono text-rose-300">
            {error}
          </div>
        )}
        {summary && !summary.sourceExists && (
          <div className="relative mt-4 p-3 bg-amber-950/30 border border-amber-500/30 rounded-lg text-xs font-mono text-amber-300">
            Medicare source index is not present at the configured runtime path. The zero-row result is a data
            deployment warning, not an empty archive.
          </div>
        )}
        {summary?.sourceExists && !summary.loaded && (
          <div className="relative mt-4 p-3 bg-amber-950/30 border border-amber-500/30 rounded-lg text-xs font-mono text-amber-300">
            Medicare source exists but has not completed a successful import. Check the service log and source
            permissions.
          </div>
        )}

        {/* Search + filters */}
        <div className="relative mt-5 pt-5 border-t border-matrix-500/10 space-y-3">
          <div className="flex flex-col lg:flex-row gap-2.5">
            <div className="relative flex-1">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search name, Medicare number, DOB, MRN, address, source file…"
                className="w-full pl-8 pr-8 py-2 bg-black/50 border border-matrix-500/20 rounded text-xs font-mono text-slate-200 placeholder:text-slate-600 focus:outline-none focus:border-cyan-500/50"
              />
              {searchInput && (
                <button
                  onClick={() => setSearchInput('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300"
                  title="Clear search"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <button
              onClick={() => {
                setFilters(EMPTY_FILTERS);
                setSearchInput('');
                setPage(0);
              }}
              disabled={activeFilterCount === 0}
              className="px-3 py-2 text-xs font-mono font-bold uppercase tracking-wider text-slate-400 bg-black/50 hover:bg-white/5 border border-slate-600/40 rounded-lg transition-colors disabled:opacity-40 inline-flex items-center gap-1.5"
            >
              <ListFilter className="w-3.5 h-3.5" />
              Reset {activeFilterCount > 0 && `(${activeFilterCount})`}
            </button>
          </div>

          <div className="grid grid-cols-1 min-[420px]:grid-cols-2 sm:grid-cols-2 lg:grid-cols-4 gap-2">
            <FilterSelect
              label="Expiry"
              value={filters.expiry_state}
              onChange={(v) => setFilter({ expiry_state: v })}
              options={[
                ['all', 'All (expiry featured first)'],
                ['with', 'Has expiry (featured first)'],
                ['without', 'No expiry (shown last)'],
                ['expiring_soon', 'Expiring ≤ 3 months'],
                ['expired', 'Already expired'],
              ]}
            />
            <FilterSelect
              label="Sex"
              value={filters.sex}
              onChange={(v) => setFilter({ sex: v })}
              options={[['', 'All'], ...sexOptions.map((s) => [s, s] as [string, string])]}
            />
            <FilterSelect
              label="State"
              value={filters.state}
              onChange={(v) => setFilter({ state: v })}
              options={[['', 'All'], ...stateOptions.slice(0, 12).map((s) => [s, s] as [string, string])]}
            />
            <FilterSelect
              label="Afterpay"
              value={filters.afterpay_state}
              onChange={(v) => setFilter({ afterpay_state: v })}
              options={[
                ['all', 'All'],
                ['unused', 'Not used for Afterpay'],
                ['used', 'Used for Afterpay'],
              ]}
            />
          </div>
        </div>

        {/* Stats — counts for the listed population (complete rows) plus exclusion context. */}
        {summary && (
          <div className="relative grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-8 gap-2 sm:gap-3 mt-4 sm:mt-5 pt-4 sm:pt-5 border-t border-matrix-500/10">
            <StatCard
              label="Listed patients"
              value={summary.completePatients}
              hint={`${summary.patients} total in archive · ${summary.excludedIncomplete} excluded for missing Medicare number, DOB or full name`}
            />
            <StatCard
              label="With expiry"
              value={summary.completeWithExpiry}
              tone="amber"
              hint="Complete patients with a correlated in-window expiry — featured first with name and DOB"
              active={filters.expiry_state === 'with'}
              onClick={() => setFilter({ expiry_state: filters.expiry_state === 'with' ? 'all' : 'with' })}
            />
            <StatCard
              label="No expiry"
              value={summary.completeWithoutExpiry}
              tone="cyan"
              hint="Complete patients with no in-window expiry — shown last"
              active={filters.expiry_state === 'without'}
              onClick={() => setFilter({ expiry_state: filters.expiry_state === 'without' ? 'all' : 'without' })}
            />
            <StatCard
              label="Verified"
              value={summary.completeVerified}
              tone="matrix"
              hint="Complete patients whose Medicare number passed the Australian mod-10 checksum"
            />
            <StatCard
              label="Expiring ≤3mo"
              value={summary.completeExpiringSoon}
              tone="amber"
              hint="Complete patients whose card expires this month or within the next three (month granularity)"
              active={filters.expiry_state === 'expiring_soon'}
              onClick={() =>
                setFilter({ expiry_state: filters.expiry_state === 'expiring_soon' ? 'all' : 'expiring_soon' })
              }
            />
            <StatCard
              label="Expired"
              value={summary.completeExpired}
              tone="rose"
              hint="Complete patients whose expiry month has already passed"
              active={filters.expiry_state === 'expired'}
              onClick={() => setFilter({ expiry_state: filters.expiry_state === 'expired' ? 'all' : 'expired' })}
            />
            {/* Rejected detections are cleared and never displayed; only the count remains,
                so the operator can see how strict the rule is without seeing bad values. */}
            <StatCard
              label="Expiry rejected"
              value={summary.expiryCensus?.rejected ?? 0}
              tone="rose"
              hint="Outside 09/2026-09/2031 or malformed — cleared, never shown"
            />
            <StatCard
              label="Excluded"
              value={summary.excludedIncomplete}
              tone="fuchsia"
              hint={`${summary.excludedIncomplete} archive rows missing a Medicare number, DOB or full name — not listed on this tab`}
            />
          </div>
        )}
      </div>

      {/* Tracked Afterpay Use — overhauled picker + mark flow + used history */}
      <div
        ref={afterpayPanelRef}
        data-testid="tracked-afterpay-use"
        className="neon-card rounded-xl p-4 sm:p-6 relative overflow-hidden scroll-mt-28"
      >
        <div className="absolute inset-0 crt-scanlines" />
        <div className="relative">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
            <div className="min-w-0">
              <div className="inline-flex items-center gap-1.5 px-2 py-0.5 mb-2 text-[10px] font-mono font-bold uppercase tracking-widest bg-amber-950/40 text-amber-300 border border-amber-500/30 rounded">
                <ClipboardCheck className="w-3 h-3" /> Medicare Afterpay tracker
              </div>
              <h2 className="text-lg sm:text-2xl font-bold tracking-wide text-amber-300 uppercase flex items-center gap-2">
                <ClipboardCheck className="w-5 h-5 shrink-0" /> Tracked Afterpay Use
              </h2>
              <p className="text-[11px] sm:text-sm text-slate-400 mt-1.5 max-w-3xl font-mono leading-relaxed">
                Press <span className="text-amber-300 font-bold">Tracked Afterpay Use</span> to display an unused
                checksum-verified Medicare record with a valid expiry — Medicare number, expiry, full name, DOB and
                optional address — then click <span className="text-amber-300 font-bold">Mark as used for Afterpay</span>.
                Marked records are tracked below and excluded from future picks.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <span
                data-testid="afterpay-used-count"
                className="px-2.5 py-1.5 text-[11px] font-mono font-bold uppercase tracking-wider text-amber-300 bg-amber-950/30 border border-amber-500/30 rounded-lg"
              >
                Used <span className="text-amber-200">{afterpay.used}</span>
              </span>
              <span
                data-testid="afterpay-available-count"
                className="px-2.5 py-1.5 text-[11px] font-mono font-bold uppercase tracking-wider text-matrix-300 bg-matrix-950/30 border border-matrix-500/30 rounded-lg"
              >
                Available <span className="text-matrix-200">{afterpay.available}</span>
              </span>
            </div>
          </div>

          {error && (
            <div className="mt-3 p-2.5 bg-rose-950/30 border border-rose-500/30 rounded-lg text-xs font-mono text-rose-300">
              {error}
            </div>
          )}
          {afterpayMessage && (
            <div
              data-testid="afterpay-message"
              className="mt-3 p-2.5 bg-matrix-950/30 border border-matrix-500/30 rounded-lg text-xs font-mono text-matrix-300"
            >
              {afterpayMessage}
            </div>
          )}

          {afterpayPick ? (
            <div
              data-testid="afterpay-pick-card"
              className="mt-4 rounded-xl border border-amber-400/40 bg-black/50 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-[10px] font-mono font-bold uppercase tracking-widest text-amber-300">
                  Selected Medicare record // review before marking
                </div>
                <MedicareBadge row={afterpayPick} />
              </div>

              <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
                <div className="min-w-0 rounded-lg border border-white/5 bg-black/40 p-3">
                  <div className="text-[10px] font-mono font-bold uppercase tracking-widest text-slate-500">Full Name</div>
                  <div
                    data-testid="afterpay-pick-name"
                    className="mt-1 font-mono text-base sm:text-lg font-bold text-slate-100 break-words"
                  >
                    {afterpayPick.name_display || afterpayPick.full_name || '—'}
                  </div>
                </div>
                <div className="min-w-0 rounded-lg border border-white/5 bg-black/40 p-3">
                  <div className="text-[10px] font-mono font-bold uppercase tracking-widest text-slate-500">
                    Medicare Number
                  </div>
                  <div
                    data-testid="afterpay-pick-medicare"
                    className="mt-1 font-mono text-base sm:text-lg font-bold text-cyan-200 break-all"
                  >
                    {afterpayPick.medicare_number || '—'}
                  </div>
                </div>
                <div className="min-w-0 rounded-lg border border-white/5 bg-black/40 p-3">
                  <div className="text-[10px] font-mono font-bold uppercase tracking-widest text-slate-500">Expiry</div>
                  <div
                    data-testid="afterpay-pick-expiry"
                    className="mt-1 font-mono text-base sm:text-lg font-bold text-amber-300 break-words"
                  >
                    {displayExpiry(afterpayPick.expiry_best_date) || '—'}
                  </div>
                </div>
                <div className="min-w-0 rounded-lg border border-white/5 bg-black/40 p-3">
                  <div className="text-[10px] font-mono font-bold uppercase tracking-widest text-slate-500">
                    Date of Birth
                  </div>
                  <div
                    data-testid="afterpay-pick-dob"
                    className="mt-1 font-mono text-base sm:text-lg font-bold text-cyan-200 break-words"
                  >
                    {displayDob(afterpayPick.dob_iso)}
                  </div>
                </div>
              </div>

              <div className="mt-3 rounded-lg border border-white/5 bg-black/40 p-3">
                <div className="text-[10px] font-mono font-bold uppercase tracking-widest text-slate-500">
                  Address <span className="normal-case tracking-normal text-slate-600">(optional)</span>
                </div>
                <div
                  data-testid="afterpay-pick-address"
                  className="mt-1 font-mono text-sm text-slate-200 break-words"
                >
                  {displayFullAddress(afterpayPick) || 'Not available (optional)'}
                </div>
              </div>

              <div className="mt-4 flex flex-col sm:flex-row sm:items-center gap-3">
                <button
                  type="button"
                  data-testid="medicare-mark-afterpay-used"
                  onClick={() => {
                    if (afterpayPick) void markAfterpay(afterpayPick.patient_id);
                  }}
                  disabled={markingAfterpay || Boolean(afterpayPick.afterpay_used)}
                  className={`inline-flex min-h-11 w-full sm:w-auto items-center justify-center gap-2 px-4 py-2.5 text-xs font-mono font-bold uppercase tracking-wider rounded-lg transition-colors disabled:opacity-60 disabled:cursor-not-allowed ${
                    afterpayPick.afterpay_used
                      ? 'text-matrix-300 bg-matrix-950/40 border border-matrix-500/40'
                      : 'text-black bg-amber-400 hover:bg-amber-300 shadow-[0_0_18px_-4px_rgba(251,191,36,0.7)]'
                  }`}
                >
                  {afterpayPick.afterpay_used ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                  ) : (
                    <ClipboardCheck className={`w-4 h-4 shrink-0 ${markingAfterpay ? 'animate-pulse' : ''}`} />
                  )}
                  {afterpayPick.afterpay_used
                    ? 'Used for Afterpay'
                    : markingAfterpay
                      ? 'Marking as used...'
                      : 'Mark as used for Afterpay'}
                </button>
                {afterpayPick.afterpay_used && (
                  <span data-testid="afterpay-marked-at" className="text-[11px] font-mono text-amber-300">
                    Marked used {formatAfterpayUsedAt(afterpayPick.afterpay_used_at)}
                  </span>
                )}
              </div>
            </div>
          ) : (
            <div className="mt-4 rounded-lg border border-amber-500/20 bg-black/30 p-4 text-xs font-mono text-slate-400">
              No Medicare record selected yet. Press{' '}
              <span className="text-amber-300 font-bold">TRACKED AFTERPAY USE</span> above to display an unused record
              with a valid expiry and mark it used for Afterpay.
            </div>
          )}

          <div className="mt-5 pt-4 border-t border-matrix-500/10" data-testid="afterpay-used-list">
            <div className="text-[10px] font-mono font-bold uppercase tracking-widest text-slate-400 mb-2 flex items-center gap-2">
              <CheckCircle2 className="w-3.5 h-3.5 text-amber-300" />
              Tracked used for Afterpay // {afterpay.used}
            </div>
            {afterpay.records.length === 0 ? (
              <div className="text-xs font-mono text-slate-600">No records marked as used for Afterpay yet.</div>
            ) : (
              <div className="space-y-2 max-h-80 overflow-y-auto pr-1">
                {afterpay.records.map((record) => (
                  <div
                    key={record.patient_id}
                    data-testid="afterpay-used-record"
                    className="rounded-lg border border-amber-500/20 bg-black/40 p-3"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-mono text-xs font-bold text-slate-100 break-words">
                          {record.full_name || '—'}
                        </div>
                        <div className="mt-1 text-[11px] font-mono text-slate-400 break-words">
                          Medicare <span className="text-cyan-200">{record.medicare_number || '—'}</span> · DOB{' '}
                          {displayDob(record.dob_iso)} · Expiry{' '}
                          <span className="text-amber-300">{record.expiry_display || displayExpiry(record.expiry_best_date) || '—'}</span>
                        </div>
                        <div className="mt-1 text-[11px] font-mono text-slate-400 break-words">
                          Address: {displayFullAddress(record) || 'Not available (optional)'}
                        </div>
                      </div>
                      <div className="flex flex-col items-end gap-1 shrink-0">
                        <span className="text-[10px] font-mono text-amber-300">
                          Used {formatAfterpayUsedAt(record.used_at)}
                        </span>
                        <button
                          type="button"
                          data-testid="medicare-unmark-afterpay"
                          onClick={() => void unmarkAfterpay(record.patient_id)}
                          disabled={markingAfterpay}
                          className="inline-flex items-center gap-1 px-2 py-1 text-[10px] font-mono font-bold uppercase tracking-wider text-slate-400 hover:text-rose-300 bg-black/40 hover:bg-rose-950/30 border border-slate-600/40 hover:border-rose-500/40 rounded transition-colors disabled:opacity-40"
                          title="Remove this Afterpay mark so the record can be picked again"
                        >
                          <Undo2 className="w-3 h-3" /> Undo
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Table */}
      <div className="neon-card rounded-xl overflow-hidden">
        <div className="p-3 border-b border-cyan-500/20 bg-black/30 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-xs font-mono font-bold uppercase tracking-widest text-cyan-300">
            <Database className="w-4 h-4" />
            Index // {total.toLocaleString()} {total === 1 ? 'patient' : 'patients'}
          </div>
          <div className="flex items-center gap-2 text-[10px] font-mono text-slate-500">
            <span>rows</span>
            <select
              value={limit}
              onChange={(e) => {
                setLimit(Number(e.target.value));
                setPage(0);
              }}
              className="bg-black/60 border border-cyan-500/30 rounded px-1.5 py-1 text-[10px] font-mono text-cyan-300 focus:outline-none"
            >
              {PAGE_SIZES.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="overflow-x-auto overscroll-x-contain -mx-4 sm:mx-0 px-4 sm:px-0">
          <table className="w-full min-w-[1100px]">
            <thead className="border-b border-cyan-500/20 bg-black/40">
              <tr>
                <SortHeader column="patient_id" label="ID" />
                <SortHeader column="name_display" label="Patient" />
                <SortHeader column="medicare_number" label="Medicare" />
                <SortHeader column="dob_iso" label="DOB" />
                <SortHeader column="sex" label="Sex" />
                <SortHeader column="expiry_best_date" label="Expiry" />
                <SortHeader column="suburb" label="Suburb" />
                <SortHeader column="record_count" label="Docs" />
                <SortHeader column="completeness" label="Fields" />
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5">
              {rows.length === 0 && !loading && (
                <tr>
                  <td colSpan={9} className="p-10 text-center text-xs font-mono text-slate-500">
                    {activeFilterCount > 0 ? 'No patients match these filters.' : 'Medicare index is empty.'}
                  </td>
                </tr>
              )}
              {loading && rows.length === 0 && (
                <tr>
                  <td colSpan={9} className="p-10 text-center text-xs font-mono text-slate-500">
                    Querying index…
                  </td>
                </tr>
              )}
              {rows.map((row) => {
                const expiryFeatured = row.expiry_featured ?? (displayExpiry(row.expiry_best_date) !== '');
                return (
                <tr
                  key={row.patient_id}
                  data-testid="medicare-row"
                  data-expiry-featured={expiryFeatured ? 'true' : 'false'}
                  onClick={() => setSelected(row)}
                  className={`cursor-pointer transition-colors ${
                    expiryFeatured
                      ? 'bg-cyan-950/15 hover:bg-cyan-950/25 border-l-2 border-l-amber-400/70'
                      : 'hover:bg-white/[0.03]'
                  }`}
                >
                  <td className="px-2.5 py-2 text-[11px] font-mono text-slate-500 whitespace-nowrap">
                    {row.patient_id}
                  </td>
                  <td className="px-2.5 py-2 text-xs font-mono">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <NameCell row={row} />
                      {expiryFeatured && (
                        <span
                          data-testid="expiry-featured-badge"
                          className="inline-flex items-center px-1.5 py-0.5 text-[9px] font-mono font-bold uppercase tracking-wider text-amber-300 bg-amber-950/40 border border-amber-500/30 rounded"
                          title="Has a correlated expiry — featured first with name and DOB"
                        >
                          featured expiry
                        </span>
                      )}
                      {row.afterpay_used && (
                        <span
                          data-testid="afterpay-used-badge"
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[9px] font-mono font-bold uppercase tracking-wider text-amber-200 bg-amber-950/60 border border-amber-400/40 rounded"
                          title={`Marked as used for Afterpay · ${formatAfterpayUsedAt(row.afterpay_used_at)}`}
                        >
                          <CheckCircle2 className="w-2.5 h-2.5" /> afterpay used
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-2.5 py-2 text-xs font-mono whitespace-nowrap">
                    <div className="flex items-center gap-2">
                      <span className={row.medicare_valid === 1 ? 'text-slate-200' : 'text-slate-400'}>
                        {row.medicare_number || '—'}
                      </span>
                      <MedicareBadge row={row} />
                    </div>
                  </td>
                  <td className="px-2.5 py-2 text-xs font-mono text-slate-300 whitespace-nowrap">
                    {displayDob(row.dob_iso)}
                  </td>
                  <td className="px-2.5 py-2 text-xs font-mono text-slate-400">{row.sex || '—'}</td>
                  <td className="px-2.5 py-2 text-xs font-mono whitespace-nowrap">
                    <ExpiryCell row={row} />
                  </td>
                  <td className="px-2.5 py-2 text-xs font-mono text-slate-400 max-w-[160px] truncate">
                    {row.suburb || '—'}
                  </td>
                  <td className="px-2.5 py-2 text-xs font-mono text-matrix-400 text-center">{row.record_count}</td>
                  <td className="px-2.5 py-2">
                    <div className="flex items-center gap-1" title={`${row.completeness}/6 identifying fields`}>
                      {Array.from({ length: 6 }).map((_, i) => (
                        <span
                          key={i}
                          className={`w-1.5 h-3 rounded-sm ${
                            i < row.completeness ? 'bg-cyan-500/70' : 'bg-slate-700/50'
                          }`}
                        />
                      ))}
                    </div>
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="sm:hidden px-3 pb-2 text-[9px] font-mono text-slate-600">
          Swipe sideways to see all columns →
        </div>

        <div className="p-3 border-t border-cyan-500/20 bg-black/30 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <span className="text-[10px] font-mono text-slate-500">
            {total === 0
              ? 'no rows'
              : `${(page * limit + 1).toLocaleString()}–${Math.min(
                  (page + 1) * limit,
                  total,
                ).toLocaleString()} of ${total.toLocaleString()}`}
          </span>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              disabled={page === 0}
              className="p-1.5 rounded border border-cyan-500/30 text-cyan-300 hover:bg-cyan-950/40 disabled:opacity-30 disabled:hover:bg-transparent transition-colors"
              title="Previous page"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <span className="text-[10px] font-mono text-slate-400">
              page {page + 1} / {pageCount}
            </span>
            <button
              onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
              disabled={page >= pageCount - 1}
              className="p-1.5 rounded border border-cyan-500/30 text-cyan-300 hover:bg-cyan-950/40 disabled:opacity-30 disabled:hover:bg-transparent transition-colors"
              title="Next page"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

const FilterSelect: React.FC<{
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: Array<[string, string]>;
}> = ({ label, value, onChange, options }) => (
  <label className="block">
    <span className="block text-[10px] font-mono font-bold text-slate-500 uppercase tracking-widest mb-1">{label}</span>
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="w-full bg-black/60 border border-cyan-500/25 rounded px-2 py-1.5 text-xs font-mono text-cyan-200 focus:outline-none focus:border-cyan-500/50"
    >
      {options.map(([v, l]) => (
        <option key={v} value={v}>
          {l}
        </option>
      ))}
    </select>
  </label>
);

const DetailBlock: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <div className="p-3 bg-black/40 rounded-lg border border-cyan-500/15">
    <div className="text-[10px] font-mono font-bold text-cyan-300 uppercase tracking-widest mb-2">{title}</div>
    <div className="space-y-1.5">{children}</div>
  </div>
);

const DetailRow: React.FC<{
  label: string;
  value: string;
  mono?: boolean;
  copyable?: boolean;
  onCopy?: () => void;
  copied?: boolean;
}> = ({ label, value, mono, copyable, onCopy, copied }) => (
  <div className="flex items-start gap-2 text-xs">
    <span className="text-slate-500 font-mono w-28 shrink-0">{label}</span>
    <span className={`text-slate-200 break-words flex-1 ${mono ? 'font-mono' : ''}`}>{value}</span>
    {copyable && (
      <button onClick={onCopy} className="text-slate-500 hover:text-cyan-300 transition-colors shrink-0" title="Copy">
        {copied ? <Check className="w-3.5 h-3.5 text-matrix-400" /> : <Copy className="w-3.5 h-3.5" />}
      </button>
    )}
  </div>
);
