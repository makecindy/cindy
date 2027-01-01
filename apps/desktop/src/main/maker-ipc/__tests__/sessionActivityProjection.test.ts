import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import {
  projectSessionActivity,
  SESSION_ERROR_ATTENTION_TTL_MS,
  type SessionActivitySnapshot,
} from '@cindy/maker-shared/session-activity';
import { getIssueConfirmBridge, IssueConfirmBridge, setIssueConfirmBridge } from '../../github-issue/issueConfirmBridge.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import * as schema from '../../localDb/schema.js';
import { readPersistedSessionActivityFacts } from '../../localDb/sessionActivityFacts.js';
import { dismissObservedError, listErrorTailPendingRows, scanPendingErrors } from '../../localDb/sessionActiveTurn.js';
import { getSessionInterruptionBootAt, setHostAutoContinuePendingRegistry, setSessionInterruptionBootAtForTests } from '../../localDb/sessionInterruptionBoot.js';
import { readLatestSessionTerminal } from '../../localDb/sessionTerminal.js';
import {
  createCanonicalSessionRightStatusBatchReader,
  createSessionActivityReader,
  type PersistedSessionActivityFacts,
  type PersistedSidebarActivityFacts,
} from '../sessionActivityProjection.js';

const desktopFlags = vi.hoisted(() => new Map<string, Pick<SessionActivitySnapshot, 'phase' | 'attention'>>());
vi.mock('../../agent-island/current.js', () => ({
  getAgentIslandService: () => ({ getSessionActivityFlags: () => desktopFlags }),
}));

function facts(
  patch: Partial<PersistedSidebarActivityFacts> = {},
): PersistedSidebarActivityFacts {
  return {
    status: 'active',
    title: '任务',
    source: 'desktop',
    remoteHostId: null,
    startedAt: null,
    endedAt: null,
    clearedAt: null,
    hiddenAt: null,
    ...patch,
  };
}

function setup(opts?: {
  live?: ReturnType<typeof projectSessionActivity> | null;
  persisted?: PersistedSessionActivityFacts | null;
  terminal?: { status: 'error'; createdAt?: number };
  turnRunning?: boolean;
}) {
  const deps = {
    getLiveSnapshot: vi.fn(() => opts?.live ?? null),
    getPersistedFacts: vi.fn(async () =>
      opts && 'persisted' in opts ? (opts.persisted ?? null) : facts(),
    ),
    getLatestTerminal: vi.fn(async () => opts?.terminal),
    isTurnRunning: vi.fn(() => opts?.turnRunning === true),
  };
  return { deps, read: createSessionActivityReader(deps) };
}

