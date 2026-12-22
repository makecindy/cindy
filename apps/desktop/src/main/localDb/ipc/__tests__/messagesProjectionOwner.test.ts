import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

import { messages, sessions } from '../../schema';
import type { DataOwnerBroadcastScope } from '../../../device-link/broadcast-tap';
import { markAppContentWindow } from '../../../windowFocusClassifier';

const h = vi.hoisted(() => ({
  sqlite: null as Database.Database | null,
  client: null as {
    drizzle: ReturnType<typeof drizzle>;
    tx: (name: string, args: unknown) => Promise<unknown>;
    query: (sql: string, params?: unknown[]) => Promise<unknown[]>;
  } | null,
  broadcast: vi.fn(),
  windowSend: vi.fn(),
  ownerScope: undefined as DataOwnerBroadcastScope | undefined,
  duringInsert: undefined as (() => void) | undefined,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => {
    const window = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: h.windowSend } } as unknown as BrowserWindow;
    markAppContentWindow(window);
    return [window];
  } },
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../../session-import/legacy', () => ({
  adoptLegacySessionBeforeOpen: vi.fn(async () => undefined),
}));
vi.mock('../../../embedders/chat-history-embedder', () => ({
  onMessageCreated: vi.fn(async () => undefined),
}));
vi.mock('../../../git-context/prRefsStore', () => ({
  recomputePrRefsForSession: vi.fn(async () => undefined),
  recordPrRefsForMessage: vi.fn(async () => undefined),
}));
vi.mock('../../../cindy-media/chatAttachments', () => ({
  commitMessageMediaRefs: vi.fn(async () => null),
  collectCindyMediaHashes: vi.fn(() => []),
}));
vi.mock('../../../cindy-media/ledger', () => ({
  removeRefs: vi.fn(async () => undefined),
  removeSessionAttachmentRefIfUnreferencedByLiveMessage: vi.fn(async () => undefined),
}));
vi.mock('../../../device-link/invoke-context', () => ({
  isDeviceLinkInvoke: vi.fn(() => false),
}));
vi.mock('../../../device-link/broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: vi.fn(() => h.ownerScope ?? null),
  isDataOwnerBroadcastScopeCurrent: vi.fn((scope: DataOwnerBroadcastScope) => scope === h.ownerScope),
  getSafeDataOwnerPushStamp: vi.fn(() => h.ownerScope?.ownerStamp),
  tapWindowBroadcast: h.broadcast,
}));
vi.mock('../../client/current', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../client/current')>()),
  getDbClient: () => h.client,
}));

import { broadcastMessageRow, commitContextRebuild, createMessage, patchMessageAgentMetaWithResult } from '../messages';
import { clearCurrentDbClient, setCurrentDbClient } from '../../client/current';
import { createDbClientForHandle } from '../../client/createDbClientForHandle';
import * as schema from '../../schema';
import { desktopContextRecoveryAbortSignal } from '../../../maker-ipc/contextRecoveryAssembly.desktop';
import { setTaskChangeListener } from '../../taskEvents';
import { tx } from '../../worker/opHandlers/tx';
import { persistRemoteReadMessages, readRecoveredAssistantReply, readRemoteWorkerInputBoundary, readWorkerReplyBeforeInterruption } from '../../../maker-ipc/remoteReadMessageRecovery';
import { createOrcaTeamService, type OrcaTeamServiceDeps } from '../../../maker-ipc/orcaTeamService';
import { createRemoteRunReader, type RemoteRunReadCheckpoint } from '../../../remote-agent/controller/readRecovery';
import { parseRemoteAgentRequest } from '@cindy/device-link';
import type { AgentEvent } from '@cindy/maker-core';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ExecutorWorkspace } from '../../../remote-agent/executor/workspace';
import { RemoteEventProjection } from '../../../remote-agent/controller/eventProjection';

