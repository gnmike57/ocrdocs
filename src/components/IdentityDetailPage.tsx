/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Full detail page for either an identified person (grouped by name + DOB)
 * or a single unassigned document that hasn't been matched to anyone yet.
 * Everything here is real: previews stream the actual stored file, the
 * breakdown is the actual merged fields table, and Export ZIP downloads the
 * actual originals plus a generated parsed-data text file.
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeft,
  Download,
  User,
  Calendar,
  FileStack,
  CheckCircle2,
  Clock,
  XCircle,
  Images,
  ExternalLink,
  ShieldCheck,
  FileText,
  IdCard,
  Copy,
  Check,
  Columns2,
} from 'lucide-react';
import type {
  IdentityDetail,
  IdentityDocumentDetail,
  IdentityPhoto,
  KeyIdentifier,
  LocalJob,
  RearAssignmentBasis,
  RearLicenceEvidence,
} from '../types';
import { DocumentCard } from './identity/DocumentCard';
import { FaceThumb } from './identity/FaceThumb';
import { ZoomableImage } from './identity/Lightbox';
import { CompareLightbox } from './identity/CompareLightbox';
import { errorMessage } from '../utils/errorText';

export type DetailSelection = { type: 'identity'; id: string } | { type: 'document'; id: string };

interface IdentityDetailPageProps {
  selection: DetailSelection;
  onBack: () => void;
}

/**
 * Copy `text` to the clipboard. The app is served over plain HTTP on the LAN
 * (http://ocr.local), where `navigator.clipboard` is unavailable, so fall
 * back to the classic hidden-textarea selection copy.
 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function CopyButton({
  value,
  label,
  testId = 'copy-identifier',
}: {
  value: string;
  label: string;
  testId?: string;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        void copyText(value).then((ok) => {
          if (!ok) return;
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        });
      }}
      title={`Copy ${label}`}
      aria-label={`Copy ${label}`}
      data-testid={testId}
      className="inline-flex items-center gap-1 px-2 py-1 text-[10px] font-mono font-bold uppercase tracking-wider text-cyan-300 hover:text-cyan-100 bg-black/50 hover:bg-cyan-950/40 border border-cyan-500/30 rounded shrink-0 transition-colors"
    >
      {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

/** Badge + colour for a key identifier's verification tier. */
function TierBadge({ identifier }: { identifier: KeyIdentifier }) {
  if (identifier.tier === 'triple_checked') {
    return (
      <span
        className="inline-flex items-center gap-1.5 px-2 py-0.5 text-[10px] font-mono font-bold uppercase tracking-wider text-matrix-400 bg-matrix-950/60 border border-matrix-500/40 rounded-full"
        title={identifier.explanation}
      >
        <ShieldCheck className="w-3 h-3" />
        Triple-checked
      </span>
    );
  }
  if (identifier.tier === 'single_source') {
    return (
      <span
        className="inline-flex items-center gap-1.5 px-2 py-0.5 text-[10px] font-mono font-bold uppercase tracking-wider text-cyan-300 bg-cyan-950/40 border border-cyan-500/30 rounded-full"
        title={identifier.explanation}
      >
        <FileText className="w-3 h-3" />
        Verified · 1 source
      </span>
    );
  }
  return (
    <span
      className="inline-flex items-center gap-1.5 px-2 py-0.5 text-[10px] font-mono font-bold uppercase tracking-wider text-amber-300 bg-amber-950/40 border border-amber-500/30 rounded-full"
      title={identifier.explanation}
    >
      <XCircle className="w-3 h-3" />
      Format check failed
    </span>
  );
}

/**
 * A promoted key identifier: passport, driver's licence, Medicare or card
 * number. The value is rendered large and copyable, and the exact source
 * document is shown next to it at a readable size (click to open the
 * high-resolution lightbox) so a reviewer can compare the number with the
 * card it was read from without scrolling away.
 */
