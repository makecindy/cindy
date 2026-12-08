import { formatDiagnosticErrorLine } from '@cindy/maker-shared/diagnostic-errors';

import { parseRendererErrorReport } from '../../shared/rendererErrorReport';

const WINDOW_MS = 60_000;
const MAX_REPORTS_PER_WINDOW = 60;
const DEDUPE_MS = 5_000;
const MAX_DEDUPE_KEYS = 128;

export interface RendererErrorReporterDeps {
  isTrustedEvent: (event: unknown) => boolean;
  now?: () => number;
  write: (severity: 'warn' | 'error' | 'fatal', message: string) => void;
}

export function createRendererErrorReporter(
  deps: RendererErrorReporterDeps,
): (event: unknown, payload: unknown) => void {
  const now = deps.now ?? (() => Date.now());
  const recentTimestamps: number[] = [];
  const lastSeenByKey = new Map<string, number>();

  return (event, payload) => {
    if (!deps.isTrustedEvent(event)) return;
    const sanitized = parseRendererErrorReport(payload);
    if (!sanitized) return;

    const currentMs = now();
    while (recentTimestamps.length > 0 && currentMs - recentTimestamps[0] >= WINDOW_MS) {
      recentTimestamps.shift();
    }
    if (recentTimestamps.length >= MAX_REPORTS_PER_WINDOW) return;

    const dedupeKey = `${sanitized.domain}|${sanitized.code}|${sanitized.component ?? ''}|${sanitized.errorName ?? ''}|${sanitized.stackFrames?.[0] ?? ''}`;
    const prevSeen = lastSeenByKey.get(dedupeKey);
    if (prevSeen !== undefined && currentMs - prevSeen < DEDUPE_MS) return;

    if (lastSeenByKey.size >= MAX_DEDUPE_KEYS) {
      const oldest = lastSeenByKey.keys().next().value;
      if (oldest !== undefined) lastSeenByKey.delete(oldest);
    }
    lastSeenByKey.set(dedupeKey, currentMs);
    recentTimestamps.push(currentMs);
    deps.write(sanitized.severity, formatDiagnosticErrorLine(sanitized));
  };
}
