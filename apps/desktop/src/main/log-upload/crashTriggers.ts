import type { PreviousRunReportKind } from '../startup-diagnostics';

export function isFatalCrashReason(reason: string): boolean {
  if (reason === 'uncaughtException') return true;
  if (reason.startsWith('render-process-gone:')) return true;
  return false;
}

export function shouldBackfillForReportKind(kind: PreviousRunReportKind): boolean {
  return kind === 'abnormal' || kind === 'corrupt';
}

export function crashAtFromMarker(marker?: {
  heartbeatAt?: string;
  startedAt?: string;
}): number | null {
  for (const candidate of [marker?.heartbeatAt, marker?.startedAt]) {
    if (!candidate) continue;
    const ms = Date.parse(candidate);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

export function selectBackfillGrouping(
  claimed: readonly { marker: { token: string; crashAtMs: number } }[],
): { crashToken: string | undefined; crashAtMs: number | undefined } {
  let earliest: { marker: { token: string; crashAtMs: number } } | undefined;
  for (const c of claimed) {
    if (!earliest || c.marker.crashAtMs < earliest.marker.crashAtMs) earliest = c;
  }
  return { crashToken: earliest?.marker.token, crashAtMs: earliest?.marker.crashAtMs };
}
