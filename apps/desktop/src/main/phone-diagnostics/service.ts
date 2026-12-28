import { randomUUID } from 'node:crypto';

import type { PhoneDiagnosticSnapshot } from '@cindy/device-link';
export type { PhoneDiagnosticSnapshot } from '@cindy/device-link';

export class PhoneDiagnosticRequests {
  private readonly pending = new Map<string, { deviceId: string; request: PhoneDiagnosticSnapshot }>();
  private readonly finished = new Map<string, string>();

  request(sessionId: string, deviceId: string, purpose: string, computerName: string,
    uploadReceived: (clientId: string) => boolean): PhoneDiagnosticSnapshot {
    const previous = this.pending.get(sessionId);
    const current = previous?.deviceId === deviceId && !uploadReceived(`phone-diagnostics:${previous.request.requestId}`)
      ? previous.request : undefined;
    const request: PhoneDiagnosticSnapshot = {
      kind: 'phone_diagnostics', requestId: current?.requestId ?? randomUUID(),
      revision: (current?.revision ?? 0) + 1, purpose, computerName,
    };
    this.pending.set(sessionId, { deviceId, request });
    return request;
  }

  target(sessionId: string): { deviceId: string; request: PhoneDiagnosticSnapshot } | undefined {
    return this.pending.get(sessionId);
  }

  snapshot(sessionId: string, deviceId: string): PhoneDiagnosticSnapshot | undefined {
    const entry = this.pending.get(sessionId);
    return entry?.deviceId === deviceId ? entry.request : undefined;
  }

  finish(requestId: string, deviceId: string): boolean {
    if (this.finished.get(requestId) === deviceId) return true;
    for (const [sessionId, entry] of this.pending) {
      if (entry.request.requestId === requestId && entry.deviceId === deviceId) {
        this.pending.delete(sessionId);
        this.finished.set(requestId, deviceId);
        if (this.finished.size > 256) this.finished.delete(this.finished.keys().next().value!);
        return true;
      }
    }
    return false;
  }

  clear() { this.pending.clear(); this.finished.clear(); }
}
export const phoneDiagnosticRequests = new PhoneDiagnosticRequests();
