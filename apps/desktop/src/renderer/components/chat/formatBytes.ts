const BYTE_UNITS = ['KB', 'MB', 'GB'] as const;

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
