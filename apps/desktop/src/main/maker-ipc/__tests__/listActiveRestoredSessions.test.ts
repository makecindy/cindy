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
  restoredRows: unknown[],
  activitySnapshots: unknown[] = [],
) {
  return loadListActiveHandler({
    maker: { listActiveSessions: () => activeSessions },
    getAgentIslandService: () => ({
      getLocalTaskActivitySnapshots: () => activitySnapshots,
      listRestoredActiveSessions: () => restoredRows,
      showsRestoredAwaiting: (sessionId: string, phase: unknown) => (restoredRows as Array<{ sessionId: string }>)
        .some((row) => row.sessionId === sessionId) && phase !== 'running' && phase !== 'needs-interaction',
    }),
    getDeviceLinkInvokeContext: () => undefined,
    readDeviceLinkModelSelectionOrigin: () => undefined,
    attachRemoteWorkerModelIdentities: async (sessions: unknown[]) => sessions,
    handoffProvisioningHolder: { listSnapshots: () => [] },
    safeSessionActionSummary: () => undefined,
  });
}

describe('maker:list-active restored awaiting questions', () => {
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
});
