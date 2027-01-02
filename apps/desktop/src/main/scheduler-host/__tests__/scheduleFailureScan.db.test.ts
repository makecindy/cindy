import Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { ScheduleRun } from '@cindy/maker-scheduler';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as schema from '../../localDb/schema';
import { queryAutoRunTimings } from '../../localDb/autoRunTimings';
import { loadSqliteVec } from '../../localDb/__tests__/sqliteVecTestUtils';
import { createBetterSqliteDatabase } from '../../localDb/betterSqliteFactory';
import { runMigrationReplay } from '../../localDb/migrationRunner';
import {
  failureRecoveredSql,
  latestUnresolvedFailureId,
  quietPrecheckFailureSql,
  scheduleUnreadSessionStatus,
} from '../scheduleUnread.js';
import { DrizzleScheduleStorage } from '../storage.desktop';

const desktopRoot = join(__dirname, '../../../..');
const BLOCKED = '{"decision":"block","checkSource":"script"}';

interface RunSeed {
  id: string;
  schedule?: string;
  session?: string | null;
  at: number;
  status: string;
  hook?: string | null;
  error?: string | null;
  cost?: string;
  read?: number | null;
}

let sqlite: Database.Database;
let db: ReturnType<typeof drizzle<typeof schema>>;

const newStorage = () => new DrizzleScheduleStorage(() => db);
const timings = async () => [...(await queryAutoRunTimings(db as never)).keys()].sort();
const inbox = () => db.select({ id: schema.sessions.id, status: scheduleUnreadSessionStatus })
  .from(schema.sessions).orderBy(schema.sessions.id).all();
const latestFailure = (session: string, kind: 'failed' | 'failed-or-interrupted') =>
  db.get<{ id: string | null }>(sql`SELECT ${latestUnresolvedFailureId(sql`${session}`, kind)} AS id`).id;

function addSchedule(id: string, target: string | null, source = 'user') {
  sqlite.prepare(`INSERT INTO schedules
    (id, name, prompt, cron_expr, timezone, agent_kind, status, created_at, updated_at, target_session_id, source, next_fire_at, manual)
    VALUES (?, ?, 'p', '* * * * *', 'UTC', 'codex', 'active', 1, 1, ?, ?, 5, 0)`).run(id, id, target, source);
}