describe('canonical session activity reader', () => {
  it('uses the live Agent Island snapshot without consulting cold storage', async () => {
    const live = projectSessionActivity({
      sessionId: 'live',
      recordStatus: 'active',
      source: 'live',
      livePhase: 'needs-interaction',
      startedAtMs: 10,
      lastActivityAtMs: 20,
      currentActionSummary: '等待用户确认',
      attention: true,
    });
    const { deps, read } = setup({ live });

    await expect(read('live')).resolves.toBe(live);
    expect(deps.getPersistedFacts).not.toHaveBeenCalled();
    expect(deps.getLatestTerminal).not.toHaveBeenCalled();
  });

  it('projects a durable normal completion, record lifecycle and title workflow', async () => {
    const { read } = setup({
      persisted: facts({
        status: 'archived',
        title: '🚧#2804 会话控制面 · 待bot',
        startedAt: 100,
        endedAt: 200,
      }),
    });

    await expect(read('completed')).resolves.toMatchObject({
      sessionId: 'completed',
      recordStatus: 'archived',
      phase: 'completed',
      source: 'persisted',
      startedAtMs: 100,
      lastActivityAtMs: 200,
      currentActionSummary: '上次运行已正常结束',
      attention: false,
      workflow: {
        key: 'awaiting-bot',
        label: '待bot',
        waitingOn: 'automation',
      },
    });
  });

  it('says how the last turn was stopped instead of calling it a normal completion', async () => {
    const { deps } = setup({ persisted: facts({ startedAt: 100, endedAt: 200 }) });
    const getLatestTurnEnd = vi.fn(async () => ({
      reason: 'stopped' as const, endedAt: 200, trigger: 'stop-button' as const,
    }));
    const read = createSessionActivityReader({ ...deps, getLatestTurnEnd });

    await expect(read('stopped')).resolves.toMatchObject({
      phase: 'completed', currentActionSummary: '上次运行被停止（点了停止按钮）', attention: false,
    });
    expect(getLatestTurnEnd).toHaveBeenCalledWith('stopped', 100);
  });

  it('names the real ending of a settled live snapshot without describing another turn', async () => {
    const snapshot = (livePhase: 'completed' | 'working', lastActivityAtMs = 200) => projectSessionActivity({
      sessionId: 'live', recordStatus: 'active', source: 'live', livePhase,
      startedAtMs: 100, lastActivityAtMs, currentActionSummary: '运行已正常结束',
    });
    const interrupted = { reason: 'interrupted' as const, endedAt: 200, errorCode: 'stream_end' };
    const read = (live: () => ReturnType<typeof snapshot>, turnEnd: () => Promise<unknown>) => createSessionActivityReader({
      ...setup().deps, getLiveSnapshot: vi.fn(live), getLatestTurnEnd: vi.fn(turnEnd) as never,
    })('live');

    await expect(read(() => snapshot('completed'), async () => interrupted)).resolves.toMatchObject({
      phase: 'completed', currentActionSummary: '上次运行被中断，模型连接提前断开',
    });
    await expect(read(() => snapshot('completed'), async () => ({ reason: 'completed', endedAt: 200 })))
      .resolves.toMatchObject({ currentActionSummary: '运行已正常结束' });
    await expect(read(() => snapshot('completed'), async () => { throw new Error('locked'); }))
      .resolves.toMatchObject({ currentActionSummary: '运行已正常结束' });

    const lookup = vi.fn(async () => null);
    await createSessionActivityReader({ ...setup().deps, getLiveSnapshot: () => snapshot('working'), getLatestTurnEnd: lookup })('live');
    expect(lookup).not.toHaveBeenCalled();

    const boundary = vi.fn(async () => null);
    await createSessionActivityReader({ ...setup().deps, getLiveSnapshot: () => snapshot('completed', 10_000), getLatestTurnEnd: boundary })('live');
    expect(boundary).toHaveBeenCalledWith('live', 5_000);

    let calls = 0;
    const nextTurnStarted = () => (calls++ === 0 ? snapshot('completed') : snapshot('working', 300));
    await expect(read(nextTurnStarted, async () => interrupted)).resolves.toMatchObject({ phase: 'working' });
  });

  it('projects an error terminal without exposing its persisted body', async () => {
    const { deps, read } = setup({
      persisted: facts({ startedAt: 100, endedAt: 150, clearedAt: 80 }),
      terminal: { status: 'error', createdAt: 175 },
    });

    await expect(read('failed')).resolves.toMatchObject({
      phase: 'error',
      lastActivityAtMs: 175,
      currentActionSummary: '上次运行出错',
      attention: true,
    });
    expect(deps.getLatestTerminal).toHaveBeenCalledWith('failed', 80);
  });

  it('marks a started turn beyond every durable close boundary as interrupted', async () => {
    const { read } = setup({
      persisted: facts({ startedAt: 300, endedAt: 200, clearedAt: 250 }),
    });

    await expect(read('interrupted')).resolves.toMatchObject({
      phase: 'error',
      startedAtMs: 300,
      lastActivityAtMs: 300,
      currentActionSummary: '上次运行未正常结束',
      attention: true,
    });
  });

  it('keeps a deleted task idle even with an unmatched persisted start', async () => {
    const { read } = setup({
      persisted: facts({ status: 'deleted', startedAt: 301, endedAt: 300 }),
    });

    await expect(read('deleted')).resolves.toMatchObject({
      recordStatus: 'deleted',
      phase: 'idle',
      currentTurnActive: false,
      attention: false,
      currentActionSummary: null,
    });
  });

  it('does not read a turn that is still running as an interrupted one', async () => {
    const { read } = setup({
      persisted: facts({ startedAt: 300, endedAt: 200, clearedAt: 250 }),
      turnRunning: true,
    });

    await expect(read('working')).resolves.toMatchObject({
      phase: 'running',
      currentTurnActive: true,
      currentActionSummary: null,
      attention: false,
    });
  });

  it('keeps the durable error in phase while the newer turn is active', async () => {
    const { read } = setup({
      persisted: facts({ startedAt: 300, endedAt: 200, clearedAt: 250 }),
      terminal: { status: 'error', createdAt: 260 },
      turnRunning: true,
    });

    await expect(read('working')).resolves.toMatchObject({
      phase: 'error',
      currentTurnActive: true,
      currentActionSummary: '上次运行出错',
    });
  });

  it('does not resurrect terminal state from before the clear boundary', async () => {
    const { deps, read } = setup({
      persisted: facts({
        status: 'deleted',
        title: '任务 · 等待外部系统',
        startedAt: 100,
        endedAt: 150,
        clearedAt: 200,
      }),
    });

    await expect(read('cleared')).resolves.toMatchObject({
      recordStatus: 'deleted',
      phase: 'idle',
      attention: false,
      currentActionSummary: null,
      workflow: { key: 'title:等待外部系统' },
    });
    expect(deps.getLatestTerminal).toHaveBeenCalledWith('cleared', 200);
  });

  it('fails closed to an idle fallback when the session row disappears', async () => {
    const { read } = setup({ persisted: null });
    await expect(read('missing')).resolves.toMatchObject({
      sessionId: 'missing',
      phase: 'idle',
      source: 'fallback',
    });
  });
});

