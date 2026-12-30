import { and, eq, isNull, type SQL } from 'drizzle-orm';
import { isDeepStrictEqual } from 'node:util';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';

import * as schema from '../localDb/schema';
import { sessionGoals } from '../localDb/schema';
import type { GoalState, GoalStorageLike } from './types';

export type GoalDrizzleDb = BetterSQLite3Database<typeof schema>;

type GoalRow = typeof sessionGoals.$inferSelect;
type GoalInsert = typeof sessionGoals.$inferInsert;

function rowToState(row: GoalRow): GoalState {
  return {
    sessionId: row.sessionId,
    objective: row.objective,
    status: row.status,
    budgetTokens: row.budgetTokens,
    maxTurns: row.maxTurns,
    noProgressLimit: row.noProgressLimit,
    turnsUsed: row.turnsUsed,
    tokensUsed: row.tokensUsed,
    noProgressStreak: row.noProgressStreak,
    usageResetAt: row.usageResetAt,
    networkFirstFailedAt: row.networkFirstFailedAt,
    networkOnlineAttempts: row.networkOnlineAttempts,
    lastReason: row.lastReason,
    agentKind: row.agentKind,
    startedAt: row.startedAt,
    updatedAt: row.updatedAt,
  };
}

function stateToInsert(state: GoalState): GoalInsert {
  return {
    sessionId: state.sessionId,
    objective: state.objective,
    status: state.status,
    budgetTokens: state.budgetTokens,
    maxTurns: state.maxTurns,
    noProgressLimit: state.noProgressLimit,
    turnsUsed: state.turnsUsed,
    tokensUsed: state.tokensUsed,
    noProgressStreak: state.noProgressStreak,
    usageResetAt: state.usageResetAt,
    networkFirstFailedAt: state.networkFirstFailedAt,
    networkOnlineAttempts: state.networkOnlineAttempts,
    lastReason: state.lastReason,
    agentKind: state.agentKind,
    startedAt: state.startedAt,
    updatedAt: state.updatedAt,
  };
}

export class GoalStorage implements GoalStorageLike {
  constructor(
    private readonly getDb: () => GoalDrizzleDb,
    private readonly assertSynchronousWrite?: () => void,
  ) {}

  private async write(query: PromiseLike<unknown> & { run(): unknown }): Promise<void> {
    if (this.assertSynchronousWrite) {
      this.assertSynchronousWrite();
      query.run();
    } else {
      await query;
    }
  }

  async get(sessionId: string): Promise<GoalState | null> {
    const rows = await this.getDb()
      .select()
      .from(sessionGoals)
      .where(eq(sessionGoals.sessionId, sessionId))
      .limit(1);
    return rows.length > 0 ? rowToState(rows[0]) : null;
  }

  async upsert(state: GoalState): Promise<void> {
    const row = stateToInsert(state);
    await this.write(this.getDb()
      .insert(sessionGoals)
      .values(row)
      .onConflictDoUpdate({ target: sessionGoals.sessionId, set: row }));
  }

  async update(sessionId: string, patch: Partial<GoalState>): Promise<GoalState | null> {
    const set: Partial<GoalInsert> = {};
    if (patch.objective !== undefined) set.objective = patch.objective;
    if (patch.status !== undefined) set.status = patch.status;
    if (patch.budgetTokens !== undefined) set.budgetTokens = patch.budgetTokens;
    if (patch.maxTurns !== undefined) set.maxTurns = patch.maxTurns;
    if (patch.noProgressLimit !== undefined) set.noProgressLimit = patch.noProgressLimit;
    if (patch.turnsUsed !== undefined) set.turnsUsed = patch.turnsUsed;
    if (patch.tokensUsed !== undefined) set.tokensUsed = patch.tokensUsed;
    if (patch.noProgressStreak !== undefined) set.noProgressStreak = patch.noProgressStreak;
    if (patch.usageResetAt !== undefined) set.usageResetAt = patch.usageResetAt;
    if (patch.networkFirstFailedAt !== undefined) set.networkFirstFailedAt = patch.networkFirstFailedAt;
    if (patch.networkOnlineAttempts !== undefined) set.networkOnlineAttempts = patch.networkOnlineAttempts;
    if (patch.lastReason !== undefined) set.lastReason = patch.lastReason;
    if (patch.updatedAt !== undefined) set.updatedAt = patch.updatedAt;
    if (Object.keys(set).length === 0) return this.get(sessionId);
    await this.write(this.getDb().update(sessionGoals).set(set).where(eq(sessionGoals.sessionId, sessionId)));
    return this.get(sessionId);
  }

  async updateIf(expected: GoalState, patch: Partial<GoalState>): Promise<GoalState | null> {
    const row = stateToInsert(expected);
    const matches: SQL[] = [];
    for (const [key, value] of Object.entries(row) as [keyof GoalInsert, unknown][]) {
      const column = sessionGoals[key as keyof typeof sessionGoals.$inferSelect];
      matches.push(value === null || value === undefined ? isNull(column) : eq(column, value as never));
    }
    const next = { ...expected, ...patch };
    const set: Partial<GoalInsert> = stateToInsert(next);
    delete set.sessionId;
    await this.write(this.getDb().update(sessionGoals).set(set).where(and(...matches)));
    const saved = await this.get(expected.sessionId);
    return saved && isDeepStrictEqual(saved, next) ? saved : null;
  }

  async clear(sessionId: string): Promise<void> {
    await this.write(this.getDb().delete(sessionGoals).where(eq(sessionGoals.sessionId, sessionId)));
  }

  async listActive(): Promise<GoalState[]> {
    const rows = await this.getDb()
      .select()
      .from(sessionGoals)
      .where(eq(sessionGoals.status, 'active'));
    return rows.map(rowToState);
  }

  async listUsageLimited(): Promise<GoalState[]> {
    const rows = await this.getDb()
      .select()
      .from(sessionGoals)
      .where(eq(sessionGoals.status, 'usageLimited'));
    return rows.map(rowToState);
  }
}
