/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * CompareLightbox: side-by-side verification view for a key identifier.
 *
 * Left pane: the full source document page with a draggable / resizable
 * selection rectangle (pointer events to draw, move and resize; arrow keys to
 * nudge the box and resize it when the corner handle is focused).
 * Right pane: the selected region magnified inside an overflow-hidden viewport,
 * with a Fit / 1:1 toggle, a zoom slider, a "1:1" / percentage magnification
 * indicator and a Reset crop button.
 *
 * The selected region is stored as a normalised bbox ({x, y, w, h} in 0..1) in
 * localStorage keyed by (documentId, identifierKind), so reopening the compare
 * view for the same document + identifier restores the reviewer's crop. There
 * is no server-side bbox per identifier field, so the initial default is a
 * sensible centre region.
 *
 * Like Lightbox.tsx, the dialog is portalled to document.body and closes on
 * Esc, a backdrop click or the X button.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Columns2, Crop, RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react';

export interface CropBBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Initial selection: a centred region that covers a typical card/number area. */
export const DEFAULT_CROP_BBOX: CropBBox = { x: 0.22, y: 0.28, w: 0.56, h: 0.4 };

const MIN_CROP = 0.04;
const ZOOM_MIN = 0.25;
const ZOOM_MAX = 8;
const STORAGE_PREFIX = 'ocrdocs.identity.cropBbox.v1';

export function cropBBoxStorageKey(documentId: string, identifierKind: string): string {
  return `${STORAGE_PREFIX}:${documentId}:${identifierKind}`;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/** Validate + normalise an arbitrary stored value into a usable 0..1 bbox. */
export function sanitizeCropBBox(raw: unknown): CropBBox | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const vals = ['x', 'y', 'w', 'h'].map((k) => r[k]);
  if (!vals.every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  const [rawX, rawY, rawW, rawH] = vals as number[];
  const w = Math.min(1, Math.max(MIN_CROP, rawW));
  const h = Math.min(1, Math.max(MIN_CROP, rawH));
  const x = Math.min(1 - w, Math.max(0, rawX));
  const y = Math.min(1 - h, Math.max(0, rawY));
  return { x, y, w, h };
}

/** The reviewer's saved crop override, or null when none is stored. */
export function readSavedCropBBox(documentId: string, identifierKind: string): CropBBox | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(cropBBoxStorageKey(documentId, identifierKind));
    if (!raw) return null;
    return sanitizeCropBBox(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Read the persisted crop for (documentId, identifierKind), falling back to `fallback`.
 * `fallback` is the server-persisted automatic bbox when one exists, else the centred
 * default region; a stored client override always wins.
 */
export function loadCropBBox(
  documentId: string,
  identifierKind: string,
  fallback: CropBBox = DEFAULT_CROP_BBOX,
): CropBBox {
  const safeFallback = sanitizeCropBBox(fallback) ?? DEFAULT_CROP_BBOX;
  return readSavedCropBBox(documentId, identifierKind) ?? safeFallback;
}

/** Persist the crop for (documentId, identifierKind). Storage failure is non-fatal. */
export function saveCropBBox(documentId: string, identifierKind: string, bbox: CropBBox): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(cropBBoxStorageKey(documentId, identifierKind), JSON.stringify(bbox));
  } catch {
    /* private mode / quota / disabled storage — crop still works for this session */
  }
}

/** Forget the persisted crop so the default centre region is used again. */
export function clearCropBBox(documentId: string, identifierKind: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.removeItem(cropBBoxStorageKey(documentId, identifierKind));
  } catch {
    /* ignore */
  }
}

interface Point {
  x: number;
  y: number;
}

type DragMode = 'new' | 'move' | 'resize';

interface DragState {
  mode: DragMode;
  pointerId: number;
  start: Point;
  origin: CropBBox;
  moved: boolean;
}

export interface CompareLightboxProps {
  /** Preview/render source for the page (e.g. /api/documents/:id/preview). */
  src: string;
  /** Used once if `src` fails to load (e.g. /api/documents/:id/thumb). */
  fallbackSrc?: string;
  /** Source document id — half of the localStorage persistence key. */
  documentId: string;
  /** Identifier kind (passport, licence, …) — other half of the persistence key. */
  identifierKind: string;
  /** Identifier label shown in the header (e.g. "Driver's Licence Number"). */
  label: string;
  /** Identifier value shown next to the label for eyeball comparison. */
  value?: string;
  /** Source filename shown as a caption. */
  filename?: string;
  /**
   * Server-persisted automatic normalized bbox for the identifier on this page image.
   * Used as the default crop region when the reviewer has no saved client override.
   */
  defaultBbox?: CropBBox | null;
  /** Generator label for `defaultBbox` (e.g. 'auto-tesseract'), shown in the crop badge. */
  defaultBboxSource?: string;
  onClose: () => void;
}

