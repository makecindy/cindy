const BYTE_UNITS = ['KB', 'MB', 'GB'] as const;

/**
 * Format a byte count for display in the toolbar (`3.4 MB`, `812 KB`, `73 B`).
 * Mirrors the spec wording — no thin-space, no parentheses, just "<n> <unit>".
 *
 * The unit is chosen from the rounded label, not the raw value: 1048575 B is
 * 1023.999 KB and must read "1.0 MB", never "1024 KB" (same rule as
 * maker-shared `formatByteSize`, fixed there in 874d9d7028f).
 *
 * Lives outside TextLightbox so composer attachments can show sizes without
 * pulling the on-demand lightbox (CodeMirror) into the first screen.
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  let value = bytes / 1024;
  for (let unit = 0; ; unit += 1) {
    const text = unit === 0 && value >= 10 ? `${Math.round(value)}` : value.toFixed(1);
    if (Number(text) < 1024 || unit === BYTE_UNITS.length - 1) return `${text} ${BYTE_UNITS[unit]}`;
    value /= 1024;
  }
}
