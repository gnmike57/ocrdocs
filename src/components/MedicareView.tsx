/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Medicare index — the retained archive PHI extraction as a reviewable page.
 *
 * Every retained deduplicated patient in the corpus (GET /api/medicare/patients),
 * with their Medicare number, checksum verdict, DOB, expiry dates and the source
 * documents each value came from. Search, filter and sort all happen in SQLite
 * so the whole corpus is navigable without shipping it to the browser.
 *
 * Two things this page is deliberately honest about:
 *  - `medicare_valid`: a verified checksum is strong evidence the digits are a
 *    real Medicare number; 'failed' and blank are surfaced, not hidden.
 *  - `name_status`: complete names (`ok`) render clean; partial/non-`ok` rows keep
 *    their raw extracted text visible and marked raw for reference/search, and
 *    are never presented as complete names or treated as Afterpay-eligible.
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
  Sparkles,
  Fingerprint,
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
import {
  medicareAfterpayEligibility,
  type MedicareAfterpayEligibility,
} from '../utils/medicareAfterpay';
import { errorMessage, isAbortError } from '../utils/errorText';

const PAGE_SIZES = [25, 50, 100, 200];

interface Filters {
  q: string;
  expiry_state: string;
  sex: string;
  state: string;
  afterpay_state: string;
}

