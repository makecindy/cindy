import { readFileSync } from 'node:fs';

import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

import { MAKER_INVOKE } from '../channels.js';
import { heldSessionProbeRows } from '../../agent-island/silencedRelayHold.js';
import { safeSessionActionSummary } from '../../agent-island/sessionActivitySnapshot.js';

const registerSource = readFileSync(new URL('../register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const registerAst = ts.createSourceFile('register.ts', registerSource, ts.ScriptTarget.Latest, true);
const makerRegistration = registerAst.statements.find(
  (node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === 'registerMakerIpc',
);
const listActiveRegistration = makerRegistration?.body?.statements.find(
  (node) => ts.isExpressionStatement(node)
    && ts.isCallExpression(node.expression)
    && node.expression.expression.getText(registerAst) === 'ipcMain.handle'
    && node.expression.arguments[0]?.getText(registerAst) === 'MAKER_INVOKE.LIST_ACTIVE',
);
if (!listActiveRegistration) throw new Error('maker:list-active 注册入口没找到');
const compiled = ts.transpileModule(listActiveRegistration.getText(registerAst), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

interface ProbeDeps {
  maker?: { listActiveSessions(): unknown[] };
  activityService?: {
    getLocalTaskActivitySnapshots(): unknown[];
    getHeldLocalTaskActivities(): unknown[];
  };
  provisioning?: { listSnapshots(): unknown[] };
  preparingSessionIds?: string[];
}

function loadListActive(deps: ProbeDeps): (event: unknown, options?: unknown) => Promise<unknown> {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipcMain = {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    }),
  };
  const bindings: Record<string, unknown> = {
    ipcMain,
    MAKER_INVOKE,
    getAgentIslandService: () => deps.activityService,
    heldSessionProbeRows,
    safeSessionActionSummary,
    handoffProvisioningHolder: deps.provisioning,
    inputCoordinator: { listPreparingSessionIds: () => deps.preparingSessionIds ?? [] },
    maker: deps.maker ?? { listActiveSessions: () => [] },
    readDeviceLinkModelSelectionOrigin: () => 'controller',
    getDeviceLinkInvokeContext: () => undefined,
    attachRemoteWorkerModelIdentities: async (rows: unknown[]) => rows,
  };
  new Function(...Object.keys(bindings), compiled)(...Object.values(bindings));
  const handler = handlers.get(MAKER_INVOKE.LIST_ACTIVE);
  if (!handler) throw new Error('maker:list-active 处理器没注册上');
  return handler as (event: unknown, options?: unknown) => Promise<unknown>;
}

const heldActivity = (sessionId: string) => ({
  sessionId,
  phase: 'running',
  attention: false,
  startedAtMs: 5,
  lastActivityAtMs: 6,
});

describe('maker:list-active 的相位探测', () => {
  it('把 relay 还 hold 着的会话列进 v2 快照,控制端才不会把它当成已结束', async () => {
    const handler = loadListActive({
      maker: {
        listActiveSessions: () => [
          { id: 'live-1', agentKind: 'codex', workDir: '/w', capabilities: {}, isTurnRunning: () => true },
        ],
      },
      activityService: {
        getLocalTaskActivitySnapshots: () => [
          { sessionId: 'live-1', phase: 'running', attention: false, startedAt: 1, lastActivityAt: 2, activityLines: [] },
        ],
        getHeldLocalTaskActivities: () => [heldActivity('held-1')],
      },
    });

    const payload = await handler({}, { summary: true, snapshotVersion: 2 }) as {
      format: string;
      sessions: Array<Record<string, unknown>>;
    };

    expect(payload.format).toBe('active-sessions-v2');
    expect(payload.sessions.map((item) => item.sessionId)).toEqual(['live-1', 'held-1']);
    expect(payload.sessions[1]).toMatchObject({
      activityPhase: 'running',
      activityAttention: false,
      activityStartedAtMs: 5,
      activityLastActivityAtMs: 6,
    });
  });

  it('hold 着的会话本来就在活跃运行时里时只列一次', async () => {
    const handler = loadListActive({
      maker: {
        listActiveSessions: () => [
          { id: 'live-1', agentKind: 'codex', workDir: '/w', capabilities: {}, isTurnRunning: () => true },
        ],
      },
      activityService: {
        getLocalTaskActivitySnapshots: () => [
          { sessionId: 'live-1', phase: 'running', attention: false, startedAt: 1, lastActivityAt: 2, activityLines: [] },
        ],
        getHeldLocalTaskActivities: () => [heldActivity('live-1')],
      },
    });

    const payload = await handler({}, { summary: true, snapshotVersion: 2 }) as {
      sessions: Array<Record<string, unknown>>;
    };

    expect(payload.sessions.map((item) => item.sessionId)).toEqual(['live-1']);
  });

  it('还在准备中的会话列进快照，控制端不会把它当成已结束', async () => {
    const handler = loadListActive({
      preparingSessionIds: ['preparing-1'],
      activityService: {
        getLocalTaskActivitySnapshots: () => [
          { sessionId: 'preparing-1', phase: 'running', attention: false, startedAt: 7, lastActivityAt: 8, activityLines: [] },
        ],
        getHeldLocalTaskActivities: () => [],
      },
    });

    const payload = await handler({}, { summary: true, snapshotVersion: 2 }) as {
      sessions: Array<Record<string, unknown>>;
    };

    expect(payload.sessions).toHaveLength(1);
    expect(payload.sessions[0]).toMatchObject({
      sessionId: 'preparing-1',
      activityPhase: 'running',
      activityAttention: false,
      activityStartedAtMs: 7,
      activityLastActivityAtMs: 8,
    });
  });

  it('准备中但岛里还没报运行中的会话不列进快照', async () => {
    const handler = loadListActive({
      preparingSessionIds: ['preparing-1'],
      activityService: {
        getLocalTaskActivitySnapshots: () => [
          { sessionId: 'preparing-1', phase: 'completed', attention: false, startedAt: 7, lastActivityAt: 8, activityLines: [] },
        ],
        getHeldLocalTaskActivities: () => [],
      },
    });

    const payload = await handler({}, { summary: true, snapshotVersion: 2 }) as {
      sessions: Array<Record<string, unknown>>;
    };

    expect(payload.sessions).toEqual([]);
  });

  it('准备中的会话已经在活跃运行时里时不重复列', async () => {
    const handler = loadListActive({
      preparingSessionIds: ['live-1'],
      maker: {
        listActiveSessions: () => [
          { id: 'live-1', agentKind: 'codex', workDir: '/w', capabilities: {}, isTurnRunning: () => true },
        ],
      },
      activityService: {
        getLocalTaskActivitySnapshots: () => [
          { sessionId: 'live-1', phase: 'running', attention: false, startedAt: 1, lastActivityAt: 2, activityLines: [] },
        ],
        getHeldLocalTaskActivities: () => [],
      },
    });

    const payload = await handler({}, { summary: true, snapshotVersion: 2 }) as {
      sessions: Array<Record<string, unknown>>;
    };

    expect(payload.sessions.map((item) => item.sessionId)).toEqual(['live-1']);
  });
});