it('restores pre-boot interruptions and visible error tails only while the native alert is pending', async () => {
  const sqlite = new Database(':memory:');
  const bootAt = getSessionInterruptionBootAt();
  onTestFinished(() => {
    setSessionInterruptionBootAtForTests(bootAt);
    sqlite.close();
  });
  setSessionInterruptionBootAtForTests(200);
  const now = Date.now();
  const expiredAt = now - SESSION_ERROR_ATTENTION_TTL_MS;
  sqlite.exec(`CREATE TABLE messages (session_id TEXT, role TEXT, content TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER);
    INSERT INTO messages VALUES ('archived-tail', 'error', '{}', NULL, ${now}, NULL), ('cleared-tail', 'error', '{}', NULL, ${now}, NULL),
      ('dismissed-tail', 'error', '{"dismissed":true}', NULL, ${now}, NULL), ('visible-tail', 'error', '{}', NULL, ${now}, NULL),
      ('expired-tail', 'error', '{}', NULL, ${expiredAt}, NULL),
      ('fresh-error-old-tail', 'error', '{"occurredAtMs":${now}}', NULL, ${expiredAt}, NULL),
      ('fresh-error-cleared-tail', 'error', '{"occurredAtMs":${now}}', NULL, ${expiredAt}, NULL);`);
  const cases = [
    ['pre-boot', { startedAt: 199 }, 'error'],
    ['at-boot', { startedAt: 200 }, 'time'],
    ['post-boot', { startedAt: 201 }, 'time'],
    ['archived', { startedAt: 100, status: 'archived' }, 'time'],
    ['archived-tail', { status: 'archived' }, 'time'],
    ['closed-turn', { startedAt: 100, endedAt: 100 }, 'time'],
    ['cleared-turn', { startedAt: 100, clearedAt: 100 }, 'time'],
    ['cleared-tail', { clearedAt: now }, 'time'],
    ['dismissed-tail', {}, 'time'],
    ['visible-tail', {}, 'error'],
    ['expired-tail', {}, 'time'],
    ['fresh-error-old-tail', {}, 'error'],
    ['fresh-error-cleared-tail', { clearedAt: expiredAt }, 'time'],
  ] as const;
  const persisted = new Map(cases.map(([id, patch]) => [id, facts(patch)]));
  const read = createCanonicalSessionRightStatusBatchReader(persisted, drizzle(sqlite, { schema }), () => undefined);
  expect(await Promise.all(cases.map(([id]) => read(id)))).toEqual(cases.map(([, , status]) => status));
});