function seed(runs: readonly RunSeed[]) {
  const insert = sqlite.prepare(`INSERT INTO schedule_runs
    (id, schedule_id, session_id, fired_at, finished_at, status, pre_run_hook_result, error_msg, cost_attribution, read_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  sqlite.transaction(() => {
    sqlite.exec('DELETE FROM schedule_runs');
    for (const run of runs) {
      insert.run(run.id, run.schedule ?? 'a', run.session === undefined ? 's1' : run.session, run.at, run.at,
        run.status, run.hook ?? null, run.error ?? null, run.cost ?? 'legacy', run.read ?? null);
    }
  })();
}

beforeEach(() => {
  sqlite = createBetterSqliteDatabase(':memory:');
  loadSqliteVec(sqlite);
  runMigrationReplay(sqlite, { drizzleDir: join(desktopRoot, 'drizzle') });
  sqlite.pragma('foreign_keys = OFF');
  db = drizzle(sqlite, { schema });
  for (const id of ['s1', 's2']) {
    sqlite.prepare("INSERT INTO sessions (id, title, status, created_at, updated_at) VALUES (?, 't', 'active', 1, 1)").run(id);
  }
});
afterEach(() => { sqlite.close(); });

describe('a long failure streak that finally recovers', () => {
  const streak = (count: number, run: Partial<RunSeed>): RunSeed[] => [
    ...Array.from({ length: count }, (_, i) => ({
      id: `f${String(i).padStart(4, '0')}`, at: i + 1, status: 'failed', hook: BLOCKED, error: 'pre-run hook failed', ...run,
    })),
    { id: 'ok', at: count + 1, status: 'success', read: 5, session: run.session },
  ];
  const probe = (at: number): ScheduleRun => ({
    id: 'probe', scheduleId: 'a', firedAt: at, status: 'failed', errorMsg: 'pre-run hook failed',
  });

  it.each([
    { entry: 'full sidebar index', run: { read: 5 }, targets: { a: null },
      read: async () => (await newStorage().listSidebarIndexRuns()).map(run => run.runId), expected: ['ok'] },
    { entry: 'compact sidebar index', run: { read: 5 }, targets: { a: null },
      read: async () => (await newStorage().listSidebarIndexRuns({ compact: true })).map(run => run.runId), expected: ['ok'] },
    { entry: 'unread inbox status', run: { read: null }, targets: { a: null },
      read: async () => inbox(), expected: [{ id: 's1', status: null }, { id: 's2', status: null }] },
    { entry: 'next automatic run, failures in the target task', run: { read: 5 }, targets: { a: null, b: 's1' },
      read: timings, expected: ['s1'] },
    { entry: 'next automatic run, failures of the automation itself', run: { read: 5, session: null }, targets: { a: 's2' },
      read: timings, expected: ['s2'] },
    { entry: 'matching earlier failure', run: { read: 5 }, targets: { a: null },
      read: (count: number) => newStorage().hasUnrecoveredMatchingFailure(probe(count + 2)), expected: false },
  ])('keeps hook parsing proportional to the history: $entry', async ({ run, targets, read, expected }) => {
    const nativeJson = new Database(':memory:');
    try {
      for (const [id, target] of Object.entries(targets)) addSchedule(id, target);
      const jsonValid = nativeJson.prepare<[string | null], { valid: number }>('SELECT json_valid(?) AS valid');
      let parsed = 0;
      sqlite.function('json_valid', { deterministic: true }, (value: string | null) => {
        parsed++;
        return jsonValid.get(value)!.valid;
      });
      for (const count of [200, 400]) {
        seed(streak(count, run));
        for (const analyzed of [false, true]) {
          if (analyzed) sqlite.exec('ANALYZE');
          parsed = 0;
          expect(await read(count)).toEqual(expected);
          expect(parsed).toBeGreaterThan(0);
          expect(parsed, `${count} failures, analyzed=${analyzed}`).toBeLessThan(count * 40);
        }
      }
    } finally { nativeJson.close(); }
  });

  it('looks for a later run through the schedule index', () => {
    const query = db.select({ id: latestUnresolvedFailureId(sql`${'s1'}`) }).from(schema.sessions).toSQL();
    const plan = sqlite.prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params);
    expect(plan.map(row => row.detail).join('\n'))
      .toMatch(/SEARCH recovered USING INDEX idx_schedule_runs_schedule \(schedule_id=\? AND fired_at>\?\)/);
  });
});

describe('skipping superseded failures keeps every answer', () => {
  const matching = (id: string, at: number, stderr = ''): ScheduleRun => ({
    id, scheduleId: 'a', firedAt: at, status: 'failed', errorMsg: 'boom',
    ...(stderr ? { preRunHookResult: { stderr } as ScheduleRun['preRunHookResult'] } : {}),
  });

  it('keeps an unread failure visible when a newer one of the same kind was read', () => {
    addSchedule('a', null);
    const newer: RunSeed = { id: 'new', at: 2, status: 'failed', error: 'boom', read: 9 };
    seed([{ id: 'old', at: 1, status: 'failed', error: 'boom' }, newer]);
    expect(inbox()[0].status).toBe('error');
    seed([{ id: 'old', at: 1, status: 'failed', error: 'boom' }, { ...newer, read: 0, status: 'interrupted' }]);
    expect(inbox()[0].status).toBe('error');
    seed([{ id: 'old', at: 1, status: 'failed', error: 'boom' },
      { id: 'middle', at: 2, status: 'failed', error: 'boom', read: 0 }, { ...newer, at: 3 }]);
    expect(inbox()[0].status).toBe('error');
    seed([{ id: 'old', at: 1, status: 'failed', error: 'boom', read: 0 }, newer]);
    expect(inbox()[0].status).toBeNull();
  });

  it('only lets failures the query itself can return stand in for an older one', () => {
    addSchedule('a', null);
    seed([
      { id: 'failed', at: 1, status: 'failed', error: 'boom' },
      { id: 'interrupted', at: 2, status: 'interrupted', error: 'boom' },
      { id: 'other-task', at: 3, status: 'failed', error: 'boom', session: 's2' },
      { id: 'quiet', at: 4, status: 'failed', hook: '{"decision":"run","transientQuiet":true}' },
    ]);
    expect(latestFailure('s1', 'failed')).toBe('failed');
    expect(latestFailure('s1', 'failed-or-interrupted')).toBe('interrupted');
  });

  it('matches an earlier failure without counting the run itself or rows outside the match', async () => {
    addSchedule('a', null);
    const earlier: RunSeed = { id: 'earlier', at: 1, status: 'failed', error: 'boom' };
    seed([earlier, { id: 'self', at: 2, status: 'failed', error: 'boom' }]);
    expect(await newStorage().hasUnrecoveredMatchingFailure(matching('self', 2))).toBe(true);
    seed([earlier,
      { id: 'stderr', at: 2, status: 'failed', error: 'boom', hook: '{"stderr":"other"}' },
      { id: 'quiet', at: 3, status: 'failed', error: 'boom', hook: '{"transientQuiet":1}' },
      { id: 'later', at: 9, status: 'failed', error: 'boom' }]);
    expect(await newStorage().hasUnrecoveredMatchingFailure(matching('self', 5))).toBe(true);
    seed([earlier, { id: 'ok', at: 6, status: 'success' }]);
    expect(await newStorage().hasUnrecoveredMatchingFailure(matching('self', 5))).toBe(false);
  });

  it('agrees with checking every failure one by one on random histories', async () => {
    addSchedule('a', 's1');
    addSchedule('b', 's2');
    addSchedule('bot', 's1', 'bot');
    let state = 20_270_102;
    const pick = <T,>(values: readonly T[]): T => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return values[((t ^ (t >>> 14)) >>> 0) % values.length];
    };
    const range = (size: number) => pick(Array.from({ length: size }, (_, i) => i));
    const hooks = [null, null, '{bad', BLOCKED, '{"decision":"block","checkSource":"plugin"}', '{"decision":"block","checkSource":"other"}',
      '{"decision":"block","transientQuiet":true}', '{"decision":"block","checkSucceeded":true}', '{"checkSucceeded":true}',
      '{"checkSucceeded":true,"checkSource":"plugin"}', '{"checkSucceeded":true,"checkSource":"pr-status"}',
      '{"automationHost":{"hostOnly":true},"decision":"run"}', '{"stderr":"x"}'];
    const errors = [null, 'boom', 'boom', 'pre-run hook failed', 'Stopped by plugin "x"', 'PR_VERIFICATION_FAILED', 'app restarted'];
    const statuses = ['failed', 'failed', 'failed', 'interrupted', 'interrupted', 'skipped', 'skipped', 'success', 'running'];
    const seen = { error: 0, done: 0, failure: 0, timing: 0, matching: 0 };

    for (let round = 0; round < 150; round++) {
      const runs: RunSeed[] = Array.from({ length: 1 + range(16) }, (_, i) => ({
        id: `r${range(1000)}-${i}`, schedule: pick(['a', 'a', 'b', 'b', 'bot']), session: pick(['s1', 's1', 's2', null]),
        at: range(7), status: pick(statuses), hook: pick(hooks), error: pick(errors),
        cost: pick(['unavailable', 'legacy']), read: pick([null, null, 0, 9]),
      }));
      const unreadWindowFiller = round % 6 ? 0 : 195 + range(8);
      for (let i = 0; i < unreadWindowFiller; i++) runs.push({ id: `noise-${i}`, schedule: 'b', session: null, at: 20 + i, status: 'aborted' });
      seed(runs);

      const facts = new Map(db.select({
        id: schema.scheduleRuns.id,
        recovered: failureRecoveredSql('schedule_runs'), quiet: quietPrecheckFailureSql('schedule_runs'),
      }).from(schema.scheduleRuns).all().map(row => [row.id, row]));
      const newestFirst = [...runs].sort((x, y) => y.at - x.at || (x.id < y.id ? 1 : -1));
      const unresolved = newestFirst.filter(run => ['failed', 'interrupted'].includes(run.status)
        && !facts.get(run.id)!.quiet && !facts.get(run.id)!.recovered);
      const recent = new Set(newestFirst.filter(run => run.schedule !== 'bot' && run.read == null)
        .filter(run => ['success', 'failed', 'aborted', 'interrupted'].includes(run.status)).slice(0, 200).map(run => run.id));
      const label = `round ${round}`;

      for (const session of ['s1', 's2']) {
        const own = unresolved.filter(run => run.session === session);
        const any = own[0]?.id ?? null;
        const failed = own.find(run => run.status === 'failed')?.id ?? null;
        expect(latestFailure(session, 'failed-or-interrupted'), label).toBe(any);
        expect(latestFailure(session, 'failed'), label).toBe(failed);
        if (any) seen.failure++;
        const shows = (candidates: RunSeed[], always: string | null | undefined) => {
          const first = candidates.find(run => run.session === session && run.schedule !== 'bot'
            && (run.read === null || (run.read === 0 && run.id === always)));
          return first !== undefined && (first.id === always || recent.has(first.id));
        };
        const latest = newestFirst.find(run => run.session === session)?.id;
        const expected = !latest ? null
          : shows(unresolved.filter(run => run.status === 'failed'), failed)
            || shows(unresolved.filter(run => run.status === 'interrupted'), any) ? 'error'
            : shows(newestFirst.filter(run => run.status === 'success'), latest) ? 'done' : null;
        expect(inbox().find(row => row.id === session)!.status, label).toBe(expected);
        if (expected) seen[expected]++;
      }

      const ready = [['a', 's1'], ['b', 's2'], ['bot', 's1']]
        .filter(([schedule, target]) => !unresolved.some(run => run.session === target || run.schedule === schedule))
        .map(([, target]) => target);
      expect(await timings(), label).toEqual([...new Set(ready)].sort());
      seen.timing += ready.length;

      const at = range(8);
      const self = pick(runs).id;
      const stderr = pick(['', '', 'x']);
      const match = unresolved.some(run => run.schedule === 'a' && run.id !== self && run.error === 'boom' && run.at <= at
        && !run.hook?.includes('transientQuiet')
        && (run.hook === '{"stderr":"x"}' ? 'x' : '') === stderr);
      expect(await newStorage().hasUnrecoveredMatchingFailure(matching(self, at, stderr)), label).toBe(match);
      if (match) seen.matching++;
    }
    for (const [kind, count] of Object.entries(seen)) expect(count, kind).toBeGreaterThan(10);
  }, 30_000);
});
