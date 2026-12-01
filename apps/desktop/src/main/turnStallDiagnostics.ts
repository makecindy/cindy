import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';

export interface TurnStallDiagnostics {
  turnStallMs?: number;
  msSinceLastEvent?: number;
  activeToolCount?: number;
  lastEventType?: string;
  activeToolIds?: string[];
}

type DiagnosticInput = { reason?: unknown } & Partial<Record<keyof TurnStallDiagnostics, unknown>>;

/** Capture once per boundary, including when a previously captured recovery error is written. */
export function snapshotTurnStallDiagnostics(data: DiagnosticInput | null | undefined): TurnStallDiagnostics | undefined {
  if (data?.reason !== 'turn_no_event_timeout' && data?.reason !== 'bridge_turn_no_event_timeout') return;

  const snapshot: TurnStallDiagnostics = {};
  for (const key of ['turnStallMs', 'msSinceLastEvent', 'activeToolCount'] as const) {
    const value = data[key];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) snapshot[key] = value;
  }
  const eventType = data.lastEventType;
  if (typeof eventType === 'string' && eventType.length <= 64 && /^[a-z][a-z0-9_]*$/.test(eventType)) {
    snapshot.lastEventType = redactSensitiveText(eventType);
  }
  if (Array.isArray(data.activeToolIds)) {
    // Allow the redactor's own placeholders when revalidating a suppressed error on write.
    const ids = data.activeToolIds.slice(0, 5)
      .filter((id): id is string => typeof id === 'string' && id.length <= 256 &&
        /^(?:[A-Za-z0-9_:.|-]|\[REDACTED(?:_KEY)?\])+$/.test(id))
      .map(redactSensitiveText)
      .filter(id => id.length <= 256);
    if (ids.length) snapshot.activeToolIds = ids;
  }
  return snapshot;
}
