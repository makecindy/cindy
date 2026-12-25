import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { afterEach, expect, it } from 'vitest';
import * as schema from '../../localDb/schema';
import { GoalStorage } from '../storage';
import type { GoalState } from '../types';

const open: Database.Database[] = [];
afterEach(() => {
  for (const raw of open.splice(0)) raw.close();
});

function storage() {
  const raw = new Database(':memory:');
  open.push(raw);
  const { name, columns } = getTableConfig(schema.sessionGoals);
  raw.exec('CREATE TABLE "' + name + '" (' + columns.map((c) => '"' + c.name + '" ' + c.getSQLType() +
    (c.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  return new GoalStorage(() => drizzle(raw, { schema }));
}

const goal: GoalState = {
  sessionId: 's1', objective: 'Ship it', status: 'active', budgetTokens: null, maxTurns: 20, noProgressLimit: 3,
  turnsUsed: 4, tokensUsed: 1200, noProgressStreak: 0, usageResetAt: null, networkFirstFailedAt: null,
  networkOnlineAttempts: 0, lastReason: null, agentKind: 'codex', startedAt: 1000, updatedAt: 1000,
};

it('writes a goal change only over the exact row it was decided on', async () => {
  const goals = storage();
  await goals.upsert(goal);
  const paused = { status: 'paused' as const, lastReason: 'paused: task moved to another computer', updatedAt: 2000 };
  expect(await goals.updateIf({ ...goal, objective: 'Something else' }, paused)).toBeNull();
  expect(await goals.updateIf({ ...goal, lastReason: 'stale' }, paused)).toBeNull();
  expect(await goals.get('s1')).toEqual(goal);
  expect(await goals.updateIf(goal, paused)).toEqual({ ...goal, ...paused });
  expect(await goals.updateIf(goal, { status: 'active' })).toBeNull();
  expect(await goals.get('s1')).toEqual({ ...goal, ...paused });
});
