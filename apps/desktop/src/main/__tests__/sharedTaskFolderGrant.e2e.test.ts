import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeCodeAgent, type AgentDeps, type AgentEvent, type Logger } from '@cindy/maker-core';

import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InteractionDecision, InteractionRequest, InteractionResolver } from '@cindy/maker-core';
import { pendingInteractionResolvers, hasCurrentPendingChoice } from '../maker-ipc/pendingInteractionRegistry.js';
import { taskInboxSection } from '@cindy/maker-shared/live-task-priority';
import { submitIpcQuestionAnswer } from '../maker-ipc/asyncQuestionInput.js';
import { createTurnNotificationRegistry } from '../maker-ipc/turnNotificationState.js';
import { selectMakerBroadcastTargets } from '../maker-ipc/broadcastTargets';
import { flushLocalDeltaBroadcastForSession } from '../maker-ipc/localDeltaBroadcast';
import { createSharedPermission, guardSharedPermissionAnswer, type SharedPermission } from '../maker-ipc/sharedPermission';
import { schedulePendingInteractionTimeout } from '../maker-ipc/interactionTimeout';
import { migratedDecisionResolver } from '../maker-ipc/sessionExecutionActions';
import { beginInteractionRoute, installDesktopInteractionHandler, type InteractionHandler, type InteractionSession } from '../maker-ipc/interactionRouter';
import {
  assertPluginInstallAlwaysAllowDecisionOrigin,
  attributeSubmittedCard,
  completeSharedProviderTrustDecision,
} from '../maker-ipc/interactionResolveOrigin';
import { assertSharedTaskInteractionResolveCurrent, assertSharedTaskInvoke, setSharedTaskInteractionReader, type SharedTaskPeerCapture } from '../device-link/sharedTaskDispatch.js';

const source = readFileSync(new URL('../maker-ipc/register.ts', import.meta.url), 'utf8');
const ast = ts.createSourceFile('register.ts', source, ts.ScriptTarget.ES2022, true);
const names = new Set([
  'installDesktopInteractionListener', 'wakePresetSilentTurnForInteraction', 'clearPendingInteraction', 'publishWorkerQuestionState', 'hasPendingWorkerQuestion',
  'schedulePendingPermissionTimeout',
  'resolvePendingInteraction', 'cancelPendingInteraction', 'reconcilePendingAsyncQuestionNotPending', 'defaultDecisionForPending',
  'cleanupPendingAgentInteractionsForSession', 'takePendingInteractionsForSession',
  'bindSharedPermission', 'broadcastToAllWindows', 'sendToLocalMakerWindows', 'getPendingInteractionsForSession',
]);
const functions = ast.statements.filter((node) => ts.isFunctionDeclaration(node)
  && node.name && names.has(node.name.text)).map(node => node.getText(ast).replace(/^export /, ''));
const stepsSource = readFileSync(new URL('../maker-ipc/sessionEventPreparationSteps.ts', import.meta.url), 'utf8');
const stepsAst = ts.createSourceFile('sessionEventPreparationSteps.ts', stepsSource, ts.ScriptTarget.ES2022, true);
functions.push(...stepsAst.statements.filter((node) => ts.isFunctionDeclaration(node)
  && node.name && names.has(node.name.text)).map(node => node.getText(stepsAst).replace(/^export /, '')));
