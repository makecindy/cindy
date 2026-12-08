import { projectDiagnostic, type DiagnosticEvent } from "./diagnosticEvents";

const MAX_VOLATILE_DIAGNOSTIC_EVENTS = 64;
let volatileEvents: DiagnosticEvent[] = [];

export function recordVolatileDiagnostic(...args: unknown[]): void {
  const projected = projectDiagnostic(args);
  if (!projected) return;
  volatileEvents.push(projected);
  if (volatileEvents.length > MAX_VOLATILE_DIAGNOSTIC_EVENTS) {
    volatileEvents = volatileEvents.slice(-MAX_VOLATILE_DIAGNOSTIC_EVENTS);
  }
}

export function getVolatileDiagnostics(): readonly DiagnosticEvent[] {
  return volatileEvents;
}

export function clearVolatileDiagnostics(): void {
  volatileEvents = [];
}
