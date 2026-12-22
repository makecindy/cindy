import type { GhostRosterRank } from 'cindy-tools';

const WINDOW_MS = 30 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HALF_LIFE_MS = 14 * DAY_MS;
const HISTORY_MS = 90 * DAY_MS;

export const ROSTER_USAGE_SQL = `
  SELECT s.id AS subjectId, s.ghost_id AS ghostId, e.occurred_at AS occurredAt
  FROM plugin_usage_subjects s JOIN plugin_usage_events e
    ON e.subject_id=s.id AND e.history_generation=s.history_generation
  WHERE e.entry_kind='tool' AND e.occurred_at>=?
  UNION ALL
  SELECT s.id, s.ghost_id, (
    SELECT MAX(e.occurred_at) FROM plugin_usage_events e
    WHERE e.subject_id=s.id AND e.history_generation=s.history_generation
      AND e.entry_kind='tool' AND e.occurred_at<?
  ) FROM plugin_usage_subjects s
  ORDER BY occurredAt`;

export interface RosterUsageRow {
  ghostId: string;
  subjectId: string;
  occurredAt: number | null;
}

type UsageEvent = Omit<RosterUsageRow, 'ghostId' | 'occurredAt'> & { occurredAt: number };

const decay = (elapsed: number) => 2 ** (-elapsed / HALF_LIFE_MS);
export const rosterUsageCutoff = (now: number) => now - HISTORY_MS;

class PluginScore {
  readonly lastUsedBySubject = new Map<string, number>();
  private recent: UsageEvent[] = [];
  private windowStart = -Infinity;
  private nextWeight = 1;
  private score = 0;
  private scoreAt = 0;

  add(subjectId: string, occurredAt: number, cutoff: number): void {
    const lastUsed = this.lastUsedBySubject.get(subjectId) ?? -Infinity;
    this.lastUsedBySubject.set(subjectId, Math.max(lastUsed, occurredAt));
    if (occurredAt < cutoff) return;
    const inOrder = !this.recent.length || occurredAt >= this.recent[this.recent.length - 1].occurredAt;
    this.recent.push({ subjectId, occurredAt });
    if (inOrder) this.addWeight(occurredAt);
    else {
      this.recent.sort((a, b) => a.occurredAt - b.occurredAt);
      this.recalculate();
    }
  }

  clear(subjectId: string): void {
    if (!this.lastUsedBySubject.delete(subjectId)) return;
    const remaining = this.recent.filter(event => event.subjectId !== subjectId);
    if (remaining.length === this.recent.length) return;
    this.recent = remaining;
    this.recalculate();
  }

  read(now: number): GhostRosterRank {
    const cutoff = rosterUsageCutoff(now);
    if (this.recent.length && this.recent[0].occurredAt < cutoff) {
      this.recent = this.recent.filter(event => event.occurredAt >= cutoff);
      this.recalculate();
    }
    return {
      score: this.score * decay(now - this.scoreAt),
      lastUsedAt: Math.max(...this.lastUsedBySubject.values()),
    };
  }

  private addWeight(at: number): void {
    if (at - this.windowStart >= WINDOW_MS) {
      this.windowStart = at;
      this.nextWeight = 1;
    }
    this.score = this.score * decay(at - this.scoreAt) + this.nextWeight;
    this.scoreAt = at;
    this.nextWeight *= 0.5;
  }

  private recalculate(): void {
    this.windowStart = -Infinity;
    this.nextWeight = 1;
    this.score = 0;
    this.scoreAt = 0;
    for (const { occurredAt } of this.recent) this.addWeight(occurredAt);
  }
}

export class PluginRosterRanking {
  private readonly scores = new Map<string, PluginScore>();

  constructor(rows: readonly RosterUsageRow[], now: number) {
    for (const { ghostId, subjectId, occurredAt } of rows) {
      if (occurredAt !== null) this.accept(ghostId, subjectId, occurredAt, now);
    }
  }

  accept(ghostId: string, subjectId: string, occurredAt: number, now: number): void {
    let score = this.scores.get(ghostId);
    if (!score) {
      score = new PluginScore();
      this.scores.set(ghostId, score);
    }
    score.add(subjectId, occurredAt, rosterUsageCutoff(now));
  }

  clear(subjectId: string | null): void {
    if (subjectId === null) this.scores.clear();
    else for (const [ghostId, score] of this.scores) {
      score.clear(subjectId);
      if (!score.lastUsedBySubject.size) this.scores.delete(ghostId);
    }
  }

  read(now: number): Map<string, GhostRosterRank> {
    return new Map([...this.scores].map(([ghostId, score]) => [ghostId, score.read(now)]));
  }
}