let resolveHandlerSource = '';
let interactionReaderSource = '';
let userActionSource = '';
function visit(node: ts.Node): void {
  if (ts.isPropertyAssignment(node) && node.name.getText(ast) === 'onUserAction') {
    userActionSource = node.initializer.getText(ast);
  }
  if (ts.isCallExpression(node) && node.expression.getText(ast) === 'setSharedTaskInteractionReader') {
    interactionReaderSource = node.arguments[0].getText(ast);
  }
  if (ts.isCallExpression(node) && node.expression.getText(ast) === 'ipcMain.handle'
    && node.arguments[0]?.getText(ast) === 'MAKER_INVOKE.RESOLVE_INTERACTION') {
    resolveHandlerSource = node.arguments[1].getText(ast);
  }
  ts.forEachChild(node, visit);
}
visit(ast);
if (!resolveHandlerSource) throw new Error('Resolve interaction IPC handler missing');
if (!interactionReaderSource) throw new Error('Shared-task interaction reader missing');
if (!userActionSource) throw new Error('User action callback missing');
const compiled = ts.transpileModule(`${functions.join('\n')}
setSharedTaskInteractionReader(${interactionReaderSource});
return { install: installDesktopInteractionListener,
  answer: resolvePendingInteraction, reconcile: reconcilePendingAsyncQuestionNotPending,
  cleanup: cleanupPendingAgentInteractionsForSession,
  take: takePendingInteractionsForSession, broadcast: broadcastToAllWindows,
  userAction: ${userActionSource}, resolveFromIpc: ${resolveHandlerSource} };`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const MINUTE = 60_000;

function harness() {
  let sharedTask: SharedTaskPeerCapture | undefined;
  const held = new Set<string>();
  const coordinator = {
    isExecutionPaused: (id: string) => held.has(id),
    setExecutionPaused: (id: string, value: boolean) => { if (value) held.add(id); else held.delete(id); },
    onInteractionResolved: vi.fn(),
    onBotCapabilityRefreshReady: vi.fn(),
    refreshTailRecovery: vi.fn(),
  };
  const listeners = new Map<string, InteractionResolver>();
  const entries = pendingInteractionResolvers;
  const turn = { generation: 1, running: true };
  const dismiss = vi.fn();
  const dismissInteractionNotifications = vi.fn();
  const pendingSetup: Array<{ request: { kind: 'plugin_setup'; requestId: string } }> = [];
  const emptyBridge = { pendingSnapshots: () => [] };
  const deps = {
    maker: { getSession: () => ({ submitAsyncQuestionAnswer: vi.fn(async () => true) }) },
    submitIpcQuestionAnswer,
    isDeviceLinkInvoke: () => Boolean(sharedTask),
    createSharedPermission, guardSharedPermissionAnswer,
    getDeviceLinkInvokeContext: () => ({ sharedTask }),
    assertSharedTaskInteractionResolveCurrent,
    setSharedTaskInteractionReader,
    isPluginSetupInteractionDecision: () => false,
    assertResolveInteractionOrigin: vi.fn(), isPendingDesktopOnlyConfirmation: () => false,
    assertPluginInstallAlwaysAllowDecisionOrigin,
    completeSharedProviderTrustDecision,
    issueConfirmBridge: emptyBridge,
    mcpSetupBridge: emptyBridge, renameSessionsConfirmBridge: emptyBridge,
    orcaWorkerPermissionConfirmBridge: emptyBridge,
    ghostGrantConfirmBridge: emptyBridge,
    getInputHandoffService: () => undefined,
    usageLimitAutoResume: { noteUserAction: vi.fn() },
    networkRecoveryAutoResume: { noteUserAction: vi.fn() },
    cancelCoveredStartupContinuation: vi.fn(),
    scheduleBotRemoteResourceChangedForSession: vi.fn(),
    pendingInteractionResolvers: entries,
    isKnownOrcaWorkerSession: (id: string) => id === 'worker',
    broadcastSessionPatched: vi.fn(),
    agentInputCoordinatorHolder: coordinator, inputCoordinator: coordinator,
    schedulePendingInteractionTimeout,
    migratedDecisionResolver,
    installDesktopInteractionHandler,
    shouldNotifyAgentIslandForSession: () => false,
    flushAssistantBlock: vi.fn(), onInteractionMessage: vi.fn(),
    redactToolInputForUntrustedBoundary: (_tool: string, input: unknown) => input,
    BrowserWindow: { getAllWindows: () => [] },
    selectMakerBroadcastTargets,
    flushLocalDeltaBroadcastForSession,
    getActiveDataOwnerPushStamp: () => undefined,
    isDataOwnerBroadcastScopeCurrent: () => true,
    tapWindowBroadcast: vi.fn(),
    invalidateWorkersByLeadSingleFlight: vi.fn(),
    dismissSessionInteractionNotifications: dismissInteractionNotifications,
    log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
    attributeSubmittedCard, isTrustedAppRendererEvent: () => false,
    MAKER_PUSH: { INTERACTION_REQUEST: 'request', INTERACTION_DISMISSED: 'dismissed' },
    handleAgentIslandInteractionAfterBroadcast: vi.fn(), handleAgentIslandInteractionDismissed: vi.fn(),
    dismissRendererInteraction: dismiss, persistInteractionDecision: vi.fn(),
    goalAskAnswerObserver: null,
    turnNotificationRegistry: createTurnNotificationRegistry(),
    touchUserSendInDb: vi.fn(async (_sessionId: string) => {}),
    ghostSetupInteractionBridge: { cleanupForSession: vi.fn(), pendingSnapshots: () => pendingSetup },
  };
  const runtime = new Function(...Object.keys(deps), compiled)(...Object.values(deps)) as {
    install: (session: InteractionSession) => void;
    answer: (id: string, decision: InteractionDecision) => boolean;
    reconcile: (sessionId: string, requestId: string) => boolean;
    cleanup: (id: string, reason: string) => void;
    take: (id: string) => Array<{ resolve: (decision: InteractionDecision) => void; sharedPermission?: SharedPermission }>;
    resolveFromIpc: (event: unknown, id: string, decision: InteractionDecision) => Promise<{ accepted: boolean }>;
    broadcast: (channel: string, payload: unknown) => void;
    userAction: (sessionId: string) => void;
  };
  dismiss.mockImplementation((entry, requestId, reason, resolvedAs) => runtime.broadcast('dismissed', {
    sessionId: entry.sessionId, requestId, reason, resolvedAs,
  }));
  const request = (id = 'permission', sessionId = 'task', kind: InteractionRequest['kind'] = 'permission', channel?: InteractionHandler, signal?: AbortSignal, isBlocking?: boolean, delivery?: 'async') => {
    const session = {
      id: sessionId,
      instanceId: sessionId + '-instance',
      getTurnGeneration: () => turn.generation,
      setInteractionListener: (handler: InteractionResolver | null) => { if (handler) listeners.set(sessionId, handler); },
    };
    runtime.install(session);
    const lease = channel ? beginInteractionRoute(session, {
      route: { sessionId, turnId: 'turn', origin: { kind: 'hook', source: 'test' }, interactionSurface: 'channel-card', timeoutMs: 10 * MINUTE },
      handle: channel,
      onCancel: () => true,
    }) : undefined;
    const settled = vi.fn();
    const promise = listeners.get(sessionId)!({ kind, requestId: id, ...(delivery ? { delivery } : {}), toolName: 'Shell', input: {}, ...(isBlocking === undefined ? {} : { isBlocking }) } as InteractionRequest, signal);
    void promise.then(settled);
    return { promise, settled, lease };
  };
  return { ...runtime, request, entries, turn, invalidate: deps.scheduleBotRemoteResourceChangedForSession, dismiss, dismissInteractionNotifications, pendingSetup, patch: deps.broadcastSessionPatched,
    turnNotificationRegistry: deps.turnNotificationRegistry, touchUserSendInDb: deps.touchUserSendInDb,
    setPaused: (id: string, paused: boolean) => coordinator.setExecutionPaused(id, paused),
    setSharedTask: (peer?: SharedTaskPeerCapture) => { sharedTask = peer; } };
}

const REPO = path.resolve(__dirname, '../../../../..');
const ARCH = `${process.platform}-${process.arch}`;
const CLAUDE = path.join(REPO, 'apps', 'claude-code-bin', ARCH, process.platform === 'win32' ? 'claude.exe' : 'claude');
const CLI_AVAILABLE = fs.existsSync(CLAUDE);
const MODEL = 'claude-sonnet-4-5';
const noopLogger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => noopLogger,
};

