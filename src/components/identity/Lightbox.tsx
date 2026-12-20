/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * ZoomableImage: previews render as compact thumbnails; clicking one opens a
 * full-screen lightbox. The lightbox loads `fullSrc` when given (for example
 * the 1600px `/preview` render) instead of the tiny thumbnail, and offers
 * fit / 1:1 / zoom in / zoom out controls with native scroll panning. Esc, a
 * click on the backdrop (or the X) closes it.
 *
 * The lightbox is portalled to document.body so it can never be clipped by a
 * parent with overflow-hidden, and it stops the click from reaching whatever
 * interactive wrapper the thumbnail lives in.
 */

import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, ZoomIn, ZoomOut, Maximize2, RotateCw } from 'lucide-react';

interface ZoomableImageProps {
  src: string;
  /** Served automatically when `src` fails (e.g. a thumbnail that was never generated). */
  fallbackSrc?: string;
  /** Higher-resolution source for the lightbox; defaults to `src`. */
  fullSrc?: string;
  alt: string;
  title?: string;
  caption?: string;
  className?: string;
  imgClassName?: string;
  style?: React.CSSProperties;
  /** Called when both `src` and `fallbackSrc` fail to load. */
  onError?: () => void;
}

export const ZoomableImage: React.FC<ZoomableImageProps> = ({
  src,
  fallbackSrc,
  fullSrc,
  alt,
  title,
  caption,
  className = '',
  imgClassName = '',
  style,
  onError,
}) => {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState(src);
  const [full, setFull] = useState(fullSrc || src);
  // null = fit to the viewport; a number = zoom relative to the image's
  // natural pixel width (1 = 1:1).
  const [zoom, setZoom] = useState<number | null>(null);
  const [naturalW, setNaturalW] = useState(0);
  const [rotated, setRotated] = useState(false);

  useEffect(() => {
    setCurrent(src);
  }, [src]);

  const openLightbox = () => {
    setFull(fullSrc || current);
    setZoom(null);
    setRotated(false);
    setOpen(true);
  };

  // A thumbnail may not exist yet (or at all) for a document; fall back to the
  // original preview exactly once per failed load.
  const onThumbError = () => {
    if (fallbackSrc && current !== fallbackSrc) {
      setCurrent(fallbackSrc);
      return;
    }
    onError?.();
  };

  const onFullError = () => {
    if (full !== current) {
      setFull(current);
      return;
    }
    if (fallbackSrc && current !== fallbackSrc) {
      setCurrent(fallbackSrc);
      setFull(fallbackSrc);
      return;
    }
    onError?.();
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
      if (e.key === '+' || e.key === '=') setZoom((z) => Math.min(6, (z ?? 1) * 1.5));
      if (e.key === '-') setZoom((z) => (z === null ? z : Math.max(0.25, z / 1.5)));
      if (e.key === '0') setZoom(null);
      if (e.key === 'r' || e.key === 'R') setRotated((v) => !v);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  const zoomIn = () => setZoom((z) => Math.min(6, (z ?? 1) * 1.5));
  const zoomOut = () => setZoom((z) => (z === null ? z : Math.max(0.25, z / 1.5)));

  return (
    <>
      <button type="button" title={title || alt} onClick={(e) => { e.stopPropagation(); openLightbox(); }} className={`cursor-zoom-in ${className}`}>
        <img src={current} alt={alt} style={style} className={imgClassName} loading="lazy" onError={onThumbError} />
      </button>
      {open &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={alt}
            onClick={() => setOpen(false)}
            className="fixed inset-0 z-[100] bg-black/90 flex items-center justify-center p-4 sm:p-8"
          >
            <button
              type="button"
              onClick={() => setOpen(false)}
              title="Close"
              className="absolute top-3 right-3 sm:top-5 sm:right-5 p-2 rounded-lg bg-black/70 border border-white/15 text-slate-300 hover:text-white transition-colors z-10"
            >
              <X className="w-5 h-5" />
            </button>
            <figure className="flex flex-col items-center gap-2 max-w-[94vw]" onClick={(e) => e.stopPropagation()}>
              {zoom === null ? (
                <img
                  src={full}
                  alt={alt}
                  onLoad={(e) => setNaturalW(e.currentTarget.naturalWidth)}
                  onError={onFullError}
                  style={rotated ? { transform: 'rotate(90deg)' } : undefined}
                  className="max-w-[94vw] max-h-[86vh] w-auto h-auto object-contain rounded-lg border border-white/10 bg-black"
                />
              ) : (
                <div className="overflow-auto max-w-[94vw] max-h-[86vh] rounded-lg border border-white/10 bg-black">
                  <img
                    src={full}
                    alt={alt}
                    onLoad={(e) => setNaturalW(e.currentTarget.naturalWidth)}
                    onError={onFullError}
                    style={{
                      width: `${Math.round((naturalW || 1200) * zoom)}px`,
                      maxWidth: 'none',
                      maxHeight: 'none',
                      height: 'auto',
                      ...(rotated ? { transform: 'rotate(90deg)' } : {}),
                    }}
                    className="block"
                  />
                </div>
              )}
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={zoomOut}
                  disabled={zoom === null}
                  title="Zoom out (−)"
                  className="p-1.5 rounded bg-black/70 border border-white/15 text-slate-300 hover:text-white disabled:opacity-40 transition-colors"
                >
                  <ZoomOut className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setZoom(1)}
                  title="Actual size (1:1)"
                  className={`px-2 py-1.5 rounded bg-black/70 border text-[10px] font-mono font-bold uppercase tracking-wider transition-colors ${
                    zoom === 1 ? 'border-cyan-500/60 text-cyan-300' : 'border-white/15 text-slate-300 hover:text-white'
                  }`}
                >
                  1:1
                </button>
                <button
                  type="button"
                  onClick={zoomIn}
                  title="Zoom in (+)"
                  className="p-1.5 rounded bg-black/70 border border-white/15 text-slate-300 hover:text-white transition-colors"
                >
                  <ZoomIn className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setZoom(null)}
                  title="Fit to screen (0)"
                  className={`inline-flex items-center gap-1 px-2 py-1.5 rounded bg-black/70 border text-[10px] font-mono font-bold uppercase tracking-wider transition-colors ${
                    zoom === null ? 'border-cyan-500/60 text-cyan-300' : 'border-white/15 text-slate-300 hover:text-white'
                  }`}
                >
                  <Maximize2 className="w-3.5 h-3.5" />
                  Fit
                </button>
                <button
                  type="button"
                  onClick={() => setRotated((v) => !v)}
                  title="Rotate 90° (R)"
                  className={`inline-flex items-center gap-1 px-2 py-1.5 rounded bg-black/70 border text-[10px] font-mono font-bold uppercase tracking-wider transition-colors ${
                    rotated ? 'border-cyan-500/60 text-cyan-300' : 'border-white/15 text-slate-300 hover:text-white'
                  }`}
                >
                  <RotateCw className="w-3.5 h-3.5" />
                  90°
                </button>
                {zoom !== null && (
                  <span className="text-[10px] font-mono text-slate-400 px-1">{Math.round(zoom * 100)}%</span>
                )}
              </div>
              {caption && (
                <figcaption className="text-[10px] font-mono text-slate-400 text-center max-w-[90vw] truncate">
                  {caption}
                </figcaption>
              )}
            </figure>
          </div>,
          document.body,
        )}
    </>
  );
};