it('only suppresses visible pre-boot errors and records the exact interruption in the batch read', async () => {
  const sqlite = new Database(':memory:');
  const bootAt = getSessionInterruptionBootAt();
  onTestFinished(() => {
    setSessionInterruptionBootAtForTests(bootAt);
    setHostAutoContinuePendingRegistry(null);
    sqlite.close();
  });
  setSessionInterruptionBootAtForTests(200);
  const isPending = vi.fn(() => true);
  setHostAutoContinuePendingRegistry({ isPending, noteTurnEnded: () => false, noteVisibilityLost: () => false });
  sqlite.exec('CREATE TABLE messages (session_id TEXT, role TEXT, content TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER)');
  const rows = new Map([
    ['visible', facts({ startedAt: 199 })],
    ['hidden', facts({ startedAt: 198, hiddenAt: 150 })],
  ]);
  const read = createCanonicalSessionRightStatusBatchReader(rows, drizzle(sqlite, { schema }), () => undefined);
  await expect(read('visible')).resolves.toBe('time');
  await expect(read('hidden')).resolves.toBe('error');
  expect(isPending.mock.calls).toEqual([['visible', 199]]);
});

it('shows an owner-local Issue confirmation above running and below error until dismissed', async () => {
  const sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE messages (session_id TEXT, role TEXT, content TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER)');
  const db = drizzle(sqlite, { schema });
  const bridge = new IssueConfirmBridge({ broadcast: () => {} });
  const previous = getIssueConfirmBridge();
  const ids = ['waiting', 'failed', 'ssh', 'switched'];
  const rows = new Map(ids.map(id => [id, facts({ remoteHostId: id === 'ssh' ? 'ssh-host' : null })]));
  onTestFinished(() => {
    for (const id of ids) bridge.cleanupForSession(id, 'session_closed');
    setIssueConfirmBridge(previous);
    desktopFlags.clear();
    sqlite.close();
  });
  setIssueConfirmBridge(bridge);
  let sameOwner = true;
  for (const id of ids) {
    desktopFlags.set(id, id === 'failed' ? { phase: 'error', attention: true } : { phase: 'running', attention: false });
    void bridge.request(id, { title: 'Issue', get body(): string { throw new Error('draft body read'); }, type: 'bug' },
      { appVersion: '1', platform: 'test', arch: 'test', osVersion: '1', harness: 'Codex', modelId: 'test', region: 'cn' },
      { platform: { kind: 'platform', login: 'test' } }, undefined, () => sameOwner);
  }
  const read = createCanonicalSessionRightStatusBatchReader(rows, db);
  expect(await Promise.all(ids.map(read))).toEqual(['awaiting', 'error', 'running', 'awaiting']);
  const readHost = createCanonicalSessionRightStatusBatchReader(rows, db, () => desktopFlags);
  await expect(readHost('waiting')).resolves.toBe('running');
  bridge.cleanupForSession('waiting', 'session_aborted');
  await expect(createCanonicalSessionRightStatusBatchReader(rows, db)('waiting')).resolves.toBe('running');
  sqlite.exec(`INSERT INTO messages VALUES ('switched', 'error', '{}', NULL, ${Date.now()}, NULL)`);
  await expect(createCanonicalSessionRightStatusBatchReader(rows, db)('switched')).resolves.toBe('error');
  sqlite.exec(`UPDATE messages SET content = '{"dismissed":true}' WHERE session_id = 'switched'`);
  await expect(createCanonicalSessionRightStatusBatchReader(rows, db)('switched')).resolves.toBe('awaiting');
  sameOwner = false;
  await expect(createCanonicalSessionRightStatusBatchReader(rows, db)('switched')).resolves.toBe('running');
});