const isPreviewableMime = (mime?: string): boolean =>
  !!mime &&
  (mime.startsWith('image/') ||
    mime === 'application/pdf' ||
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');

const KeyIdentifierPanel: React.FC<{ identifier: KeyIdentifier }> = ({ identifier }) => {
  // Try every previewable source in order (the server lists them first) before
  // giving up with a file link, so a corrupt/unreadable primary never hides a
  // readable scan of the same number.
  const candidates =
    identifier.sources.length > 0 && identifier.sources[0].mimeType === undefined
      ? [identifier.sources[0]]
      : identifier.sources.filter((s) => isPreviewableMime(s.mimeType));
  const [candidateIdx, setCandidateIdx] = useState(0);
  const [imgFailed, setImgFailed] = useState(false);
  const [compareOpen, setCompareOpen] = useState(false);
  const primary = candidates[candidateIdx] ?? identifier.sources[0] ?? null;
  const showImage = !!primary && candidates.length > 0 && !imgFailed;
  return (
    <div className="neon-card rounded-xl p-4 sm:p-5" data-testid="key-identifier">
      <div className="flex flex-col gap-4 md:flex-row md:items-start">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
            <h3 className="text-[12px] font-mono font-bold uppercase tracking-widest text-slate-200">{identifier.label}</h3>
            <TierBadge identifier={identifier} />
          </div>
          <div className="flex flex-wrap items-start gap-3">
            <div
              className="font-mono font-bold text-3xl sm:text-4xl leading-tight tracking-wider text-matrix-300 break-all"
              style={{ textShadow: '0 0 14px rgba(0, 255, 65, 0.35)' }}
            >
              {identifier.value}
            </div>
            <CopyButton value={identifier.value} label={identifier.label} />
          </div>
          <div className="text-[11px] font-mono text-slate-400 mt-2">{identifier.explanation}</div>
          {identifier.sources.length > 0 && (
            <div className="mt-3 pt-3 border-t border-white/5">
              <div className="text-[10px] font-mono font-bold uppercase tracking-widest text-slate-400 mb-1.5">
                Source{identifier.sources.length === 1 ? '' : 's'} ({identifier.sourceCount})
              </div>
              <ul className="space-y-1">
                {identifier.sources.map((s) => (
                  <li key={s.documentId} className="text-[11px] font-mono">
                    <a
                      href={`/api/documents/${s.documentId}/file`}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1.5 text-cyan-300 hover:text-cyan-200 transition-colors hover:underline underline-offset-2 max-w-full"
                      title={`${s.filename} — open the exact source file this value came from`}
                    >
                      <FileText className="w-3 h-3 shrink-0" />
                      <span className="truncate">{s.filename}</span>
                      <ExternalLink className="w-2.5 h-2.5 shrink-0 opacity-70" />
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
        {primary && (
          <div className="w-full md:w-64 lg:w-96 shrink-0">
            {!showImage ? (
              <a
                href={`/api/documents/${primary.documentId}/file`}
                target="_blank"
                rel="noreferrer"
                className="flex flex-col items-center justify-center gap-2 aspect-[1.6] rounded-lg border border-white/10 hover:border-cyan-500/50 transition-colors bg-black/60 text-xs font-mono text-slate-400 hover:text-cyan-300 px-4 text-center"
                title={`Open ${primary.filename}`}
              >
                <FileText className="w-7 h-7" />
                <span>
                  {candidates.length > 0 && imgFailed
                    ? 'Preview could not be loaded'
                    : 'Preview unavailable for this document type'}
                </span>
                <span className="inline-flex items-center gap-1 text-cyan-300">
                  Open source file <ExternalLink className="w-3 h-3" />
                </span>
              </a>
            ) : (
              <div className="relative rounded-lg overflow-hidden border border-white/10 hover:border-cyan-500/50 transition-colors bg-black/60">
                <ZoomableImage
                  src={`/api/documents/${primary.documentId}/preview`}
                  fallbackSrc={`/api/documents/${primary.documentId}/thumb`}
                  fullSrc={`/api/documents/${primary.documentId}/preview`}
                  alt={`${identifier.label} source document`}
                  title={`Open ${primary.filename} at high resolution`}
                  caption={`${identifier.label} — ${primary.filename}`}
                  className="block w-full"
                  imgClassName="w-full aspect-[1.6] object-contain bg-black"
                  onError={() => {
                    if (candidateIdx + 1 < candidates.length) setCandidateIdx((i) => i + 1);
                    else setImgFailed(true);
                  }}
                />
                {/* Side-by-side compare: full page + zoomed crop of a saved,
                    reviewer-positioned region (no server bbox per identifier). */}
                <button
                  type="button"
                  data-testid="compare-identifier"
                  onClick={(e) => {
                    e.stopPropagation();
                    setCompareOpen(true);
                  }}
                  title={`Compare ${identifier.label} side-by-side with a zoomed crop of ${primary.filename}`}
                  aria-label={`Compare ${identifier.label} with a zoomed crop of its source document`}
                  aria-haspopup="dialog"
                  aria-expanded={compareOpen}
                  className="absolute top-1.5 right-1.5 z-10 inline-flex items-center gap-1 px-2 py-1 text-[10px] font-mono font-bold uppercase tracking-wider text-cyan-200 bg-black/80 hover:bg-cyan-950/70 border border-cyan-500/40 hover:border-cyan-400 rounded shadow-[0_2px_8px_rgba(0,0,0,0.6)] transition-colors"
                >
                  <Columns2 className="w-3 h-3" />
                  Compare / crop
                </button>
              </div>
            )}
            <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] font-mono text-slate-500">
              <span className="truncate" title={primary.filename}>{primary.filename}</span>
              <span className="shrink-0 text-cyan-400">{showImage ? 'click to zoom' : 'file link'}</span>
            </div>
          </div>
        )}
      </div>
      {/* Only mounted while open, so no dialog markup / extra <img> exists in
          the closed panel (SSR fixtures and the source-preview capture). */}
      {compareOpen && showImage && primary && (
        <CompareLightbox
          src={`/api/documents/${primary.documentId}/preview`}
          fallbackSrc={`/api/documents/${primary.documentId}/thumb`}
          documentId={primary.documentId}
          identifierKind={identifier.kind}
          label={identifier.label}
          value={identifier.value}
          filename={primary.filename}
          defaultBbox={primary.bbox ?? null}
          defaultBboxSource={primary.bboxSource}
          onClose={() => setCompareOpen(false)}
        />
      )}
    </div>
  );
};

function HeadPhotoGrid({ photos }: { photos: IdentityPhoto[] }) {
  if (photos.length === 0) {
    return (
      <div className="text-xs font-mono text-slate-500 py-2">
        No head photos found in this person's documents yet. Re-upload an ID page and run{' '}
        <code className="text-cyan-300">scripts/extract_headshots.py</code> to populate this gallery.
      </div>
    );
  }
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6 gap-3">
      {photos.map((p, i) => (
        <div
          key={`${p.url}-${i}`}
          title={`${p.document} page ${p.page}${p.verified ? '' : ' (unverified)'}`}
          className="group relative block rounded-lg overflow-hidden border border-white/10 hover:border-cyan-500/50 transition-colors bg-black/40"
        >
          <ZoomableImage
            src={p.url}
            alt={`Head photo from ${p.document}`}
            caption={`${p.document} page ${p.page}${p.verified ? '' : ' (unverified)'}`}
            className="block w-full"
            imgClassName="w-full aspect-square object-cover group-hover:scale-105"
          />
          <span className="absolute bottom-1 left-1 right-1 flex items-center justify-between gap-1 px-1.5 py-0.5 bg-black/70 rounded text-[9px] font-mono text-slate-300 truncate">
            <span className="truncate">{p.document.split(/[\\/]/).pop()}</span>
            {p.verified ? (
              <span className="shrink-0 text-matrix-400 font-bold" title="Face re-detected in crop">
                ✓
              </span>
            ) : (
              <span className="shrink-0 text-amber-400" title="Unverified crop — flagged by the detector QA pass">
                ?
              </span>
            )}
          </span>
        </div>
      ))}
    </div>
  );
}

/** Plain-English label for how a rear card was linked to this profile. */
function basisLabel(basis?: RearAssignmentBasis | null): string {
  switch (basis) {
    case 'document':
      return 'same document';
    case 'stored_identity':
      return 'stored identity';
    case 'licence_number':
      return 'licence number';
    case 'licence_and_name':
      return 'licence number + name';
    case 'dob_and_name':
      return 'DOB + name';
    case 'dob_and_address':
      return 'DOB + address';
    case 'name_and_address':
      return 'name + address';
    case 'expiry_date':
      return 'expiry date';
    case 'expiry_and_name':
      return 'expiry date + name';
    case 'expiry_month_year':
      return 'expiry month/year (MM-YY)';
    case 'expiry_month_year_and_name':
      return 'expiry month/year + name';
    case 'dob_only':
      return 'DOB';
    case 'dob_month_year':
      return 'DOB month/year';
    case 'name_only':
      return 'name (review)';
    default:
      return '';
  }
}

function RearLicenceGrid({ items }: { items: RearLicenceEvidence[] }) {
  if (items.length === 0) {
    return (
      <div className="text-xs font-mono text-slate-500 py-2">
        No rear-side driver-licence evidence is attached to this identity yet.
      </div>
    );
  }
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
      {items.map((item) => {
        const linked = basisLabel(item.assignmentBasis);
        const evidence = (item.assignmentEvidence ?? []).filter(Boolean);
        const monthYear =
          item.evidence?.expiryMonth !== undefined && item.evidence?.expiryYear !== undefined
            ? `${String(item.evidence.expiryMonth).padStart(2, '0')}-${String(item.evidence.expiryYear).slice(-2)}`
            : '';
        return (
          <div
            key={item.occurrenceKey}
            className="group rounded-lg overflow-hidden border border-white/10 hover:border-cyan-500/50 transition-colors bg-black/40"
            title={`Rear licence card crop: ${item.document} page ${item.page}`}
          >
            <ZoomableImage
              src={item.cardUrl}
              alt={`Rear driver licence from ${item.document}, page ${item.page}`}
              caption={`Rear licence: ${item.document} page ${item.page}`}
              className="block w-full"
              imgClassName="w-full aspect-[1.586] object-cover group-hover:scale-[1.02]"
            />
            <div className="p-2 text-[10px] font-mono text-slate-400 flex items-center justify-between gap-2">
              <span className="truncate" title={item.document}>
                {item.document} · p{item.page}
              </span>
              <span className="shrink-0 text-amber-300">
                {item.assignmentState === 'assigned' ? 'Open source' : 'Review only'}
              </span>
            </div>
            {linked && (
              <div
                className="px-2 pb-2 text-[10px] font-mono text-cyan-300/90 leading-snug"
                data-testid="rear-link-basis"
                title={evidence.length > 0 ? `Linked by: ${evidence.join(', ')}` : undefined}
              >
                Linked by {linked}
                {monthYear ? ` · ${monthYear}` : ''}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export const IdentityDetailPage: React.FC<IdentityDetailPageProps> = ({ selection, onBack }) => {
  const [identity, setIdentity] = useState<IdentityDetail | null>(null);
  const [singleDoc, setSingleDoc] = useState<IdentityDocumentDetail | null>(null);
  const [singleDocJobs, setSingleDocJobs] = useState<LocalJob[]>([]);
  const [singleDocPhotos, setSingleDocPhotos] = useState<IdentityPhoto[]>([]);
  const [singleDocRearLicences, setSingleDocRearLicences] = useState<RearLicenceEvidence[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Large profiles (51 docs, ~23k px page) collapse every document group
  // except the first by default; each group shows 6 cards with a Show all.
  const [groupOpenOverride, setGroupOpenOverride] = useState<Record<string, boolean>>({});
  const [groupShowAll, setGroupShowAll] = useState<Record<string, boolean>>({});
  const [breakdownExpanded, setBreakdownExpanded] = useState(false);

  const loadIdentity = useCallback(async (identityId: string) => {
    const res = await fetch(`/api/identities/${identityId}`);
    if (!res.ok) throw new Error(`Failed to load identity (${res.status})`);
    setIdentity(await res.json());
  }, []);

  const loadDocument = useCallback(async (documentId: string) => {
    const res = await fetch(`/api/documents/${documentId}`);
    if (!res.ok) throw new Error(`Failed to load document (${res.status})`);
    const body = await res.json();
    const latest = body.extractions?.[0] ?? null;
    setSingleDoc({ document: body.document, extraction: latest });
    setSingleDocJobs(body.jobs ?? []);
    setSingleDocPhotos(body.photos ?? []);
    setSingleDocRearLicences(body.rearLicences ?? []);
  }, []);

  const load = useCallback(async () => {
    setError(null);
    try {
      if (selection.type === 'identity') {
        await loadIdentity(selection.id);
      } else {
        await loadDocument(selection.id);
      }
    } catch (e) {
      setError(errorMessage(e) || 'Failed to load');
    } finally {
      setLoading(false);
    }
  }, [selection, loadIdentity, loadDocument]);

  useEffect(() => {
    setLoading(true);
    setIdentity(null);
    setSingleDoc(null);
    setSingleDocPhotos([]);
    setSingleDocRearLicences([]);
    setGroupOpenOverride({});
    setGroupShowAll({});
    setBreakdownExpanded(false);
    load();
  }, [load]);

  /**
   * Mark (or clear) this identity's reviewer "done" state. Optimistic: the
   * button flips immediately and reverts if the server rejects or drops the
   * call, mirroring the toggle in the identities list.
   */
  const toggleDone = useCallback(async () => {
    if (selection.type !== 'identity' || !identity) return;
    const next = !(identity.done === true);
    setIdentity((prev) => (prev ? { ...prev, done: next } : prev));
    try {
      const res = await fetch(`/api/identities/${selection.id}/done`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ done: next }),
      });
      if (!res.ok) throw new Error(String(res.status));
    } catch {
      setIdentity((prev) => (prev ? { ...prev, done: !next } : prev));
    }
  }, [identity, selection]);

  // While a lone document is still queued/processing, poll so the reviewer
  // doesn't have to manually refresh to see OCR land.
  useEffect(() => {
    if (selection.type !== 'document') return;
    const latestJob = singleDocJobs[0];
    if (!latestJob || (latestJob.status !== 'queued' && latestJob.status !== 'processing')) return;
    const interval = setInterval(() => {
      // No point polling the OCR state while the tab can't be seen; the
      // unhide handler below re-syncs immediately on return.
      if (document.visibilityState === 'hidden') return;
      load();
    }, 4000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [selection, singleDocJobs, load]);

  if (loading) {
    return <div className="p-10 text-center text-xs font-mono text-slate-500">Loading…</div>;
  }
  if (error) {
    return (
      <div className="space-y-4">
        <BackButton onBack={onBack} />
        <div className="p-4 bg-rose-950/30 border border-rose-500/30 rounded-lg text-xs font-mono text-rose-300">
          {error}
        </div>
      </div>
    );
  }

  if (selection.type === 'document') {
    if (!singleDoc) return null;
    return (
      <div className="space-y-4">
        <BackButton onBack={onBack} />
        <div className="neon-card rounded-xl p-5">
          <div className="flex items-center justify-between gap-3 mb-3">
            <div>
              <div className="text-[10px] font-mono font-bold text-amber-300 uppercase tracking-widest mb-1">
                Unassigned Document
              </div>
              <p className="text-xs font-mono text-slate-500">
                No family name + date of birth could be matched yet, so this document isn't grouped under a person. Once
                it's extracted (or corrected below), re-uploading a related document will group them together
                automatically.
              </p>
            </div>
            {singleDoc && (
              <FaceThumb
                url={singleDocPhotos[0]?.url ?? null}
                name={singleDoc.document.filename}
                size={64}
                rounded={false}
              />
            )}
          </div>
        </div>
        {singleDocPhotos.length > 0 && (
          <div className="neon-card rounded-xl p-5">
            <h2 className="text-xs font-mono font-bold uppercase tracking-widest text-cyan-300 mb-3 flex items-center gap-2">
              <Images className="w-4 h-4" /> Head Photos in This Document // {singleDocPhotos.length}
            </h2>
            <HeadPhotoGrid photos={singleDocPhotos} />
          </div>
        )}
        {singleDocRearLicences.length > 0 && (
          <div className="neon-card rounded-xl p-5">
            <h2 className="text-xs font-mono font-bold uppercase tracking-widest text-cyan-300 mb-3 flex items-center gap-2">
              <FileText className="w-4 h-4" /> Rear Licence Evidence // {singleDocRearLicences.length}
            </h2>
            <RearLicenceGrid items={singleDocRearLicences} />
          </div>
        )}
        <DocumentCard detail={singleDoc!} jobs={singleDocJobs} onReprocessed={load} />
      </div>
    );
  }

  if (!identity) return null;

  const keyIds = identity.keyIdentifiers ?? [];
  const score = identity.creditScore ?? null;
  const rearLicences = identity.rearLicences ?? [];
  const breakdown = identity.fieldBreakdown ?? [];
  const isKeyBreakdownField = (name: string) => /licen[cs]e|passport|medicare|card number|tax file|\btfn\b/i.test(name);
  // Key identity fields lead the breakdown; everything else follows in catalogue order.
  const orderedFields = [
    ...breakdown.filter((f) => isKeyBreakdownField(f.name)),
    ...breakdown.filter((f) => !isKeyBreakdownField(f.name)),
  ];

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3">
        <BackButton onBack={onBack} />
        <button
          type="button"
          data-testid="detail-done-toggle"
          onClick={() => void toggleDone()}
          title={
            identity.done ? 'Review of this identity is marked done — click to unmark' : 'Mark this identity as done'
          }
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-[10px] font-mono font-bold uppercase tracking-wider rounded-lg border transition-colors ${
            identity.done
              ? 'text-emerald-300 bg-emerald-950/40 border-emerald-500/40 hover:border-emerald-400'
              : 'text-slate-400 bg-black/40 border-white/10 hover:border-emerald-500/40 hover:text-emerald-300'
          }`}
        >
          <CheckCircle2 className="w-3.5 h-3.5" />
          {identity.done ? 'Done' : 'Mark as done'}
        </button>
      </div>

      {/* Sticky key-details strip: keeps the identifier numbers (and a copy
          button) in view while scrolling a long profile. */}
      {keyIds.length > 0 && (
        <div
          data-testid="sticky-key-strip"
          className="sticky top-0 z-30 -mx-1 px-3 py-2 rounded-lg border border-cyan-500/25 bg-black/85 backdrop-blur-md shadow-[0_8px_24px_-12px_rgba(0,0,0,0.9)] flex flex-wrap items-center gap-x-4 gap-y-1"
        >
          <span className="text-[10px] font-mono font-bold uppercase tracking-widest text-slate-500">Key IDs</span>
          {keyIds.map((k) => (
            <span key={`strip-${k.kind}-${k.canonical}`} className="inline-flex items-center gap-1.5 min-w-0">
              <span className="text-[10px] font-mono uppercase tracking-wider text-slate-500">{k.kind}</span>
              <span className="text-xs font-mono font-bold text-matrix-300 break-all">{k.value}</span>
              <CopyButton value={k.value} label={k.label} testId="copy-identifier-sticky" />
            </span>
          ))}
        </div>
      )}

      {/* ---- The three real headings: Name, Date of Birth, Credit Score ----
           These are peers, so they are laid out as three equal cells at the same type
           size. DOB previously sat inside the name's block at text-xl and read as a
           sub-item, while credit score was text-4xl and dwarfed both; that hierarchy did
           not match the intent that these three are the only real headings. */}
      <div className="neon-card rounded-xl p-4 sm:p-6 relative overflow-hidden">
        <div className="absolute inset-0 crt-scanlines" />
        <div className="relative">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 sm:gap-6">
            {/* Name */}
            <div className="flex items-start gap-4 min-w-0">
              <FaceThumb
                url={identity.thumbnailUrl}
                name={identity.fullName}
                size={96}
                rounded={false}
                zoomable
                className="hidden sm:flex"
              />
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-matrix-400 mb-2">
                  <User className="w-5 h-5" />
                  <h1 className="text-[11px] font-mono font-bold uppercase tracking-widest text-slate-400">Name</h1>
                </div>
                {/* Plain legible mono — the Orbitron display face (`glitch-heading`)
                    made the person's name harder to read than the numbers. */}
                <div className="font-mono text-lg sm:text-2xl font-bold tracking-wide uppercase text-matrix-300 break-words leading-tight">
                  {identity.fullName}
                </div>
                {identity.licencesRead?.licence && identity.licencesRead?.card && (
                  <span
                    className="inline-flex items-center gap-1.5 mt-2 text-[10px] font-mono font-bold text-emerald-300 bg-emerald-950/40 border border-emerald-500/30 rounded px-2 py-0.5"
                    title="Licence number read and licence card number read off the card"
                    data-testid="licence-card-badge"
                  >
                    <IdCard className="w-3 h-3" />
                    LICENCE + CARD READ
                  </span>
                )}
                <div className="flex flex-wrap items-center gap-3 text-[10px] font-mono text-slate-500 mt-3">
                  <span className="flex items-center gap-1.5">
                    <FileStack className="w-3 h-3 text-matrix-400" />
                    {identity.documentCount} document{identity.documentCount === 1 ? '' : 's'}
                  </span>
                  <span className="flex items-center gap-1.5 text-matrix-400">
                    <CheckCircle2 className="w-3 h-3" />
                    {identity.extractedCount} extracted
                  </span>
                  {identity.pendingCount > 0 && (
                    <span className="flex items-center gap-1.5 text-amber-300">
                      <Clock className="w-3 h-3" />
                      {identity.pendingCount} pending
                    </span>
                  )}
                  {identity.failedCount > 0 && (
                    <span className="flex items-center gap-1.5 text-rose-400">
                      <XCircle className="w-3 h-3" />
                      {identity.failedCount} failed
                    </span>
                  )}
                  {identity.photoCount > 0 && (
                    <a
                      href="#head-photos"
                      className="flex items-center gap-1.5 text-cyan-300 hover:text-cyan-200 transition-colors underline underline-offset-2"
                    >
                      <Images className="w-3 h-3" />
                      {identity.photoCount} photo{identity.photoCount === 1 ? '' : 's'}
                    </a>
                  )}
                </div>
              </div>
            </div>

            {/* Date of Birth */}
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-[11px] font-mono font-bold uppercase tracking-widest text-slate-400 mb-2">
                <Calendar className="w-3.5 h-3.5 text-cyan-400" />
                Date of Birth
              </div>
              <div className="font-mono font-bold text-xl sm:text-2xl text-cyan-300 break-words">{identity.dob}</div>
            </div>

            {/* Credit Score */}
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-[11px] font-mono font-bold uppercase tracking-widest text-slate-400 mb-2">
                Credit Score
              </div>
              {score ? (
                <>
                  <div className="font-mono font-bold text-xl sm:text-2xl text-matrix-300 text-glow-green">
                    {score.value}
                  </div>
                  <a
                    href={`/api/documents/${score.documentId}/file`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 mt-1.5 text-[10px] font-mono text-cyan-300 hover:text-cyan-200 transition-colors hover:underline underline-offset-2 max-w-full"
                    title="Open the credit report this score was read from"
                  >
                    <FileText className="w-3 h-3 shrink-0" />
                    <span className="truncate">{score.filename}</span>
                    <ExternalLink className="w-2.5 h-2.5 shrink-0 opacity-70" />
                  </a>
                </>
              ) : (
                <div className="font-mono text-sm text-slate-600 pt-1">No credit report on file</div>
              )}
            </div>
          </div>

          {/* ---- Key identifiers: passport, licence, Medicare and card numbers,
               each paired with its source document image. ---- */}
          <div className="mt-6 pt-5 border-t border-white/5" id="key-identifiers">
            <div className="text-[12px] font-mono font-bold uppercase tracking-widest text-slate-400 mb-3">
              Key Identifiers // trace-sourced &amp; triple-check verified
            </div>
            {keyIds.length > 0 ? (
              <div className="grid grid-cols-1 gap-4">
                {keyIds.map((k) => (
                  <KeyIdentifierPanel key={`${k.kind}-${k.canonical}`} identifier={k} />
                ))}
              </div>
            ) : (
              <div
                className="rounded-xl p-5 border border-amber-500/25 bg-amber-950/10"
                data-testid="no-key-identifiers"
              >
                <div className="text-xs font-mono font-bold uppercase tracking-widest text-amber-300 mb-1.5">
                  No key identifier extracted yet
                </div>
                <p className="text-xs font-mono text-slate-300 leading-relaxed">
                  No driver licence, passport, Medicare or card number was captured from this person's documents.
                  Check the source documents below for an identity document that still needs OCR or review.
                </p>
                <a
                  href="#source-documents"
                  className="inline-flex items-center gap-1.5 mt-3 text-[11px] font-mono font-bold uppercase tracking-wider text-cyan-300 hover:text-cyan-200 transition-colors"
                >
                  Jump to source documents
                </a>
              </div>
            )}
          </div>

          <div className="mt-5 pt-4 border-t border-white/5 flex justify-stretch sm:justify-end">
            <a
              href={`/api/identities/${identity.identityId}/export.zip`}
              className="inline-flex w-full sm:w-auto items-center justify-center gap-2 px-4 py-2.5 text-xs font-mono font-bold uppercase tracking-wider text-black bg-matrix-500 hover:bg-matrix-400 rounded-lg shadow-[0_0_18px_-4px_rgba(0,255,65,0.7)] transition-colors"
            >
              <Download className="w-4 h-4" />
              Export All (ZIP)
            </a>
          </div>
        </div>
      </div>

      {/* Source documents lead: the profile is for eyeballing the numbers
          against the scans before reading the long fields table. */}
      <div id="source-documents" className="scroll-mt-6">
        <h2 className="text-xs font-mono font-bold uppercase tracking-widest text-matrix-300 mb-3">Source Documents</h2>
        {groupByKind(identity.documents).map(([kind, docs], groupIndex) => {
          // First group (licence/passport/Medicare) leads open; every other
          // group is collapsed by default so a 51-document profile stays
          // scannable. The user's explicit toggle overrides the default.
          const open = groupOpenOverride[kind] ?? groupIndex === 0;
          const showAll = groupShowAll[kind] ?? false;
          const visibleDocs = showAll ? docs : docs.slice(0, 6);
          return (
            <div key={kind} className="mb-6">
              <button
                type="button"
                onClick={() => setGroupOpenOverride((prev) => ({ ...prev, [kind]: !open }))}
                aria-expanded={open}
                data-testid="doc-group-toggle"
                className="w-full flex items-center justify-between gap-2 text-left mb-2 py-1 group"
              >
                <h3 className="text-[12px] font-mono font-bold uppercase tracking-wider text-cyan-300">
                  {DOCUMENT_KIND_LABELS[kind] ?? kind} // {docs.length}
                </h3>
                <span className="text-[10px] font-mono text-slate-500 group-hover:text-cyan-300 transition-colors">
                  {open ? 'Hide' : 'Show'}
                </span>
              </button>
              {open && (
                <>
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    {visibleDocs.map((d) => (
                      <DocumentCard
                        key={d.document.id}
                        detail={d}
                        onReprocessed={() => loadIdentity(identity.identityId)}
                      />
                    ))}
                  </div>
                  {docs.length > 6 && (
                    <button
                      type="button"
                      onClick={() => setGroupShowAll((prev) => ({ ...prev, [kind]: !showAll }))}
                      className="mt-3 w-full py-2 text-[11px] font-mono font-bold uppercase tracking-wider text-cyan-300 bg-black/40 hover:bg-cyan-950/30 border border-cyan-500/25 rounded-lg transition-colors"
                    >
                      {showAll ? 'Show first 6' : `Show all ${docs.length} documents`}
                    </button>
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>

      <div className="neon-card rounded-xl p-4 sm:p-5">
        <h2 className="text-[11px] sm:text-xs font-mono font-bold uppercase tracking-wider sm:tracking-widest text-matrix-300 mb-3">
          Consolidated Breakdown // {breakdown.length} fields
        </h2>
        {breakdown.length === 0 ? (
          <div className="text-xs font-mono text-slate-500">
            No fields extracted across this person's documents yet.
          </div>
        ) : (
          <>
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2">
              {(breakdownExpanded ? orderedFields : orderedFields.slice(0, 24)).map((f) => {
                const keyField = isKeyBreakdownField(f.name);
                return (
                  <div
                    key={f.name}
                    className={`p-2.5 rounded border text-xs ${
                      keyField
                        ? 'bg-cyan-950/20 border-cyan-500/40'
                        : f.approved
                          ? 'bg-matrix-950/30 border-matrix-500/40'
                          : 'bg-black/40 border-white/5'
                    }`}
                  >
                    <div className="text-[10px] font-mono text-slate-400 break-words">{f.name}</div>
                    <div
                      className={`font-mono font-semibold break-words whitespace-pre-wrap ${
                        keyField ? 'text-cyan-200 text-sm' : 'text-matrix-300'
                      }`}
                    >
                      {f.value}
                    </div>
                    <div className="text-[9px] font-mono text-slate-500 mt-0.5 truncate" title={f.documentFilename}>
                      {Math.round(f.confidence)}% · {f.approved ? 'approved' : 'unapproved'} · {f.documentFilename}
                    </div>
                  </div>
                );
              })}
            </div>
            {orderedFields.length > 24 && (
              <button
                type="button"
                onClick={() => setBreakdownExpanded((v) => !v)}
                data-testid="breakdown-toggle"
                className="mt-3 w-full py-2 text-[11px] font-mono font-bold uppercase tracking-wider text-cyan-300 bg-black/40 hover:bg-cyan-950/30 border border-cyan-500/25 rounded-lg transition-colors"
              >
                {breakdownExpanded ? 'Show first 24 fields' : `Show all ${orderedFields.length} fields`}
              </button>
            )}
          </>
        )}
      </div>

      {/* Empty evidence sections are omitted entirely rather than rendering a
          header and placeholder 100+ profiles have nothing to show in them. */}
      {rearLicences.length > 0 && (
        <div className="neon-card rounded-xl p-4 sm:p-5" id="rear-licences">
          <h2 className="text-[11px] sm:text-xs font-mono font-bold uppercase tracking-wider sm:tracking-widest text-cyan-300 mb-3 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <span className="flex items-center gap-2">
              <FileText className="w-4 h-4" /> Rear Licence Evidence // {rearLicences.length}
            </span>
            <span className="text-[9px] sm:text-[10px] font-mono text-slate-500">separate from headshots</span>
          </h2>
          <RearLicenceGrid items={rearLicences} />
        </div>
      )}

      {identity.photos.length > 0 && (
        <div className="neon-card rounded-xl p-4 sm:p-5" id="head-photos">
          <h2 className="text-[11px] sm:text-xs font-mono font-bold uppercase tracking-wider sm:tracking-widest text-cyan-300 mb-3 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <span className="flex items-center gap-2">
              <Images className="w-4 h-4" /> Head Photos // {identity.photos.length}
            </span>
            <a
              href={identity.photos[0].url}
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-1 text-[10px] font-mono text-slate-400 hover:text-cyan-300 transition-colors"
            >
              Open full-res <ExternalLink className="w-3 h-3" />
            </a>
          </h2>
          <HeadPhotoGrid photos={identity.photos} />
        </div>
      )}
    </div>
  );
};

/** Section order and headings for the kinds server/services/documentKind.ts assigns. */
const DOCUMENT_KIND_LABELS: Record<string, string> = {
  drivers_licence: "Driver's Licence",
  passport: 'Passport',
  medicare_card: 'Medicare Card',
  id_form_other: 'Other ID',
  bank_statement: 'Bank Statements',
  payslip: 'Payslips',
  tax_return: 'Tax',
  employment_contract: 'Employment',
  utility_bill: 'Utility Bills',
  loan_application: 'Loan Applications',
  other: 'Other Documents',
};

function groupByKind(documents: IdentityDocumentDetail[]): Array<[string, IdentityDocumentDetail[]]> {
  const order = Object.keys(DOCUMENT_KIND_LABELS);
  const groups = new Map<string, IdentityDocumentDetail[]>();
  for (const d of documents) {
    const kind = d.documentKind ?? 'other';
    groups.set(kind, [...(groups.get(kind) ?? []), d]);
  }
  const rank = (k: string) => (order.indexOf(k) === -1 ? order.length : order.indexOf(k));
  return [...groups.entries()].sort(([a], [b]) => rank(a) - rank(b));
}

function BackButton({ onBack }: { onBack: () => void }) {
  return (
    <button
      onClick={onBack}
      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-mono font-bold uppercase tracking-wider text-slate-400 hover:text-matrix-300 bg-black/40 hover:bg-matrix-950/30 border border-matrix-500/20 rounded-lg transition-colors"
    >
      <ArrowLeft className="w-3.5 h-3.5" />
      Back
    </button>
  );
}
