import type { CSSProperties, ReactNode } from 'react';

import { cn } from '@/lib/utils';

const BRAND_UNITS = 12.5;
const SIGNAL_BAND_UNITS = 16 - BRAND_UNITS;

function RemoteSignal({
  size,
  className,
  style,
}: {
  size: number;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={className}
      style={style}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      aria-hidden
    >
      <path d="M12 1.4A2.6 2.6 0 0 1 14.6 4" />
      <circle cx="12.6" cy="3.4" r="0.95" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function RemoteSignalOverlay({
  markSize,
  anchorX = 1,
  anchorY = 0,
}: {
  markSize: number;
  anchorX?: number;
  anchorY?: number;
}) {
  const unit = markSize / BRAND_UNITS;
  return (
    <RemoteSignal
      size={unit * 16}
      className="pointer-events-none absolute"
      style={{
        right: (1 - anchorX) * markSize - SIGNAL_BAND_UNITS * unit,
        top: anchorY * markSize - SIGNAL_BAND_UNITS * unit,
      }}
    />
  );
}

export function RemoteSourceMark({
  markSize = 13,
  className,
  children,
}: {
  markSize?: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      aria-hidden
      data-remote-source-mark
      className={cn('relative inline-flex shrink-0', className)}
    >
      {children}
      <RemoteSignalOverlay markSize={markSize} />
    </span>
  );
}