describe('persisted error tail across non-interactive boundary cards', () => {
  function setupPersistedDb() {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        source TEXT NOT NULL DEFAULT 'desktop',
        hidden_at INTEGER,
        active_turn_started_at INTEGER,
        last_turn_ended_at INTEGER,
        cleared_at INTEGER
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_use_id TEXT,
        agent_meta TEXT,
        agent_kind TEXT,
        created_at INTEGER NOT NULL,
        rewind_at INTEGER
      );
      CREATE INDEX idx_messages_session_created ON messages (session_id, created_at);
    `);
    const db = drizzle(sqlite, { schema });
    const client = { drizzle: db } as unknown as DbClient;
    setCurrentDbClient(client, 'test-owner');
    onTestFinished(() => {
      clearCurrentDbClient(client);
      sqlite.close();
    });
    const insertSession = sqlite.prepare(
      'INSERT INTO sessions (id, title, status, active_turn_started_at, last_turn_ended_at, cleared_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insertMessage = sqlite.prepare(
      'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    return { sqlite, db, client, insertSession, insertMessage };
  }

  it.each([
    {
      label: 'agent_switch row',
      role: 'agent_switch',
      content: '{"fromAgentKind":"codex","toAgentKind":"codex","nativeHistory":"restored"}',
      agentMeta: null,
    },
    {
      label: 'unrewound context_rebuild row',
      role: 'context_rebuild',
      content: '{"reason":"native-session-recovery"}',
      agentMeta: null,
    },
    {
      label: 'empty assistant modelChange card',
      role: 'assistant',
      content: '""',
      agentMeta: '{"modelChange":{"fromModel":"gpt-6.3-astra","toModel":"gpt-6.3-astra","modelOnly":true}}',
    },
    {
      label: 'empty assistant contextRebuild card',
      role: 'assistant',
      content: '',
      agentMeta: '{"contextRebuild":{"reason":"native-session-recovery","handoff":"summary"}}',
    },
    {
      label: 'empty assistant taskMove card',
      role: 'assistant',
      content: '""',
      agentMeta: '{"taskMove":{"direction":"in","from":"a","to":"b"}}',
    },
    {
      label: 'empty assistant sessionImport card',
      role: 'assistant',
      content: '""',
      agentMeta: '{"sessionImport":{"source":"codex"}}',
    },
  ])('keeps persisted phase as error after live fallback when $label trails an undismissed failure and clears on next reply', async ({
    role,
    content,
    agentMeta,
  }) => {
    const { db, insertSession, insertMessage } = setupPersistedDb();
    const now = Date.now();
    const t0 = now - 120_000;
    const tFail = now - 56_000;
    insertSession.run('codex-rewind', 'Codex rewind task', 'active', t0, tFail, null);
    insertMessage.run('m1', 'c1', 'codex-rewind', 'user', '"prior"', null, t0 - 5000, t0 - 1000);
    insertMessage.run('m2', 'c2', 'codex-rewind', 'assistant', '"stopped"', null, t0 - 4000, t0 - 1000);
    insertMessage.run('m3', 'c3', 'codex-rewind', 'user', '"edited resend"', null, t0, null);
    insertMessage.run(
      'm4',
      'c4',
      'codex-rewind',
      'error',
      JSON.stringify({ message: 'codex_root_account_wait_timeout', occurredAtMs: tFail }),
      null,
      t0 + 1,
      null,
    );
    insertMessage.run('m5', 'c5', 'codex-rewind', role, content, agentMeta, tFail + 1, null);

    let live: SessionActivitySnapshot | null = projectSessionActivity({
      sessionId: 'codex-rewind',
      recordStatus: 'active',
      title: 'Codex rewind task',
      source: 'live',
      livePhase: 'error',
      terminal: 'error',
      startedAtMs: t0,
      lastActivityAtMs: tFail,
      currentActionSummary: 'codex_root_account_wait_timeout',
      attention: true,
    });
    const read = createSessionActivityReader({
      getLiveSnapshot: () => live,
      getPersistedFacts: readPersistedSessionActivityFacts,
      getLatestTerminal: readLatestSessionTerminal,
      isTurnRunning: () => false,
    });

    await expect(read('codex-rewind')).resolves.toMatchObject({
      source: 'live',
      phase: 'error',
      attention: true,
    });

    live = null;
    await expect(read('codex-rewind')).resolves.toMatchObject({
      source: 'persisted',
      phase: 'error',
      lastActivityAtMs: t0 + 1,
      currentActionSummary: '上次运行出错',
      attention: true,
    });

    const readRight = createCanonicalSessionRightStatusBatchReader(
      new Map([['codex-rewind', facts({ startedAt: t0, endedAt: tFail })]]),
      db,
      () => undefined,
    );
    await expect(readRight('codex-rewind')).resolves.toBe('error');

    insertMessage.run('m6', 'c6', 'codex-rewind', 'user', '"retry"', null, tFail + 100, null);
    insertMessage.run('m7', 'c7', 'codex-rewind', 'assistant', '"Recovered reply"', null, tFail + 200, null);
    insertMessage.run('m8', 'c8', 'codex-rewind', 'agent_switch', '{}', null, tFail + 250, null);

    await expect(read('codex-rewind')).resolves.toMatchObject({
      source: 'persisted',
      phase: 'completed',
      currentActionSummary: '上次运行已正常结束',
      attention: false,
    });
    const readRightAfterReply = createCanonicalSessionRightStatusBatchReader(
      new Map([['codex-rewind', facts({ startedAt: tFail + 100, endedAt: tFail + 200 })]]),
      db,
      () => undefined,
    );
    await expect(readRightAfterReply('codex-rewind')).resolves.toBe('time');
  });

  it('does not scan past a dismissed error, interactive assistant card, real reply, or malformed agent_meta', async () => {
    const { insertSession, insertMessage } = setupPersistedDb();
    insertSession.run('dismissed', 'Dismissed', 'active', 100, 200, null);
    insertMessage.run('d1', 'dc1', 'dismissed', 'error', '{"message":"first"}', null, 101, null);
    insertMessage.run('d2', 'dc2', 'dismissed', 'error', '{"message":"second","dismissed":true}', null, 102, null);
    insertMessage.run('d3', 'dc3', 'dismissed', 'agent_switch', '{}', null, 103, null);
    await expect(readLatestSessionTerminal('dismissed', null)).resolves.toBeUndefined();

    insertSession.run('interactive', 'Interactive', 'active', 100, 200, null);
    insertMessage.run('i1', 'ic1', 'interactive', 'error', '{"message":"boom"}', null, 101, null);
    insertMessage.run('i2', 'ic2', 'interactive', 'assistant', '""', '{"botAuthorization":{"id":"auth-1"}}', 102, null);
    insertMessage.run('i3', 'ic3', 'interactive', 'agent_switch', '{}', null, 103, null);
    await expect(readLatestSessionTerminal('interactive', null)).resolves.toBeUndefined();

    insertSession.run('text-with-meta', 'TextWithMeta', 'active', 100, 200, null);
    insertMessage.run('t1', 'tc1', 'text-with-meta', 'error', '{"message":"boom"}', null, 101, null);
    insertMessage.run('t2', 'tc2', 'text-with-meta', 'assistant', '"real answer"', '{"modelChange":{"fromModel":"a","toModel":"b"}}', 102, null);
    await expect(readLatestSessionTerminal('text-with-meta', null)).resolves.toBeUndefined();

    insertSession.run('bad-meta', 'BadMeta', 'active', 100, 200, null);
    insertMessage.run('b1', 'bc1', 'bad-meta', 'error', '{"message":"boom"}', null, 101, null);
    insertMessage.run('b2', 'bc2', 'bad-meta', 'assistant', '""', '{not-json', 102, null);
    await expect(readLatestSessionTerminal('bad-meta', null)).resolves.toBeUndefined();
  });

  it('scans and dismisses pending error alerts behind trailing boundary cards while honoring clear boundaries', async () => {
    const { client, insertSession, insertMessage } = setupPersistedDb();
    const now = Date.now();
    insertSession.run('pending', 'Pending', 'active', now - 20_000, now - 10_000, null);
    insertMessage.run('p1', 'pc1', 'pending', 'user', '"retry"', null, now - 20_000, null);
    insertMessage.run(
      'p2',
      'pc2',
      'pending',
      'error',
      JSON.stringify({ message: 'codex_root_account_wait_timeout', occurredAtMs: now - 10_000 }),
      null,
      now - 19_999,
      null,
    );
    insertMessage.run(
      'p3',
      'pc3',
      'pending',
      'assistant',
      '""',
      '{"modelChange":{"fromModel":"gpt-6.3-astra","toModel":"gpt-6.3-astra","modelOnly":true}}',
      now - 9_999,
      null,
    );

    await expect(listErrorTailPendingRows(now)).resolves.toEqual([{ sessionId: 'pending', clientId: 'pc2' }]);
    const observed = await scanPendingErrors(client, ['pending']);
    expect(observed).toHaveLength(1);
    expect(observed[0]?.clientId).toBe('pc2');

    await expect(dismissObservedError(client, observed[0]!, () => {})).resolves.toMatchObject({ clientId: 'pc2' });
    await expect(readLatestSessionTerminal('pending', null)).resolves.toBeUndefined();
    await expect(listErrorTailPendingRows(now)).resolves.toEqual([]);
    await expect(readLatestSessionTerminal('pending', now - 19_999)).resolves.toBeUndefined();
  });
});