function setupDb(): void {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      cleared_at INTEGER,
      status TEXT NOT NULL DEFAULT 'active',
      list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER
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
    CREATE UNIQUE INDEX uniq_messages_session_client ON messages(session_id, client_id);
  `);
  sqlite.prepare("INSERT INTO sessions (id, cleared_at, status) VALUES ('s1', NULL, 'active')").run();
  const db = drizzle(sqlite, { schema: { messages, sessions } });
  h.sqlite = sqlite;
  h.client = {
    drizzle: db,
    tx: async (name: string, args: unknown) => {
      const result = tx(sqlite, { name, args });
      h.duringInsert?.();
      return result;
    },
    query: vi.fn(async (sql: string, params: unknown[] = []) => h.sqlite!.prepare(sql).all(...params)),
  };
}

describe('teammate projection owner broadcasts', () => {
  afterEach(() => { setTaskChangeListener(undefined); h.sqlite?.close(); });
  beforeEach(() => {
    h.broadcast.mockClear();
    h.windowSend.mockClear();
    h.ownerScope = undefined;
    h.duringInsert = undefined;
    setupDb();
  });

  it('keeps a sampling metadata retry on its original database across an account switch', async () => {
    h.sqlite!.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
      VALUES ('reply', 'reply', 's1', 'assistant', 'accepted', '{"samplingAttemptPending":true}', 1)`).run();
    const pending = patchMessageAgentMetaWithResult('s1', 'reply', { samplingAttemptPending: false });
    const nextOwnerUpdate = vi.fn(() => { throw new Error('must not write to the next owner'); });
    h.client = { ...h.client!, drizzle: { update: nextOwnerUpdate } as unknown as ReturnType<typeof drizzle> };
    await expect(pending).resolves.toMatchObject({ next: { samplingAttemptPending: false } });
    expect(nextOwnerUpdate).not.toHaveBeenCalled();
    expect(h.sqlite!.prepare('SELECT agent_meta FROM messages WHERE id = ?').get('reply')).toEqual({
      agent_meta: '{"samplingAttemptPending":false}',
    });
  });

  it('publishes a context recovery notice only to the original owner’s local windows', async () => {
    const owner = { ownerScopeKey: 'original', ownerStamp: { dataOwnerId: 'original', ownerGeneration: 1 } };
    h.ownerScope = owner;
    const onTaskMessage = vi.fn();
    setTaskChangeListener(onTaskMessage);
    const original = await createMessage('s1', { clientId: 'original', role: 'user', content: '继续' },
      { broadcastOwnerScope: owner });
    expect(h.broadcast).toHaveBeenCalledWith('local-db:messages:created', { sessionId: 's1', message: original }, owner.ownerStamp);
    expect(onTaskMessage).toHaveBeenCalledOnce();
    h.broadcast.mockClear();
    h.windowSend.mockClear();
    onTaskMessage.mockClear();

    const db = createDbClientForHandle({ db: h.sqlite!, drizzle: drizzle(h.sqlite!, { schema }) });
    setCurrentDbClient(db, 'original');
    const writes: Promise<unknown>[] = [];
    try {
      const signal = desktopContextRecoveryAbortSignal({
        getCoordinator: () => ({
          hasPendingQueuedWork: () => true,
          skippedOversizedInputClientId: (_id, claim) => claim.inputClientId,
          clearError: vi.fn(), getInputAbortSignal: () => new AbortController().signal,
        }),
        resetWireNotes: vi.fn(), isCurrentTurn: () => true, log: { warn: vi.fn() },
        enqueueDurableWrite: (_label, write) => {
          const pending = Promise.resolve().then(() => write(owner));
          writes.push(pending);
          return pending;
        },
        broadcastMessageRow,
      }, 's1', { inputClientId: 'original', instanceId: 'fixture', generation: 1 });
      expect(signal.aborted).toBe(true);
      await Promise.all(writes);
      expect(h.windowSend).toHaveBeenCalledExactlyOnceWith('local-db:messages:created', {
        sessionId: 's1',
        message: { ...original, agentMeta: { ...original.agentMeta, inputNotice: 'oversized-input-skipped' } },
      }, owner.ownerStamp);
      expect(h.broadcast).not.toHaveBeenCalled();
      expect(onTaskMessage).not.toHaveBeenCalled();
      expect(h.sqlite!.prepare("SELECT id, json_extract(agent_meta, '$.inputNotice') AS notice FROM messages").all())
        .toEqual([{ id: original.id, notice: 'oversized-input-skipped' }]);
    } finally {
      clearCurrentDbClient(db);
    }
  });

  it.each([false, true])('keeps a projected reply on its original owner across message persistence (switch=%s)', async (switchOwner) => {
    const owner = { ownerScopeKey: 'original', ownerStamp: { dataOwnerId: 'original', ownerGeneration: 1 } };
    h.ownerScope = owner;
    const events: unknown[] = [];
    setTaskChangeListener((event, stamp) => events.push({ event, stamp }));
    h.duringInsert = () => {
      if (switchOwner) h.ownerScope = { ownerScopeKey: 'next', ownerStamp: { dataOwnerId: 'next', ownerGeneration: 2 } };
    };
    const message = await createMessage('s1', {
      clientId: 'reply-anchor', role: 'assistant', content: '',
      agentMeta: { botDirectMessage: { v: 1, threadId: 'thread', viewerBotId: 'local',
        peerBotId: 'old::mimi', peerBotName: 'Mimi', direction: 'received', sequence: 2, preview: 'private old reply' } },
    }, { broadcastOwnerScope: owner });
    expect(h.sqlite!.prepare('SELECT client_id FROM messages').get()).toEqual({ client_id: 'reply-anchor' });
    if (switchOwner) {
      expect(events).toEqual([]);
      expect(h.windowSend).not.toHaveBeenCalled();
      expect(h.broadcast).not.toHaveBeenCalled();
    } else {
      expect(events).toEqual([{ event: { kind: 'message', sessionId: 's1', message }, stamp: owner.ownerStamp }]);
      expect(h.broadcast).toHaveBeenCalledWith('local-db:messages:created', { sessionId: 's1', message }, owner.ownerStamp);
      expect(h.windowSend).toHaveBeenCalledWith('local-db:messages:created', expect.objectContaining({ message }), owner.ownerStamp);
    }
  });

});