interface AfterpayRequestResponse {
  patient: MedicarePatient;
  record: MedicareAfterpayRecord;
  used: number;
  available: number;
  eligible?: number;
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
  const rawName = (row.name_display || row.full_name || '').trim();
  if (rawName) {
    const reason =
      row.name_status === 'form_label'
        ? 'Raw extraction looks like a form heading; shown for reference only'
        : row.name_status === 'missing'
          ? 'No usable name was captured; raw text shown for reference only'
          : row.name_status === 'incomplete'
            ? 'Raw extraction is not a usable full name; shown for reference only'
            : 'Raw extraction looks like a sentence fragment; shown for reference only';
    return (
      <span
        className="text-slate-400 italic"
        data-testid="medicare-partial-name"
        title={`${reason} — verify against the source document`}
      >
        {rawName}
        <span className="ml-1.5 not-italic px-1 py-0.5 text-[9px] font-mono uppercase tracking-wider text-slate-500 border border-slate-600/50 rounded align-middle">
          raw
        </span>
      </span>
    );
  }
  return (
    <span
      className="text-slate-500 italic"
      title="No name was captured for this patient — match by Medicare number, DOB or email"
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

/** Detail-view Afterpay action: one control per eligibility state. */
export const AfterpayDetailAction: React.FC<{
  eligibility: MedicareAfterpayEligibility;
  marking: boolean;
  onMark: () => void;
}> = ({ eligibility, marking, onMark }) => {
  if (eligibility === 'used') {
    return (
      <span
        data-testid="medicare-detail-afterpay-used"
        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[10px] font-mono font-bold uppercase tracking-wider text-amber-300 bg-amber-950/40 border border-amber-500/30 rounded-lg"
      >
        <CheckCircle2 className="w-3.5 h-3.5" /> Used for Afterpay
      </span>
    );
  }
  if (eligibility === 'eligible') {
    return (
      <button
        type="button"
        data-testid="medicare-detail-mark-afterpay"
        onClick={onMark}
        disabled={marking}
        className="inline-flex min-h-10 items-center justify-center gap-1.5 px-3.5 py-2 text-[11px] font-mono font-bold uppercase tracking-wider text-black bg-amber-400 hover:bg-amber-300 rounded-lg transition-colors disabled:opacity-50"
      >
        <ClipboardCheck className="w-3.5 h-3.5" />
        {marking ? 'Marking...' : 'Mark as used for Afterpay'}
      </button>
    );
  }
  if (eligibility === 'incomplete') {
    return (
      <span
        data-testid="medicare-detail-incomplete"
        className="text-[10px] font-mono text-slate-500"
      >
        Partial profile — not eligible for Afterpay
      </span>
    );
  }
  if (eligibility === 'checksum_unverified') {
    return (
      <span
        data-testid="medicare-detail-checksum-unverified"
        className="text-[10px] font-mono text-amber-300/80"
      >
        Medicare checksum not verified — not eligible for Afterpay
      </span>
    );
  }
  return (
    <span data-testid="medicare-detail-expiry-ineligible" className="text-[10px] font-mono text-slate-500">
      Expired or missing valid expiry — not eligible to mark
    </span>
  );
};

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
  const [requestingAfterpay, setRequestingAfterpay] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<MedicarePatient | null>(null);
  const [copied, setCopied] = useState('');
  const [afterpay, setAfterpay] = useState<MedicareAfterpayState>({
    used: 0,
    available: 0,
    eligible: 0,
    records: [],
  });
  const [afterpayPick, setAfterpayPick] = useState<MedicarePatient | null>(null);
  const [markingAfterpay, setMarkingAfterpay] = useState(false);
  const [afterpayMessage, setAfterpayMessage] = useState('');
  const rowsRequest = useRef(0);
  const rowsAbort = useRef<AbortController | null>(null);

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

  /** Request Afterpay ID generator: one POST picks the next unused, checksum-
   *  verified record in quality/completeness order with a valid unexpired expiry,
   *  marks it used on Afterpay and returns the generated details. The button area
   *  then renders those details. */
  const requestAfterpayId = useCallback(async () => {
    setRequestingAfterpay(true);
    setAfterpayMessage('');
    setError(null);
    try {
      const res = await fetch('/api/medicare/afterpay/request', { method: 'POST' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      const result = body as AfterpayRequestResponse;
      setAfterpayPick({
        ...result.patient,
        afterpay_used: true,
        afterpay_used_at: result.record.used_at,
      });
      setAfterpay((prev) => ({
        used: typeof result.used === 'number' ? result.used : prev.used + 1,
        available:
          typeof result.available === 'number' ? result.available : Math.max(0, prev.available - 1),
        eligible:
          typeof result.eligible === 'number' ? result.eligible : Math.max(0, prev.eligible - 1),
        records: [
          result.record,
          ...prev.records.filter((record) => record.patient_id !== result.record.patient_id),
        ],
      }));
      setAfterpayMessage('Afterpay ID generated and marked used for Afterpay.');
      await Promise.all([loadAfterpay(), loadSummary(), loadRows()]);
    } catch (err) {
      setError(errorMessage(err) || 'Failed to request an Afterpay ID');
    } finally {
      setRequestingAfterpay(false);
    }
  }, [loadAfterpay, loadSummary, loadRows]);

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
        setAfterpayPick((prev) => (prev && prev.patient_id === patientId ? null : prev));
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
  const selectedAfterpayStatus = selected ? medicareAfterpayEligibility(selected) : null;

  const openPatient = (row: MedicarePatient) => {
    setError(null);
    setAfterpayMessage('');
    setSelected(row);
  };

  const closePatient = () => {
    setError(null);
    setAfterpayMessage('');
    setSelected(null);
  };

  if (selected) {
    return (
      <div className="space-y-6">
        <button
          onClick={closePatient}
          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-mono font-bold uppercase tracking-wider text-matrix-400 bg-black/50 hover:bg-matrix-900/40 border border-matrix-500/30 rounded-lg transition-colors"
        >
          <ChevronLeft className="w-3.5 h-3.5" /> Back to index
        </button>

        {error && (
          <div
            data-testid="medicare-detail-error"
            role="alert"
            className="p-3 bg-rose-950/30 border border-rose-500/30 rounded-lg text-xs font-mono text-rose-300"
          >
            {error}
          </div>
        )}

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
                    Partial profile —{' '}
                    {selected.name_display || selected.full_name ? (
                      <>
                        raw extraction was{' '}
                        <span className="text-slate-400">“{selected.name_display || selected.full_name}”</span> (
                        {selected.name_status === 'form_label'
                          ? 'form heading'
                          : selected.name_status === 'missing'
                            ? 'no usable name'
                            : selected.name_status === 'incomplete'
                              ? 'incomplete or label-contaminated'
                              : 'sentence fragment'}
                        ), shown for reference and search; not treated as a complete patient name.
                      </>
                    ) : (
                      <>no name was captured; matched by Medicare number or expiry token.</>
                    )}{' '}
                    Verify against the source document below. This profile is excluded from Afterpay
                    generation and marking.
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
              <AfterpayDetailAction
                eligibility={selectedAfterpayStatus ?? 'expiry_invalid'}
                marking={markingAfterpay}
                onMark={() => void markAfterpay(selected.patient_id)}
              />
              {afterpayMessage && (
                <div
                  data-testid="medicare-detail-afterpay-message"
                  role="status"
                  className="w-full p-2.5 bg-matrix-950/30 border border-matrix-500/30 rounded-lg text-xs font-mono text-matrix-300"
                >
                  {afterpayMessage}
                </div>
              )}
            </div>

            {selectedExpiry && (
              <div
                data-testid="medicare-correlated-expiry"
                className="mt-4 rounded-lg border border-amber-400/50 bg-amber-950/20 p-3"
              >
                <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono font-bold uppercase tracking-widest text-amber-300">
                  <ShieldCheck className="w-3.5 h-3.5" />{' '}
                  {selected.name_status === 'ok' && selected.dob_iso && selected.medicare_number
                    ? 'Correlated expiry — name, DOB & Medicare'
                    : 'Expiry on file — verify against source'}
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
      {/* Compact command header */}
      <div className="neon-card rounded-xl p-4 sm:p-5 relative overflow-hidden">
        <div className="absolute inset-0 crt-scanlines" />
        <div className="relative flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2 mb-2">
              <span className="px-2 py-0.5 text-[10px] font-mono font-bold uppercase tracking-widest bg-cyan-950/40 text-cyan-300 border border-cyan-500/30 rounded flex items-center gap-1">
                <Database className="w-3 h-3" /> Medicare index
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
              Complete profiles and useful partial profiles are listed, richest first — expired and partial
              rows appear last. Afterpay ID generation still requires a complete, checksum-verified record
              with a valid, unexpired expiry.
            </p>
          </div>

          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <button
              onClick={() => {
                loadSummary();
                loadAfterpay();
                loadRows();
              }}
              disabled={loading}
              className="inline-flex min-h-10 flex-1 sm:flex-none items-center justify-center gap-1.5 px-3.5 py-2 text-[11px] sm:text-xs font-mono font-bold uppercase tracking-wider text-matrix-400 bg-black/50 hover:bg-matrix-900/40 border border-matrix-500/30 rounded-lg transition-colors disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
            <a
              href={exportHref}
              className="inline-flex min-h-10 flex-1 sm:flex-none items-center justify-center gap-1.5 px-3.5 py-2 text-[11px] sm:text-xs font-mono font-bold uppercase tracking-wider text-cyan-300 bg-black/50 hover:bg-cyan-950/40 border border-cyan-500/30 rounded-lg transition-colors"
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
        <div className="relative mt-5 pt-4 border-t border-matrix-500/10 space-y-3">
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
              className="px-3 py-2 text-xs font-mono font-bold uppercase tracking-wider text-slate-400 bg-black/50 hover:bg-white/5 border border-slate-600/40 rounded-lg transition-colors disabled:opacity-40 inline-flex items-center justify-center gap-1.5"
            >
              <ListFilter className="w-3.5 h-3.5" />
              Reset {activeFilterCount > 0 && `(${activeFilterCount})`}
            </button>
          </div>

          <div className="grid grid-cols-1 min-[420px]:grid-cols-2 lg:grid-cols-3 gap-2 sm:max-w-2xl">
            <FilterSelect
              label="Expiry"
              value={filters.expiry_state}
              onChange={(v) => setFilter({ expiry_state: v })}
              options={[
                ['all', 'All'],
                ['with', 'Valid unexpired'],
                ['expiring_soon', 'Expiring soon'],
                ['expired', 'Expired'],
                ['without', 'No valid expiry'],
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
          </div>
        </div>
      </div>

      {/* Afterpay ID generator — hero above the table */}
      <section
        data-testid="afterpay-generator"
        className="afterpay-generator relative overflow-hidden rounded-2xl border border-amber-400/35 p-4 sm:p-7"
      >
        <div className="afterpay-grid pointer-events-none absolute inset-0" aria-hidden="true" />
        <div className="afterpay-scan pointer-events-none absolute inset-x-0 top-0 h-28" aria-hidden="true" />
        <span className="pointer-events-none absolute left-3 top-3 h-4 w-4 border-l border-t border-amber-300/60" aria-hidden="true" />
        <span className="pointer-events-none absolute right-3 top-3 h-4 w-4 border-r border-t border-amber-300/60" aria-hidden="true" />
        <span className="pointer-events-none absolute bottom-3 left-3 h-4 w-4 border-b border-l border-cyan-300/50" aria-hidden="true" />
        <span className="pointer-events-none absolute bottom-3 right-3 h-4 w-4 border-b border-r border-cyan-300/50" aria-hidden="true" />

        <div className="relative">
          <div className="flex flex-col gap-5 xl:flex-row xl:items-start xl:justify-between">
            <div className="min-w-0 max-w-2xl">
              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-amber-400/40 bg-amber-950/40 text-[10px] font-mono font-bold uppercase tracking-[0.2em] text-amber-300">
                <Sparkles className="w-3.5 h-3.5" /> Afterpay ID Generator // online
              </div>
              <h2 className="font-display mt-3 text-lg sm:text-2xl font-black uppercase tracking-wide text-slate-100">
                Request Afterpay ID
              </h2>
              <p className="text-[11px] sm:text-sm text-slate-400 mt-1.5 font-mono leading-relaxed">
                One press generates the next unused, complete, checksum-verified Medicare with a valid unexpired
                expiry — highest quality/completeness first — marks it used for Afterpay and removes it from the
                remaining list. Partial and expired profiles stay listable but are never picked.
              </p>
            </div>

            {/* Single simplified stat — the only summary figure on the tab */}
            <div
              data-testid="afterpay-remaining-stat"
              className="afterpay-stat w-full xl:w-[340px] shrink-0 rounded-xl border border-cyan-400/40 bg-black/60 px-4 sm:px-5 py-4"
            >
              <div className="text-[10px] font-mono font-bold uppercase tracking-[0.16em] text-cyan-200 leading-snug">
                Medicares for Afterpay remaining
              </div>
              <div className="mt-1.5 flex items-end gap-2.5">
                <span
                  data-testid="afterpay-remaining-count"
                  className="font-display text-4xl sm:text-5xl font-black leading-none text-matrix-400 text-glow-green tabular-nums"
                >
                  {afterpay.available}
                </span>
                <span className="pb-1 text-[9px] font-mono uppercase tracking-[0.18em] text-slate-500">
                  retained unused // {afterpay.eligible} generator-ready
                </span>
              </div>
            </div>
          </div>

          {afterpayMessage && (
            <div
              data-testid="afterpay-message"
              className="mt-4 p-2.5 bg-matrix-950/30 border border-matrix-500/30 rounded-lg text-xs font-mono text-matrix-300"
            >
              {afterpayMessage}
            </div>
          )}

          <div className="mt-6">
            {!afterpayPick ? (
              <div className="flex flex-col items-center">
                <button
                  type="button"
                  data-testid="medicare-request-afterpay-id"
                  onClick={() => void requestAfterpayId()}
                  disabled={requestingAfterpay || afterpay.eligible === 0}
                  className="afterpay-request-btn relative inline-flex min-h-16 sm:min-h-20 w-full max-w-2xl items-center justify-center gap-3 px-5 sm:px-10 py-4 text-amber-50 transition-all disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <span className="pointer-events-none absolute inset-x-6 top-0 h-px bg-gradient-to-r from-transparent via-amber-200 to-transparent" />
                  <Fingerprint
                    className={`h-5 w-5 sm:h-7 sm:w-7 shrink-0 text-amber-300 ${requestingAfterpay ? 'animate-pulse' : ''}`}
                  />
                  <span className="font-display text-sm sm:text-xl font-black uppercase tracking-[0.14em] sm:tracking-[0.2em]">
                    {requestingAfterpay ? 'Generating ID...' : 'Request Afterpay ID'}
                  </span>
                  <ChevronRight className="h-4 w-4 sm:h-5 sm:w-5 shrink-0 text-amber-300" />
                </button>
                <p className="mt-3 text-center text-[10px] sm:text-[11px] font-mono text-slate-400 leading-relaxed max-w-2xl">
                  {afterpay.eligible === 0
                    ? 'No unused complete Medicares with a valid expiry remain. Undo a mark below to return one to the pool.'
                    : 'Each generated Medicare is marked used for Afterpay, hidden from the remaining list and the remaining count drops by one.'}
                </p>
              </div>
            ) : (
              <div
                data-testid="afterpay-generated-details"
                className="afterpay-issued relative overflow-hidden rounded-xl border border-matrix-500/40 bg-black/70 p-4 sm:p-6"
              >
                <div className="absolute inset-x-0 top-0 h-1 bg-gradient-to-r from-amber-400 via-cyan-400 to-matrix-400" />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="inline-flex items-center gap-1.5 text-[10px] font-mono font-bold uppercase tracking-[0.2em] text-matrix-300">
                    <CheckCircle2 className="w-3.5 h-3.5" /> Afterpay ID issued // marked used
                  </div>
                  <MedicareBadge row={afterpayPick} />
                </div>

                <div
                  data-testid="afterpay-pick-card"
                  className="mt-4 grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3"
                >
                  <div className="min-w-0 rounded-lg border border-white/5 bg-black/40 p-3">
                    <div className="text-[10px] font-mono font-bold uppercase tracking-widest text-slate-500">
                      Full Name
                    </div>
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
                    <div className="mt-1 flex items-center justify-between gap-2">
                      <div
                        data-testid="afterpay-pick-medicare"
                        className="font-mono text-base sm:text-lg font-bold text-cyan-200 break-all"
                      >
                        {afterpayPick.medicare_number || '—'}
                      </div>
                      <button
                        type="button"
                        onClick={() => void copy('afterpay-generated-med', afterpayPick.medicare_number)}
                        className="shrink-0 text-slate-500 hover:text-cyan-300 transition-colors"
                        title="Copy Medicare number"
                      >
                        {copied === 'afterpay-generated-med' ? (
                          <Check className="w-3.5 h-3.5 text-matrix-400" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                  </div>
                  <div className="min-w-0 rounded-lg border border-white/5 bg-black/40 p-3">
                    <div className="text-[10px] font-mono font-bold uppercase tracking-widest text-slate-500">
                      Expiry
                    </div>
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

                <div className="mt-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3 pt-4 border-t border-white/5">
                  <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono uppercase tracking-wider text-amber-300">
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-amber-500/30 bg-amber-950/30">
                      <CheckCircle2 className="w-3.5 h-3.5" /> Marked used for Afterpay
                    </span>
                    <span data-testid="afterpay-marked-at" className="text-slate-400 normal-case tracking-normal">
                      {formatAfterpayUsedAt(afterpayPick.afterpay_used_at)}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      data-testid="medicare-request-another-afterpay-id"
                      onClick={() => void requestAfterpayId()}
                      disabled={requestingAfterpay || afterpay.eligible === 0}
                      className="inline-flex min-h-10 items-center justify-center gap-2 px-3.5 py-2 text-[11px] font-mono font-bold uppercase tracking-wider text-black bg-amber-400 hover:bg-amber-300 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <Fingerprint className={`w-3.5 h-3.5 ${requestingAfterpay ? 'animate-pulse' : ''}`} />
                      {requestingAfterpay ? 'Generating...' : 'Request another ID'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setAfterpayPick(null)}
                      className="inline-flex min-h-10 items-center justify-center px-3.5 py-2 text-[11px] font-mono font-bold uppercase tracking-wider text-slate-400 hover:text-slate-100 bg-black/50 hover:bg-white/5 border border-slate-600/40 rounded-lg transition-colors"
                    >
                      Back to generator
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Retained Medicare profiles table */}
      <div className="neon-card rounded-xl overflow-hidden">
        <div className="p-3 border-b border-cyan-500/20 bg-black/30 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-xs font-mono font-bold uppercase tracking-widest text-cyan-300">
            <Database className="w-4 h-4" />
            Medicare profiles // {total.toLocaleString()} {total === 1 ? 'record' : 'records'}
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
                    {activeFilterCount > 0
                      ? 'No patients match these filters.'
                      : 'No Medicare profiles.'}
                  </td>
                </tr>
              )}
              {loading && rows.length === 0 && (
                <tr>
                  <td colSpan={9} className="p-10 text-center text-xs font-mono text-slate-500">
                    Querying Medicare profiles…
                  </td>
                </tr>
              )}
              {rows.map((row) => {
                const expiryFeatured = row.expiry_featured ?? false;
                const months = monthsUntil(row.expiry_best_date);
                const expired = months !== null && months < 0;
                const accent = expiryFeatured
                  ? 'border-l-amber-400/70'
                  : expired
                    ? 'border-l-rose-500/60'
                    : 'border-l-slate-600/50';
                return (
                  <tr
                    key={row.patient_id}
                    data-testid="medicare-row"
                    data-expiry-featured={expiryFeatured ? 'true' : 'false'}
                    data-expiry-expired={expired ? 'true' : 'false'}
                    onClick={() => openPatient(row)}
                    className={`cursor-pointer transition-colors bg-cyan-950/10 hover:bg-cyan-950/25 border-l-2 ${accent}`}
                  >
                    <td className="px-2.5 py-2 text-[11px] font-mono text-slate-500 whitespace-nowrap">
                      {row.patient_id}
                    </td>
                    <td className="px-2.5 py-2 text-xs font-mono">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <NameCell row={row} />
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

      {/* Used mark-off history */}
      <div data-testid="afterpay-used-list" className="neon-card rounded-xl p-4 sm:p-5 relative overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-[10px] font-mono font-bold uppercase tracking-widest text-slate-300 flex items-center gap-2">
            <CheckCircle2 className="w-3.5 h-3.5 text-amber-300" />
            Used for Afterpay // Mark-off history
          </div>
          <span
            data-testid="afterpay-used-count"
            className="px-2 py-1 text-[10px] font-mono font-bold uppercase tracking-wider text-amber-300 bg-amber-950/30 border border-amber-500/30 rounded"
          >
            {afterpay.used} marked
          </span>
        </div>
        <div className="mt-3">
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
                        <span className="text-amber-300">
                          {record.expiry_display || displayExpiry(record.expiry_best_date) || '—'}
                        </span>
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
