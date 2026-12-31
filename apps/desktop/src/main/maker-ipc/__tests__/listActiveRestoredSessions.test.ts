import { readFileSync } from 'node:fs';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { MAKER_INVOKE } from '../channels.js';

const registerSource = readFileSync(new URL('../register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

function loadListActiveHandler(bindings: Record<string, unknown>) {
  const start = registerSource.indexOf('ipcMain.handle(MAKER_INVOKE.LIST_ACTIVE');
  const end = registerSource.indexOf('\n  ipcMain.handle(', start + 1);
  if (start < 0 || end < 0) throw new Error('maker:list-active handler not found');
  const js = ts.transpileModule(registerSource.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  new Function('ipcMain', 'MAKER_INVOKE', ...Object.keys(bindings), js)(
    { handle: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn) },
    { LIST_ACTIVE: MAKER_INVOKE.LIST_ACTIVE },
    ...Object.values(bindings),
  );
  const handler = handlers.get(MAKER_INVOKE.LIST_ACTIVE);
  if (!handler) throw new Error('maker:list-active handler not registered');
  return handler;
}

function createHandler(
  activeSessions: unknown[],
  publishableRows: unknown[],
  activitySnapshots: unknown[] = [],
  unvalidatedIds: ReadonlySet<string> = new Set(),
) {
  return loadListActiveHandler({
    maker: { listActiveSessions: () => activeSessions },
    getAgentIslandService: () => ({
      getLocalTaskActivitySnapshots: () => activitySnapshots,
      listPublishableActiveSessions: () => publishableRows,
      isUnvalidatedRestoredUnread: (sessionId: string) => unvalidatedIds.has(sessionId),
      showsRestoredAwaiting: (sessionId: string, phase: unknown) => (publishableRows as Array<{ sessionId: string; activityPhase?: unknown }>)
        .some((row) => row.sessionId === sessionId && row.activityPhase === 'needs-interaction')
        && phase !== 'running' && phase !== 'needs-interaction',
    }),
    getDeviceLinkInvokeContext: () => undefined,
    readDeviceLinkModelSelectionOrigin: () => undefined,
    attachRemoteWorkerModelIdentities: async (sessions: unknown[]) => sessions,
    handoffProvisioningHolder: { listSnapshots: () => [] },
    safeSessionActionSummary: () => undefined,
  });
}

describe('maker:list-active publishable and restored sessions', () => {
  it('keeps a restored question waiting when the task already has a live active row', async () => {
    const handler = createHandler(
      [{ id: 's1', agentKind: 'codex', workDir: '/work', capabilities: undefined, isTurnRunning: () => false }],
      [{ sessionId: 's1', agentKind: 'codex', workDir: '', capabilities: undefined, isTurnRunning: false,
        activityPhase: 'needs-interaction', activityAttention: true }],
      [{ sessionId: 's1', phase: 'completed', attention: true, startedAt: 10, lastActivityAt: 20, completionToken: 'tok' }],
    );
    const result = await handler({}, { summary: true, snapshotVersion: 2 }) as { sessions: Array<Record<string, unknown>> };
    expect(result.sessions.filter((row) => row.sessionId === 's1')).toEqual([expect.objectContaining({
      sessionId: 's1', activityPhase: 'needs-interaction', activityAttention: true,
      isTurnRunning: false, activityStartedAtMs: 10, activityLastActivityAtMs: 20,
    })]);
    expect(result.sessions.find((row) => row.sessionId === 's1')).not.toHaveProperty('activityCompletionToken');
  });

  it('shows a task with restored questions as running while its turn runs', async () => {
    const handler = createHandler(
      [{ id: 's1', agentKind: 'codex', workDir: '/work', capabilities: undefined, isTurnRunning: () => true }],
      [{ sessionId: 's1', agentKind: 'codex', workDir: '', capabilities: undefined, isTurnRunning: false,
        activityPhase: 'needs-interaction', activityAttention: true }],
      [{ sessionId: 's1', phase: 'running', attention: false, startedAt: 10, lastActivityAt: 20 }],
    );
    const result = await handler({}, { summary: true, snapshotVersion: 2 }) as { sessions: Array<Record<string, unknown>> };
    expect(result.sessions.filter((row) => row.sessionId === 's1')).toEqual([expect.objectContaining({
      sessionId: 's1', activityPhase: 'running', activityAttention: false, isTurnRunning: true,
    })]);
  });

  it('adds a restored question without a live row and keeps its optional timestamps absent', async () => {
    const handler = createHandler([], [{
      sessionId: 's1', isTurnRunning: false, activityPhase: 'needs-interaction', activityAttention: true,
    }]);
    const result = await handler({}, { summary: true, snapshotVersion: 2 }) as { sessions: Array<Record<string, unknown>> };
    expect(result.sessions).toEqual([{
      sessionId: 's1', isTurnRunning: false, activityPhase: 'needs-interaction', activityAttention: true,
    }]);
  });

  it('includes a released completion only in v2 and keeps the running row on a new turn', async () => {
    const rows = ['released', 'busy'].map(sessionId => ({
      sessionId, isTurnRunning: false, activityPhase: 'completed', activityAttention: true,
      activityCompletionToken: 'done-' + sessionId,
    }));
    const handler = createHandler(
      [{ id: 'busy', agentKind: 'codex', workDir: '/work', isTurnRunning: () => true }],
      rows,
      [{ sessionId: 'busy', phase: 'running', attention: false }],
    );
    const running = expect.objectContaining({ sessionId: 'busy', isTurnRunning: true, activityPhase: 'running' });
    expect(await handler({}, { summary: true })).toEqual([running]);
    expect(await handler({}, { summary: true, snapshotVersion: 2 })).toEqual({
      format: 'active-sessions-v2', sessions: [running, rows[0]],
    });
  });

  it('includes closed-runtime unread and silenced-hold rows in v2 without altering legacy responses', async () => {
    const handler = createHandler(
      [{ id: 'live-held', agentKind: 'codex', workDir: '/work', capabilities: undefined, isTurnRunning: () => false }],
      [
        { sessionId: 'live-held', isTurnRunning: false, activityPhase: 'running', activityAttention: false, activityCurrentActionSummary: '正在运行' },
        { sessionId: 'idle-released', isTurnRunning: false, activityPhase: 'completed', activityAttention: true, activityCompletionToken: 'tok-1', activityStartedAtMs: 100, activityLastActivityAtMs: 200 },
        { sessionId: 'ledger-old', isTurnRunning: false, activityPhase: 'completed', activityAttention: true, activityCompletionToken: 'tok-2', activityStartedAtMs: 300, activityLastActivityAtMs: 300 },
        { sessionId: 'teammate-unread', isTurnRunning: false, activityPhase: 'completed', activityAttention: true, activityCompletionToken: 'tok-3', activityStartedAtMs: 400, activityLastActivityAtMs: 500 },
      ],
      [{ sessionId: 'live-held', phase: 'completed', attention: false, startedAt: 1, lastActivityAt: 2 }],
    );
    const legacy = await handler({}, { summary: true }) as Array<Record<string, unknown>>;
    expect(legacy.map((row) => row.sessionId)).toEqual(['live-held']);
    expect(legacy[0]).toMatchObject({ sessionId: 'live-held', activityPhase: 'completed', activityAttention: false });

    const v2 = await handler({}, { summary: true, snapshotVersion: 2 }) as { format: string; sessions: Array<Record<string, unknown>> };
    expect(v2.format).toBe('active-sessions-v2');
    expect(v2.sessions.map((row) => row.sessionId)).toEqual(['live-held', 'idle-released', 'ledger-old', 'teammate-unread']);
    expect(v2.sessions[0]).toMatchObject({
      sessionId: 'live-held',
      workDir: '/work',
      activityPhase: 'running',
      activityAttention: false,
      activityCurrentActionSummary: '正在运行',
    });
    expect(v2.sessions[1]).toMatchObject({
      sessionId: 'idle-released',
      isTurnRunning: false,
      activityPhase: 'completed',
      activityAttention: true,
      activityCompletionToken: 'tok-1',
    });
  });

  it('scrubs unvalidated restored unread activity from existing idle Maker rows in v2', async () => {
    const handler = createHandler(
      [{ id: 'cold-restored', agentKind: 'codex', workDir: '/work', capabilities: undefined, isTurnRunning: () => false }],
      [],
      [{ sessionId: 'cold-restored', phase: 'completed', attention: true, startedAt: 10, lastActivityAt: 20, completionToken: 'tok-cold' }],
      new Set(['cold-restored']),
    );
    const v2 = await handler({}, { summary: true, snapshotVersion: 2 }) as { sessions: Array<Record<string, unknown>> };
    expect(v2.sessions).toEqual([expect.objectContaining({
      sessionId: 'cold-restored',
      workDir: '/work',
      activityPhase: 'idle',
      activityAttention: false,
    })]);
    expect(v2.sessions[0]).not.toHaveProperty('activityCompletionToken');
  });
});