function sse(events: unknown[]): string {
  return events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}
function toolUse(step: number, name: string, input: unknown): string {
  return sse([
    { type: 'message_start', message: { id: `msg_${step}`, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_${step}_abcdef`, name, input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]);
}
function text(value: string): string {
  return sse([
    { type: 'message_start', message: { id: 'msg_text', type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: value } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
    { type: 'message_stop' },
  ]);
}

describe('shared task folder grant through the real host resolve path', () => {
  let server: Server;
  let endpoint = '';
  let root = '';
  let script: ((ctx: { turn: number; results: number }) => { name: string; input: unknown } | null) | null = null;

  beforeEach(async () => {
    pendingInteractionResolvers.clear();
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-grant-e2e-')));
    const isolatedHome = path.join(root, 'home');
    fs.mkdirSync(isolatedHome, { recursive: true });
    for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) vi.stubEnv(key, isolatedHome);
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (req.url?.includes('count_tokens')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ input_tokens: 100 }));
          return;
        }
        let parsed: { messages?: Array<{ role: string; content: unknown }>; tools?: unknown[] } = {};
        try { parsed = JSON.parse(body || '{}'); } catch { parsed = {}; }
        const isMainRequest = Array.isArray(parsed.tools) && parsed.tools.length > 0;
        let results = 0;
        for (const message of parsed.messages ?? []) {
          if (message.role !== 'user' || !Array.isArray(message.content)) continue;
          for (const block of message.content as Array<Record<string, unknown>>) {
            if (block.type === 'tool_result') results += 1;
          }
        }
        const turn = body.includes('Fourth turn.') ? 4
          : body.includes('Third turn.') ? 3
            : body.includes('Second turn.') ? 2 : 1;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const step = isMainRequest && script ? script({ turn, results }) : null;
        res.end(step ? toolUse(results, step.name, step.input) : text('all done'));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    setSharedTaskInteractionReader(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('keeps a guest folder grant across later writes and still asks for a sibling folder', { timeout: 180_000 }, async () => {
    if (!CLI_AVAILABLE) return;
    const project = path.join(root, 'project');
    const sibling = path.join(root, 'sibling');
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(project, 'CLAUDE.md'), '# Project memory\n');
    script = ({ turn, results }) => {
      if (turn === 1) return results === 0
        ? { name: 'Write', input: { file_path: path.join(project, 'shared-one.txt'), content: 'first' } }
        : null;
      if (turn === 2) return results === 1
        ? { name: 'Write', input: { file_path: path.join(project, 'shared-two.txt'), content: 'second' } }
        : null;
      if (turn === 3) return results === 2
        ? { name: 'Write', input: { file_path: path.join(project, 'shared-three.txt'), content: 'third' } }
        : null;
      if (turn === 4) return results === 3
        ? { name: 'Write', input: { file_path: path.join(sibling, 'outside.txt'), content: 'outside' } }
        : null;
      return null;
    };
    const h = harness();
    const session = {
      id: 'task',
      instanceId: 'task-instance',
      getTurnGeneration: () => h.turn.generation,
      setInteractionListener: (handler: InteractionResolver | null) => { if (handler) listener = handler; },
    };
    let listener: InteractionResolver | null = null;
    h.install(session as never);
    const peer: SharedTaskPeerCapture = {
      author: { sharedTaskId: 'shared', sessionId: 'task', memberId: 'guest', accountId: 'guest', displayName: 'Guest' },
      isCurrent: () => true, authorize: () => true,
    };
    h.setSharedTask(peer);
    const deps = {
      auth: {
        getState: async () => ({ authenticated: true, identity: 'test', authSource: 'api-key' as const }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ ANTHROPIC_API_KEY: 'fake-test-key' }),
      },
      runtimeConfig: { endpoint, behaviorFlags: { ENABLE_TOOL_SEARCH: 'false' } },
      binaryPath: CLAUDE,
      logger: noopLogger,
    } as unknown as AgentDeps;
    const agent = new ClaudeCodeAgent(deps);
    const handle = await agent.startSession({
      sessionId: 'task', model: MODEL, workingDir: project, permissionMode: 'default',
    });
    const asked: InteractionRequest[] = [];
    handle.setInteractionResolver(async (request) => {
      asked.push(request);
      const decisionPromise = listener!(request);
      const suggestions = request.kind === 'permission' ? request.suggestions : undefined;
      const sessionSuggestions = Array.isArray(suggestions)
        ? suggestions.filter((item) => !!item && typeof item === 'object' && !Array.isArray(item) && (item as Record<string, unknown>).destination === 'session')
        : [];
      const allow = JSON.stringify(sessionSuggestions).includes(project);
      const guestDecision = JSON.parse(JSON.stringify({
        kind: 'permission',
        behavior: allow ? 'allow' : 'deny',
        ...(allow ? { permissionUpdates: sessionSuggestions } : {}),
      })) as InteractionDecision;
      await h.resolveFromIpc({}, request.requestId, guestDecision);
      return await decisionPromise;
    });
    const collect = async () => {
      for await (const event of handle.events()) {
        if (event.type === 'done') return;
        if (event.type === 'error' && (event.data as { isTerminal?: boolean }).isTerminal !== false) throw new Error(JSON.stringify(event.data));
      }
    };
    for (const content of ['First turn.', 'Second turn.', 'Third turn.', 'Fourth turn.']) {
      await handle.send({ type: 'user', content });
      await collect();
    }
    await handle.close({ reason: 'navigation' });
    expect(asked.map((request) => request.kind === 'permission' ? request.toolName : request.kind)).toEqual(['Write', 'Write']);
    expect(fs.readFileSync(path.join(project, 'shared-one.txt'), 'utf8')).toBe('first');
    expect(fs.readFileSync(path.join(project, 'shared-two.txt'), 'utf8')).toBe('second');
    expect(fs.readFileSync(path.join(project, 'shared-three.txt'), 'utf8')).toBe('third');
    expect(fs.existsSync(path.join(sibling, 'outside.txt'))).toBe(false);
  });
});
