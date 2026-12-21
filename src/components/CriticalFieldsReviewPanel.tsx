/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Operator review queue for malformed critical fields
 * (`critical_field_audit.verdict = 'invalid'`). Uses the existing field
 * correction route (`PATCH /api/fields/:id`) and never mutates audit verdicts
 * itself: after handling the items the reviewer runs the documented audit
 * refresh (docs/CRITICAL_FIELDS_REVIEW.md) with a verified backup.
 *
 * Values are shown only in the authenticated/private operator browser, as in
 * the existing review panels. No values are logged by this component.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, ExternalLink, ListChecks, X } from 'lucide-react';
import { errorMessage } from '../utils/errorText';

interface CriticalFieldsReviewPanelProps {
  onClose: () => void;
}

interface CriticalFieldItem {
  fieldId: string;
  fieldName: string;
  reason: string;
  documentId: string;
  fieldValue: string | null;
  correctedValue: string | null;
  approved: number;
}

export const CriticalFieldsReviewPanel: React.FC<CriticalFieldsReviewPanelProps> = ({ onClose }) => {
  const [items, setItems] = useState<CriticalFieldItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState('');
  const [savingId, setSavingId] = useState<string | null>(null);
  const [handled, setHandled] = useState<ReadonlySet<string>>(() => new Set<string>());

  const loadItems = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/critical-fields/review');
      if (!res.ok) throw new Error(`Failed to load critical fields (${res.status})`);
      const body = await res.json();
      setItems(Array.isArray(body.items) ? (body.items as CriticalFieldItem[]) : []);
      setError(null);
    } catch (e) {
      setError(errorMessage(e) || 'Failed to load critical fields');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadItems();
  }, [loadItems]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const applyValue = async (item: CriticalFieldItem, value: string) => {
    setSavingId(item.fieldId);
    setError(null);
    try {
      const res = await fetch(`/api/fields/${encodeURIComponent(item.fieldId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ correctedValue: value }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `Correction failed (${res.status})`);
      }
      setHandled((prev) => new Set(prev).add(item.fieldId));
      setEditingId(null);
    } catch (e) {
      setError(errorMessage(e) || 'Correction failed');
    } finally {
      setSavingId(null);
    }
  };

  const openItems = items.filter((item) => !handled.has(item.fieldId));
  const totalInvalid = items.length;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Critical fields review"
      className="fixed inset-0 z-[120] bg-black/85 backdrop-blur-sm flex items-center justify-center p-3 sm:p-6"
    >
      <div className="w-full max-w-4xl max-h-[90vh] overflow-hidden rounded-xl border border-amber-500/30 bg-slate-950/95 shadow-2xl flex flex-col">
        <div className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-3">
          <div className="flex items-center gap-2 min-w-0">
            <ListChecks className="w-4 h-4 text-amber-300 shrink-0" />
            <h2 className="text-xs sm:text-sm font-mono font-bold uppercase tracking-widest text-amber-300 truncate">
              Critical fields review
            </h2>
            <span className="text-[10px] font-mono text-slate-400 shrink-0">
              {openItems.length} remaining / {totalInvalid} invalid
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={loadItems}
              disabled={loading || savingId !== null}
              className="px-2 py-1 text-[10px] font-mono text-cyan-300 border border-cyan-500/30 rounded hover:bg-cyan-950/40 disabled:opacity-40"
            >
              Refresh
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close critical fields review"
              title="Close"
              className="p-1.5 rounded-lg border border-white/15 text-slate-300 hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-4 overflow-y-auto space-y-3">
          {error && (
            <div className="flex items-start gap-2 rounded border border-rose-500/30 bg-rose-950/30 p-2 text-[11px] font-mono text-rose-300">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {loading ? (
            <p className="p-4 text-xs font-mono text-slate-400">Loading critical-field review…</p>
          ) : openItems.length === 0 ? (
            <p className="p-4 text-xs font-mono text-slate-300">
              All shown critical fields have been handled locally. Run the critical-fields audit refresh
              (docs/CRITICAL_FIELDS_REVIEW.md) with a verified backup, then recheck /api/health.
            </p>
          ) : (
            <p className="text-[10px] font-mono text-slate-500">
              Save a corrected value or clear a garbage value. Original extracted values are preserved. After
              handling all items, run the audit refresh command so critical_field_audit is recomputed.
            </p>
          )}

          {!loading &&
            openItems.map((item) => {
              const busy = savingId === item.fieldId;
              const isEditing = editingId === item.fieldId;
              const effective = item.correctedValue !== null ? item.correctedValue : item.fieldValue;
              return (
                <div key={item.fieldId} className="rounded-lg border border-amber-500/20 bg-black/40 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                    <div className="min-w-0">
                      <span className="text-xs font-mono font-bold text-amber-300">{item.fieldName}</span>
                      <span className="ml-2 text-[10px] font-mono text-slate-500">{item.reason}</span>
                    </div>
                    <a
                      href={`/api/documents/${encodeURIComponent(item.documentId)}/file`}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-[10px] font-mono text-cyan-300 hover:text-cyan-200 underline underline-offset-2"
                    >
                      Open document <ExternalLink className="w-3 h-3" />
                    </a>
                  </div>

                  <div className="font-mono text-xs text-slate-200 break-words mb-2">
                    {effective === '' || effective === null ? (
                      <span className="text-slate-500 italic">(empty)</span>
                    ) : (
                      effective
                    )}
                    {item.correctedValue !== null && item.fieldValue !== null && item.correctedValue !== '' && (
                      <span className="ml-2 text-[10px] text-slate-600 line-through break-all">{item.fieldValue}</span>
                    )}
                  </div>

                  {isEditing ? (
                    <div className="flex flex-wrap items-center gap-1">
                      <input
                        autoFocus
                        aria-label={`Corrected value for ${item.fieldName}`}
                        value={editingValue}
                        onChange={(e) => setEditingValue(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && editingValue.trim() !== '') applyValue(item, editingValue.trim());
                          if (e.key === 'Escape') setEditingId(null);
                        }}
                        className="flex-1 min-w-[180px] px-2 py-1 bg-black/70 border border-cyan-500/40 rounded font-mono text-[11px] text-matrix-200 focus:outline-none focus:border-cyan-400"
                        placeholder="Corrected value"
                      />
                      <button
                        type="button"
                        disabled={busy || editingValue.trim() === ''}
                        onClick={() => applyValue(item, editingValue.trim())}
                        className="px-2 py-1 text-[10px] font-mono text-black bg-matrix-500 hover:bg-matrix-400 rounded disabled:opacity-40"
                      >
                        {busy ? 'Saving…' : 'Save'}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setEditingId(null)}
                        className="px-2 py-1 text-[10px] font-mono text-slate-400 hover:text-slate-200"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setEditingId(item.fieldId);
                          setEditingValue(effective ?? '');
                        }}
                        className="px-2 py-1 text-[10px] font-mono text-cyan-300 border border-cyan-500/30 rounded hover:bg-cyan-950/40 disabled:opacity-40"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => applyValue(item, '')}
                        title="Clear this value as garbage / not this person's value"
                        className="px-2 py-1 text-[10px] font-mono text-rose-300 border border-rose-500/30 rounded hover:bg-rose-950/40 disabled:opacity-40"
                      >
                        Clear
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
        </div>
      </div>
    </div>
  );
};