describe('context rebuild marker assembly', () => {
  it('uses one timestamp and preserves the rejected SDK and explicit null route fields', async () => {
    const transaction = vi.fn(async () => undefined);
    h.client = { tx: transaction } as unknown as NonNullable<typeof h.client>;
    const result = await commitContextRebuild('s', 'handoff', {
      reason: 'native-session-recovery', sourceUserClientId: 'u', sourceAgentKind: 'codex',
      sourceModel: null, sourceProviderId: null, expectedSdkSessionId: 'rejected',
      replacementRoute: { model: 'new', providerId: 'p',
        effort: 'high', fastMode: false, expectedSdkSessionId: 'route-original' },
    });
    expect(transaction).toHaveBeenCalledWith('context.rebuild', expect.objectContaining({
      sessionId: 's', markerId: expect.any(String), markerClientId: expect.stringMatching(/^context-rebuild:/),
      markerCreatedAt: result.updatedAt, updatedAt: result.updatedAt, expectedClearedAt: null,
      expectedSdkSessionId: 'rejected',
    }));
    const args = transaction.mock.calls[0] as unknown as [string, { markerContent: string }];
    expect(JSON.parse(args[1].markerContent)).toEqual({ handoff: 'handoff', consumed: false,
      reason: 'native-session-recovery', sourceUserClientId: 'u', sourceAgentKind: 'codex',
      sourceModel: null, sourceProviderId: null, sourceSdkSessionId: 'route-original' });
  });
});

