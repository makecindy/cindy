export function formatUsagePercent(value: number): string {
  const percent = Math.min(100, Math.max(0, value * 100));
  if (Math.abs(percent - Math.round(percent)) < 0.05) return `${Math.round(percent)}%`;
  return `${percent.toFixed(1).replace(/\.0$/, '')}%`;
}
