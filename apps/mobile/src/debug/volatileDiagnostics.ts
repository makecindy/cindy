import { projectDiagnostic, type DiagnosticEvent } from "./diagnosticEvents";

const MAX_VOLATILE_DIAGNOSTIC_EVENTS = 64;
let volatileEvents: DiagnosticEvent[] = [];
let persistedSink: ((event: DiagnosticEvent) => boolean) | null = null;
let suppressProjectionDepth = 0;

export function setVolatilePersistedSink(
  sink: ((event: DiagnosticEvent) => boolean) | null,
): void {
  persistedSink = sink;
}

export function isVolatileProjectionSuppressed(): boolean {
  return suppressProjectionDepth > 0;
}

export function runWithSuppressedDiagnosticProjection(fn: () => void): void {
  suppressProjectionDepth += 1;
  try {
    fn();
  } finally {
    suppressProjectionDepth -= 1;
  }
}

export function recordVolatileDiagnostic(...args: unknown[]): DiagnosticEvent | null {
  const projected = projectDiagnostic(args);
  if (!projected) return null;
  if (persistedSink?.(projected) === true) return projected;
  volatileEvents.push(projected);
  if (volatileEvents.length > MAX_VOLATILE_DIAGNOSTIC_EVENTS) {
    volatileEvents = volatileEvents.slice(-MAX_VOLATILE_DIAGNOSTIC_EVENTS);
  }
  return projected;
}

export function getVolatileDiagnostics(): readonly DiagnosticEvent[] {
  return volatileEvents;
}

export function clearVolatileDiagnostics(): void {
  volatileEvents = [];
}
