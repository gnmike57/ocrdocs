/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Small head-photo thumbnail used across the identities UI: shows the first
 * verified face crop when an identity has one, and a generic headshot icon
 * placeholder otherwise (they may not have an ID photo in the corpus yet), so
 * every profile still carries a clear headshot thumbnail icon.
 */

import React from 'react';
import { UserRound } from 'lucide-react';
import { ZoomableImage } from './Lightbox';

interface FaceThumbProps {
  url?: string | null;
  name: string;
  size?: number;
  className?: string;
  rounded?: boolean;
  /** Wrap the photo in the lightbox so clicking enlarges it. Off by default
   * because several callers already sit inside a <button> (nested interactive
   * elements are invalid HTML); opt in where the thumb is not clickable. */
  zoomable?: boolean;
}

export const FaceThumb: React.FC<FaceThumbProps> = ({
  url,
  name,
  size = 40,
  className = '',
  rounded = true,
  zoomable = false,
}) => {
  const style = { width: size, height: size };
  const shape = rounded ? 'rounded-full' : 'rounded-lg';
  if (url) {
    const imgClass = `${shape} object-cover shrink-0 bg-black/40 border border-matrix-500/25`;
    if (zoomable) {
      return (
        <ZoomableImage
          src={url}
          alt={`${name} head photo`}
          title={`${name} head photo`}
          caption={`${name} head photo`}
          style={style}
          className={className}
          imgClassName={imgClass}
        />
      );
    }
    return (
      <img
        src={url}
        alt={`${name} head photo`}
        title={`${name} head photo`}
        style={style}
        className={`${className} ${imgClass}`}
      />
    );
  }
  const iconSize = Math.max(12, Math.round(size * 0.52));
  return (
    <div
      style={style}
      title={`${name} (no head photo yet)`}
      role="img"
      aria-label={`${name} headshot placeholder`}
      data-testid="face-thumb-fallback"
      data-headshot-fallback="true"
      className={`${className} ${shape} shrink-0 flex items-center justify-center bg-matrix-950/60 border border-matrix-500/25 text-matrix-400/80 select-none`}
    >
      <UserRound
        style={{ width: iconSize, height: iconSize }}
        strokeWidth={1.75}
        className="text-matrix-400/80"
        aria-hidden="true"
      />
    </div>
  );
};
