/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * ZoomableImage: every attachment/photo in the identities UI renders as a tiny
 * thumbnail; clicking it opens a full-screen lightbox with the same URL at
 * full resolution. Esc or a click on the backdrop (or the X) closes it.
 *
 * The lightbox is portalled to document.body so it can never be clipped by a
 * parent with overflow-hidden, and it stops the click from reaching whatever
 * interactive wrapper the thumbnail lives in.
 */

import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

interface ZoomableImageProps {
  src: string;
  /** Served automatically when `src` fails (e.g. a thumbnail that was never generated). */
  fallbackSrc?: string;
  alt: string;
  title?: string;
  caption?: string;
  className?: string;
  imgClassName?: string;
  style?: React.CSSProperties;
}

export const ZoomableImage: React.FC<ZoomableImageProps> = ({
  src,
  fallbackSrc,
  alt,
  title,
  caption,
  className = '',
  imgClassName = '',
  style,
}) => {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState(src);

  // A thumbnail may not exist yet (or at all) for a document; fall back to the
  // original file exactly once per failed load.
  useEffect(() => {
    setCurrent(src);
  }, [src]);
  const onImageError = () => {
    if (fallbackSrc && current !== fallbackSrc) setCurrent(fallbackSrc);
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  return (
    <>
      <button
        type="button"
        title={title || alt}
        onClick={(e) => {
          e.stopPropagation();
          setOpen(true);
        }}
        className={`cursor-zoom-in ${className}`}
      >
        <img src={current} alt={alt} style={style} className={imgClassName} loading="lazy" onError={onImageError} />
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
              className="absolute top-3 right-3 sm:top-5 sm:right-5 p-2 rounded-lg bg-black/70 border border-white/15 text-slate-300 hover:text-white transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
            <figure
              className="flex flex-col items-center gap-2 max-w-[94vw]"
              onClick={(e) => e.stopPropagation()}
            >
              <img
                src={current}
                alt={alt}
                className="max-w-[94vw] max-h-[86vh] w-auto h-auto object-contain rounded-lg border border-white/10 bg-black"
                onError={onImageError}
              />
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