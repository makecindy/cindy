import type { GhostTurnUsageSegment } from '../../shared/ghost.js';

const maxPending = 8192;
const keyOf = (sessionId: string, id: string, started: number) => JSON.stringify([sessionId, id, started]);
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const id = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512;

interface Participant {
  ghostId: string;
  pluginId: string;
  approval: string;
  owner: unknown;
  pause?: AbortSignal;
}

export class ModelRequestReceipts {
  private readonly pending = new Map<string, Map<string, Participant>>();

  observe(sessionId: string, requestId: unknown, started: unknown, participant: Participant) {
    if (!id(requestId) || !count(started)) return;
    const key = keyOf(sessionId, requestId, started);
    let recipients = this.pending.get(key);
    if (!recipients) {
      recipients = new Map();
      this.pending.set(key, recipients);
      if (this.pending.size > maxPending) this.pending.delete(this.pending.keys().next().value!);
    }
    recipients.set(participant.ghostId, participant);
  }

  drop(ghostId: string) {
    for (const [key, recipients] of this.pending) {
      recipients.delete(ghostId);
      if (!recipients.size) this.pending.delete(key);
    }
  }

  take(sessionId: string, rows: readonly GhostTurnUsageSegment[], current: (owner: unknown) => boolean) {
    const batches = new Map<string, { participant: Participant; requests: GhostTurnUsageSegment[] }>();
    if (!this.pending.size) return batches;
    const unique = new Map<string, GhostTurnUsageSegment | null>();
    for (const row of rows) {
      if (!id(row.requestId) || !count(row.requestStartedAt)) continue;
      const key = keyOf(sessionId, row.requestId, row.requestStartedAt);
      if (this.pending.has(key)) unique.set(key, unique.has(key) ? null : row);
    }
    for (const [key, row] of unique) {
      if (!row || row.complete === false || row.requestBoundaryUnknown || !count(row.inputTokens)
        || ![row.outputTokens, row.cacheReadTokens, row.cacheCreationTokens, row.cacheCreate1hTokens, row.reasoningTokens]
          .every(n => n === undefined || count(n))) continue;
      const recipients = this.pending.get(key)!;
      this.pending.delete(key);
      for (const participant of recipients.values()) {
        if (participant.pause?.aborted || !current(participant.owner)) continue;
        const { ghostId, approval } = participant;
        const bucket = JSON.stringify([ghostId, approval, participant.pluginId]);
        let batch = batches.get(bucket);
        if (!batch) {
          batch = { participant, requests: [] };
          batches.set(bucket, batch);
        }
        batch.requests.push(row);
      }
    }
    return batches;
  }
}
