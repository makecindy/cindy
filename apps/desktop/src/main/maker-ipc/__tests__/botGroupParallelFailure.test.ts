import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sqlite: null as import('better-sqlite3').Database | null }));

vi.mock('../../localDb/client/current.js', async () => {
  const { tx } = await import('../../localDb/worker/opHandlers/tx.js');
  const { drizzle: wrap } = await import('drizzle-orm/better-sqlite3');
  return {
    ...await vi.importActual<typeof import('../../localDb/client/current.js')>('../../localDb/client/current.js'),
    getDbClient: () => ({
      drizzle: wrap(h.sqlite!),
      tx: async (name: string, args: unknown) => tx(h.sqlite!, { name, args }),
    }),
  };
});

import { createBotGroupChatRuntime, type BotGroupChatServiceDeps } from '../botGroupChatService.js';
import { groupTaskName } from '../groupTaskNaming.desktop.js';

function createDatabase(): Database.Database {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL DEFAULT 'bot',
      status TEXT NOT NULL DEFAULT 'active',
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE bot_profiles (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      avatar TEXT NOT NULL DEFAULT '🤖',
      avatar_color TEXT NOT NULL DEFAULT 'violet',
      status TEXT NOT NULL DEFAULT 'active',
      hidden_at INTEGER
    );
    CREATE TABLE bot_session_links (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      route_key TEXT,
      archived_at INTEGER
    );
    CREATE TABLE bot_groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      reply_mode TEXT NOT NULL DEFAULT 'all',
      speaking_mode TEXT NOT NULL DEFAULT 'auto',
      organizer_bot_id TEXT,
      project_dir TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE bot_group_members (
      group_id TEXT NOT NULL REFERENCES bot_groups(id) ON DELETE CASCADE,
      bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      last_seen_sequence INTEGER NOT NULL DEFAULT 0,
      joined_at INTEGER NOT NULL,
      PRIMARY KEY (group_id, bot_id)
    );
    CREATE TABLE bot_group_messages (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL REFERENCES bot_groups(id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL,
      kind TEXT NOT NULL DEFAULT 'message',
      author_kind TEXT NOT NULL,
      author_bot_id TEXT,
      author_name TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      mentions_json TEXT NOT NULL DEFAULT '{"all":false,"botIds":[]}',
      notice_code TEXT,
      client_id TEXT,
      plan_id TEXT,
      files_json TEXT NOT NULL DEFAULT '[]',
      attachments_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      UNIQUE (group_id, sequence)
    );
    CREATE TABLE bot_group_plans (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL REFERENCES bot_groups(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      request_text TEXT NOT NULL,
      organizer_bot_id TEXT NOT NULL,
      organizer_name TEXT NOT NULL,
      current_step INTEGER,
      work_dir TEXT,
      branch TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      attachments_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE bot_group_plan_steps (
      plan_id TEXT NOT NULL REFERENCES bot_group_plans(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      bot_id TEXT NOT NULL,
      bot_name TEXT NOT NULL,
      task TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      result_message_id TEXT,
      started_at INTEGER,
      finished_at INTEGER,
      PRIMARY KEY (plan_id, position)
    );
    INSERT INTO bot_profiles (id, display_name, description) VALUES
      ('mimi', '咪咪', '擅长策划与写文案'), ('xiaoman', '小满', '擅长视觉设计'), ('abu', '阿布', '写代码'), ('cindy', 'Cindy', '');
    INSERT INTO bot_profiles (id, display_name, status) VALUES ('kapi', '卡皮', 'paused'), ('gone', '旧伙伴', 'archived');
  `);
  return sqlite;
}

const MEMBERS = ['mimi', 'xiaoman', 'abu'];

async function until(condition: () => boolean): Promise<void> {
  for (let turn = 0; turn < 1_000; turn += 1) {
    if (condition()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('condition never became true');
}

async function start(overrides: Partial<BotGroupChatServiceDeps> = {}, parallelFirstCircle = true) {
  const dispatches: Array<{ sessionId: string; clientId: string }> = [];
  const abortLane = vi.fn(async () => undefined);
  const warn = vi.fn();
  let ids = 0;
  const { service, localRooms } = createBotGroupChatRuntime({
    ensureLane: async (input) => ({ ok: true, sessionId: `lane-${input.botId}` }),
    dispatch: async (params) => {
      dispatches.push({ sessionId: params.targetSessionId, clientId: params.clientId });
      await params.onAccepted();
      return { ok: true, targetSessionId: params.targetSessionId, wakeKind: 'queued' };
    },
    abortLane,
    onChanged: () => undefined,
    createId: () => `id-${++ids}`,
    now: () => 1_000 + ids,
    log: { warn } as unknown as BotGroupChatServiceDeps['log'],
    taskName: groupTaskName,
    ...overrides,
  });
  const created = await service.createGroup({ name: '周末出游', botIds: MEMBERS });
  if (!created.ok) throw new Error(created.message);
  const groupId = created.groupId;
  localRooms.startRound({ groupId, responders: MEMBERS, mentions: { all: false, botIds: [] }, parallelFirstCircle, scope: undefined });
  const round = () => localRooms.runtime(groupId)?.round ?? null;
  const reply = (botId: string, text: string) => {
    const dispatch = dispatches.find((entry) => entry.sessionId === `lane-${botId}`)!;
    return service.settleLaneTurn({
      sessionId: dispatch.sessionId, activeInputClientId: dispatch.clientId, outcome: 'done', resultText: text,
    });
  };
  const rows = () => h.sqlite!.prepare('SELECT kind, author_bot_id AS botId, content FROM bot_group_messages ORDER BY sequence')
    .all() as Array<{ kind: string; botId: string | null; content: string }>;
  const roundFailures = () => warn.mock.calls.filter(([message]) => message === 'Bot group round failed');
  return { service, localRooms, groupId, dispatches, abortLane, round, reply, rows, roundFailures };
}

const failingLane = (...failing: string[]): BotGroupChatServiceDeps['ensureLane'] => async (input) => {
  if (failing.includes(input.botId)) throw new Error(`${input.botId} lane failed`);
  return { ok: true, sessionId: `lane-${input.botId}` };
};

describe('parallel first circle when one member throws', () => {
  beforeEach(() => { h.sqlite = createDatabase(); });
  afterEach(() => { vi.useRealTimers(); h.sqlite?.close(); });

  it('keeps the other members stoppable', async () => {
    const run = await start({ ensureLane: failingLane('mimi') });
    await until(() => run.dispatches.length === 2);

    expect([...run.round()!.speakers.keys()].sort()).toEqual(['abu', 'xiaoman']);
    expect(await run.localRooms.cancelRound(run.groupId)).toBe(true);
    expect(run.abortLane.mock.calls.map((call) => (call as unknown[])[0]).sort()).toEqual(['lane-abu', 'lane-xiaoman']);
    await until(() => run.roundFailures().length === 1);
    expect(run.round()).toBeNull();
    expect(run.dispatches).toHaveLength(2);
  });

  it('removes a member that throws after joining the active list', async () => {
    const run = await start({
      hasPendingInteraction: (sessionId) => {
        if (sessionId === 'lane-mimi') throw new Error('mimi state failed');
        return false;
      },
    });
    await until(() => run.dispatches.length === 3 && run.round()?.speakers.has('mimi') === false);

    expect([...run.round()!.speakers.keys()].sort()).toEqual(['abu', 'xiaoman']);
    await run.localRooms.cancelRound(run.groupId);
    await until(() => run.roundFailures().length === 1);
  });

  it('waits for every member, keeps the earliest error and starts no extra circle', async () => {
    const mimi = Promise.withResolvers<never>();
    const abu = Promise.withResolvers<never>();
    const run = await start({
      ensureLane: async (input) => input.botId === 'mimi' ? mimi.promise
        : input.botId === 'abu' ? abu.promise : { ok: true, sessionId: `lane-${input.botId}` },
    });
    await until(() => run.dispatches.length === 1);
    abu.reject(new Error('abu failed first'));
    await abu.promise.catch(() => undefined);
    mimi.reject(new Error('mimi failed second'));
    await mimi.promise.catch(() => undefined);
    await new Promise((resolve) => setImmediate(resolve));

    expect(run.round()).not.toBeNull();
    expect(run.roundFailures()).toHaveLength(0);

    await run.reply('xiaoman', '周六去海边');
    await until(() => run.round() === null);
    expect(run.roundFailures()).toHaveLength(1);
    expect(run.roundFailures()[0]![1]).toMatchObject({ error: 'Error: abu failed first' });
    expect(run.rows().filter((row) => row.kind === 'message')).toEqual([
      { kind: 'message', botId: 'xiaoman', content: '周六去海边' },
    ]);
    expect(run.rows().some((row) => row.kind === 'round-end')).toBe(false);
    expect(run.dispatches).toHaveLength(1);
  });

  it('still times out the other members', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const run = await start({ ensureLane: failingLane('mimi', 'abu'), memberTurnTimeoutMs: 1_000 });
    await until(() => run.dispatches.length === 1 && vi.getTimerCount() > 0);
    expect(run.round()).not.toBeNull();

    await vi.advanceTimersByTimeAsync(1_000);
    await until(() => run.round() === null);
    expect(run.abortLane.mock.calls.map((call) => (call as unknown[])[0])).toEqual(['lane-xiaoman']);
    expect(run.rows().filter((row) => row.kind === 'notice').map((row) => row.botId)).toEqual(['xiaoman']);
    expect(run.roundFailures()).toHaveLength(1);
    expect(run.dispatches).toHaveLength(1);
  });

  it('leaves the serial circle unchanged: a throw ends the round before the next member', async () => {
    const run = await start({ ensureLane: failingLane('mimi') }, false);
    await until(() => run.roundFailures().length === 1);

    expect(run.round()).toBeNull();
    expect(run.dispatches).toHaveLength(0);
  });
});