describe('durable remote read recovery', () => {
  beforeEach(setupDb);
  afterEach(() => h.sqlite?.close());

  it('appends the first recovered Codex delta to the live row with the same native ID', async () => {
    h.sqlite!.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
      VALUES ('live-row', 'live-message', 's1', 'assistant', 'Hello ', '{"agentMessageId":"msg-1"}', 10)`).run();
    const checkpoint: RemoteRunReadCheckpoint = {
      runId: '12345678-1234-4234-8234-123456789012', cursor: 42,
      nativeId: 'original-native', target: 'remote-host', deviceId: 'remote-host',
    };
    const events = [
      { offset: 0, event: { type: 'text' as const, source: 'codex' as const, data: { text: 'world', agentMessageId: 'msg-1' } } },
      { offset: 20, event: { type: 'text' as const, source: 'codex' as const,
        data: { text: 'Hello world', agentMessageId: 'msg-1', isFinal: true, isFullText: true } } },
    ];
    const recover = () => persistRemoteReadMessages({
      sessionId: 's1', startedAt: 1, clearedAt: null, agentKind: 'codex', checkpoint, events, isCurrent: () => true,
    });
    await recover();
    await recover();
    expect(h.sqlite!.prepare('SELECT client_id, content FROM messages').all()).toEqual([
      { client_id: 'live-message', content: 'Hello world' },
    ]);
  });

  it('retains the latest durable Worker input and restricts interrupted reply lookup to its turn', async () => {
    const insert = h.sqlite!.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
      VALUES (?, ?, 's1', ?, ?, '{}', ?)`);
    insert.run('earlier', 'earlier', 'assistant', 'Previous result', 9);
    insert.run('lead-1', 'lead-1', 'user', 'First automatic assignment', 10);
    await expect(readRemoteWorkerInputBoundary('s1', 'lead-1')).resolves.toBe('lead-1');
    await expect(readWorkerReplyBeforeInterruption('s1', 'lead-1', 10)).resolves.toBeUndefined();
    insert.run('reply', 'reply', 'assistant', 'Current result', 10);
    await expect(readWorkerReplyBeforeInterruption('s1', 'lead-1', 10)).resolves.toBe('reply');
    const boundary = { lastInputClientId: 'lead-1', steerClientIds: ['steer-1', 'steer-2'] };
    insert.run('steer-1', 'steer-1', 'user', 'Same-turn steer', 11);
    await expect(readRemoteWorkerInputBoundary('s1', 'lead-1', boundary)).resolves.toBe('lead-1');
    insert.run('lead-2', 'lead-2', 'user', 'Second automatic assignment', 11);
    await expect(readRemoteWorkerInputBoundary('s1', 'lead-1')).resolves.toBe('lead-2');
    insert.run('steer-2', 'steer-2', 'user', 'Late same-turn steer', 12);
    await expect(readRemoteWorkerInputBoundary('s1', 'lead-1', boundary)).resolves.toBeUndefined();
    await expect(readRemoteWorkerInputBoundary('s1', 'never-dispatched')).resolves.toBeUndefined();
    await expect(readWorkerReplyBeforeInterruption('s1', 'lead-2', 10)).resolves.toBeUndefined();
  });

  it.each(['standalone followed by tools', 'done result', 'long durable reply', 'ordinary session'] as const)(
    'retains the appropriate reply through recovery of %s', async format => {
    h.sqlite!.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
      VALUES ('previous', 'previous', 's1', 'assistant', 'Previous turn', '{}', 1)`).run();
    const checkpoint: RemoteRunReadCheckpoint = {
      runId: '12345678-1234-4234-8234-123456789012', cursor: 0,
      nativeId: 'original-native', target: 'remote-host', deviceId: 'remote-host',
    };
    const text = format === 'long durable reply' ? 'Full answer: ' + 'x'.repeat(8192) + ' Worker result' : 'Worker result';
    const reply: AgentEvent = { type: 'text', standaloneText: true, data: { text, isFinal: true, isFullText: true } };
    const tool: AgentEvent = { type: 'tool_use', data: { toolName: 'Read', toolUseId: 'read', input: {} } };
    const events: AgentEvent[] = format === 'done result' || format === 'ordinary session'
      ? [{ type: 'done', data: { result: text } }]
      : [reply, tool, { type: 'done', data: format === 'long durable reply' ? { result: text } : {} }];
    const reader = createRemoteRunReader(checkpoint, undefined, format !== 'ordinary session');
    let saved = checkpoint;
    const poll = pollRecoveredPages(checkpoint.runId, [events]);
    await expect(reader(poll, async (position, page) => {
      saved = await persistRemoteReadMessages({
        sessionId: 's1', startedAt: 2, clearedAt: null, agentKind: 'acp', checkpoint: position, events: page, isCurrent: () => true,
      });
      return saved;
    })).resolves.toBe('completed');
    expect(saved.assistant).toBeUndefined();
    if (format === 'ordinary session') {
      expect(saved.terminalReply).toBeUndefined();
      return;
    }
    if (format === 'done result') {
      expect(saved.terminalReply).toBe(text);
      expect(saved.lastReplyClientId).toBeUndefined();
    } else {
      expect(saved.lastReplyClientId).not.toBe('previous');
      expect(h.sqlite!.prepare('SELECT content FROM messages WHERE client_id = ?').get(saved.lastReplyClientId))
        .toEqual({ content: text });
    }
    expect(await readRecoveredAssistantReply('s1', 2, saved)).toBe(text);
    const link = { workerId: 'worker', teamId: 'team', leadSessionId: 'lead', workerSessionId: 's1' };
    let status = 'running';
    const sendAutoBridgeToLead = vi.fn<OrcaTeamServiceDeps['sendAutoBridgeToLead']>(async () => ({ accepted: true }));
    const team = createOrcaTeamService({
      getLiveSession: () => undefined, getWorkerLinkBySessionId: async () => link,
      listWorkersByLead: async () => [{ id: link.workerId, status }], getManualInterrupt: () => null,
      clearManualInterrupt: vi.fn(), updateWorkerStatus: async (_id: string, next: string) => { status = next; },
      broadcastOrcaWorkerChanged: vi.fn(), sendAutoBridgeToLead, log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as OrcaTeamServiceDeps);
    team.restoreWorkerPendingReport('s1', link);
    await team.handleWorkerTerminalTurn({ sessionId: 's1', status: 'done', finalText: await readRecoveredAssistantReply('s1', 2, saved) });
    expect(status).toBe('done');
    expect(sendAutoBridgeToLead).toHaveBeenCalledExactlyOnceWith('lead', expect.stringContaining('Worker result'), 'worker');
  });

  it.each(['acp', 'pi'] as const)('preserves successive %s text blocks across checkpoint restore and replay', async kind => {
    const checkpoint: RemoteRunReadCheckpoint = {
      runId: '12345678-1234-4234-8234-123456789012', cursor: 42,
      nativeId: 'original-native', target: 'remote-host', deviceId: 'remote-host',
    };
    const write = (position: RemoteRunReadCheckpoint, offset: number, text: string) => persistRemoteReadMessages({
      sessionId: 's1', startedAt: 1, clearedAt: null, agentKind: kind, checkpoint: position, isCurrent: () => true,
      events: [
        { offset, event: { type: 'text', source: kind === 'pi' ? 'pi' : undefined, data: { text } } },
        { offset: offset + 10, event: { type: 'text', source: kind === 'pi' ? 'pi' : undefined,
          data: { text, isFinal: true, isFullText: true } } },
      ],
    });
    const saved = await write(checkpoint, 0, 'First block.');
    const restored = JSON.parse(JSON.stringify(saved)) as RemoteRunReadCheckpoint;
    await write(restored, 20, 'Second block.');
    await write(restored, 20, 'Second block.');
    expect(h.sqlite!.prepare('SELECT content FROM messages ORDER BY rowid').all()).toEqual([
      { content: 'First block.' },
      { content: 'Second block.' },
    ]);
  });

  it.each(['same process', 'after restart'] as const)('persists links spanning poll pages and tool paths %s', async mode => {
    const virtual = '/virtual/project';
    const local = resolve('/local-project');
    const remoteFile = virtual + '/report.md';
    const localFile = join(local, 'report.md');
    const checkpoint: RemoteRunReadCheckpoint = {
      runId: '12345678-1234-4234-8234-123456789012', cursor: 0,
      nativeId: 'original-native', target: 'remote-host', deviceId: 'remote-host',
    };
    const workspace = new ExecutorWorkspace({ workingDir: local, aliases: [{ from: virtual, to: local }] });
    workspace.setVirtualRoot(virtual);
    const liveProjection = new RemoteEventProjection(workspace);
    const poll = pollRecoveredPages(checkpoint.runId, [
      [{ type: 'text', data: { text: '[Report](file://' + virtual + '/rep' } }],
      [
        { type: 'text', data: { text: 'ort.md)' } },
        { type: 'tool_use', data: { toolName: 'mcp__cindy_exec__Read', toolUseId: 'read-report', input: { file_path: remoteFile } } },
        { type: 'done', data: {} },
      ],
    ]);
    const reader = createRemoteRunReader(checkpoint, mode === 'same process' ? liveProjection.fork() : undefined);
    let committed = checkpoint;
    const persist: NonNullable<Parameters<typeof reader>[1]> = async (position, events) => {
      committed = await persistRemoteReadMessages({
        sessionId: 's1', startedAt: 1, clearedAt: null, agentKind: 'claude-code', checkpoint: position,
        events, isCurrent: () => true,
      });
      return committed;
    };
    await expect(reader(poll, persist)).resolves.toBe('pending');
    const saved = JSON.parse(JSON.stringify(committed)) as RemoteRunReadCheckpoint;
    if (mode === 'same process') {
      expect(JSON.stringify(saved)).not.toContain('virtual/project');
      expect(JSON.stringify(saved)).not.toContain('local-project');
      await expect(reader(poll, persist)).resolves.toBe('completed');
    } else {
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(createRemoteRunReader(saved)(poll, persist)).resolves.toBe('completed');
      }
    }
    const rows = h.sqlite!.prepare('SELECT role, content FROM messages ORDER BY rowid').all() as Array<{ role: string; content: string }>;
    expect(rows).toEqual([
      { role: 'assistant', content: '[Report](' + (mode === 'same process' ? pathToFileURL(localFile).href : 'file://' + remoteFile) + ')' },
      { role: 'tool_use', content: JSON.stringify({
        toolUseId: 'read-report', toolName: 'Read', input: { file_path: mode === 'same process' ? localFile : remoteFile },
      }) },
    ]);
  });

  it('replays two projected outputs from one wire event once each when checkpoint persistence fails', async () => {
    const virtual = '/virtual/project';
    const local = resolve('/local-project');
    const workspace = new ExecutorWorkspace({ workingDir: local, aliases: [{ from: virtual, to: local }] });
    workspace.setVirtualRoot(virtual);
    const checkpoint: RemoteRunReadCheckpoint = {
      runId: '12345678-1234-4234-8234-123456789012', cursor: 0,
      nativeId: 'original-native', target: 'remote-host', deviceId: 'remote-host',
    };
    const liveProjection = new RemoteEventProjection(workspace);
    const livePrefix = liveProjection.project({
      type: 'text', source: 'codex', data: { text: virtual + '/first.md', agentMessageId: 'first' },
    });
    expect(livePrefix).toEqual([]);
    const reader = createRemoteRunReader(checkpoint, liveProjection.fork());
    const poll = pollRecoveredPages(checkpoint.runId, [[
      { type: 'text', source: 'codex', data: { text: 'Second message', agentMessageId: 'second' } },
      { type: 'done', data: {} },
    ]]);
    const persist = vi.fn<NonNullable<Parameters<typeof reader>[1]>>(async (position, events) => {
      expect(events).toHaveLength(2);
      expect(events.map(event => [event.offset, event.projectionIndex ?? 0])).toEqual([[0, 0], [0, 1]]);
      const saved = await persistRemoteReadMessages({
        sessionId: 's1', startedAt: 1, clearedAt: null, agentKind: 'codex', checkpoint: position,
        events, isCurrent: () => true,
      });
      if (persist.mock.calls.length === 1) throw new Error('Checkpoint unavailable');
      return saved;
    });
    await expect(reader(poll, persist)).rejects.toThrow('Checkpoint unavailable');
    await expect(reader(poll, persist)).resolves.toBe('completed');
    expect(h.sqlite!.prepare('SELECT content FROM messages ORDER BY rowid').all()).toEqual([
      { content: join(local, 'first.md').replaceAll('\\', '/') },
      { content: 'Second message' },
    ]);
    expect(liveProjection.flush()).toHaveLength(1);
  });

  function pollRecoveredPages(runId: string, pages: AgentEvent[][]) {
    const byCursor = new Map<number, { cursor: number; data: string; done?: true }>();
    let offset = 0;
    for (const [index, events] of pages.entries()) {
      const bytes = Buffer.from(events.map(event => JSON.stringify({ t: 'event', event }) + '\n').join(''));
      byCursor.set(offset, { cursor: offset + bytes.length, data: bytes.toString('base64'),
        ...(index === pages.length - 1 ? { done: true } : {}) });
      offset += bytes.length;
    }
    return async ([raw]: unknown[]) => {
      const request = parseRemoteAgentRequest(raw);
      if (request.op !== 'poll') throw new Error('Expected a poll request');
      const from = request.runs[0].cursor;
      const page = byCursor.get(from);
      if (!page) throw new Error('Unexpected read cursor');
      return { runs: [{ runId, from, ...page }] };
    };
  }

  it.each([false, true])('replays a failed page and restarted read without duplicates (full replacement: %s)', async fullReplacement => {
    const checkpoint: RemoteRunReadCheckpoint = {
      runId: '12345678-1234-4234-8234-123456789012', cursor: 0,
      nativeId: 'original-native', target: 'remote-host', deviceId: 'remote-host',
    };
    const first = [
      { type: 'tool_use', data: { toolUseId: 'tool-1', toolName: 'mcp__cindy_exec__Bash', input: { command: 'echo ok' } } },
      { type: 'tool_result_full', data: { toolUseId: 'tool-1', fullText: 'complete tool output' } },
      { type: 'text', data: { text: 'recovered ' } },
    ];
    const second = [
      { type: 'tool_result', data: { toolUseIds: ['tool-1'], summary: 'short' } },
      { type: 'text', data: { text: 'final answer' } },
      ...(fullReplacement ? [{ type: 'text', data: { text: 'Final.', isFinal: true, isFullText: true } }] : []),
      { type: 'done' },
    ];
    const encode = (events: typeof first | typeof second) => Buffer.from(events.map(event => JSON.stringify({ t: 'event', event }) + '\n').join(''));
    const pages = [encode(first), encode(second)];
    const poll = vi.fn(async ([raw]: unknown[]) => {
      const request = parseRemoteAgentRequest(raw);
      if (request.op !== 'poll') throw new Error('Expected a poll request');
      const from = request.runs[0].cursor;
      const data = from === 0 ? pages[0] : pages[1];
      return { runs: [{
        runId: checkpoint.runId, from, cursor: from + data.length, data: data.toString('base64'), ...(from !== 0 ? { done: true } : {}),
      }] };
    });
    const { tx: transact } = h.client!;
    h.client!.tx = vi.fn(async (name, args) => {
      if (name === 'message.insert' && (args as { role?: string }).role === 'tool_result') {
        h.client!.tx = transact;
        throw new Error('message write failed before insert');
      }
      return transact(name, args);
    });
    let saved = checkpoint;
    const persistPage: NonNullable<Parameters<ReturnType<typeof createRemoteRunReader>>[1]> = async (next, events) => {
      saved = await persistRemoteReadMessages({
        sessionId: 's1', startedAt: 1, clearedAt: null, agentKind: 'claude-code', checkpoint: next, events,
        isCurrent: () => true,
      });
      return saved;
    };
    await expect(createRemoteRunReader(saved)(poll, persistPage)).rejects.toThrow('message write failed');
    expect(saved.cursor).toBe(0);
    await expect(createRemoteRunReader(saved)(poll, persistPage)).resolves.toBe('pending');
    const persistedBeforeRestart = JSON.parse(JSON.stringify(saved)) as RemoteRunReadCheckpoint;
    await expect(createRemoteRunReader(persistedBeforeRestart)(poll, persistPage)).resolves.toBe('completed');
    await expect(createRemoteRunReader(persistedBeforeRestart)(poll, persistPage)).resolves.toBe('completed');

    const content = h.sqlite!.prepare('SELECT role, content FROM messages ORDER BY rowid').all() as Array<{ role: string; content: string }>;
    expect(content.map(row => [row.role, row.role === 'tool_use' ? JSON.parse(row.content) : row.content])).toEqual([
      ['tool_use', { toolUseId: 'tool-1', toolName: 'Bash', input: { command: 'echo ok' } }],
      ['tool_result', 'complete tool output'],
      ['assistant', fullReplacement ? 'Final.' : 'recovered final answer'],
    ]);
  });
});