export const CompareLightbox: React.FC<CompareLightboxProps> = ({
  src,
  fallbackSrc,
  documentId,
  identifierKind,
  label,
  value,
  filename,
  defaultBbox,
  defaultBboxSource,
  onClose,
}) => {
  const serverBBox = sanitizeCropBBox(defaultBbox);
  const serverDefault = serverBBox ?? DEFAULT_CROP_BBOX;
  const serverKey = serverBBox
    ? `${serverBBox.x},${serverBBox.y},${serverBBox.w},${serverBBox.h}`
    : '';
  const initialOrigin = (): 'client' | 'server-auto' | 'default' => {
    if (readSavedCropBBox(documentId, identifierKind)) return 'client';
    return serverBBox ? 'server-auto' : 'default';
  };
  const [currentSrc, setCurrentSrc] = useState(src);
  const [failed, setFailed] = useState(false);
  const [natural, setNatural] = useState({ w: 0, h: 0 });
  const [bbox, setBBox] = useState<CropBBox>(() => loadCropBBox(documentId, identifierKind, serverDefault));
  const [cropOrigin, setCropOrigin] = useState<'client' | 'server-auto' | 'default'>(initialOrigin);
  const bboxRef = useRef<CropBBox>(bbox);
  const [zoom, setZoom] = useState(1);
  const [paneSize, setPaneSize] = useState({ w: 0, h: 0 });
  const imgWrapRef = useRef<HTMLDivElement | null>(null);
  const cropPaneRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);

  useEffect(() => {
    setCurrentSrc(src);
    setFailed(false);
    setNatural({ w: 0, h: 0 });
  }, [src]);

  useEffect(() => {
    const fallback = sanitizeCropBBox(defaultBbox) ?? DEFAULT_CROP_BBOX;
    const hasServer = sanitizeCropBBox(defaultBbox) !== null;
    const saved = readSavedCropBBox(documentId, identifierKind);
    const restored = saved ?? fallback;
    bboxRef.current = restored;
    setBBox(restored);
    setCropOrigin(saved ? 'client' : hasServer ? 'server-auto' : 'default');
    setZoom(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documentId, identifierKind, serverKey]);

  const applyBBox = useCallback(
    (next: CropBBox, persist = false) => {
      const clean = sanitizeCropBBox(next) ?? serverDefault;
      bboxRef.current = clean;
      setBBox(clean);
      if (persist) {
        saveCropBBox(documentId, identifierKind, clean);
        setCropOrigin('client');
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [documentId, identifierKind, serverKey],
  );

  // Esc closes the dialog.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Track the crop pane's CSS size so the crop can be fitted / zoomed to 1:1.
  useEffect(() => {
    const el = cropPaneRef.current;
    if (!el) return;
    const measure = () => setPaneSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure);
      observer.observe(el);
    }
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [failed]);

  const handleImgLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNatural((prev) =>
        prev.w === img.naturalWidth && prev.h === img.naturalHeight
          ? prev
          : { w: img.naturalWidth, h: img.naturalHeight },
      );
    }
  };

  const handleImgError = () => {
    if (fallbackSrc && currentSrc !== fallbackSrc) {
      setCurrentSrc(fallbackSrc);
      setNatural({ w: 0, h: 0 });
      return;
    }
    setFailed(true);
  };

  const hasNatural = natural.w > 0 && natural.h > 0;
  // CSS pixels per natural source pixel when the crop is fitted to the pane.
  const fitScale =
    hasNatural && paneSize.w > 0 && paneSize.h > 0
      ? Math.min(paneSize.w / (bbox.w * natural.w), paneSize.h / (bbox.h * natural.h))
      : 0;
  const effectiveScale = fitScale * zoom;
  const isOneToOne = effectiveScale > 0 && Math.abs(effectiveScale - 1) <= 0.02;

  const zoomFit = () => setZoom(1);
  const zoomOneToOne = () => {
    if (fitScale <= 0) return;
    setZoom(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, 1 / fitScale)));
  };
  const zoomStep = (direction: 1 | -1) =>
    setZoom((z) =>
      Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, direction > 0 ? z * 1.25 : z / 1.25)),
    );

  const resetCrop = () => {
    // Clears the reviewer's localStorage override and returns to the server-persisted
    // automatic bbox when one exists, else the centred default region.
    const serverBox = sanitizeCropBBox(defaultBbox);
    const fallback = serverBox ?? DEFAULT_CROP_BBOX;
    bboxRef.current = fallback;
    setBBox(fallback);
    setCropOrigin(serverBox ? 'server-auto' : 'default');
    clearCropBBox(documentId, identifierKind);
    setZoom(1);
  };

  const pointFromEvent = (clientX: number, clientY: number): Point | null => {
    const el = imgWrapRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return {
      x: clamp01((clientX - r.left) / r.width),
      y: clamp01((clientY - r.top) / r.height),
    };
  };

  const onSurfacePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const p = pointFromEvent(e.clientX, e.clientY);
    if (!p) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* capture unavailable */
    }
    dragRef.current = {
      mode: 'new',
      pointerId: e.pointerId,
      start: p,
      origin: bboxRef.current,
      moved: false,
    };
  };

  const onDragMove = (e: React.PointerEvent<HTMLElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const p = pointFromEvent(e.clientX, e.clientY);
    if (!p) return;

    if (d.mode === 'new') {
      const dx = p.x - d.start.x;
      const dy = p.y - d.start.y;
      if (!d.moved && Math.abs(dx) < 0.006 && Math.abs(dy) < 0.006) return;
      d.moved = true;
      let x = Math.min(d.start.x, p.x);
      let y = Math.min(d.start.y, p.y);
      const w = Math.min(1, Math.max(MIN_CROP, Math.abs(dx)));
      const h = Math.min(1, Math.max(MIN_CROP, Math.abs(dy)));
      x = Math.min(Math.max(0, x), 1 - w);
      y = Math.min(Math.max(0, y), 1 - h);
      applyBBox({ x, y, w, h });
      return;
    }

    if (d.mode === 'move') {
      const dx = p.x - d.start.x;
      const dy = p.y - d.start.y;
      if (!d.moved && Math.abs(dx) < 0.002 && Math.abs(dy) < 0.002) return;
      d.moved = true;
      applyBBox({
        x: Math.min(Math.max(0, d.origin.x + dx), 1 - d.origin.w),
        y: Math.min(Math.max(0, d.origin.y + dy), 1 - d.origin.h),
        w: d.origin.w,
        h: d.origin.h,
      });
      return;
    }

    // Resize from the bottom-right corner handle.
    const dx = p.x - d.start.x;
    const dy = p.y - d.start.y;
    if (!d.moved && Math.abs(dx) < 0.002 && Math.abs(dy) < 0.002) return;
    d.moved = true;
    applyBBox({
      x: d.origin.x,
      y: d.origin.y,
      w: Math.min(1 - d.origin.x, Math.max(MIN_CROP, d.origin.w + dx)),
      h: Math.min(1 - d.origin.y, Math.max(MIN_CROP, d.origin.h + dy)),
    });
  };

  const onDragEnd = (e: React.PointerEvent<HTMLElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    dragRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (d.mode === 'new' && !d.moved) return;
    saveCropBBox(documentId, identifierKind, bboxRef.current);
  };

  const startMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const p = pointFromEvent(e.clientX, e.clientY);
    if (!p) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    e.currentTarget.focus();
    dragRef.current = {
      mode: 'move',
      pointerId: e.pointerId,
      start: p,
      origin: bboxRef.current,
      moved: false,
    };
  };

  const startResize = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const p = pointFromEvent(e.clientX, e.clientY);
    if (!p) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    e.currentTarget.focus();
    dragRef.current = {
      mode: 'resize',
      pointerId: e.pointerId,
      start: p,
      origin: bboxRef.current,
      moved: false,
    };
  };

  const onSelectionKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 0.05 : 0.01;
    const cur = bboxRef.current;
    switch (e.key) {
      case 'ArrowLeft':
        applyBBox({ ...cur, x: Math.max(0, cur.x - step) }, true);
        break;
      case 'ArrowRight':
        applyBBox({ ...cur, x: Math.min(1 - cur.w, cur.x + step) }, true);
        break;
      case 'ArrowUp':
        applyBBox({ ...cur, y: Math.max(0, cur.y - step) }, true);
        break;
      case 'ArrowDown':
        applyBBox({ ...cur, y: Math.min(1 - cur.h, cur.y + step) }, true);
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  const onHandleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    const step = e.shiftKey ? 0.05 : 0.01;
    const cur = bboxRef.current;
    switch (e.key) {
      case 'ArrowRight':
        applyBBox({ ...cur, w: Math.min(1 - cur.x, cur.w + step) }, true);
        break;
      case 'ArrowLeft':
        applyBBox({ ...cur, w: Math.max(MIN_CROP, cur.w - step) }, true);
        break;
      case 'ArrowDown':
        applyBBox({ ...cur, h: Math.min(1 - cur.y, cur.h + step) }, true);
        break;
      case 'ArrowUp':
        applyBBox({ ...cur, h: Math.max(MIN_CROP, cur.h - step) }, true);
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Compare ${label} with its source document`}
      data-testid="compare-lightbox"
      onClick={onClose}
      className="fixed inset-0 z-[110] bg-black/90 flex items-center justify-center p-3 sm:p-6"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-[1400px] max-h-[94vh] flex flex-col rounded-xl border border-cyan-500/25 bg-[#05090d] shadow-[0_0_40px_-8px_rgba(0,255,255,0.25)] overflow-hidden"
      >
        {/* Header: identifier label + value + source filename, close button */}
        <div className="flex items-start justify-between gap-3 px-4 py-3 border-b border-white/10 shrink-0">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-[10px] font-mono font-bold uppercase tracking-widest text-cyan-300">
              <Columns2 className="w-3.5 h-3.5" />
              Side-by-side compare
            </div>
            <div className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
              <h2 className="text-xs font-mono font-bold uppercase tracking-wider text-slate-200">{label}</h2>
              {value && (
                <span className="font-mono font-bold text-base sm:text-lg leading-tight tracking-wider text-matrix-300 break-all">
                  {value}
                </span>
              )}
            </div>
            {filename && (
              <div className="text-[10px] font-mono text-slate-500 truncate" title={filename}>
                {filename}
              </div>
            )}
          </div>
          <button
            type="button"
            autoFocus
            onClick={onClose}
            title="Close compare view (Esc)"
            aria-label="Close compare view"
            className="p-1.5 rounded-lg bg-black/70 border border-white/15 text-slate-300 hover:text-white transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="overflow-auto p-3 sm:p-4">
          {failed ? (
            <div className="flex flex-col items-center justify-center gap-2 py-16 text-center text-xs font-mono text-slate-400">
              <span>Preview could not be loaded for this document.</span>
              <a
                href={`/api/documents/${documentId}/file`}
                target="_blank"
                rel="noreferrer"
                className="text-cyan-300 hover:text-cyan-200 underline underline-offset-2"
              >
                Open source file
              </a>
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 sm:gap-4">
              {/* Left pane: full source page + crop selection */}
              <section
                aria-label="Full source page with crop selection"
                className="rounded-lg border border-white/10 bg-black/50 p-2.5 min-w-0"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                  <span className="text-[10px] font-mono font-bold uppercase tracking-widest text-slate-300 flex items-center gap-1.5">
                    <Crop className="w-3 h-3 text-cyan-400" /> Full source page
                  </span>
                  <span className="text-[9px] font-mono text-slate-500">
                    drag to draw · drag box to move · arrows nudge
                  </span>
                </div>
                <div className="flex items-center justify-center rounded-lg bg-black/60 border border-white/5 p-1 min-h-[200px]">
                  <div
                    ref={imgWrapRef}
                    onPointerDown={onSurfacePointerDown}
                    onPointerMove={onDragMove}
                    onPointerUp={onDragEnd}
                    onPointerCancel={onDragEnd}
                    data-testid="compare-source"
                    className="relative inline-block max-w-full overflow-hidden rounded select-none touch-none cursor-crosshair"
                  >
                    <img
                      src={currentSrc}
                      alt={`${label} source document — full page`}
                      draggable={false}
                      onLoad={handleImgLoad}
                      onError={handleImgError}
                      className="block max-w-full max-h-[52vh] w-auto h-auto object-contain pointer-events-none select-none"
                    />
                    <div
                      role="group"
                      tabIndex={0}
                      aria-label="Crop selection region"
                      title="Drag to move · arrow keys nudge · Shift+arrows move faster"
                      data-testid="compare-selection"
                      onPointerDown={startMove}
                      onPointerMove={onDragMove}
                      onPointerUp={onDragEnd}
                      onPointerCancel={onDragEnd}
                      onKeyDown={onSelectionKeyDown}
                      className="absolute border-2 border-cyan-400 bg-cyan-400/10 cursor-move touch-none outline-none focus-visible:border-cyan-200 focus-visible:ring-2 focus-visible:ring-cyan-300/70 shadow-[0_0_0_9999px_rgba(0,0,0,0.55)]"
                      style={{
                        left: `${bbox.x * 100}%`,
                        top: `${bbox.y * 100}%`,
                        width: `${bbox.w * 100}%`,
                        height: `${bbox.h * 100}%`,
                      }}
                    >
                      <button
                        type="button"
                        aria-label="Resize crop region"
                        title="Drag to resize · arrow keys resize (Shift = larger steps)"
                        data-testid="compare-resize-handle"
                        onPointerDown={startResize}
                        onPointerMove={onDragMove}
                        onPointerUp={onDragEnd}
                        onPointerCancel={onDragEnd}
                        onKeyDown={onHandleKeyDown}
                        onClick={(e) => e.stopPropagation()}
                        className="absolute right-0 bottom-0 w-3.5 h-3.5 bg-cyan-400 hover:bg-cyan-300 border border-black/60 rounded-tl cursor-nwse-resize touch-none"
                      />
                    </div>
                  </div>
                </div>
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-slate-500">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span
                      data-testid="crop-origin"
                      data-crop-origin={cropOrigin}
                      className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[9px] font-bold uppercase tracking-wider ${
                        cropOrigin === 'server-auto'
                          ? 'text-cyan-300 border-cyan-500/40 bg-cyan-950/30'
                          : cropOrigin === 'client'
                            ? 'text-amber-300 border-amber-500/40 bg-amber-950/20'
                            : 'text-slate-400 border-slate-600/40 bg-black/40'
                      }`}
                      title={
                        cropOrigin === 'server-auto'
                          ? `Automatic bbox from ${defaultBboxSource || 'server'} (reloads as default; edits override locally)`
                          : cropOrigin === 'client'
                            ? 'Client crop override saved in this browser (Reset restores the automatic default)'
                            : 'Centred default region'
                      }
                    >
                      {cropOrigin === 'server-auto'
                        ? `auto bbox${defaultBboxSource ? ` · ${defaultBboxSource}` : ''}`
                        : cropOrigin === 'client'
                          ? 'client override'
                          : 'default centre'}
                    </span>
                    <span>
                      Crop {Math.round(bbox.x * 100)}%, {Math.round(bbox.y * 100)}% ·{' '}
                      {Math.round(bbox.w * 100)}% × {Math.round(bbox.h * 100)}%
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={resetCrop}
                    data-testid="crop-reset"
                    title={
                      serverBBox
                        ? 'Reset the crop to the automatic server bbox and clear the local override'
                        : 'Reset the crop to the default centred region and clear the saved position'
                    }
                    aria-label="Reset crop"
                    className="inline-flex items-center gap-1 px-2 py-1 text-[10px] font-mono font-bold uppercase tracking-wider text-amber-300 bg-black/50 hover:bg-amber-950/30 border border-amber-500/30 rounded transition-colors"
                  >
                    <RotateCcw className="w-3 h-3" />
                    Reset crop
                  </button>
                </div>
              </section>

              {/* Right pane: magnified crop of the selected region */}
              <section
                aria-label="Zoomed crop of the selected region"
                className="rounded-lg border border-white/10 bg-black/50 p-2.5 min-w-0"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                  <span className="text-[10px] font-mono font-bold uppercase tracking-widest text-slate-300 flex items-center gap-1.5">
                    <ZoomIn className="w-3 h-3 text-cyan-400" /> Zoomed crop
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => zoomStep(-1)}
                      title="Zoom out crop"
                      aria-label="Zoom out crop"
                      className="p-1 rounded bg-black/70 border border-white/15 text-slate-300 hover:text-white transition-colors"
                    >
                      <ZoomOut className="w-3 h-3" />
                    </button>
                    <input
                      type="range"
                      min={ZOOM_MIN}
                      max={ZOOM_MAX}
                      step={0.05}
                      value={Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom))}
                      onChange={(e) => {
                        const next = Number(e.target.value);
                        if (Number.isFinite(next)) setZoom(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next)));
                      }}
                      aria-label="Crop zoom"
                      title="Crop zoom (relative to fit)"
                      data-testid="crop-zoom-slider"
                      className="w-20 sm:w-24 accent-cyan-400 cursor-pointer"
                    />
                    <button
                      type="button"
                      onClick={() => zoomStep(1)}
                      title="Zoom in crop"
                      aria-label="Zoom in crop"
                      className="p-1 rounded bg-black/70 border border-white/15 text-slate-300 hover:text-white transition-colors"
                    >
                      <ZoomIn className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={zoomFit}
                      title="Fit the selected crop to the pane"
                      aria-label="Fit crop"
                      className={`px-2 py-1 rounded bg-black/70 border text-[10px] font-mono font-bold uppercase tracking-wider transition-colors ${
                        zoom === 1
                          ? 'border-cyan-500/60 text-cyan-300'
                          : 'border-white/15 text-slate-300 hover:text-white'
                      }`}
                    >
                      Fit
                    </button>
                    <button
                      type="button"
                      onClick={zoomOneToOne}
                      title="Zoom the crop to 1:1 source pixels"
                      aria-label="Zoom crop to 1:1"
                      data-testid="crop-one-to-one"
                      className={`px-2 py-1 rounded bg-black/70 border text-[10px] font-mono font-bold uppercase tracking-wider transition-colors ${
                        isOneToOne
                          ? 'border-cyan-500/60 text-cyan-300'
                          : 'border-white/15 text-slate-300 hover:text-white'
                      }`}
                    >
                      1:1
                    </button>
                  </div>
                </div>

                <div
                  ref={cropPaneRef}
                  data-testid="compare-crop-pane"
                  className="relative w-full h-[52vh] min-h-[220px] max-h-[560px] overflow-hidden rounded-lg border border-white/10 bg-black"
                >
                  {hasNatural && effectiveScale > 0 ? (
                    <img
                      src={currentSrc}
                      alt={`Zoomed crop of ${label} source document`}
                      draggable={false}
                      onLoad={handleImgLoad}
                      onError={handleImgError}
                      className="absolute max-w-none select-none pointer-events-none"
                      style={{
                        maxWidth: 'none',
                        width: natural.w * effectiveScale,
                        height: natural.h * effectiveScale,
                        left: paneSize.w / 2 - (bbox.x + bbox.w / 2) * natural.w * effectiveScale,
                        top: paneSize.h / 2 - (bbox.y + bbox.h / 2) * natural.h * effectiveScale,
                      }}
                    />
                  ) : !hasNatural ? (
                    <div className="absolute inset-0 flex items-center justify-center text-[10px] font-mono text-slate-500">
                      Loading preview…
                    </div>
                  ) : null}
                  <span
                    data-testid="crop-zoom-indicator"
                    title="Magnification relative to the source image's actual pixels — 1:1 is full resolution"
                    className="absolute top-1.5 right-1.5 px-1.5 py-0.5 rounded bg-black/80 border border-cyan-500/40 text-[10px] font-mono font-bold text-cyan-300 pointer-events-none"
                  >
                    {effectiveScale > 0 ? (isOneToOne ? '1:1' : `${Math.round(effectiveScale * 100)}%`) : '…'}
                  </span>
                </div>
                <div className="mt-2 flex items-center justify-between gap-2 text-[10px] font-mono text-slate-500">
                  <span className="truncate" title={filename}>
                    {hasNatural ? `${natural.w} × ${natural.h} px source` : 'Source preview'}
                  </span>
                  <span
                    data-testid="crop-zoom-readout"
                    className="shrink-0"
                    title="Effective magnification relative to source pixels (1:1 = full resolution)"
                  >
                    {effectiveScale > 0
                      ? isOneToOne
                        ? '1:1 · full resolution'
                        : `${Math.round(effectiveScale * 100)}% of 1:1 · ×${zoom.toFixed(2)} fit`
                      : 'Zoom —'}
                  </span>
                </div>
              </section>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
};
