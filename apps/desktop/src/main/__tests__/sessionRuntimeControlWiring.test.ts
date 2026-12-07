import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { Session } from '@cindy/maker-core';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { finalizeAppliedSessionModelChoice } from '../localDb/sessionModelChoice';
import { createEffortChangeCoordinator, enqueueEffortChange } from '../../renderer/components/new-chat/effortChangeQueue';
import { supportsSubscriptionFastPolicy, type ProviderView } from '@cindy/model-providers';
import { withFastModePolicy } from '../../../../../packages/maker-core/src/agents/shared/fast-mode-policy';
import { commitRuntimeAxisAfterPersistence } from '../maker-ipc/runtimeSelectionAxes';
import { createDbClientForHandle } from '../localDb/client/createDbClientForHandle';
import { clearCurrentDbClient, setCurrentDbClient } from '../localDb/client/current';
import * as schema from '../localDb/schema';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps } from '../maker-ipc/agent-input-coordinator';
import {
  createContextOverflowRollover, isContextOverflowErrorData, isOversizedHistoryErrorData,
  isUnsupportedRequestOptionErrorData,
} from '../maker-ipc/contextOverflowRollover';
import {
  claimContextRecoveryTerminal, deferContextRecoveryTerminal, settleContextRecoveryTerminal,
  type ContextRecoveryTerminalPorts,
} from '../maker-ipc/contextRecoveryTerminal';
import { isTerminalTurnErrorEvent } from '../maker-ipc/sessionTurnActivityTracker';
import { hasLocalAgentVisibleRuntime, registerLocalAgentVisibleRuntime } from '../local-agent/visibleSessions';
import { resolveAgentSendToSessionHint } from '@cindy/maker-shared/agent-input-projection';
import { throwIpcError } from '../utils/ipcValidate';

const mainRoot = resolve(__dirname, '..');
const bootstrapSource = readFileSync(resolve(mainRoot, 'bootstrap-electron.ts'), 'utf8').replace(
  /\r\n?/g,
  '\n',
);
const registerSource = readFileSync(resolve(mainRoot, 'maker-ipc/register.ts'), 'utf8').replace(
  /\r\n?/g,
  '\n',
);
const hostRuntimeSelectionSource = readFileSync(
  resolve(mainRoot, '../../../host/src/agent/runtime-selection.ts'), 'utf8',
).replace(/\r\n?/g, '\n');
const runtimePluginTaskBindingsSource = readFileSync(
  resolve(mainRoot, 'maker-ipc/runtimePluginTaskBindings.ts'), 'utf8',
).replace(/\r\n?/g, '\n');
const runtimeWriterSource = readFileSync(
  resolve(mainRoot, 'maker-ipc/sessionControlRuntimeWriter.ts'), 'utf8',
).replace(/\r\n?/g, '\n');
const runtimeControlSettlementSource = readFileSync(
  resolve(mainRoot, 'maker-ipc/pendingSessionRuntimeControlSettlement.ts'), 'utf8',
).replace(/\r\n?/g, '\n');
const pendingCredentialSwitchAssemblySource = readFileSync(
  resolve(mainRoot, 'maker-ipc/pendingCredentialSwitchAssembly.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');
const coldPiRehydrationSource = readFileSync(
  resolve(mainRoot, 'maker-ipc/coldPiRehydration.ts'),
  'utf8',
);
// register.ts's binding of the cold Pi window check moved verbatim into coldPiRehydrationBinding.ts;
// register.ts calls createColdPiRehydrationBinding where it bound it.
const coldPiRehydrationBindingSource = readFileSync(
  resolve(mainRoot, 'maker-ipc/coldPiRehydrationBinding.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');
// The agent switch deps' rememberThinkingIntent moved verbatim into agentSwitchDepsCore.ts;
// register.ts passes createRememberThinkingIntent's result where it defined it.
const agentSwitchDepsCoreSource = readFileSync(
  resolve(mainRoot, 'maker-ipc/agentSwitchDepsCore.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');
const coldPiRehydrationFailureSource = readFileSync(
  resolve(mainRoot, 'maker-ipc/coldPiRehydrationFailure.ts'),
  'utf8',
);
const runtimeControlSource = readFileSync(
  resolve(mainRoot, 'maker-ipc/sessionRuntimeControl.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');
// The task read projector and the archive/delete cleanup register.ts passed to
// setSessionRuntimeProjector and setSessionRuntimeCleanup moved verbatim into sessionRuntimeProjection.ts
// (createSessionRuntimeProjector, createSessionRuntimeCleanup); register.ts passes their results.
const runtimeProjectionSource = readFileSync(
  resolve(mainRoot, 'maker-ipc/sessionRuntimeProjection.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');
const deviceLinkHostSource = readFileSync(
  resolve(mainRoot, 'device-link/index.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');
const makerSendSource = readFileSync(
  resolve(mainRoot, 'maker-ipc/makerSendTransaction.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');
const queuedInputOriginSource = readFileSync(
  resolve(mainRoot, 'maker-ipc/queuedInputOrigin.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');
const runtimeFallbackSource = readFileSync(
  resolve(mainRoot, 'maker-ipc/sessionRuntimeFallback.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');
const autoResumeHooksSource = readFileSync(
  resolve(mainRoot, 'maker-ipc/interruptedTurnAutoResumeHooks.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');
const modelSwitchGateInputSource = readFileSync(
  resolve(mainRoot, 'maker-ipc/modelSwitchGateInput.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');

// handleSetModel moved verbatim into sessionRuntimeSelectionApply.ts; register.ts keeps the binding
// (createHandleSetModel) and the set-model IPC registration that follows it. The text these
// assertions read is the moved function followed by that register.ts tail, in their former order.
const runtimeSelectionApplySource = readFileSync(
  resolve(mainRoot, 'maker-ipc/sessionRuntimeSelectionApply.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');
// selectSameAgentModel and recoverRenamedSessionModelOnSend moved verbatim into
// sessionRuntimeSelectionLanding.ts; register.ts calls their factories where it defined them.
const runtimeSelectionLandingSource = readFileSync(
  resolve(mainRoot, 'maker-ipc/sessionRuntimeSelectionLanding.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');
// SET_EFFORT, SET_FAST_MODE and SET_THINKING_ENABLED's bodies after their sender check moved verbatim into
// sessionRuntimeAxisSettings.ts; register.ts keeps each registration and its sender check and calls the
// moved body. Slices of those handlers read register.ts with each body put back in place of that call.
const runtimeAxisSettingsSource = readFileSync(
  resolve(mainRoot, 'maker-ipc/sessionRuntimeAxisSettings.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');
function movedHandlerBody(factory: string, params: string): string {
  const start = runtimeAxisSettingsSource.indexOf(`export function ${factory}(`);
  const head = `  return async (${params}) => {\n`;
  const open = runtimeAxisSettingsSource.indexOf(head, start) + head.length;
  const close = runtimeAxisSettingsSource.indexOf('\n  };\n}\n', open);
  expect(start).toBeGreaterThan(-1);
  expect(close).toBeGreaterThan(open);
  return runtimeAxisSettingsSource.slice(open, close);
}
const registerWithAxisBodiesSource = registerSource
  .replace('    return handleSetSessionEffort(sessionId, effort, taskChoice);',
    movedHandlerBody('createSetSessionEffort', 'sessionId: unknown, effort: unknown, taskChoice = false'))
  .replace('      return handleSetSessionFastMode(sessionId, requestedSpeed);',
    movedHandlerBody('createSetSessionFastMode', 'sessionId: unknown, requestedSpeed: unknown'))
  .replace('      return handleSetSessionThinkingEnabled(sessionId, enabled);',
    movedHandlerBody('createSetSessionThinkingEnabled', 'sessionId: unknown, enabled: unknown'));
// What register.ts held before handleSetModel moved out: the assertions that searched the whole of
// register.ts for code of that function read this.
const registerWithRuntimeSelectionSource = `${registerSource}\n${runtimeSelectionApplySource}\n${runtimeSelectionLandingSource}`;
function setModelSource(): string {
  return handlerBody(runtimeSelectionApplySource, 'const handleSetModel = async (', '  return handleSetModel;')
    + handlerBody(registerSource, 'const handleSetModel = createHandleSetModel(', 'const recoverRemoteRuntimeAxisPersistence')
    // recoverRenamedSessionModelOnSend, which register.ts assigned in that tail (its factory call).
    + handlerBody(runtimeSelectionLandingSource, 'export function createRecoverRenamedSessionModelOnSend(', '\n}\n');
}
function handlerBody(source: string, channel: string, nextChannel: string): string {
  const start = source.indexOf(channel);
  const end = source.indexOf(nextChannel, start + channel.length);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

// Run the production axis closures without importing the Electron bootstrap.
// Guard tier: verifies the lifecycle/persistence contract shared by Desktop and
// Device Link. The previous tests only checked that terminal guards existed;
// an archived row plus a remote effort/Fast write is the minimal regression.
const axisHandlers = new Map<string, string>();
const registerAst = ts.createSourceFile('register.ts', registerSource, ts.ScriptTarget.Latest, true);
// Compile only the production predicate; importing its runtime module here
// would load the entire harness dependency chain into this fast guard suite.
const switchAst = ts.createSourceFile('sessionAgentSwitchHandler.ts', readFileSync(
  resolve(mainRoot, 'maker-ipc/sessionAgentSwitchHandler.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
const userIntentPredicate = switchAst.statements.find((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'isUserPendingAgentSwitchIntent')!;
const isUserPendingAgentSwitchIntent = new Function(ts.transpileModule(
  `return (intent) => ${userIntentPredicate.body!.getText(switchAst)};`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText)();
function collectAxisHandlers(node: ts.Node, ast: ts.SourceFile = registerAst): void {
  if (ts.isVariableDeclaration(node) && node.initializer &&
      ['applyEffort', 'applyFastMode', 'persistEffort', 'persistFastMode', 'stagePendingUserRuntimeAxis',
        'updateDeferredRouteAxes', 'updateDeferredRouteFastMode', 'updateRouteEffort',
        'settleAppliedModelChoice'].includes(node.name.getText(ast))) {
    axisHandlers.set(node.name.getText(ast), ts.transpileModule(
      `return ${node.initializer.getText(ast)};`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText);
  }
  ts.forEachChild(node, child => collectAxisHandlers(child, ast));
}
collectAxisHandlers(registerAst);
// stagePendingUserRuntimeAxis, applyEffort and persistEffort are in sessionRuntimeAxisSettings.ts (register.ts
// calls their factories); walking it after register.ts takes those declarations, with the same names.
const runtimeAxisSettingsAst = ts.createSourceFile('sessionRuntimeAxisSettings.ts', runtimeAxisSettingsSource, ts.ScriptTarget.Latest, true);
collectAxisHandlers(runtimeAxisSettingsAst, runtimeAxisSettingsAst);

it.each([
  { state: 'pending', handled: true, writes: true },
  { state: 'settled', handled: true, writes: true },
  { state: 'receipt', handled: true, writes: true },
  { state: 'legacy-receipt', handled: true, writes: true },
  { state: 'receipt-default', handled: true, writes: false },
  { state: 'receipt-superseded', handled: false, writes: false },
  { state: 'receipt-clear-race', handled: false, writes: false },
  { state: 'receipt-credential', handled: false, writes: false },
  { state: 'receipt-scheduled', handled: false, writes: false },
  { state: 'receipt-mismatch', handled: false, writes: false },
  { state: 'receipt-removed', handled: false, writes: false },
  { state: 'receipt-deleted', handled: false, writes: false },
  { state: 'default', handled: true, writes: false },
  { state: 'manual', handled: false, writes: false },
  { state: 'detached', handled: false, writes: false },
  { state: 'mismatch', handled: false, writes: false },
  { state: 'removed', handled: false, writes: false },
  { state: 'scheduled', handled: false, writes: false },
] as const)('routes an effort reset in the $state state without changing speed or location', async ({ state, handled, writes }) => {
  const selection = { type: 'route', id: 'chosen-route' };
  const axes = { location: { agentDeviceId: 'agent-device' }, fastMode: 'ultrafast' };
  const binding = { selection, pickedKey: 'chosen-model', taskEffort: state !== 'default', taskEffortLevel: 'high' };
  const receipt = {
    selection: state === 'receipt-removed' ? { ...selection, id: 'removed-route' } : selection,
    pickedKey: state === 'receipt-mismatch' ? 'older-model' : binding.pickedKey,
    ...(state === 'legacy-receipt' ? {} : { options: { taskEffort: state !== 'receipt-default', taskEffortLevel: 'high' } }) };
  const choice = state === 'pending' ? { kind: 'route', selection, options: { ...axes, effort: 'high', taskEffort: true } }
    : state.includes('receipt') ? { kind: 'applied', binding: receipt }
    : state === 'manual' ? { kind: 'manual' }
    : state === 'detached' ? { kind: 'applied', binding: null }
    : null;
  const row = {
    status: state === 'receipt-deleted' ? 'deleted' : 'active',
    pendingModelChoice: state === 'receipt-superseded' ? 'newer-revision' : choice ? 'revision' : null,
    agentDeviceId: axes.location.agentDeviceId, fastMode: axes.fastMode,
    scheduledModelBaseline: state.endsWith('scheduled') ? 'baseline' : null,
  };
  const store = { read: vi.fn(async () => choice && { choice, raw: 'revision' }), write: vi.fn(async () => {}),
    clear: vi.fn(async () => state !== 'receipt-clear-race') };
  const assertCurrent = vi.fn();
  let liveBinding: typeof binding | null = binding;
  const persistBinding = vi.fn((_id: string, applied: typeof receipt | null) => {
    liveBinding = applied ? { ...binding, taskEffort: applied.options?.taskEffort ?? binding.taskEffort } : null;
  });
  const updateAxes = new Function('modelChoiceStore', axisHandlers.get('updateDeferredRouteAxes')!)(store);
  const ports = {
    pendingCredentialSwitchHolder: { has: () => state === 'receipt-credential' },
    readSettledRouteEffortTarget: async () => row,
    peekModelGroupSessionBinding: () => liveBinding,
    targetMatchesPickedKey: (key: string) => key === binding.pickedKey && state !== 'mismatch',
    findModelGroupRoute: (_config: unknown, target: typeof selection) =>
      state === 'removed' || target.id === 'removed-route' ? undefined : {},
    readModelGroupsConfigForSelected: () => ({}), modelChoiceStore: store, throwIpcError,
  };
  const settle = new Function('modelChoiceStore', 'persistAppliedModelGroupBinding', 'finalizeAppliedSessionModelChoice',
    'captureSessionRuntimeControlOwnerEpoch', 'sessionRuntimeControlOwnerEpochMatches',
    axisHandlers.get('settleAppliedModelChoice')!)(store, persistBinding, finalizeAppliedSessionModelChoice, () => 1, () => true);
  const updateEffort = new Function('updateDeferredRouteAxes', 'settleAppliedModelChoice', ...Object.keys(ports),
    axisHandlers.get('updateRouteEffort')!)(updateAxes, settle, ...Object.values(ports));
  if (state === 'receipt-default') {
    await expect(updateEffort('session', 'xhigh', assertCurrent)).resolves.toBe(false);
    expect(store.clear).toHaveBeenCalledExactlyOnceWith('session', 'revision');
    expect(liveBinding?.taskEffort).toBe(false);
    liveBinding = { ...binding, taskEffort: true, taskEffortLevel: 'xhigh' };
    store.read.mockResolvedValue(null);
    row.pendingModelChoice = null;
    await expect(updateEffort('session', '', assertCurrent)).resolves.toBe(true);
    expect(store.write).toHaveBeenCalledExactlyOnceWith('session', { kind: 'route', selection, options: axes }, null);
    expect(persistBinding).toHaveBeenCalledOnce();
    return;
  }
  if (state === 'receipt-superseded' || state === 'receipt-clear-race') {
    await expect(updateEffort('session', 'xhigh', assertCurrent)).rejects.toMatchObject({ code: 'HARNESS_SWITCH_NOT_READY' });
    if (state === 'receipt-superseded') {
      await expect(updateEffort('session', '', assertCurrent)).rejects.toMatchObject({ code: 'HARNESS_SWITCH_NOT_READY' });
      expect(persistBinding).not.toHaveBeenCalled();
      expect(store.clear).not.toHaveBeenCalled();
    }
    expect(store.write).not.toHaveBeenCalled();
    return;
  }
  await expect(updateEffort('session', '', assertCurrent)).resolves.toBe(handled);
  if (writes) {
    expect(assertCurrent).toHaveBeenCalledBefore(store.write);
    expect(store.write).toHaveBeenCalledExactlyOnceWith('session', { kind: 'route', selection, options: axes }, state === 'pending' ? 'revision' : null);
  } else {
    expect(store.write).not.toHaveBeenCalled();
  }
  if (state === 'receipt' || state === 'legacy-receipt') {
    expect(persistBinding).toHaveBeenCalledWith('session', receipt);
    expect(persistBinding).toHaveBeenCalledBefore(store.clear);
    expect(store.clear).toHaveBeenCalledBefore(store.write);
  } else {
    if (!handled) await expect(updateEffort('session', 'xhigh', assertCurrent)).resolves.toBe(false);
    expect(persistBinding).not.toHaveBeenCalled();
    expect(store.clear).not.toHaveBeenCalled();
    if (!handled) expect(store.write).not.toHaveBeenCalled();
  }
});

it.each([
  { requested: 'ultrafast', supported: 'ultrafast', allowed: true, expected: 'ultrafast' },
  { requested: 'ultrafast', supported: undefined, allowed: true, expected: undefined },
  { requested: 'ultrafast', supported: 'ultrafast', allowed: false, expected: false },
  { requested: true, supported: true, allowed: true, expected: true },
  { requested: true, supported: undefined, allowed: true, expected: false },
  { requested: false, supported: undefined, allowed: true, expected: false },
] as const)('validates $requested against the deferred route before saving $expected', async ({ requested, supported, allowed, expected }) => {
  const selection = { type: 'route', id: 'next-route' };
  const options = { effort: 'high', taskEffort: true, fastMode: true, location: { agentDeviceId: null } };
  const choice = { kind: 'route', selection, options };
  const target = { providerId: 'next-source', fastMode: supported };
  const store = { read: vi.fn(async () => ({ choice, raw: 'revision' })), write: vi.fn(async () => {}) };
  const resolveRoute = vi.fn(async () => ({ outcome: 'routed', route: target }));
  const isFastAllowed = vi.fn(() => allowed);
  const assertCurrent = vi.fn();
  const updateAxes = new Function('modelChoiceStore', axisHandlers.get('updateDeferredRouteAxes')!)(store);
  const updateFast = new Function('updateDeferredRouteAxes', 'desktopModelGroupRuntime', 'throwIpcError',
    axisHandlers.get('updateDeferredRouteFastMode')!)(updateAxes, { resolver: { resolve: resolveRoute } },
    (code: string) => { throw new Error(code); });
  const result = updateFast('session', requested, assertCurrent, isFastAllowed, 'ssh-host');
  if (expected === undefined) {
    await expect(result).rejects.toThrow('PRECONDITION_FAILED');
    expect(store.write).not.toHaveBeenCalled();
  } else {
    await expect(result).resolves.toBe(true);
    expect(assertCurrent).toHaveBeenCalledBefore(store.write);
    expect(store.write).toHaveBeenCalledWith('session', { ...choice, options: { ...options, fastMode: expected } }, 'revision');
  }
  if (requested) {
    expect(resolveRoute).toHaveBeenCalledWith({ selection, dryRun: true, cachedQuota: true, passiveQuota: true,
      sshHostId: 'ssh-host', location: options.location, context: { effort: 'high', taskEffort: true, fastMode: requested } });
    expect(isFastAllowed).toHaveBeenCalledWith(target);
  } else {
    expect(resolveRoute).not.toHaveBeenCalled();
  }
});
// Cross-file persistence contract: the real Renderer adapter must leave the
// decision to Main even before its pending-intent projection reaches this UI.
const rendererStoreAst = ts.createSourceFile('store.ts', readFileSync(
  resolve(mainRoot, '../renderer/lib/makerChatStore.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
const rendererInputAst = ts.createSourceFile('ChatInput.tsx', readFileSync(
  resolve(mainRoot, '../renderer/components/new-chat/ChatInput.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const fastSetter = rendererStoreAst.statements.find((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'setFastMode')!;
let effortPipeline = '';
function findEffortPipeline(node: ts.Node): void {
  if (ts.isCallExpression(node) && node.expression.getText(rendererInputAst) === 'enqueueEffortChange')
    effortPipeline = node.arguments[3].getText(rendererInputAst);
  ts.forEachChild(node, findEffortPipeline);
}
findEffortPipeline(rendererInputAst);

describe.each([
  ['applyEffort', 'persistEffort', 'effort', 'high'],
  ['applyFastMode', 'persistFastMode', 'fastMode', true],
] as const)('archived settings: %s', (handler, persistName, field, value) => {
  function setup(status: 'archived' | 'deleted', remote = true, deferredRoute = false, effort = 'high', taskChoice = deferredRoute) {
    const row = { status, effort: 'low', fastMode: false } as Record<string, unknown>;
    const pending = new Map();
    const persist = vi.fn(async () => { row[field] = value; });
    const response = remote ? {} : undefined;
    const query = { from: () => query, where: () => query, limit: async () => [row] };
    const getSession = vi.fn(() => { throw new Error('archived runtime must remain untouched'); });
    const bindings = {
      sessionId: 'archived-task', effort, enabled: true, taskChoice,
      updateRouteEffort: vi.fn(async () => deferredRoute), rememberTaskEffort: vi.fn(),
      updateDeferredRouteFastMode: vi.fn(async () => deferredRoute),
      sessions: {}, eq: vi.fn(), getDbClient: () => ({ drizzle: { select: () => query } }),
      remoteResponse: response, persistSessionFields: persist, agentSwitchPending: pending,
      readSessionRuntimeProfiles: async () => ({ effective: { providerId: 'next-provider', agentDeviceId: null } }),
      getSessionProvider: () => 'next-provider',
      getPendingCredentialSwitchHolder: () => null,
      createSubscriptionFastPolicy: () => ({ isAllowed: () => true }),
      // These archived fixtures have no saved automation model scope.
      updateSavedScheduledAxis: vi.fn(async () => false),
      updateScheduledPreference: vi.fn(async () => {}),
      assertOwnerCurrent: vi.fn(), assertSharedTaskCurrent: { admit: vi.fn() },
      markRemoteSettingPersistedInsideHandler: vi.fn(), maker: { getSession },
      isUserPendingAgentSwitchIntent, projectPendingAgentSwitchIntent: (intent: unknown) => intent,
      wakeSessionInputAfterCredentialSwitch: vi.fn(),
      getActiveCatalog: () => ({}),
      getDesktopProviderService: () => ({ listProviders: async () => [{ id: 'next-provider', connected: true }] }),
      readUsableAgentDeviceProviders: async () => [{ id: 'next-provider', connected: true }],
      effectiveSourceIdForModel: () => 'next-provider', findCatalogModel: () => ({}),
      resolveSessionRuntimeAxes: (axes: object) => ({ ok: true, ...axes }),
      agentSwitchDeps: { getSessionRow: async () => row,
        selectSameAgentModel: async (id: string, intent: unknown) => { pending.set(id, intent); },
        onPendingSwitchChanged: vi.fn() },
      throwIpcError: (code: string, message: string) => { throw new Error(`[${code}] ${message}`); },
    };
    const persistAxis = new Function(...Object.keys(bindings), axisHandlers.get(persistName)!)(...Object.values(bindings));
    const stagePendingUserRuntimeAxis = new Function(...Object.keys(bindings), axisHandlers.get('stagePendingUserRuntimeAxis')!)(...Object.values(bindings));
    const runBindings = { ...bindings, [persistName]: persistAxis, stagePendingUserRuntimeAxis };
    const run = new Function(...Object.keys(runBindings), axisHandlers.get(handler)!)(...Object.values(runBindings));
    return { run, row, persist, response, getSession, pending, changed: bindings.agentSwitchDeps.onPendingSwitchChanged,
      updateRouteEffort: bindings.updateRouteEffort, rememberTaskEffort: bindings.rememberTaskEffort,
      updateDeferredRouteFastMode: bindings.updateDeferredRouteFastMode };
  }

  it('acknowledges the saved axis while the task stays archived and the runtime stays untouched', async () => {
    const h = setup('archived');
    await expect(h.run()).resolves.toBe(h.response);
    expect(h.row).toMatchObject({ status: 'archived', [field]: value });
    expect(h.persist).toHaveBeenCalledOnce();
    expect(h.getSession).not.toHaveBeenCalled();
  });

  it.runIf(handler === 'applyEffort')('leaves the old binding and model unchanged when the deferred route takes the user effort', async () => {
    const h = setup('archived', true, true);
    await expect(h.run()).resolves.toBe(h.response);
    expect(h.updateRouteEffort).toHaveBeenCalledWith('archived-task', 'high', expect.any(Function));
    expect(h.rememberTaskEffort).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
    expect(h.getSession).not.toHaveBeenCalled();
  });

  it.runIf(handler === 'applyEffort').each([false, true])('does not forward a route reset to a manual model choice (pending=%s)', async (pending) => {
    const h = setup('archived', true, false, '', true);
    if (pending) h.pending.set('archived-task', { targetAgentKind: 'codex', model: 'next-model', providerId: 'next-provider' });
    await expect(h.run()).rejects.toThrow('PRECONDITION_FAILED');
    expect(h.changed).not.toHaveBeenCalled();
    expect(h.updateRouteEffort).toHaveBeenCalledTimes(pending ? 0 : 1);
    expect(h.persist).not.toHaveBeenCalled();
    expect(h.getSession).not.toHaveBeenCalled();
  });

  it.runIf(handler === 'applyFastMode')('leaves the running model unchanged when the deferred route takes the requested speed', async () => {
    const h = setup('archived', true, true);
    await expect(h.run()).resolves.toBe(h.response);
    expect(h.updateDeferredRouteFastMode).toHaveBeenCalledWith('archived-task', true, expect.any(Function), expect.any(Function), undefined);
    expect(h.persist).not.toHaveBeenCalled();
    expect(h.getSession).not.toHaveBeenCalled();
  });

  it.each(['same-agent', 'cross-engine', 'relocation'] as const)('updates the selected %s model instead of the old route', async kind => {
    const h = setup('archived');
    const intent = { targetAgentKind: kind === 'cross-engine' ? 'pi' : 'codex', model: 'next-model',
      providerId: 'next-provider', effort: 'low', fastMode: false, confirmedContextWindow: 200000,
      ...(kind === 'same-agent' ? { sameAgentSelection: true } : {}),
      ...(kind === 'relocation' ? { targetAgentDeviceId: 'other-device' } : {}),
    };
    h.pending.set('archived-task', intent);
    await h.run();
    expect(h.pending.get('archived-task')).toEqual({
      ...intent, [field]: value,
      ...(kind === 'same-agent' ? { credentialSelectionAxes: { effort: true, fastMode: true } } : {}),
    });
    if (kind !== 'same-agent') expect(h.changed).toHaveBeenCalledWith('archived-task',
      expect.objectContaining({ model: 'next-model', [field]: value }));
    expect(h.row).toMatchObject({ status: 'archived', effort: 'low', fastMode: false });
    expect(h.persist).not.toHaveBeenCalled();
    expect(h.getSession).not.toHaveBeenCalled();
  });

  it.each([{ configStaged: true }, { runtimeSource: 'agent' }])('keeps automatic intent %j separate from user axis writes', async source => {
    const h = setup('archived');
    const intent = { sameAgentSelection: true, model: 'automatic-model', ...source };
    h.pending.set('archived-task', intent);
    await h.run();
    expect(h.pending.get('archived-task')).toBe(intent);
    expect(h.row).toMatchObject({ status: 'archived', [field]: value });
    expect(h.persist).toHaveBeenCalledOnce();
    expect(h.getSession).not.toHaveBeenCalled();
  });

  it('rejects a deleted task before saving anything', async () => {
    const h = setup('deleted');
    await expect(h.run()).rejects.toThrow('PRECONDITION_FAILED');
    expect(h.persist).not.toHaveBeenCalled();
    expect(h.getSession).not.toHaveBeenCalled();
  });

  it('reports a persistence failure without applying the axis to a runtime', async () => {
    const h = setup('archived');
    h.persist.mockRejectedValueOnce(new Error('sqlite rejected'));
    await expect(h.run()).rejects.toThrow('sqlite rejected');
    expect(h.row).toMatchObject({ status: 'archived', effort: 'low', fastMode: false });
    expect(h.getSession).not.toHaveBeenCalled();
  });

  it.each([false, true])('commits local Renderer changes through Main (pending intent: %s)', async hasIntent => {
    const h = setup('archived', false);
    if (hasIntent) h.pending.set('archived-task', { targetAgentKind: 'pi', model: 'next', effort: 'low', fastMode: false });
    const compile = (expression: string, bindings: Record<string, unknown>) => new Function(...Object.keys(bindings),
      ts.transpileModule(`return (${expression});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText)(...Object.values(bindings));
    const bindings = { sessionService: { update: h.persist }, window: { electronAPI: { maker: {
      setEffort: h.run, setFastMode: h.run,
    } } }, log: { warn: vi.fn() }, getStickySessionDeviceId: () => undefined, setState: vi.fn(),
      activeModel: undefined, fastMode: false, onEffortDidChange: vi.fn(), isPendingManagedRoute: false };
    if (field === 'fastMode') await compile(fastSetter.getText(rendererStoreAst), bindings)('archived-task', true);
    else {
      const coordinator = createEffortChangeCoordinator();
      await enqueueEffortChange(coordinator, 'archived-task', 'high', compile(effortPipeline, bindings));
      await coordinator.awaitRuntimeSettled('archived-task');
    }
    if (hasIntent) {
      expect(h.pending.get('archived-task')).toMatchObject({ [field]: value });
      expect(h.persist).not.toHaveBeenCalled();
      h.pending.clear(); // restart before send loses only the volatile selection
      expect(h.row).toEqual({ status: 'archived', effort: 'low', fastMode: false });
    } else {
      expect(h.persist).toHaveBeenCalledOnce();
      expect(h.row).toMatchObject({ [field]: value });
    }
    expect(h.getSession).not.toHaveBeenCalled();
  });
});

// Review R11: run the production IPC closure with the real runtime policy
// wrapper. Policy-only tests cannot catch an IPC branch that bypasses it.
// Guard tier shares this file's compiled Electron closure fixture; the minimal
// sequence is deny -> allow -> explicit enable on an active Claude task.
describe('active Claude subscription Fast setting', () => {
  it.each([
    { id: 'anthropic', auth: { method: 'oauth', native: 'claude' } },
    { id: 'openai', auth: { method: 'oauth', native: 'codex' } },
    { id: 'custom-api', auth: { method: 'apiKey' } },
  ])('updates the live subscription handle while preserving API behavior ($id)', async provider => {
    let allowed = true;
    let fast: boolean | 'ultrafast' = true;
    let enforce!: () => Promise<void>;
    const onFastModeChanged = vi.fn();
    const handle = withFastModePolicy({
      setFastMode: async (next: boolean | 'ultrafast') => { fast = next; },
      getFastMode: () => fast,
      close: async () => {},
    } as Parameters<typeof withFastModePolicy>[0], {
      isAllowed: () => allowed,
      subscribe: listener => { enforce = listener; return () => {}; },
      onFastModeChanged,
    });
    const profile = { providerId: provider.id, agentDeviceId: null };
    const query = { from: () => query, where: () => query, limit: async () => [{ status: 'active' }] };
    const persistFastMode = vi.fn(async () => {});
    const bindings = {
      sessionId: 'active-claude-task', enabled: true, sessions: {}, eq: vi.fn(),
      getDbClient: () => ({ drizzle: { select: () => query } }),
      agentSwitchPending: new Map(), readSessionRuntimeProfiles: async () => ({ effective: profile }),
      createSubscriptionFastPolicy: () => ({ isAllowed: () => allowed }), supportsSubscriptionFastPolicy,
      getSessionProvider: () => provider.id,
      getActiveCatalog: () => ({ providers: [provider as ProviderView] }),
      assertOwnerCurrent: vi.fn(), assertSharedTaskCurrent: { admit: vi.fn() },
      isUserPendingAgentSwitchIntent, updateSavedScheduledAxis: async () => false,
      resolvePendingRuntimeAxisPatch: async (_id: string, patch: object) => ({ ...patch }),
      recordUserSessionRuntimeAxisMutation: vi.fn(), setSessionFastMode: vi.fn(),
      maker: { getSession: () => ({ agentKind: 'claude-code', setFastMode: handle.setFastMode, getFastMode: handle.getFastMode }) },
      updateDeferredRouteFastMode: async () => false,
      // The moved body reads the holder through its port (sessionRuntimeAxisSettings.ts); no switch is pending.
      persistFastMode, commitRuntimeAxisAfterPersistence, getPendingCredentialSwitchHolder: () => null,
      remoteResponse: undefined, log: { debug: vi.fn() },
    };
    const run = new Function(...Object.keys(bindings), axisHandlers.get('applyFastMode')!)(...Object.values(bindings));
    try {
      allowed = false;
      await enforce();
      expect(handle.getFastMode!()).toBe(false);
      allowed = true;
      await enforce();
      expect(handle.getFastMode!()).toBe(false); // relaxation alone must never enable
      onFastModeChanged.mockClear();
      await run();
      expect(persistFastMode).toHaveBeenCalledOnce();
      if (provider.auth.method === 'oauth') {
        expect(handle.getFastMode!()).toBe(true);
        expect(onFastModeChanged).toHaveBeenCalledWith(true);
      } else {
        expect(handle.getFastMode!()).toBe(false);
        expect(onFastModeChanged).not.toHaveBeenCalled();
      }
    } finally {
      await handle.close();
    }
  });
});

describe('session runtime control wiring', () => {
  it('replays Windows attention after the main window is shown independently of inventory loading', () => {
    const body = handlerBody(
      bootstrapSource,
      "mainWindow.once('ready-to-show'",
      'void runComputerUseSmokeIfRequested(',
    );
    const shown = body.indexOf('showMainWindowAndRestoreFullscreen(');
    const badge = body.indexOf('refreshWindowsAppBadge();');
    expect(shown).toBeGreaterThan(-1);
    expect(badge).toBeGreaterThan(shown);
    expect(body.indexOf('markDesktopDevWindowReady(')).toBeGreaterThan(badge);
    expect(body).toMatch(
      /if \(!app.isPackaged \|\| isCindyVersionLaunchPending\(\)\)\s+markDesktopDevWindowReady\(mainWindow.webContents.getOSProcessId\(\)\);/,
    );
  });
  it('advertises host-side model-window protection and Orca relocation to remote controllers', () => {
    const capabilities = handlerBody(
      registerSource,
      'ipcMain.handle(MAKER_INVOKE.GET_CAPABILITIES',
      'ipcMain.handle(MAKER_INVOKE.GET_NEW_MAKER_DEFAULTS',
    );
    expect(capabilities).toContain('supportsModelWindowSwitchGuard: true');
    // Controllers only offer moving a controlled Orca Lead / local Worker's Agent when this is declared.
    expect(capabilities).toContain('supportsOrcaAgentRelocation: true');
    // Same for an execution-device Worker whose Lead is on another computer.
    expect(capabilities).toContain('supportsOrcaRemoteWorkerAgentRelocation: true');
  });

  it('authenticates Desktop package-command entry points before minting Main context', () => {
    const legacySend = handlerBody(
      registerSource,
      'registerMakerSessionSendHandler(',
      'MAKER_INVOKE.STEER,',
    );
    expect(legacySend).toContain('assertTrustedAppRendererEvent(');
    expect(legacySend).toContain('attachTrustedDesktopSendContext(message, sendOpts)');
    expect(registerSource).toContain('containsManagedAttachment(persisted?.content)');
    expect(registerSource).toContain('persisted?.autoResume === true');
    expect(registerSource).toContain('persisted?.origin !== undefined');

    const steerDispatch = readFileSync(resolve(mainRoot, 'maker-ipc/makerSteerTransaction.ts'), 'utf8');
    expect(registerSource).toContain('const steerToAgentAccepted = createMakerSteerTransaction(');
    expect(steerDispatch).toContain('[MAIN_OWNED_SEND_CONTEXT]: so[MAIN_OWNED_SEND_CONTEXT]');
    expect(registerSource).toContain('trustedDesktopSteerText.run(queued.text, runSteer)');
    expect(registerSource).toContain(
      'attachTrustedDesktopSendContext(message, sendOpts, expectedText)',
    );

    for (const [channel, nextChannel] of [
      ['MAKER_INVOKE.INPUT_ENQUEUE,', 'MAKER_INVOKE.INPUT_COMPACT,'],
      ['MAKER_INVOKE.INPUT_STEER,', 'MAKER_INVOKE.INPUT_STOP,'],
    ] as const) {
      const body = handlerBody(registerSource, channel, nextChannel);
      expect(body).toContain('if (!deviceLinkInvoke) assertTrustedAppRendererEvent(event);');
      expect(body).toContain('stampTrustedDesktopQueuedOrigin(');
    }
    expect(queuedInputOriginSource).toContain('clientId: explicitUserItem.clientId');
    expect(queuedInputOriginSource).toContain('persistedContent: explicitUserItem.persistedContent');
    expect(queuedInputOriginSource).toContain(
      'if (deviceLinkInvoke || !canTrustDesktopPiCommand(item)) return explicitUserItem',
    );
    expect(makerSendSource).toContain('TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT');
    expect(registerSource).toContain('broadcastGhostMessageBlocked, revokeTrustedDesktopQueueOrigin, broadcastGhostMessageRewritten,');
    expect(runtimePluginTaskBindingsSource).toContain(
      'onUserMessageRewritten: (sessionId, item, info) => (revokeTrustedDesktopQueueOrigin(item)',
    );
    const updateText = handlerBody(
      registerSource,
      'MAKER_INVOKE.INPUT_UPDATE_TEXT,',
      'MAKER_INVOKE.INPUT_UPDATE_CONTENT,',
    );
    expect(registerSource).toContain(
      'stampTrustedDesktopQueuedOrigin(stampMobileClientOrigin(updated, editor.isMobile), remote, true)',
    );
    expect(updateText).toContain('if (!remote) assertTrustedAppRendererEvent(event);');
    expect(updateText).toContain('stampQueuedEditProvenance(sid, updated, remote, editor)');
    const updateContent = handlerBody(
      registerSource,
      'MAKER_INVOKE.INPUT_UPDATE_CONTENT,',
      'MAKER_INVOKE.INPUT_MOVE,',
    );
    expect(updateContent).toContain('if (!remote) assertTrustedAppRendererEvent(event);');
    expect(updateContent).toContain('stampQueuedEditProvenance(sid, updated, remote, editor)');
    const enqueue = handlerBody(
      registerSource,
      'MAKER_INVOKE.INPUT_ENQUEUE,',
      'MAKER_INVOKE.INPUT_COMPACT,',
    );
    expect(enqueue).toContain('stampTrustedDesktopQueuedOrigin(');
  });
  it('guards every fallback setting IPC before reading or mutating the setting', () => {
    for (const [channel, nextChannel] of [
      [
        'MAKER_IPC_INVOKE.SESSION_RUNTIME_FALLBACK_GET',
        'MAKER_IPC_INVOKE.SESSION_RUNTIME_FALLBACK_SET',
      ],
      [
        'MAKER_IPC_INVOKE.SESSION_RUNTIME_FALLBACK_SET',
        'MAKER_IPC_INVOKE.SESSION_RUNTIME_FALLBACK_RESET',
      ],
      ['MAKER_IPC_INVOKE.SESSION_RUNTIME_FALLBACK_RESET', 'MAKER_IPC_INVOKE.COMPACTION_GET_PCT'],
      ['MAKER_IPC_INVOKE.COMPACTION_GET_PCT', 'MAKER_IPC_INVOKE.COMPACTION_GET_STATE'],
      ['MAKER_IPC_INVOKE.COMPACTION_GET_STATE', 'MAKER_IPC_INVOKE.COMPACTION_RESET_PCT'],
      ['MAKER_IPC_INVOKE.COMPACTION_RESET_PCT', 'MAKER_IPC_INVOKE.COMPACTION_SET_PCT'],
      ['MAKER_IPC_INVOKE.COMPACTION_SET_PCT', 'MAKER_IPC_INVOKE.PI_COMPACTION_GET_PCT'],
      ['MAKER_IPC_INVOKE.PI_COMPACTION_GET_PCT', 'MAKER_IPC_INVOKE.PI_COMPACTION_GET_STATE'],
      ['MAKER_IPC_INVOKE.PI_COMPACTION_GET_STATE', 'MAKER_IPC_INVOKE.PI_COMPACTION_RESET_PCT'],
      ['MAKER_IPC_INVOKE.PI_COMPACTION_RESET_PCT', 'MAKER_IPC_INVOKE.PI_COMPACTION_SET_PCT'],
      [
        'MAKER_IPC_INVOKE.PI_COMPACTION_SET_PCT',
        'WINDOW_BEHAVIOR_SET_SWALLOW_ACTIVATION_CLICK_CHANNEL',
      ],
    ] as const) {
      const body = handlerBody(bootstrapSource, channel, nextChannel);
      const guard = body.indexOf('assertTrustedAppRendererEvent(event);');
      expect(guard).toBeGreaterThan(-1);
      const storeAccess = Math.min(
        ...[
          'sessionRuntimeFallbackWire()',
          'writeSessionRuntimeFallbackEnabled(',
          'resetSessionRuntimeFallbackSettings()',
          'writeCompactionPct(',
          'resetCompactionPct()',
          'writePiCompactionPct(',
          'resetPiCompactionPct()',
          'compactionWire()',
          'piCompactionWire()',
          'readCompactionPct()',
          'readPiCompactionPct()',
        ]
          .map((needle) => body.indexOf(needle))
          .filter((index) => index >= 0),
      );
      expect(guard).toBeLessThan(storeAccess);
    }
  });

  it('binds compaction writes to the initiating owner stamp', () => {
    for (const [channel, nextChannel] of [
      ['MAKER_IPC_INVOKE.COMPACTION_RESET_PCT', 'MAKER_IPC_INVOKE.COMPACTION_SET_PCT'],
      ['MAKER_IPC_INVOKE.COMPACTION_SET_PCT', 'MAKER_IPC_INVOKE.PI_COMPACTION_GET_PCT'],
      ['MAKER_IPC_INVOKE.PI_COMPACTION_RESET_PCT', 'MAKER_IPC_INVOKE.PI_COMPACTION_SET_PCT'],
      [
        'MAKER_IPC_INVOKE.PI_COMPACTION_SET_PCT',
        'WINDOW_BEHAVIOR_SET_SWALLOW_ACTIVATION_CLICK_CHANNEL',
      ],
    ] as const) {
      const body = handlerBody(bootstrapSource, channel, nextChannel);
      const stamp = body.indexOf('assertCompactionMutationOwner(owner);');
      expect(stamp).toBeGreaterThan(-1);
      const write = Math.min(
        ...[
          'writeCompactionPct(',
          'resetCompactionPct()',
          'writePiCompactionPct(',
          'resetPiCompactionPct()',
        ]
          .map((needle) => body.indexOf(needle))
          .filter((index) => index >= 0),
      );
      expect(stamp).toBeLessThan(write);
    }
  });

  it('clears runtime overrides synchronously at the owner commit boundary', () => {
    const body = handlerBody(
      bootstrapSource,
      'setAppSessionCommitBoundaryHook(() => {',
      '// ── Custom protocol registration',
    );
    expect(body).toContain('sidebarTabWindowsController.destroyAllWindows();');
    expect(body.indexOf('clearAllSessionAttention();')).toBeGreaterThan(-1);
    expect(body.indexOf('clearAllSessionAttention();')).toBeLessThan(
      body.indexOf('authManager.setStableOwnerPostCommitTask('),
    );
    // The owner-scoped runtime selection is cleared through the shared step (the Node Host's boundary
    // hook calls the same one), before the post-commit task is registered.
    expect(body).toContain('clearOwnerScopedSessionRuntimeSelection();');
    expect(body.indexOf('clearOwnerScopedSessionRuntimeSelection();')).toBeLessThan(
      body.indexOf('authManager.setStableOwnerPostCommitTask('),
    );
    const sharedClear = handlerBody(
      readFileSync(resolve(mainRoot, 'maker-ipc/sessionRuntimeControl.ts'), 'utf8').replace(/\r\n/g, '\n'),
      'export function clearOwnerScopedSessionRuntimeSelection(): void {',
      '\n}\n',
    );
    expect(sharedClear).toContain('clearAllSessionProviders();');
    expect(sharedClear).toContain('clearAllSessionRuntimeAxes();');
    expect(sharedClear.indexOf('clearAllSessionProviders();')).toBeLessThan(
      sharedClear.indexOf('clearAllSessionRuntimeControlStates();'),
    );
    expect(sharedClear.indexOf('clearAllSessionRuntimeAxes();')).toBeLessThan(
      sharedClear.indexOf('clearAllSessionRuntimeControlStates();'),
    );
    expect(registerWithRuntimeSelectionSource).toContain('effort: resolveRetainedRuntimeEffort({');
    expect(registerWithRuntimeSelectionSource).toContain('targetModelHasFixedEffort,');
    expect(registerWithRuntimeSelectionSource).toContain(
      'fastMode: retainedSession.getFastMode() ?? previousRuntime.fastMode',
    );
  });

  it('serializes user effort and Fast mutations with model route changes', () => {
    const effort = handlerBody(
      registerWithAxisBodiesSource,
      'ipcMain.handle(MAKER_INVOKE.SET_EFFORT',
      'MAKER_INVOKE.SET_PERMISSION_MODE',
    );
    const fast = handlerBody(
      registerWithAxisBodiesSource,
      'MAKER_INVOKE.SET_FAST_MODE',
      'MAKER_INVOKE.SET_THINKING_ENABLED',
    );
    for (const [body, applyCall] of [
      [effort, 'return await applyEffort();'],
      [fast, 'return await applyFastMode();'],
    ] as const) {
      expect(body).toContain('withSendToSessionLock(sessionId');
      expect(body.indexOf('withSendToSessionLock(sessionId')).toBeLessThan(body.indexOf(applyCall));
      expect(body).toContain('await resolvePendingRuntimeAxisPatch(sessionId, livePatch)');
      expect(body).toContain(
        'recordUserSessionRuntimeAxisMutation(sessionId, livePatch, pendingPatch)',
      );
    }
  });

  it('serializes local and remote directory validation, runtime apply, persistence, and rollback', () => {
    const grantUpdate = handlerBody(
      registerSource,
      'export function applyDirectoryGrants(',
      'export async function applyLibraryReadonlyExtraDir(',
    );
    const extraDirs = handlerBody(
      registerSource,
      'MAKER_INVOKE.SET_EXTRA_DIRS',
      'MAKER_INVOKE.SET_WRITABLE_DIRS',
    );
    const writableDirs = handlerBody(
      registerSource,
      'MAKER_INVOKE.SET_WRITABLE_DIRS',
      '// ── Memory 控制',
    );

    expect(grantUpdate).toContain('withSendToSessionLock(sessionId');
    expect(grantUpdate).toContain('applyRemoteDirectoryGrantUpdate(axis');
    expect(grantUpdate).toContain('persist: (patch) => persistSessionFields(sessionId, patch)');
    expect(grantUpdate).toMatch(
      /terminate: \(\) => \(axis === 'extraDirs' && sess\?\.agentDeviceId && sess\.isTurnRunning\(\)\s*\? maker\.closeSessionIfCurrent\(sess, 'runtime-refresh', \{ afterCurrentTurn: true \}\)\s*: maker\.closeSession\(sessionId\)\)/,
    );
    expect(grantUpdate).toContain('markRemoteSettingPersistedInsideHandler(result.dirs)');
    expect(grantUpdate).toContain('options.remote || route?.remoteHostId');
    expect(grantUpdate).toContain('isPersistedDirectoryGrantSubset(accepted, previousDirs)');
    expect(extraDirs).toContain("applyDirectoryGrants('extraDirs'");
    expect(writableDirs).toContain("applyDirectoryGrants('writableDirs'");
    expect(writableDirs).toContain('senderId: event.sender.id');
    expect(registerSource).toContain('setGhostLibraryExtraDirSync(syncLibraryReadonlyExtraDir)');
    expect(registerSource).toContain('const persistOnly = !sess');
    expect(registerSource).toContain('await applyLibraryReadonlyExtraDir(sessionId, nextRoot)');
    expect(registerSource).toContain(
      'const storedExtraDirs = await readSessionExtraDirsFromDb(target.sessionId)',
    );
    const applyLibrary = handlerBody(
      registerSource,
      'export async function applyLibraryReadonlyExtraDir(',
      'let libraryExtraDirSyncGeneration',
    );
    expect(grantUpdate).toContain('options.replaceLibrarySlot');
    expect(grantUpdate).toContain('excludeDirectoryGrantConflictsWithSlots');
    expect(applyLibrary).toContain('fsp.realpath(root)');
    expect(applyLibrary).toContain('replaceLibrarySlot: true');
    expect(applyLibrary).toContain('applyDirectoryGrants(');
    expect(applyLibrary).toContain("'extraDirs'");
    expect(applyLibrary).toContain('{ remote: false, replaceLibrarySlot: true }');
    expect(applyLibrary).not.toContain('consumeWritableDirectoryPickerGrants');
    const syncLibrary = handlerBody(
      registerSource,
      'async function syncLibraryReadonlyExtraDir(',
      'let agentInputCoordinatorHolder',
    );
    expect(syncLibrary).toContain('listVisibleActiveSessionDirectoryGrants()');
    expect(syncLibrary).toContain('libraryExtraDirSyncTargets(');
    expect(syncLibrary).toContain('listActiveSessions()');
    expect(syncLibrary).toContain('sessionIsRemote(sessionId)');
    expect(syncLibrary).toContain(
      '!remote && grantRoot && sessionId === focused ? grantRoot : null',
    );
    // A merged caller keeps the focus snapshot its coalescing key was built from; the queued run must not re-read it.
    expect(syncLibrary).toContain('queueLibraryReadonlyExtraDirSync(grantRoot, focused)');
    expect(syncLibrary.slice(syncLibrary.indexOf('const run = async'))).not.toContain('getFocusedGhostSessionId()');
    expect(syncLibrary).toContain("return 'superseded'");
    expect(syncLibrary).not.toContain("throw new Error('library extraDirs sync superseded')");
    expect(syncLibrary).toContain(
      "throw new Error('library extraDirs not granted to focused session')",
    );
    expect(syncLibrary).toContain('if (!remote && nextRoot && sessionId === focused) throw error');
    expect(syncLibrary).toContain('libraryExtraDirSyncChain.then(run, run)');
    expect(syncLibrary).toContain('applied?.some(isLibraryExtraDirSlot)');
    expect(syncLibrary).toMatch(
      /await applyLibraryReadonlyExtraDir\(sessionId, nextRoot\);[\s\S]*if \(generation !== libraryExtraDirSyncGeneration\) return 'superseded'/,
    );
    expect(extraDirs).toContain('!isLibraryExtraDirSlot(dir)');
    expect(extraDirs).not.toContain('splitExtraDirSlots(persisted)');
    expect(extraDirs).not.toContain('[...requested, ...library]');
  });

  it.each([
    ['extraDirs', true, true, true],
    ['extraDirs', true, false, false],
    ['extraDirs', false, true, false],
    ['extraDirs', false, false, false],
    ['writableDirs', true, true, false],
    ['writableDirs', true, false, false],
    ['writableDirs', false, true, false],
    ['writableDirs', false, false, false],
  ] as const)('directory rollback termination: %s, remote=%s, running=%s, deferred=%s', (axis, remote, running, deferred) => {
    const grantUpdate = handlerBody(
      registerSource,
      'export function applyDirectoryGrants(',
      'export async function applyLibraryReadonlyExtraDir(',
    );
    // Execute the actual injected callback: writable rollback must always stop
    // immediately, while only a running remote read-only grant can wait.
    const terminateExpression = grantUpdate.match(/terminate:\s*(\(\) => \([\s\S]*?\)),\n\s*\}\);/)?.[1];
    expect(terminateExpression).toBeDefined();
    const sessionId = 'directory-rollback';
    const sess = { agentDeviceId: remote ? 'remote-device' : undefined, isTurnRunning: () => running };
    const maker = { closeSession: vi.fn(), closeSessionIfCurrent: vi.fn() };
    const terminate = new Function('axis', 'sess', 'maker', 'sessionId', `return (${terminateExpression});`)(axis, sess, maker, sessionId);
    terminate();
    if (deferred) {
      expect(maker.closeSessionIfCurrent).toHaveBeenCalledExactlyOnceWith(sess, 'runtime-refresh', { afterCurrentTurn: true });
      expect(maker.closeSession).not.toHaveBeenCalled();
    } else {
      expect(maker.closeSession).toHaveBeenCalledExactlyOnceWith(sessionId);
      expect(maker.closeSessionIfCurrent).not.toHaveBeenCalled();
    }
  });

  it('guards local user model changes before parsing input while preserving trusted internal paths', () => {
    const setModel = setModelSource();
    const ingress = setModel.indexOf('registerSessionSetModelHandler(makerSessionRegistry, {');
    expect(ingress).toBeGreaterThan(-1);
    expect(setModel.slice(0, ingress)).not.toContain('assertTrustedAppRendererEvent(');
    expect(setModel.slice(ingress)).toContain(
      'assertTrustedSender: (event) => assertTrustedAppRendererEvent(',
    );
    expect(setModel.slice(ingress)).toContain('isDeviceLinkInvoke,');
    expect(setModel).toContain('!isSupportedRuntimeEffort(selectionEffort)');
    expect(setModel).toContain("internalOptions.source !== 'user'");
    expect(registerSource).toMatch(
      /handleSetModel\(\s*sessionId,\s*model,\s*providerId,\s*undefined,\s*selection,\s*options,?\s*\)/,
    );
    expect(setModel).toMatch(/\{\s*source:\s*'user',?\s*\}/);
    expect(setModel).not.toContain('ipcMain.handle(MAKER_INVOKE.SET_MODEL, handleSetModel)');
  });

  it('passes user null effort through catalog normalization before model side effects', () => {
    const setModel = setModelSource();
    const confirmation = setModel.indexOf('const confirmedContextWindow =');
    const selectionValidation = setModel.indexOf('!isSupportedRuntimeEffort(selectionEffort)');
    const axisResolution = setModel.indexOf('const axes = resolveSessionRuntimeAxes({');
    const prepare = setModel.indexOf('prepareModelWindowSwitch(');
    const apply = setModel.indexOf('applyRuntimeSetModelChange({');

    expect(confirmation).toBeGreaterThan(-1);
    expect(confirmation).toBeLessThan(selectionValidation);
    expect(setModel).toContain(
      '!isSupportedRuntimeEffort(selectionEffort) &&\n          selectionEffort !== null',
    );
    expect(setModel).not.toContain(
      "selectionEffort === null &&\n            (internalOptions.source !== 'user' ||\n              isDeviceLinkInvoke() ||\n              confirmedContextWindow !== undefined)",
    );
    // #7449: a null wire axis must reach catalog normalization, otherwise the
    // pending selection fails again on every queued-send retry.
    expect(setModel).not.toContain('`effort "null" is unavailable for model "${model}"`');
    expect(axisResolution).toBeGreaterThan(selectionValidation);
    expect(axisResolution).toBeLessThan(prepare);
    expect(prepare).toBeLessThan(apply);
    expect(setModel).toContain(
      '!isDeviceLinkInvoke() && confirmedContextWindow === targetContextWindow',
    );
  });

  it('validates atomic user axes against the selected catalog model before side effects', () => {
    const setModel = setModelSource();
    const axisValidation = setModel.indexOf('if (atomicSelection) {');
    expect(axisValidation).toBeGreaterThan(-1);
    expect(setModel).not.toContain("if (internalOptions.source !== 'user' && atomicSelection)");
    // 用户 picker 选择按显式能力校验; 配置跟随(configStaged)带的是任务已有的
    // 档位/Fast(Fast 根本不在渠道默认里), 不是用户对目标模型的显式选择 ——
    // 目标模型不支持时轴收敛而不是拒(PR #5155 review P2)。
    expect(setModel).toContain(
      'effortExplicit:\n            (internalOptions.source === \'user\' && internalOptions.configStaged !== true) ||\n            internalOptions.effortExplicit === true',
    );
    expect(setModel).toContain(
      'fastExplicit:\n            (internalOptions.source === \'user\' && internalOptions.configStaged !== true) ||\n            internalOptions.fastExplicit === true',
    );
    expect(setModel).toContain("allowFixedEffortPlaceholder: internalOptions.source === 'user'");
    expect(axisValidation).toBeLessThan(setModel.indexOf('applyRuntimeSetModelChange({'));
    expect(axisValidation).toBeLessThan(setModel.indexOf('persistSessionFields(sessionId, patch, internalOptions.modelChoiceCommit'));
  });

  it('reconciles deferred route axes before the pending gate can wake input', () => {
    const persistRoute = handlerBody(
      pendingCredentialSwitchAssemblySource,
      'persistRoute: async (sessionId, route) => {',
      'logger: log,',
    );
    const resolveAxes = persistRoute.indexOf('const axes = resolveSessionRuntimeAxes({');
    const persist = persistRoute.indexOf(
      'const result = ports.settlementPermit ? update.run() : await update.run();',
      resolveAxes,
    );
    const commitEffort = persistRoute.indexOf('setSessionEffort(sessionId, finalEffort);', persist);
    const commitFast = persistRoute.indexOf(
      'setSessionFastMode(sessionId, finalFastMode);',
      persist,
    );
    const broadcast = persistRoute.indexOf('broadcastSessionPatched(sessionId, patch);', persist);

    expect(persistRoute).toContain('const desiredRow = await readCredentialTaskSettings(pendingDb, sessionId);');
    expect(persistRoute).toContain('assertPendingOwner();');
    expect(persistRoute).toContain('const restoringPreviousRoute =');
    expect(persistRoute).toContain('let finalEffort = restoringPreviousRoute && route.effort');
    expect(persistRoute).toContain(
      'let finalFastMode = restoringPreviousRoute && route.fastMode !== undefined',
    );
    expect(persistRoute).toContain('effortExplicit: false');
    expect(persistRoute).toContain('fastExplicit: false');
    expect(resolveAxes).toBeGreaterThan(-1);
    expect(persist).toBeGreaterThan(resolveAxes);
    expect(commitEffort).toBeGreaterThan(persist);
    expect(commitFast).toBeGreaterThan(commitEffort);
    expect(broadcast).toBeGreaterThan(commitFast);
  });

  it('commits device-link atomic axes before a rebuilt queue can wake', () => {
    const setModel = setModelSource();
    const selectionStart = setModel.indexOf('const selectionToCommit = atomicSelection;');
    const applyAxes = setModel.indexOf('await applyRuntimeSelectionAxesWithRecovery({');
    const patchEffort = setModel.indexOf('patch.effort = atomicSelection.effort;', applyAxes);
    const patchFast = setModel.indexOf('patch.fastMode = atomicSelection.fastMode;', patchEffort);
    const persistSelection = setModel.indexOf(
      'await persistSessionFields(sessionId, patch, internalOptions.modelChoiceCommit',
      patchFast,
    );
    const normalWakeGuard = setModel.indexOf(
      'if (!internalOptions.applyingPiCredentialPending && (rebuildLiveOrcaWorker || modelWindowRebuilt || atomicSelection ||',
      persistSelection,
    );
    const wakeQueue = setModel.indexOf(
      'wakeSessionInputAfterCredentialSwitch(sessionId);',
      normalWakeGuard,
    );

    expect(setModel).toContain('isDeviceLinkInvoke() ||');
    expect(setModel).toContain("(atomicSelection?.effort === null && runtimeAgentKind !== 'pi')");
    expect(setModel).toContain('!rebuildLiveOrcaWorker && !atomicSelection');
    expect(setModel).toContain('{ wake: false }');
    expect(setModel).toContain("runtimeAgentKind !== 'pi' &&");
    expect(selectionStart).toBeGreaterThan(-1);
    expect(setModel.slice(selectionStart, applyAxes)).toContain(
      'setSessionFastMode(sessionId, selectionToCommit.fastMode);',
    );
    expect(applyAxes).toBeGreaterThan(selectionStart);
    expect(patchEffort).toBeGreaterThan(applyAxes);
    expect(patchFast).toBeGreaterThan(patchEffort);
    expect(persistSelection).toBeGreaterThan(patchFast);
    expect(normalWakeGuard).toBeGreaterThan(persistSelection);
    expect(wakeQueue).toBeGreaterThan(normalWakeGuard);
  });

  it('persists a send-time renamed model inside the shared route transaction', () => {
    const setModel = setModelSource();
    expect(setModel).toContain('persistRenamedSessionModel: true');
    const persistGate = setModel.indexOf('internalOptions.persistRenamedSessionModel === true');
    const persist = setModel.indexOf('await persistSessionFields(sessionId, patch, internalOptions.modelChoiceCommit', persistGate);
    expect(persistGate).toBeGreaterThan(-1);
    expect(persist).toBeGreaterThan(persistGate);
  });

  it('uses current runtime window facts but still requires a verified target before rebuilding', () => {
    const setModel = setModelSource();
    const verifiedWindowOnly = setModel.indexOf(
      'targetContextWindow = verifiedTargetWindow ?? undefined;',
    );
    const gate = setModel.indexOf('planUserRuntimeModelSwitch({');
    const skipRebuild = setModel.indexOf('!modelSwitchPlan.skipRebuild');
    const prepare = setModel.indexOf('prepareModelWindowSwitch(');
    const apply = setModel.indexOf('applyRuntimeSetModelChange({');
    expect(verifiedWindowOnly).toBeGreaterThan(-1);
    expect(setModel).toContain('contextWindow: sessions.contextWindow,');
    expect(setModel).toContain('verifiedCurrentWindow =');
    expect(setModel).toContain('hasModelWindowContextToProtect(');
    expect(setModel).toContain("'MODEL_CONTEXT_USAGE_UNKNOWN'");
    expect(setModel).toContain("'MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN'");
    expect(setModel).toContain("'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN'");
    expect(setModel).toContain("'MODEL_WINDOW_REMOTE_REBUILD_UNSUPPORTED'");
    expect(setModel).toContain("'MODEL_WINDOW_PROTECTION_UNAVAILABLE'");
    expect(setModel).toContain("'MODEL_SWITCH_TASK_RUNNING'");
    expect(setModel).toContain("'MODEL_WINDOW_PREPARATION_IN_PROGRESS'");
    expect(registerSource).toContain(
      'function localModelWindowSwitchErrorCode(code: IpcErrorCode): IpcErrorCode',
    );
    expect(registerSource).toContain("return isDeviceLinkInvoke() ? 'PRECONDITION_FAILED' : code;");
    expect(setModel).toContain('await maker.getSessionMeta(sessionId)');
    expect(setModel).toContain(
      'internalOptions.previousPiRoute?.model ?? persistedSessionMeta?.model',
    );
    expect(setModel).not.toContain(
      'if (liveSessionBeforeRouteChange && runtimeAgentKind && runtimeRouteChanged)',
    );
    expect(setModel).not.toContain('verifiedTargetWindow ?? targetCatalogModel?.contextWindow');
    expect(setModel).not.toContain(
      'target model context window is unknown; runtime selection was not changed',
    );
    expect(setModel).not.toContain(
      'model window switch context is unknown; runtime selection was not changed',
    );
    expect(verifiedWindowOnly).toBeLessThan(gate);
    expect(gate).toBeLessThan(skipRebuild);
    expect(skipRebuild).toBeLessThan(prepare);
    expect(prepare).toBeGreaterThan(-1);
    expect(prepare).toBeLessThan(apply);
    expect(setModel).not.toContain('getAutoCompactThresholdPct');
    expect(setModel).toContain("preparation === 'busy'");
    expect(setModel).toContain('return deferLockedSelection()');
    expect(setModel).toContain("preparation === 'remote-unsupported'");
    expect(setModel).toContain('beforeClose: () => {');
    expect(setModel).toContain(
      'clearPendingCredentialSwitchForSession(sessionId, { wake: false })',
    );
    expect(setModel).toContain('sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)');
    expect(setModel).toContain('modelWindowRebuilt ||');
    expect(setModel).toContain('patch.contextWindow = targetContextWindow;');
    expect(setModel).toContain('(rebuildLiveOrcaWorker || modelWindowRebuilt || atomicSelection ||');
    expect(setModel).toContain('wakeSessionInputAfterCredentialSwitch(sessionId);');
  });

  it('restores the cold-session source provider before window evaluation even when the switch names a target provider (#3996)', () => {
    const setModel = setModelSource();
    // 目标 provider(用户要切去的来源)与源会话 provider(窗口评估所需身份)是两个
    // 独立事实。冷会话内存未 hydrate 时,即使请求显式携带目标 provider,也必须先从
    // DB 恢复源 provider,否则 currentProviderId 为 null,源模型窗口按全局 modelId
    // 反查,同名模型跨 provider 时不确定 → fail-closed 误报
    // MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN(#3996)。
    expect(setModel).not.toContain(
      'if (requestedProviderId === undefined && !hasSessionProvider(sessionId)) {',
    );
    const requested = setModel.indexOf('const requestedProviderId = normalizeSessionProviderId(');
    const restore = setModel.indexOf('if (!hasSessionProvider(sessionId)) {');
    const hydrate = setModel.indexOf('hydrateSessionProvider(sessionId, persistedProviderId);');
    const current = setModel.indexOf('const currentProviderId = internalOptions.previousPiRoute');
    // The source window is resolved in modelSwitchGateInput.ts; handleSetModel calls it.
    const catalogCurrent = setModel.indexOf('const switchWindows = resolveModelSwitchWindows({');
    expect(requested).toBeGreaterThan(-1);
    expect(restore).toBeGreaterThan(requested);
    expect(hydrate).toBeGreaterThan(restore);
    expect(current).toBeGreaterThan(hydrate);
    // 恢复出的源 provider 必须先于源窗口解析被消费;目标窗口仍由目标 provider 解析。
    expect(catalogCurrent).toBeGreaterThan(current);
    expect(setModel).toContain('currentRuntimeModel, currentProviderId, piPreview, liveCurrentWindow,');
    expect(modelSwitchGateInputSource).toContain('const catalogCurrentWindow =');
    expect(modelSwitchGateInputSource).toContain(
      'lookupVerifiedContextWindow(\n    resolveRouteWindow,\n    model,\n    targetRouteProviderId,',
    );
    expect(setModel).toContain('const targetProviderId =');
    // 停用轴准入只依赖目标路由,源 provider 的 DB 查询失败不能跳过准入
    // (只能放弃独占 pin 重裁决,#3996 review)。
    expect(setModel).not.toContain('? await assertModelRouteUsable(');
    const admission = setModel.indexOf('await assertModelRouteUsable(');
    const rerouteApply = setModel.indexOf('resolveExclusiveSetModelReroute(');
    expect(admission).toBeGreaterThan(-1);
    expect(rerouteApply).toBeGreaterThan(admission);
  });

  it('projects rebuilt zero usage and the verified window after the runtime is closed', () => {
    const coreSource = readFileSync(resolve(mainRoot, 'maker-ipc/contextRecoveryAssembly.ts'), 'utf8').replace(/\r\n?/g, '\n');
    const coreAst = ts.createSourceFile('contextRecoveryAssembly.ts', coreSource, ts.ScriptTarget.Latest, true);
    const core = coreAst.statements.find((node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === 'commitContextRecoveryWithPorts');
    if (!core) throw new Error('Shared context rebuild coordination is missing');
    const commitRebuild = core.body!.getText(coreAst).replace(/\bports\./g, '');
    expect(registerSource).toContain('commitContextRecoveryWithPorts({');
    const query = commitRebuild.indexOf('contextWindow: sessions.contextWindow,');
    const commit = commitRebuild.indexOf('commitContextRebuild(sessionId, handoff, meta)');
    const cancellation = commitRebuild.indexOf('signal?.throwIfAborted();');
    const broadcast = commitRebuild.indexOf('broadcastSessionPatched(\n        sessionId,');

    expect(query).toBeGreaterThan(-1);
    expect(commit).toBeGreaterThan(query);
    expect(cancellation).toBeGreaterThan(query);
    expect(commit).toBeGreaterThan(cancellation);
    expect(broadcast).toBeGreaterThan(commit);
    expect(commitRebuild).toContain('contextTokens: 0,');
    expect(commitRebuild).toContain('{ contextWindow: projectionContextWindow }');
    expect(commitRebuild).toContain('const ownerScope = captureDataOwnerBroadcastScope();');
    expect(commitRebuild).toContain('getCurrentDbClientSnapshot()?.clientEpoch');
    expect(commitRebuild).toContain('ownerScope,\n      );');
    expect(commitRebuild).toContain("log.warn('context rebuild card creation failed after commit'");
    expect(commitRebuild).toContain('try {\n        await createDbMessage(\n          sessionId,');

    const setModel = setModelSource();
    // The usage reading is validated in modelSwitchGateInput.ts; handleSetModel calls it.
    expect(setModel).toContain('resolveModelSwitchContextTokens(runtimeStatus, liveContextTokens)');
    expect(modelSwitchGateInputSource).toContain("typeof runtimeStatus.contextTokens === 'number'");
    expect(modelSwitchGateInputSource).toContain('runtimeStatus.contextTokens >= 0');
    const persistFinalRoute = setModel.indexOf('await persistSessionFields(sessionId, patch, internalOptions.modelChoiceCommit');
    const projectFinalWindow = setModel.indexOf(
      '// commitRebuild first projects zero usage against the still-authoritative',
    );
    expect(persistFinalRoute).toBeGreaterThan(-1);
    expect(projectFinalWindow).toBeGreaterThan(persistFinalRoute);
    expect(setModel.slice(projectFinalWindow)).toContain('contextTokens: 0,');
    expect(setModel.slice(projectFinalWindow)).toContain('contextWindow: targetContextWindow,');
    expect(setModel).toContain(
      'const routeProjectionOwnerScope = captureDataOwnerBroadcastScope();',
    );
  });

  it('omits effort from the DB patch for fixed-effort models (sessions.effort NOT NULL)', () => {
    const setModel = setModelSource();
    // 固定 effort 模型(efforts.length === 0)的运行时语义是 effort: null,但
    // sessions.effort 列是 NOT NULL——把 null 写进 DB patch 会让整个模型切换被
    // NOT NULL 约束炸掉(issue #3691)。持久化 patch 必须省略该字段,内存 store
    // 照常清 null,重启后按目标模型能力重新归一化。
    const atomicPatch = setModel.indexOf(
      'if (atomicSelection) {',
      setModel.indexOf('const patch: Record<string, unknown>'),
    );
    expect(atomicPatch).toBeGreaterThan(-1);
    const persistCall = setModel.indexOf('persistSessionFields(sessionId', atomicPatch);
    expect(persistCall).toBeGreaterThan(atomicPatch);
    const patchBlock = setModel.slice(atomicPatch, persistCall);
    expect(patchBlock).toContain('if (atomicSelection.effort !== null) {');
    expect(patchBlock).toContain('patch.effort = atomicSelection.effort;');
  });

  it('normalizes hydrated effort to the current model capability on restart', () => {
    // 重启后 DB 行里的 effort 是历史值;bootstrapSession hydrate 必须按当前模型
    // 能力归一化(固定 effort → null,可调 → 兼容档),否则旧值会作为
    // reasoningEffort 打给不支持的模型被 provider 拒绝(Greptile P1)。
    expect(registerSource).toContain(
      'resolveCompatibleSessionRuntimeEffort(hydrateModel, efRow?.effort ?? null)',
    );
  });

  it('commits user effort and Fast state only after the live runtime call succeeds', () => {
    const effort = handlerBody(
      registerWithAxisBodiesSource,
      'ipcMain.handle(MAKER_INVOKE.SET_EFFORT',
      'MAKER_INVOKE.SET_PERMISSION_MODE',
    );
    const fast = handlerBody(
      registerWithAxisBodiesSource,
      'MAKER_INVOKE.SET_FAST_MODE',
      'MAKER_INVOKE.SET_THINKING_ENABLED',
    );

    expect(effort.lastIndexOf('commit: commitEffort')).toBeGreaterThan(
      effort.indexOf('await applyRuntimeEffortWithRecovery({'),
    );
    expect(fast.lastIndexOf('commit: commitFastMode')).toBeGreaterThan(
      fast.indexOf('await sess.setFastMode(enabled);'),
    );
    for (const [body, persist, commit] of [
      [effort, 'persist: persistEffort', 'commit: commitEffort'],
      [fast, 'persist: persistFastMode', 'commit: commitFastMode'],
    ] as const) {
      expect(body).toContain('commitRuntimeAxisAfterPersistence({');
      expect(body.indexOf(persist)).toBeLessThan(body.indexOf(commit));
      expect(body).toContain('markRemoteSettingPersistedInsideHandler(remoteResponse);');
      expect(body).toContain('recoverRemoteRuntimeAxisPersistence(');
      expect(body).toContain('assertCanCommit: assertOwnerCurrent');
    }
  });

  it('cancels and publishes a deferred runtime mutation after settlement fails', () => {
    const settlement = handlerBody(
      runtimeControlSettlementSource,
      'const settlePendingSessionRuntimeControl =',
      'return settlePendingSessionRuntimeControl;',
    );
    const catchBlock = settlement.slice(settlement.indexOf('} catch (error) {'));

    expect(catchBlock).toContain(
      'cancelPendingSessionRuntimeMutation(sessionId, pending.generation)',
    );
    expect(catchBlock).toContain('await broadcastSessionRuntimeProjection(sessionId)');
    expect(catchBlock.indexOf('cancelPendingSessionRuntimeMutation')).toBeLessThan(
      catchBlock.indexOf('broadcastSessionRuntimeProjection'),
    );
    expect(catchBlock).toContain("const failureReason = 'runtime-selection-cancelled'");
    expect(catchBlock).toContain('onTurnErrorEvent(sessionId, { message: failureMessage');
    expect(catchBlock).toContain('broadcastToAllWindows(MAKER_PUSH.EVENT');
    expect(catchBlock).toContain('The previous model remains active.');
    expect(catchBlock.indexOf('broadcastSessionRuntimeProjection')).toBeLessThan(
      catchBlock.indexOf('broadcastToAllWindows(MAKER_PUSH.EVENT'),
    );
  });

  it('drops in-flight effort and Fast mutations after an owner boundary', () => {
    const effort = handlerBody(
      registerWithAxisBodiesSource,
      'ipcMain.handle(MAKER_INVOKE.SET_EFFORT',
      'MAKER_INVOKE.SET_PERMISSION_MODE',
    );
    const fast = handlerBody(
      registerWithAxisBodiesSource,
      'MAKER_INVOKE.SET_FAST_MODE',
      'MAKER_INVOKE.SET_THINKING_ENABLED',
    );

    for (const body of [effort, fast]) {
      expect(body).toContain('const runtimeOwnerEpoch = captureSessionRuntimeControlOwnerEpoch();');
      expect(body).toContain('sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)');
      expect(body).toContain('assertCanCommit: assertOwnerCurrent');
      expect(body.indexOf('assertOwnerCurrent();')).toBeLessThan(
        body.indexOf('return await apply'),
      );
    }
    // recoverRemoteRuntimeAxisPersistence, which holds this fence, moved into sessionRuntimeAxisSettings.ts.
    expect(`${registerSource}\n${runtimeAxisSettingsSource}`).toContain(
      'if (!sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) return;',
    );
  });

  // Guard tier: archive/delete and settings share the route lock. A picker may
  // stage an archived task, but automatic changes and send-time application must
  // still stop before recreating runtime state. The old guard rejected all three.
  it('allows only user picker staging on archived tasks inside the shared route lock', () => {
    const setModel = setModelSource();
    const terminalGuard = setModel.indexOf("runtimeStatus.status !== 'active'");
    expect(terminalGuard).toBeGreaterThan(setModel.indexOf('const applyLocked = async () => {'));
    expect(terminalGuard).toBeLessThan(setModel.indexOf('acceptSessionRuntimeMutation({'));
    expect(terminalGuard).toBeLessThan(setModel.indexOf('applyRuntimeSetModelChange({'));
    expect(setModel).toContain(
      'internalOptions.sessionLockHeld ? applyLocked() : withSendToSessionLock(sessionId, applyLocked)',
    );
    const archiveAdmission = setModel.slice(setModel.indexOf('const canStageArchivedSelection'), terminalGuard);
    expect(archiveAdmission).toContain("runtimeStatus.status === 'archived'");
    expect(archiveAdmission).toContain("internalOptions.source === 'user'");
    expect(archiveAdmission).toContain('!internalOptions.applyingUserSelectionOnSend');
    expect(setModel).toContain("runtimeStatus.status !== 'active' && !canStageArchivedSelection");
    expect(setModel).toContain("(!runtimeStatus.remoteHostId || canStageArchivedSelection)");
  });

  it('stages user routes before every runtime mutation and prevents remote persistence of the source route', () => {
    const body = setModelSource();
    const stage = body.search(/agentSwitchPending\.set\(sessionId, intent, \{\s*beforeMutation: internalOptions\.beforeMutation, assertSelectionCurrent: assertRuntimeOwnerCurrent,?\s*\}\)/);
    expect(stage).toBeGreaterThan(body.indexOf('assertModelRouteUsable('));
    expect(stage).toBeGreaterThan(body.indexOf('resolveSessionRuntimeAxes('));
    expect(stage).toBeLessThan(body.indexOf('prepareModelWindowSwitch('));
    expect(stage).toBeLessThan(body.indexOf('applyRuntimeSetModelChange({'));
    const early = body.slice(body.indexOf('// A picker click'), body.indexOf('const axisPatch:'));
    expect(early).toContain('!internalOptions.applyingUserSelectionOnSend');
    expect(early).toContain('pendingUntilSend: true');
    expect(early).toContain('markRemoteSettingPersistedInsideHandler(response)');
    expect(early).not.toContain('persistSessionFields(');
    expect(early).not.toContain('closeSession(');
    expect(body).toContain(
      "internalOptions.source === 'user' && agentSwitchPending.get(sessionId)?.sameAgentSelection",
    );
  });

  it('carries the Pi thinking intent through every staged selection replay', () => {
    const body = setModelSource();
    const early = body.slice(body.indexOf('// A picker click'), body.indexOf('const axisPatch:'));
    // 点选暂存：intent 必须带上思考意图，否则发送时回放会丢档位。
    expect(early).toContain('{ thinking: atomicSelection.thinking }');
    // 发送回放 / deferred 结算另两条重建链也不能丢。
    expect(registerWithRuntimeSelectionSource).toContain('{ thinking: intent.thinking }');
    expect(runtimeControlSettlementSource).toContain('{ thinking: pending.thinking }');
    expect(
      registerWithRuntimeSelectionSource.split('{ thinking: atomicSelection.thinking }').length,
    ).toBeGreaterThanOrEqual(3);
    // 回合中延期（deferLockedSelection）的两条登记都要暂存思考意图：只靠结算侧回放
    // pending.thinking 不够，登记时不写就恒为 undefined，原症状会在「回合中切模」
    // 场景原样复现。
    const defer = body.slice(
      body.indexOf('const deferLockedSelection = async () =>'),
      body.indexOf('if (runtimeStatus.remoteHostId && isSessionInTurn(sessionId)) {'),
    );
    expect(defer).toContain('acceptSessionRuntimeMutation({');
    expect(defer).toContain('deferSessionRuntimeAxisMutation({');
    expect(
      defer.split('{ thinking: atomicSelection.thinking }').length - 1,
    ).toBeGreaterThanOrEqual(2);
    // 非 Pi 引擎绝不能收到 thinkingEnabled（只有 Pi 的 set_model 会消费它）。
    expect(registerWithRuntimeSelectionSource).toContain(
      "runtimeAgentKind === 'pi' && atomicSelection?.thinking !== undefined",
    );
    // 提交写入镜像后同步本机 renderer 记忆：renderer 的全量快照才会带上该选择，
    // 镜像里的钉子得以撤销（否则会长期压住被控端后来的显式改动）。
    // register.ts passes the moved closure to the agent switch deps.
    expect(handlerBody(registerSource, 'const agentSwitchDeps:', 'bootstrapSwitchedSession:'))
      .toContain('rememberThinkingIntent: createRememberThinkingIntent({ broadcastToAllWindows }),');
    const rememberThinking = handlerBody(
      agentSwitchDepsCoreSource,
      'export function createRememberThinkingIntent(',
      '\n  };\n}',
    );
    expect(rememberThinking).toContain(
      'setThinkingEnabledInMemory(agentKind, providerId, model, thinking)',
    );
    expect(rememberThinking).toContain('DRAFT_PREF_APPLY');
  });

  it('only relinks retained cross-host writers without rewriting native history', () => {
    const body = setModelSource();
    expect(body).toContain('requiresCodexThreadRelink: () => maker.requiresCodexThreadHostTransfer(');
    expect(body).toContain('...(canTransferThread ? {');
    expect(body).toContain('relinkCodexProviderThread(');
    expect(body).toContain('stripEncryptedReasoning: false');
    expect(body).toContain('commitCodexThreadTransfer(transferDb!.client, sourceSnapshot');
    expect(body).toMatch(/if \(result\.persistedRoute === true && isDeviceLinkInvoke\(\)\) \{\s*markRemoteSettingPersistedInsideHandler\(response\);/);
    expect(body).toContain('getCurrentDbClientSnapshot()?.clientEpoch !== transferDb.clientEpoch');
    expect(body).not.toContain('prepareNativeSessionRecovery(');
    expect(body).toContain('codexAuthInjection: getCodexProxyAuthInjectionState()');
    expect(body).toContain('confirmedTargetPressure:');
    // Saved automation routes accept the documented smaller-window handoff;
    // Agent catalog refreshes must still request confirmation.
    expect(body).toContain('internalOptions.applyingUnattendedSelection === true && localWindowRebuild');
    expect(body.match(/\| unattendedWindowRebuild \|\|/g)).toHaveLength(2);
    // Node Host uses the same scheduler port; dropping this internal option there
    // would reintroduce the unattended confirmation failure on the Host path.
    expect(hostRuntimeSelectionSource).toContain(
      "...(options?.applyingUnattendedSelection ? { applyingUnattendedSelection: true } : {}),",
    );
    expect(body).toContain('internalOptions.applyingUserSelectionOnSend === true');
    expect(body).toContain('if (atomicSelection.effort !== null)');
    // The agent switch deps' selectSameAgentModel (register.ts binds it from this file).
    expect(runtimeSelectionLandingSource).toContain(
      'sessionLockHeld: true, applyingUserSelectionOnSend: applyNow',
    );
  });

  // Regression: desktop persisted effort before the rejected runtime IPC, while
  // Mobile rejected the whole action. Archived axes must acknowledge persistence
  // without restoring the runtime stores cleared by archive cleanup.
  it('saves archived effort and Fast without recreating runtime state, and rejects deleted tasks', () => {
    const effort = handlerBody(
      registerWithAxisBodiesSource,
      'ipcMain.handle(MAKER_INVOKE.SET_EFFORT',
      'MAKER_INVOKE.SET_PERMISSION_MODE',
    );
    const fast = handlerBody(
      registerWithAxisBodiesSource,
      'MAKER_INVOKE.SET_FAST_MODE',
      'MAKER_INVOKE.SET_THINKING_ENABLED',
    );
    for (const [body, commit, persist] of [
      [effort, 'commit: commitEffort', 'persistEffort'],
      [fast, 'commit: commitFastMode', 'persistFastMode'],
    ] as const) {
      const terminalGuard = body.indexOf("runtimeStatus.status !== 'active'");
      expect(terminalGuard).toBeGreaterThan(-1);
      expect(terminalGuard).toBeLessThan(body.indexOf(commit));
      expect(body.indexOf('.select({ status: sessions.status })')).toBeLessThan(terminalGuard);
      expect(body).toContain('return withSendToSessionLock(sessionId');
      expect(body).toContain("runtimeStatus.status !== 'active' && runtimeStatus.status !== 'archived'");
      const archiveStart = body.indexOf("if (runtimeStatus.status === 'archived')");
      expect(archiveStart).toBeGreaterThan(body.indexOf('if (isUserPendingAgentSwitchIntent(userIntent))'));
      const archiveEnd = body.indexOf('const livePatch:', archiveStart);
      const archive = body.slice(archiveStart, archiveEnd);
      expect(archive).toContain(`await ${persist}();`);
      expect(archive).toContain('return remoteResponse;');
      expect(archive).not.toContain('setSession');
      expect(archive).not.toContain('recordUserSessionRuntime');
      expect(archiveStart).toBeLessThan(body.indexOf('const sess = maker.getSession'));
    }
  });

  it('retains runtime state across process closes and clears it at task lifecycle boundaries', () => {
    const closeBoundary = handlerBody(
      registerSource,
      'const sessionBindings = createSessionBindingLifecycle',
      'export function wireSessionToIpc',
    );
    const terminalCleanup = handlerBody(
      runtimeProjectionSource,
      'export function createSessionRuntimeCleanup(',
      '\n}\n',
    );

    expect(closeBoundary).not.toContain('clearSessionRuntimeControlState(session.id);');
    expect(terminalCleanup).toContain('clearSessionRuntimeControlState(sessionId);');
    expect(terminalCleanup).toContain('clearSessionProvider(sessionId);');
    expect(terminalCleanup).toContain('setSessionEffort(sessionId, null);');
    expect(terminalCleanup).toContain('setSessionFastMode(sessionId, false);');
  });

  it('preserves the exact auto-resume attempt across a fallback route rebuild', () => {
    expect(registerSource).toContain(
      'const pendingSessionRuntimeFallbackRebuilds = new WeakMap<Session, number>();',
    );
    expect(runtimeFallbackSource).toContain(
      'pendingSessionRuntimeFallbackRebuilds.set(runtimeSession, attemptToken);',
    );
    expect(autoResumeHooksSource).toContain(
      'pendingSessionRuntimeFallbackRebuilds.delete(fallbackRebuildSession);',
    );
    expect(registerSource).toContain(
      'shouldPreserveSessionRuntimeFallbackAutoResume(session, closeReason)',
    );
    expect(registerSource).toContain('autoResumeBookkeeping.hasLiveSchedule(session.id, attemptToken)');
    expect(autoResumeHooksSource).toContain(
      'decision.episodeAttempt,\n                  decision.attemptToken,',
    );
    expect(runtimeFallbackSource).toContain('isRemoteModelSwitchRouteChangeError(error)');
    expect(runtimeFallbackSource).toContain(
      'automatic session runtime fallback rebuilding frozen remote route',
    );
    expect(runtimeFallbackSource).toContain(
      'await withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId));',
    );
    expect(runtimeFallbackSource).toContain('result = await applyCandidate();');
  });

  it('fails closed when non-UI runtime selection requires model-window confirmation', () => {
    expect(registerSource).toContain('setSessionRuntime: createSessionControlRuntimeWriter({');
    const setRuntime = runtimeWriterSource;
    const setRuntimeGuard = setRuntime.indexOf(
      'if (runtimeSelectionRequiresModelWindowConfirmation(response))',
    );
    const setRuntimeSuccess = setRuntime.indexOf(
      'const control = getSessionRuntimeControlSnapshot(targetSessionId);',
    );
    expect(setRuntimeGuard).toBeGreaterThan(-1);
    expect(setRuntimeGuard).toBeLessThan(setRuntimeSuccess);
    expect(setRuntime.slice(setRuntimeGuard, setRuntimeSuccess)).toContain('ok: false');
    expect(setRuntime.slice(setRuntimeGuard, setRuntimeSuccess)).toContain(
      "errorCode: 'ROUTE_UNAVAILABLE'",
    );
    expect(setRuntime.slice(setRuntimeGuard, setRuntimeSuccess)).toContain(
      'runtime selection was not changed',
    );

    // The fallback is in sessionRuntimeFallback.ts; register.ts assembles it.
    expect(registerSource).toContain('const maybeApplySessionRuntimeFallback = createSessionRuntimeFallback<Session>({');
    const fallback = handlerBody(
      runtimeFallbackSource,
      'export function createSessionRuntimeFallback',
      '\n}\n',
    );
    const fallbackGuard = fallback.indexOf(
      'if (runtimeSelectionRequiresModelWindowConfirmation(result))',
    );
    const fallbackSuccess = fallback.indexOf(
      "log.info('automatic session runtime fallback evaluated'",
    );
    expect(fallbackGuard).toBeGreaterThan(-1);
    expect(fallbackGuard).toBeLessThan(fallbackSuccess);
    expect(fallback).toContain('blockAutoResumeForModelWindowConfirmation = true;');
    expect(fallback).toContain('if (blockAutoResumeForModelWindowConfirmation) {');
    expect(fallback).toContain(
      'pendingSessionRuntimeFallbackRebuilds.delete(runtimeSession);\n        throw error;',
    );
  });

  it('fences atomic model axis settlement after an owner boundary', () => {
    const setModel = setModelSource();
    expect(setModel).toContain('const assertRuntimeOwnerCurrent = (): void => {');
    expect(setModel).toContain('assertCanCommit: assertRuntimeOwnerCurrent,');

    const retainedRecovery = handlerBody(
      setModel,
      'const reconcileRetainedLiveProfile = async (): Promise<void> => {',
      'const transferDb = getCurrentDbClientSnapshot();',
    );
    const capabilityLookup = retainedRecovery.indexOf(
      'const retainedProviders = await getDesktopProviderService().listProviders({',
    );
    const postLookupOwnerFence = retainedRecovery.indexOf(
      'if (!sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) {',
      capabilityLookup,
    );
    const firstRecoveredStoreWrite = retainedRecovery.indexOf(
      'setSessionProvider(sessionId, retainedProfile.providerId);',
    );
    expect(capabilityLookup).toBeGreaterThan(-1);
    expect(postLookupOwnerFence).toBeGreaterThan(capabilityLookup);
    expect(postLookupOwnerFence).toBeLessThan(firstRecoveredStoreWrite);
  });

  it('clears fixed-effort overrides from lazy bootstrap and the bridge effort store', () => {
    // bootstrapSession starts on the override through the shared step in sessionRuntimeControl.ts.
    expect(registerSource).toContain('const runtimeOverride = applySessionRuntimeOverrideForStart(o, groupDecidesSource);');
    expect(runtimeControlSource).toContain('o.effort = runtimeOverride.effort ?? undefined;');
    expect(registerWithRuntimeSelectionSource).toContain('setSessionEffort(session.id, runtimeOverride.effort);');
    expect(registerWithRuntimeSelectionSource).toContain('setSessionEffort(sessionId, selectionToCommit.effort);');
  });

  it('keeps explicit provider null and fixed-effort null through runtime settlement', () => {
    expect(registerWithRuntimeSelectionSource).toMatch(
      /effectiveProviderId === null\s*\? null\s*: \(normalizeSessionProviderId\(effectiveProviderId\) \?\? currentProviderId\)/,
    );
    expect(runtimeControlSettlementSource).toContain('effort: pending.profile.effort,');
    expect(registerWithRuntimeSelectionSource).toContain('effort: selected.effort, fastMode: selected.fastMode');
    expect(runtimeWriterSource).toContain('effort: next.effort, fastMode: next.fastMode');
  });

  it('projects runtime state into shared session snapshots and patch notifications', () => {
    expect(registerSource).toContain('setSessionRuntimeProjector(createSessionRuntimeProjector({');
    expect(runtimeProjectionSource).toContain('  return (session) => {');
    expect(registerSource).toContain('setSessionRuntimeCleanup(createSessionRuntimeCleanup({');
    expect(registerSource).toContain('broadcastSessionRuntimeProjection(sessionId');
    expect(runtimeProjectionSource).toContain('projectSessionRuntimeControl(session.id');
    expect(runtimeControlSource).toContain('runtimeEffective: effective');
    expect(runtimeControlSource).toContain('runtimePending: control.pending');
    expect(runtimeControlSource).toContain("effort: effective.effort ?? '',");
  });
  // persists Pi runtime-verified windows without catalog replacement: covered by the executable sessionEventPipeline tests.

  it('counts fallback eligibility across the whole interrupted-turn episode', () => {
    expect(autoResumeHooksSource).toContain(
      'decision.episodeAttempt,\n                  decision.attemptToken,',
    );
  });

  it('records failed fallback routes without allowing stale owner work to mutate state', () => {
    // The fallback is in sessionRuntimeFallback.ts; register.ts assembles it.
    expect(registerSource).toContain('const maybeApplySessionRuntimeFallback = createSessionRuntimeFallback<Session>({');
    const fallback = handlerBody(
      runtimeFallbackSource,
      'export function createSessionRuntimeFallback',
      '\n}\n',
    );
    expect(fallback).toContain(
      'const runtimeOwnerEpoch = captureSessionRuntimeControlOwnerEpoch();',
    );
    expect(fallback).toContain(
      'if (!sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) return;',
    );
    expect(fallback).toContain('await withSendToSessionLock(sessionId, async () => {');
    expect(fallback).toContain("if (runtimeStatus?.status !== 'active') return;");
    expect(fallback).toContain('recordFailedSessionRuntimeFallbackCandidate(');
    // The committed-switch regression exercises the generation used to advance candidates.
  });

  it('rehydrates a cold Pi runtime before model-window assessment', () => {
    // register.ts still binds it before the agent switch deps; the binding's text is in the moved file.
    expect(handlerBody(
      registerSource,
      'const rehydrateColdPiRuntimeForWindowVerification = createColdPiRehydrationBinding({',
      'const agentSwitchDeps:',
    )).toContain('readSessionExtraDirsFromDb, bootstrapSession,');
    const rehydrate = handlerBody(
      coldPiRehydrationBindingSource,
      'const rehydrateColdPiRuntimeForWindowVerification = createColdPiRehydrationForWindowVerification({',
      '  return rehydrateColdPiRuntimeForWindowVerification;',
    );
    const rolloverWiring = handlerBody(
      registerSource,
      'contextOverflowRolloverHolder = createContextOverflowRollover({',
      // The service is assembled through pendingCredentialSwitchAssembly.ts at the same place.
      'const pendingCredentialSwitchService = createPendingCredentialSwitchService({',
    );

    // The flow itself lives in coldPiRehydration.ts so its failure paths can be executed
    // in unit tests (#5508); register.ts only wires DB, probe and bootstrap into it.
    expect(coldPiRehydrationSource).toContain("row.agentKind !== 'pi'");
    expect(rehydrate).toContain('resumeSessionId: row.sdkSessionId');
    expect(rehydrate).toContain('bootstrapSession: (createOpts) => bootstrapSession(createOpts)');
    expect(rehydrate).toContain('checkWorkDirExists(sessionId, workingDir, agentKind, remoteHostId)');
    expect(rehydrate).not.toContain('.send(');
    expect(rolloverWiring).toContain('rehydrateColdPiRuntimeForWindowVerification,');

    const setModel = setModelSource();
    const rehydrateCall = setModel.indexOf(
      'await rehydrateColdPiRuntimeForWindowVerification(sessionId)',
    );
    const apply = setModel.indexOf('await applyRuntimeSetModelChange({');
    expect(rehydrateCall).toBeGreaterThan(-1);
    expect(rehydrateCall).toBeLessThan(apply);
    // The user-facing message is assembled by the diagnostics helper (#5508); the
    // established prefix still lives there so copy and remote clients keep matching.
    expect(setModel).toContain('reportColdPiRehydrationFailure(');
    expect(coldPiRehydrationFailureSource).toContain('Pi current runtime could not be verified');
  });

  it('surfaces why a cold Pi rehydration failed instead of swallowing the error (#5508)', () => {
    // Every fail-closed branch carries a category (executed for real in
    // coldPiRehydration.test.ts); probe/lookup/options/bootstrap stages keep their cause.
    for (const category of ['session-row-missing', 'not-local-pi', 'native-session-missing', 'working-dir-missing']) {
      expect(coldPiRehydrationSource).toMatch(new RegExp(`new ColdPiRehydrationError\\(\\s*'${category}'`));
    }
    for (const category of ['session-lookup-failed', 'working-dir-probe-failed', 'session-options-failed', 'bootstrap-failed']) {
      expect(coldPiRehydrationSource).toMatch(new RegExp(`stage\\(\\s*'${category}'`));
    }
    expect(coldPiRehydrationSource).not.toContain('throw new Error(');
    expect(coldPiRehydrationSource).toContain('{ cause: error }');

    const setModel = setModelSource();
    const rehydrateCall = setModel.indexOf('await rehydrateColdPiRuntimeForWindowVerification(sessionId)');
    const catchBlock = setModel.slice(rehydrateCall, setModel.indexOf('rehydratedColdPiRuntime = liveSessionBeforeRouteChange;'));
    expect(catchBlock).toContain('} catch (error) {');
    expect(catchBlock).not.toContain('} catch {');
    // Only the "not live after bootstrap" case still goes through the fail-closed
    // reporter, which logs the full reason and throws the IPC error with a safe detail.
    // The rehydration catch itself degrades and continues (dead stored route must not
    // dead-lock the session); the full reason stays in the main log.
    expect(catchBlock.match(/reportColdPiRehydrationFailure\(/g)).toHaveLength(1);
    expect(catchBlock).toContain("new ColdPiRehydrationError('runtime-not-live'");
    expect(catchBlock).toContain('log,');
    expect(catchBlock).toContain('throwIpcError,');
    expect(catchBlock).toContain("coldPiRehydrationOutcome === 'fail-closed'");
    // The error code and fail-closed outcome remain only for the non-degrade branch.
    expect(catchBlock.match(/localModelWindowSwitchErrorCode\('MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN'\)/g)).toHaveLength(1);

    // Raw reasons (which may carry local paths or stderr) stay in the main log; the IPC
    // message only carries the category and the name/code-based detail.
    const fieldsStart = coldPiRehydrationFailureSource.indexOf('function logColdPiRehydrationFields(');
    expect(fieldsStart).toBeGreaterThan(-1);
    const fields = coldPiRehydrationFailureSource.slice(fieldsStart);
    expect(fields).toContain('reason: failure.reason');
    expect(fields).toContain('COLD_PI_REHYDRATION_DEGRADED_LOG_MESSAGE');
    const reporterStart = coldPiRehydrationFailureSource.indexOf('export function reportColdPiRehydrationFailure(');
    expect(reporterStart).toBeGreaterThan(-1);
    const reporter = coldPiRehydrationFailureSource.slice(reporterStart);
    expect(reporter).toContain('coldPiRehydrationFailureMessage(failure)');
    const messageBuilder = handlerBody(
      coldPiRehydrationFailureSource,
      'export function coldPiRehydrationFailureMessage(',
      'export interface ColdPiRehydrationFailureContext',
    );
    expect(messageBuilder).toContain('failure.detail');
    expect(messageBuilder).not.toContain('failure.reason');
  });

  it('keeps the model switch alive when cold Pi rehydration fails (dead stored route)', () => {
    const setModel = setModelSource();
    // 存量 BYOM 路由已死（provider 被删/不再提供该模型）时冷启动 bootstrap 必然
    // fail-closed 失败；恢复失败若拒绝切模，发送与切模互相锁死（会话永久卡死）。
    // catch 必须降级：只记日志，并与「跳过核实」同款语义置位，让目标路由由下一次
    // 发送懒创建；闸门对未知当前窗口 fail-open 放行热切。
    const rehydrateCall = setModel.indexOf('await rehydrateColdPiRuntimeForWindowVerification(sessionId)');
    const postRehydrate = setModel.indexOf(
      'liveSessionBeforeRouteChange = maker.getSession(sessionId);',
      rehydrateCall,
    );
    expect(rehydrateCall).toBeGreaterThan(-1);
    expect(postRehydrate).toBeGreaterThan(rehydrateCall);
    const catchOnly = setModel.slice(rehydrateCall, postRehydrate);
    expect(catchOnly).toContain('} catch (error) {');
    expect(catchOnly).toContain('logColdPiRehydrationFailure({ log }, coldPiFailureContext, error);');
    expect(catchOnly).toContain('coldPiRouteWithoutLiveWindowCheck = true;');
    expect(catchOnly).not.toContain('throwIpcError');
    expect(catchOnly).not.toContain('reportColdPiRehydrationFailure');
  });

  it('skips the cold Pi window rehydration when the live usage leaves the target headroom', () => {
    const setModel = setModelSource();
    // 冷启动核实(2~3s)必须经预检：目标窗口对**已知占用**有余量时不再拉起运行时，
    // 路由照常落定、下一次发送按目标窗口懒重建；danger/overflow 仍走原核实路径。
    const pressurePreflight = setModel.indexOf('shouldSkipColdPiWindowRehydration({');
    const rehydrate = setModel.indexOf(
      'await rehydrateColdPiRuntimeForWindowVerification(sessionId)',
    );
    expect(pressurePreflight).toBeGreaterThan(-1);
    expect(pressurePreflight).toBeLessThan(rehydrate);
    // 占用只能取 runtime 关闭时固化的 live 读数：sessions.context_tokens 可能因
    // 中断 / 崩溃低报，拿它判「有余量」会绕过缩窗交接（Greptile P1）。
    const liveUsageRead = setModel.indexOf('getSessionLastLiveUsage(sessionId)');
    expect(liveUsageRead).toBeGreaterThan(-1);
    expect(liveUsageRead).toBeLessThan(pressurePreflight);
    // 预算必须在预检之前读到，且预检比较的目标窗口必须带预算：否则小预算任务会拿
    // 目录默认大窗证明「有余量」，跳过冷启动核实和切换后的最终窗口校验，既有上下文
    // 直接落进过载窗口（Greptile P1，2026-09-22）。
    const budgetRead = setModel.indexOf('await readStoredSessionContextWindowBudget(sessionId)');
    const targetWindowResolve = setModel.indexOf('const coldPiTargetContextWindow');
    expect(budgetRead).toBeGreaterThan(-1);
    expect(budgetRead).toBeLessThan(targetWindowResolve);
    expect(targetWindowResolve).toBeLessThan(pressurePreflight);
    expect(
      setModel.slice(targetWindowResolve, pressurePreflight).includes('sessionContextWindowBudget'),
    ).toBe(true);
    // 预算只读一次，预检与后续的缩窗闸门共用同一个值（同一锁内不可能变化）。
    expect(
      setModel.split('await readStoredSessionContextWindowBudget(sessionId)').length - 1,
    ).toBe(1);
    expect(setModel).toContain('set-model: skipped cold Pi window verification');
    expect(setModel).toContain('coldPiRouteWithoutLiveWindowCheck = true;');
    // 终态活进程核验必须同步跳过，否则只是换成 'Pi target runtime could not be verified'。
    const finalBlockStart = setModel.indexOf('const piSessionAfterRouteChange =');
    const finalVerification = setModel.indexOf(
      'Pi target runtime could not be verified',
      finalBlockStart,
    );
    expect(finalBlockStart).toBeGreaterThan(-1);
    expect(finalVerification).toBeGreaterThan(finalBlockStart);
    expect(setModel.slice(finalBlockStart, finalVerification)).toContain(
      '!coldPiRouteWithoutLiveWindowCheck',
    );
    // 固化点：每个会话关闭时先记 live 用量，再走关闭清理。
    const closeCaptureLine = 'rememberSessionLastLiveUsage(session.id, session.getUsageSnapshot?.());';
    const closeCapture = registerSource.indexOf(closeCaptureLine);
    const closeHook = registerSource.indexOf(
      'finalizeClosedSession: (session: WiredSession, context) => {',
    );
    expect(closeCapture).toBeGreaterThan(-1);
    expect(closeHook).toBeGreaterThan(-1);
    expect(closeCapture).toBeGreaterThan(closeHook);
    expect(closeCapture - closeHook).toBeLessThan(600);
  });

  it('closes a cold Pi runtime when route persistence fails after rehydrate', () => {
    const setModel = setModelSource();
    const rehydrate = setModel.indexOf(
      'await rehydrateColdPiRuntimeForWindowVerification(sessionId)',
    );
    const captureRuntime = setModel.indexOf(
      'rehydratedColdPiRuntime = liveSessionBeforeRouteChange;',
      rehydrate,
    );
    const persist = setModel.indexOf('await persistSessionFields(sessionId, patch, internalOptions.modelChoiceCommit');
    const persistenceFailure = setModel.indexOf('catch (persistenceError)', persist);
    const persistenceRethrow = setModel.indexOf('throw persistenceError;', persistenceFailure);
    const rollback = setModel.slice(
      persistenceFailure,
      persistenceRethrow + 'throw persistenceError;'.length,
    );
    const restoreControlStores = setModel.slice(
      setModel.indexOf('const restoreControlStores ='),
      setModel.indexOf('const closeRejectedPiRuntime ='),
    );
    const restoreStores = rollback.indexOf('restoreControlStores();');
    const closeRuntime = rollback.indexOf(
      'await withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId));',
    );

    expect(rehydrate).toBeGreaterThan(-1);
    expect(captureRuntime).toBeGreaterThan(rehydrate);
    expect(captureRuntime).toBeLessThan(persist);
    expect(rollback).toContain(
      "(result.status !== 'deferred' && previousRuntime.hadLiveSession) ||",
    );
    expect(rollback).toContain('rehydratedColdPiRuntime !== undefined;');
    expect(restoreStores).toBeGreaterThan(-1);
    expect(closeRuntime).toBeGreaterThan(restoreStores);
    expect(restoreControlStores).toContain(
      'setSessionProvider(sessionId, previousRuntime.providerId);',
    );
    expect(restoreControlStores).toContain('setSessionEffort(sessionId, previousRuntime.effort);');
    expect(restoreControlStores).toContain(
      'setSessionFastMode(sessionId, previousRuntime.fastMode);',
    );
    expect(rollback).not.toContain('.send(');
    expect(rollback).toContain('throw persistenceError;');
  });

  it('rejects only remote rebuild pressure before applying the runtime model', () => {
    const setModel = setModelSource();

    expect(setModel).not.toContain('CONTROLLER_CAPABILITY_MODEL_WINDOW_CONFIRMATION_V1');
    expect(deviceLinkHostSource).not.toContain(
      'CONTROLLER_CAPABILITY_MODEL_WINDOW_CONFIRMATION_V1',
    );
    const gate = setModel.indexOf('planUserRuntimeModelSwitch({');
    const remotePressureRejection = setModel.indexOf(
      'remote model-window rebuild is unsupported; runtime selection was not changed',
      gate,
    );
    const apply = setModel.indexOf('await applyRuntimeSetModelChange({');
    expect(gate).toBeGreaterThan(-1);
    expect(setModel).toContain("modelSwitchPlan.outcome === 'reject'");
    expect(setModel.replace(/\s+/g, ' ')).toContain(
      "isRemote: !!runtimeStatus.remoteHostId || modelSelectionOrigin === 'scoped' || (!ownerWindowRebuild && !internalOptions.applyingUserSelectionOnSend && isDeviceLinkInvoke())",
    );
    expect(remotePressureRejection).toBeGreaterThan(gate);
    expect(remotePressureRejection).toBeLessThan(apply);
    expect(setModel).toContain(
      'remote model-window confirmation is unsupported; runtime selection was not changed',
    );
    expect(setModel).toContain('!isDeviceLinkInvoke() && confirmedContextWindow ===');
    expect(setModel).toContain(
      "runtimeAgentKind !== 'pi' &&\n          confirmedContextWindow !== targetContextWindow",
    );
    // #6509: 确认窗口与核实目标不一致时（目标未知或目录刷新后已变化），重放同一条确认永远不会成功。
    // 必须给出可操作的窗口错误码，发送边界才能停止重放同一条挂起意图；这里守住这个映射，
    // 防止退回成一律 INVALID_PARAMS。
    expect(setModel).toContain("'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN',");
    expect(setModel).toContain(
      'confirmed context window ${confirmedContextWindow} does not match the verified target window ${targetContextWindow ?? \'unknown\'} for model "${model}"',
    );
    expect(setModel).not.toContain('confirmedContextWindow > targetContextWindow');
  });

  it('fails closed before switching a busy or unverifiable cold remote Pi runtime', () => {
    const setModel = setModelSource();
    const apply = setModel.indexOf('await applyRuntimeSetModelChange({');

    expect(setModel.indexOf('return deferLockedSelection()')).toBeLessThan(apply);
    expect(setModel.indexOf('cold remote Pi runtime cannot verify the target window')).toBeLessThan(
      apply,
    );
    expect(setModel).toContain("runtimeAgentKind === 'pi' && (runtimeRouteChanged || piConfigurationRefresh)");
    expect(setModel).not.toContain('busy Pi task cannot change runtime selection');
    expect(setModel).toContain('finalPiWindow < verifiedCurrentWindow!');
    expect(setModel).not.toContain('finalPiWindow < targetContextWindow');
    expect(setModel).toContain('internalOptions.previousPiRoute.providerId');
    expect(setModel).toContain('setSessionProvider(sessionId, internalOptions.previousPiRoute.providerId)');
    expect(setModel).toContain('coldPiRouteWithoutLiveWindowCheck = true');
  });

  it('names the failing check when the remote owner window gate refuses a selection', () => {
    const setModel = setModelSource();
    const gate = setModel.indexOf('describeModelWindowGateFailure({');
    const refusal = setModel.indexOf('model window gate refused the runtime selection');

    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(setModel.indexOf('await applyRuntimeSetModelChange({'));
    expect(refusal).toBeGreaterThan(gate);
    // Guard-tier wiring contract: the gate lives in a closure too large to invoke in isolation.
    // If the refusal stops going through describeModelWindowGateFailure, remote owners are back to
    // an unactionable "could not be verified" with nothing in the log. Fixed prefixes: existing
    // copy and log matching depend on them.
    expect(setModel).toContain("'Pi final context window could not be verified'");
    expect(setModel).toContain("'target context window or current usage could not be verified'");
    expect(setModel).toContain('(${windowGateFailure.category}: ${windowGateFailure.detail}); runtime selection was not changed`');
    expect(setModel).not.toMatch(/could not be verified; runtime selection was not changed'/);
  });

  it('switches and verifies Pi before deciding whether the actual window needs rebuild', () => {
    const setModel = setModelSource();
    const apply = setModel.indexOf('await applyRuntimeSetModelChange({');
    const closeRecovery = setModel.indexOf('const closeRejectedPiRuntime =');
    const finalWindow = setModel.indexOf('const finalPiWindow =');
    const finalWindowEnd = setModel.indexOf('if (atomicSelection) {', finalWindow);
    const runtimeCommit = setModel.indexOf('let generation: number;');
    const finalPreparation = setModel.indexOf('let finalPreparation:');
    const smallerFinalWindow = setModel.indexOf('finalPiWindow < currentContextWindow');
    const preflightPreparation = setModel.indexOf(
      'preparation = await contextOverflowRolloverHolder.prepareModelWindowSwitch(',
    );

    expect(preflightPreparation).toBeGreaterThan(-1);
    expect(preflightPreparation).toBeLessThan(apply);
    expect(closeRecovery).toBeGreaterThan(-1);
    expect(closeRecovery).toBeLessThan(finalWindow);
    expect(finalWindow).toBeGreaterThan(apply);
    expect(finalWindow).toBeLessThan(runtimeCommit);
    expect(setModel.match(/await closeRejectedPiRuntime\(/g)).toHaveLength(5);
    expect(finalWindowEnd).toBeGreaterThan(finalWindow);
    expect(setModel.slice(finalWindow, finalWindowEnd)).not.toContain(
      'await withRehydrateCloseSuppressed',
    );
    expect(setModel).toContain('restoreControlStores,');
    expect(setModel).toContain('failed to close Pi after rejected final-window selection');
    expect(setModel).toContain('assertRuntimeClosed: () => {');
    expect(setModel).toContain('if (maker.getSession(sessionId)) {');
    expect(setModel).toContain(
      'rejected Pi runtime could not be closed; runtime selection was not changed',
    );
    expect(setModel).toContain('recheckTargetPressure: true');
    expect(setModel).toContain("finalPreparation === 'confirmation-required'");
    expect(setModel).toContain('contextWindowConfirmationRequired: finalPiWindow');
    expect(setModel).toContain('contextTokensForConfirmation: finalPressureContextTokens');
    expect(setModel).toContain('finalPressureContextTokens = contextTokens');
    expect(setModel).toContain('runtimeRouteChanged || piConfigurationRefresh || confirmedContextWindow !== undefined');
    expect(setModel).toContain('targetContextWindow = finalPiWindow');
    expect(setModel).toContain('orcaRemoteLead: sessions.orcaRemoteLead');
    expect(setModel).toMatch(
      /if \(!isDeviceLinkInvoke\(\) && runtimeAgentKind === 'pi' &&\s*!runtimeStatus\.orcaRole && !parseOrcaRemoteLead\(runtimeStatus\.orcaRemoteLead\)\) \{\s*targetContextWindow = confirmedContextWindow \?\? targetContextWindow;/,
    );
    expect(setModel).toContain('planUserRuntimeModelSwitch({');
    expect(setModel).not.toContain(
      "runtimeAgentKind !== 'pi' || isDeviceLinkInvoke() || !!runtimeStatus.remoteHostId",
    );
    const finalRemotePressureRejection = setModel.indexOf(
      'remote model-window confirmation is unsupported; runtime selection was not changed',
      finalWindow,
    );
    expect(finalRemotePressureRejection).toBeGreaterThan(finalWindow);
    expect(setModel).toContain(
      'targetContextWindow = confirmedContextWindow ?? targetContextWindow',
    );
    expect(setModel).toContain('confirmedContextWindow === targetContextWindow');
    expect(setModel).toContain('confirmedContextWindow === finalPiWindow');
    expect(finalPreparation).toBeGreaterThan(smallerFinalWindow);
    expect(setModel).toContain("finalPreparation === 'rebuilt'");
    expect(setModel).toContain("finalPreparation === 'remote-unsupported'");
    expect(setModel).toContain(
      "? 'remote model-window rebuild is unsupported; runtime selection was not changed'",
    );
    expect(setModel).toContain('`Pi final-window context preparation failed: ${finalPreparation}`');
  });

  it('refreshes model-only context snapshots against the retained target provider route', () => {
    const setModel = setModelSource();
    const refreshStart = setModel.indexOf(
      'if (!response.deferred) {\n          try {\n            const currentAgentKind =',
    );
    const refreshEnd = setModel.indexOf('const projectionMeta =', refreshStart);
    const refresh = setModel.slice(refreshStart, refreshEnd);

    expect(setModel).toContain(
      'effectiveProviderId === undefined\n          ? (previousRuntime.pendingCredentialSwitch?.providerId ?? currentProviderId)',
    );
    expect(refresh).toContain('model,\n              targetRouteProviderId,');
    expect(refresh).not.toContain(
      "typeof effectiveProviderId === 'string' ? effectiveProviderId : null",
    );
    expect(refresh).toContain('await recordSessionContextSnapshot(');
  });

  it('commits runtime control before best-effort context bookkeeping', () => {
    const setModel = setModelSource();
    const runtimeCommit = setModel.indexOf('let generation: number;');
    const contextSnapshot = setModel.indexOf('await recordSessionContextSnapshot(');
    expect(runtimeCommit).toBeGreaterThan(-1);
    expect(contextSnapshot).toBeGreaterThan(runtimeCommit);
    expect(
      setModel.indexOf('recordUserSessionRuntimeMutation(sessionId)', runtimeCommit),
    ).toBeLessThan(contextSnapshot);
    expect(setModel.indexOf('settlePendingSessionRuntimeMutation(', runtimeCommit)).toBeLessThan(
      contextSnapshot,
    );
    expect(setModel.indexOf('acceptSessionRuntimeMutation({', runtimeCommit)).toBeLessThan(
      contextSnapshot,
    );
    expect(setModel.slice(runtimeCommit, contextSnapshot)).toContain('if (!response.deferred) {');
    expect(setModel.slice(runtimeCommit, contextSnapshot)).toContain('try {');
    expect(setModel).toContain("currentAgentKind === 'pi'");
    expect(setModel).toContain('getUsageSnapshot?.().contextWindow');
    expect(setModel).toContain(': verifiedWindow;');
    expect(setModel).toContain('runtime model context snapshot refresh failed');
  });

  it('retries deferred selection with the confirmed window instead of dropping it', () => {
    const settle = handlerBody(
      runtimeControlSettlementSource,
      'const settlePendingSessionRuntimeControl =',
      'return settlePendingSessionRuntimeControl;',
    );

    expect(settle).toContain('if (!pending) return;');
    expect(settle).toContain('confirmedContextWindow: windowRetry.confirmedContextWindow');
    expect(settle).toContain('deferred model-window selection requires unsupported confirmation');
    expect(settle).toContain('cancelPendingSessionRuntimeMutation(sessionId, pending.generation)');
    expect(settle).toContain('await broadcastSessionRuntimeProjection(sessionId)');
    expect(settle).not.toContain('markPendingSessionRuntimeConfirmationRequired(');
  });

  it('composes later partial runtime changes on the accepted pending profile', () => {
    expect(runtimeWriterSource).toContain(
      'const routeExplicit = patch.model !== undefined || patch.providerId !== undefined;',
    );
    expect(runtimeWriterSource).toContain(
      'const mergeBase = routeExplicit\n      ? (profiles.control.pending?.profile ?? profiles.effective)\n      : profiles.effective;',
    );
    expect(runtimeWriterSource).toContain('mergeSessionRuntimeProfilePatch(mergeBase, patch)');
    expect(runtimeWriterSource).toContain('routeExplicit,');
    expect(runtimeWriterSource).toContain('effectiveProfile: profiles.effective,');
    const setModel = setModelSource();
    expect(setModel).toContain(
      'if (internalOptions.deferWhileRunning && isSessionInTurn(sessionId))',
    );
    expect(setModel).toContain('deferSessionRuntimeAxisMutation({');
    expect(setModel).toContain('pendingPatch: pendingAxisPatch');
    expect(runtimeControlSettlementSource).toContain('routeExplicit: isPendingSessionRuntimeRouteExplicit(');
    expect(setModel).toMatch(/const result(?::[^;\n]+)? = routeExplicit\s*\? await applyRuntimeSetModelChange\(/);
    expect(setModel).toContain('acceptSessionRuntimeAxisMutation({');
    expect(setModel).toContain("runtimeAgentKind !== 'pi' &&");
    expect(setModel).toContain('(routeExplicit || internalOptions.effortExplicit === true)');
    expect(setModel).toContain(
      'applyFastMode: routeExplicit || internalOptions.fastExplicit === true',
    );
  });

  it('defers in-turn selections with the clicked effort/Fast snapshot', () => {
    const setModel = setModelSource();
    expect(setModel).toContain('buildDeferredRuntimeSelectionProfile({');
    expect(setModel).toContain('atomicSelection,');
    expect(runtimeControlSettlementSource).toContain('nextDeferredModelWindowRetry(');
  });

  it('rebuilds live Orca Workers for model routes while preserving effort-only hot updates', () => {
    const setModel = setModelSource();
    expect(setModel).toContain("runtimeStatus.orcaRole === 'worker'");
    expect(setModel).toContain('forceSessionRebuild:');
    expect(setModel).toContain('rebuildLiveOrcaWorker ||');
    expect(setModel).toContain(
      'if (!internalOptions.applyingPiCredentialPending && (rebuildLiveOrcaWorker || modelWindowRebuilt || atomicSelection ||',
    );
  });
});

// Guard tier: the scheduled startup owner assertion protects an asynchronous account switch.
// Start before the automation preference holder: the buggy snapshot lived just
// above the bootstrap holder assignment, so a block anchored on that assignment
// would have skipped the exact line the guard is meant to catch.
const WIRING_START = 'prepareScheduledModelPreferencesHolder = async';
const WIRING_ANCHOR = 'scheduledSessionBootstrapHolder = createScheduledSessionBootstrap(';
const WIRING_END = 'let recoverRenamedSessionModelOnSend';

describe('scheduled session bootstrap wiring', () => {
  function wiringBlock(): string {
    const start = registerSource.indexOf(WIRING_START);
    expect(start).toBeGreaterThan(-1);
    const end = registerSource.indexOf(WIRING_END, start);
    expect(end).toBeGreaterThan(start);
    return registerSource.slice(start, end);
  }

  it('builds the automation bootstrap holder from the per-fire factory', () => {
    expect(wiringBlock()).toContain(WIRING_ANCHOR);
  });

  it('forwards the owner assertion into the startup funnel', () => {
    // Losing this forwarder would silently downgrade the guard to the single
    // entry check, so an account switch inside the funnel could create the task
    // under the new owner instead of aborting.
    expect(wiringBlock()).toContain(
      'bootstrapSession(options as MakerSessionCreateOpts, assertAccess)',
    );
  });

  it('never snapshots the data owner for automations at registration time', () => {
    // A snapshot evaluated once while the handlers register is the bug: the app
    // session commit that restores the account can land later, so it stays stale
    // and every automation fails until the app restarts. Assert on the wiring
    // block, not on a variable name: any `const`/`let` shape that captures the
    // scope here reintroduces the same failure.
    expect(wiringBlock()).not.toContain('captureDataOwnerBroadcastScope');
  });
});


// Recovery assembly guard: execute the actual Desktop callbacks, not a copy
// of their bodies or a mock of the recovery deps. Covers owner/DB fences and
// persistence-before-projection before these closures become host ports.
// Minimal failures: changed owner across an await, or a card write failing
// after context.rebuild committed. Ordinary factory tests replace these deps.
async function recoveryAssembly<Result = Record<string, (...args: unknown[]) => unknown>>(bindings: Record<string, unknown>) {
  let rowReader: ts.VariableStatement | undefined;
  let assembly: ts.ExpressionStatement | undefined;
  let hintReader: ts.FunctionDeclaration | undefined;
  function visit(node: ts.Node): void {
    if (ts.isVariableStatement(node) && node.declarationList.declarations.some(d => d.name.getText(registerAst) === 'readContextRecoverySession')) rowReader = node;
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'confirmedSendToSessionHint') hintReader = node;
    if (ts.isExpressionStatement(node) && ts.isBinaryExpression(node.expression)
      && node.expression.left.getText(registerAst) === 'contextOverflowRolloverHolder') assembly = node;
    ts.forEachChild(node, visit);
  }
  visit(registerAst);
  if (!rowReader || !assembly || !hintReader) throw new Error('Desktop recovery assembly is missing');
  const code = ts.transpileModule(`let contextOverflowRolloverHolder;\n${rowReader.getText(registerAst)}\n${hintReader.getText(registerAst)}\n${assembly.getText(registerAst)}\nreturn contextOverflowRolloverHolder;`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, removeComments: true } }).outputText;
  // Load newly extracted production functions from their real imports. Existing
  // Desktop IO remains injected. This same guard runs unchanged before/after
  // extraction and never recreates the extracted implementation in the test.
  for (const statement of registerAst.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const named = statement.importClause?.namedBindings;
    if (!named || !ts.isNamedImports(named) || statement.importClause?.isTypeOnly) continue;
    for (const spec of named.elements) {
      const name = spec.name.text;
      if (spec.isTypeOnly || name in bindings || !new RegExp(`\\b${name}\\b`).test(code)) continue;
      const file = resolve(mainRoot, 'maker-ipc', statement.moduleSpecifier.text).replace(/\.js$/, '.ts');
      const imported = await import(/* @vite-ignore */ file);
      bindings[name] = imported[spec.propertyName?.text ?? name];
    }
  }
  return new Function(...Object.keys(bindings), code)(...Object.values(bindings)) as Result;
}

function recoveryFixture() {
  const order: string[] = [];
  let current = true;
  const row = { status: 'active', source: 'desktop', botRole: 'canonical', botStatus: 'active',
    botHiddenAt: null, botLinkArchivedAt: null, agentKind: 'codex', workingDir: '/fixture',
    model: 'm', providerId: 'p', clearedAt: null, contextWindow: 1000, remoteHostId: null };
  const query = { from: () => query, leftJoin: () => query, where: () => query,
    limit: vi.fn(async () => { order.push('read'); return [row]; }) };
  const db = { clientEpoch: 1, client: { drizzle: { select: () => query } } };
  const coordinator = { clearError: vi.fn(() => { order.push('clear'); return { status: 'idle' }; }),
    hasPendingQueuedWork: vi.fn(() => false), getInputAbortSignal: () => new AbortController().signal };
  const pendingSwitch = new Map<string, unknown>();
  const bindings: Record<string, unknown> = {
    agentSwitchPending: { get: (sessionId: string) => pendingSwitch.get(sessionId) },
    createContextOverflowRollover: (deps: unknown) => deps,
    getDbClient: () => db.client, getCurrentDbClientSnapshot: () => ({ ...db }),
    captureDataOwnerBroadcastScope: () => 'owner', isDataOwnerBroadcastScopeCurrent: () => current,
    sessions: new Proxy({}, { get: (_t, key) => key }), botSessionLinks: {}, botProfiles: {}, eq: vi.fn(),
    maker: { getSession: vi.fn(), closeSession: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(() => { order.push('warn'); }) },
    isHeadlessGhostSetupTurn: () => false, bindingStore: { findByTarget: () => null },
    needsSubscriptionAccountHandoff: vi.fn(), remoteBackgroundInvoke: vi.fn(),
    // These ordering tests do not select an account. Keep the projection ports
    // injected so source extraction cannot cold-load the subscription runtime
    // inside a timed test; account handoff is exercised by runtime.test.ts.
    dbToMakerEngineKind: (x: unknown) => x,
    applySessionRuntimeOverrideForStart: vi.fn(), readProviderGroupBinding: vi.fn(),
    readCodexThreadStorageReadOnly: vi.fn(async () => ({ rolloutPath: '/fixture/history' })),
    classifyCodexHistoryOversized: vi.fn(async () => 'healthy'),
    DEFAULT_MODEL_COMPACTION_PCT: 80, getActiveCatalog: vi.fn(), dbToMakerAgentKind: (x: unknown) => x,
    // This fixture checks recovery ordering and ownership, independent of the
    // device/provider catalogue used to size a replay.
    resolveConfiguredContextWindow: vi.fn(), resolveDesktopHandoffWindow: vi.fn(async () => null),
    listMessagesForAgentHandoff: vi.fn(),
    listBotRecallSessionIds: vi.fn(), COMPANION_SESSION_IDS_LIMIT: 10,
    findLatestUserMessageForRebuild: vi.fn(), findLatestContextRebuildMeta: vi.fn(),
    rehydrateColdPiRuntimeForWindowVerification: vi.fn(), drainPersistQueue: vi.fn(),
    commitContextRebuild: vi.fn(async () => { order.push('commit'); return { updatedAt: 123 }; }),
    broadcastSessionPatched: vi.fn(() => { order.push('project'); }),
    createDbMessage: vi.fn(async () => { order.push('card'); throw new Error('card unavailable'); }),
    createId: () => 'id', agentHandoffPending: { set: vi.fn(), readGeneration: () => 1 },
    enqueueDurableWrite: vi.fn(), broadcastMessageRow: vi.fn(),
    agentInputCoordinatorHolder: coordinator, wireNoteMemory: { reset: vi.fn(() => { order.push('reset'); }) },
    readPiNativeCompatOverride: vi.fn(), recordPiNativeCompatOverride: vi.fn(),
    buildCreateOptsWithStderr: (x: unknown) => x,
    readSessionExtraDirsFromDb: vi.fn(async () => []), directoryGrantsForRuntime: vi.fn(),
    readSessionWritableDirsFromDb: vi.fn(async () => []), readAutoReviewHistory: vi.fn(async () => []),
    restoreAutoReviewUserIntent: vi.fn(() => 'authored-intent'), canContinueContextRecovery: () => true,
    persistedUserContentToWireMessage: (x: unknown) => x, readAutoReviewUserText: () => 'author',
    sendToAgentAcceptedUnlocked: vi.fn(async () => { order.push('send'); return { accepted: true }; }),
    PI_CACHE_RECOVERY_EXPECTATION: Symbol('compat'), INHERITED_CAPABILITY_SELECTION: Symbol('capabilities'),
    AUTO_REVIEW_SOURCE_CONTENT: Symbol('source'), AUTO_REVIEW_USER_INTENT: Symbol('intent'),
    app: { getPath: () => '/fixture/profile' },
    withCindyMakeProjectUse: async (_profile: unknown, _dir: unknown, send: () => unknown) => {
      order.push('project-use'); return send();
    },
    withSendToSessionLock: vi.fn(), withRehydrateCloseSuppressed: vi.fn(),
  };
  return { bindings, row, order, db, coordinator, pendingSwitch, setCurrent: (value: boolean) => { current = value; } };
}

describe('local-application visible task host', () => {
  it('opens a local-application task without a send_to_session route', async () => {
    let call: ts.ExpressionStatement | undefined;
    const visit = (node: ts.Node): void => {
      if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
        && node.expression.expression.getText(registerAst) === 'installLocalAgentVisibleSessionHost') call = node;
      ts.forEachChild(node, visit);
    };
    visit(registerAst);
    if (!call) throw new Error('local-application host registration is missing');
    const code = ts.transpileModule(call.getText(registerAst),
      { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
    let factory: ((localMaker: unknown) => { open(opts: Record<string, unknown>): Promise<Record<string, unknown>> }) | undefined;
    const query = { from: () => query, where: () => query, limit: async () => [{ status: 'active', sdkSessionId: null }] };
    const bindings: Record<string, unknown> = {
      installLocalAgentVisibleSessionHost: (f: typeof factory) => { factory = f; },
      activeOwnerScopeKey: () => 'owner', throwIpcError: (code: string) => { throw new Error(code); }, t: (key: string) => key,
      withSendToSessionLock: (_id: string, run: () => unknown) => run(),
      getDbClient: () => ({ drizzle: { select: () => query } }), sessions: {}, eq: vi.fn(),
      persistSessionFields: vi.fn(async () => {}), wireSessionToIpc: vi.fn(), broadcastSessionCreated: vi.fn(),
      agentHandoffPending: { consume: vi.fn() },
      // Real resolver and host capability: an ordinary claude-code task would get the cindy_helper route.
      resolveAgentSendToSessionHint, options: { supportsRemoteSessionHandoff: true },
    };
    new Function(...Object.keys(bindings), code)(...Object.values(bindings));
    const session: Record<string, unknown> = { id: 'local', close: vi.fn() };
    const localMaker = { getSession: () => undefined, createSession: vi.fn(async () => session) };
    const opened = await factory!(localMaker).open({ id: 'local', agentKind: 'claude-code', providerId: 'p' });
    // PR #11894 review: LOCAL_AGENT_CLIENT replaces the MCP set with the application's endpoint,
    // so cindy_helper is never mounted and no route may be projected for this task.
    expect(opened).toBe(session);
    expect(opened.sendToSessionHint).toBeUndefined();
  });
});

describe('Desktop recovery assembly ordering and fences', () => {
  // PR #8248 P1 / guard: verify the actual Desktop ownership binding. Factory
  // coverage already supplies an external owner; it cannot catch an omitted
  // registration check. One visible local app and one Pi 413 must preserve the app's runtime.
  it('declines automatic Pi 413 recovery for a visible local application task', async () => {
    const h = recoveryFixture();
    const sessionId = 'local-app-pi-413';
    const closeAppRuntime = vi.fn(async () => {});
    const closeSession = vi.fn(async () => {});
    const unregister = registerLocalAgentVisibleRuntime(sessionId, closeAppRuntime);
    try {
      h.row.agentKind = 'pi';
      h.row.botStatus = 'inactive';
      Object.assign(h.bindings, {
        createContextOverflowRollover, hasLocalAgentVisibleRuntime,
        maker: { closeSession, getSession: () => undefined },
        builtinLiveSession: () => ({ isTurnRunning: () => false }),
        listMessagesForAgentHandoff: async () => [{ clientId: 'original', role: 'user', content: 'Read the report' }],
        withSendToSessionLock: (_id: string, work: () => Promise<boolean>) => work(),
        withRehydrateCloseSuppressed: (_id: string, work: () => Promise<boolean>) => work(),
      });
      const rollover = await recoveryAssembly<ReturnType<typeof createContextOverflowRollover>>(h.bindings);
      const error = { message: 'HTTP 413: request body too large' };
      expect(rollover.claim(sessionId)).toBe('claimed');
      const recovered = await rollover.tryRecover(sessionId, error);
      expect(closeSession).not.toHaveBeenCalled();
      expect(recovered).toBe(false);
      expect(h.bindings.drainPersistQueue).not.toHaveBeenCalled();
      expect(closeAppRuntime).not.toHaveBeenCalled();
      expect(hasLocalAgentVisibleRuntime(sessionId)).toBe(true);
    } finally {
      unregister();
    }
  });

  // L343 / guard: run the register.ts binding and the real claim/settlement and
  // queue. Adapter-only coverage cannot distinguish a removed Session binding
  // from the same instance advancing after a terminal has been attributed.
  it.each(['current', 'instance removed', 'generation advanced'] as const)(
    'hands off a claimed oversized terminal without attributing a stale turn (%s)',
    async (mode) => {
      const h = recoveryFixture();
      const sessionId = 'oversized-register-binding';
      const sqlite = new Database(':memory:');
      const client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite, { schema }) });
      const errorData = { message: 'prompt is too long', reason: 'context-overflow', isTerminal: true };
      let generation = 3;
      let running = false;
      const binding = { id: sessionId, instanceId: 'fixture-instance', getTurnGeneration: () => generation };
      let live: typeof binding | undefined = binding;
      const readBinding = vi.fn(() => live);
      const send = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(async (_id, _message, _opts, sendOpts) => {
        sendOpts.onVendorTurnReserved?.(generation);
        await sendOpts.persistUserMessage?.onPersisted?.();
        running = true;
        return { kind: 'session-dispatch', source: 'fixture', dispatched: true };
      });
      const coordinator = new AgentInputCoordinator({
        sendToAgent: send, steerToAgent: vi.fn(), abortSession: vi.fn(),
        isTurnRunning: () => running, getTurnGeneration: () => generation,
        getTurnSessionIdentity: () => binding, hasPendingInteraction: () => false,
        getAgentKind: () => 'claude-code', getSdkSessionId: async () => undefined,
        createUserMessage: vi.fn(), touchUserSend: vi.fn(async () => {}), emitProjection: vi.fn(),
      });
      function queue(clientId: string, text: string) {
        const item: AgentInputQueuedMessage = {
          clientId, text, persistedContent: text, model: 'fixture', effort: 'medium',
          permissionMode: 'default', workingDir: '/fixture',
          chatMessage: { clientId, role: 'user', content: text, isStreaming: false, createdAt: '2026-01-01T00:00:00Z' },
          createOpts: { agentKind: 'claude-code', workingDir: '/fixture', model: 'fixture', effort: 'medium',
            permissionMode: 'default', userPrompt: '', makerMemoryEnabled: true, displayReasoning: 'summarized' },
        };
        coordinator.enqueue(sessionId, item);
      }
      sqlite.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, cleared_at INTEGER);
        CREATE TABLE messages (id TEXT, session_id TEXT, client_id TEXT, role TEXT, content TEXT,
          tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, rewind_at INTEGER, created_at INTEGER);
        INSERT INTO sessions VALUES ('${sessionId}', 'active', NULL);
        INSERT INTO messages VALUES ('original-row', '${sessionId}', 'original', 'user', '"first"',
          NULL, '{}', NULL, NULL, 100);`);
      const writes: Promise<unknown>[] = [];
      const clearError = vi.spyOn(coordinator, 'clearError');
      Object.assign(h.bindings, {
        agentInputCoordinatorHolder: coordinator, createContextOverflowRollover,
        sessionBindings: { getSession: readBinding },
        enqueueDurableWrite: (_label: string, write: (scope: null) => Promise<unknown>) => {
          const pending = Promise.resolve().then(() => write(null));
          writes.push(pending);
          return pending;
        },
        withSendToSessionLock: (_id: string, work: () => Promise<boolean>) => work(),
      });
      setCurrentDbClient(client, 'fixture-owner');
      try {
        const rollover = await recoveryAssembly<ReturnType<typeof createContextOverflowRollover>>(h.bindings);
        const tryRecover = vi.spyOn(rollover, 'tryRecover');
        queue('original', 'first');
        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
        queue('next', 'second');
        expect(coordinator.hasPendingQueuedWork(sessionId)).toBe(true);
        const event = { type: 'error' as const, data: errorData,
          sessionInstanceId: binding.instanceId, sessionTurnGeneration: generation };
        const activeInputId = coordinator.getActiveInputClientId(sessionId, generation);
        expect(activeInputId).toBe('original');
        running = false;
        coordinator.onTurnEvent(sessionId, 'error', errorData.message, errorData, event);
        expect(coordinator.getProjection(sessionId).recovery?.kind).toBe('active-turn');
        const ports: ContextRecoveryTerminalPorts = {
          getRollover: () => rollover, getSuppressedBroadcasts: () => new Map(),
          isTerminalTurnErrorEvent, isContextOverflowErrorData, isOversizedHistoryErrorData,
          isUnsupportedRequestOptionErrorData, reserveTurnErrorPersistId: vi.fn(),
          releaseReservedTurnErrorPersistId: vi.fn(), onTurnErrorEvent: vi.fn(),
          broadcastToAllWindows: vi.fn(), handleAgentIslandEventAfterBroadcast: vi.fn(),
          eventChannel: () => 'maker:event', log: { warn: vi.fn() },
        };
        const input = {
          session: binding as unknown as Session, event, attributedEvent: event, broadcastEvent: event,
          isPlannedUpgradeClose: false, isRemoteAuthRetry: false, isGatewayProxyTokenRecovery: false,
          autoResumeSuppressesPersist: false, inputClientId: activeInputId ?? undefined,
          persistId: undefined, eventAgentMeta: null,
        };
        const claim = claimContextRecoveryTerminal(ports, input);
        expect(claim).toBe('claimed');
        // Model liveness changing before settlement of the already attributed
        // terminal. The vendor and binding registry are fixture ports.
        expect(deferContextRecoveryTerminal(ports, input, claim, () => {
          if (mode === 'instance removed') live = undefined;
          if (mode === 'generation advanced') generation += 1;
        })).toBe(true);
        expect(settleContextRecoveryTerminal(ports, input, claim, vi.fn())).toBe(true);
        expect(tryRecover).toHaveBeenCalledExactlyOnceWith(sessionId, errorData,
          { instanceId: binding.instanceId, generation: 3, inputClientId: 'original' });
        expect(await tryRecover.mock.results[0].value).toBe(true);
        expect(readBinding).toHaveBeenCalledExactlyOnceWith(sessionId);
        expect(readBinding).toHaveBeenCalledBefore(clearError);
        expect(coordinator.getProjection(sessionId).recovery).toBeNull();
        expect(h.bindings.drainPersistQueue).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
        expect(send.mock.calls.map(([, message]) => typeof message === 'string' ? message : message.content))
          .toEqual(['first', 'second']);
        await Promise.all(writes);
        expect(sqlite.prepare("SELECT json_extract(agent_meta, '$.inputNotice') AS notice FROM messages").get())
          .toEqual({ notice: mode === 'current' ? 'oversized-input-skipped' : null });
        expect(h.bindings.broadcastMessageRow).toHaveBeenCalledTimes(mode === 'current' ? 1 : 0);
        expect(ports.onTurnErrorEvent).not.toHaveBeenCalled();
      } finally {
        running = false;
        coordinator.onTurnEvent(sessionId, 'done');
        clearCurrentDbClient(client);
        sqlite.close();
      }
    },
  );

  it('projects a send_to_session route only from the live session that will receive the message', async () => {
    const h = recoveryFixture(); const deps = await recoveryAssembly(h.bindings);
    const hint = { agentKind: 'claude-code', supportsRemote: true };
    (h.bindings.maker as { getSession: ReturnType<typeof vi.fn> }).getSession.mockReturnValue({ sendToSessionHint: hint });
    expect(deps.sendToSessionHint('s')).toBe(hint);
    // PR #11894 review: the send transaction applies a pending engine switch before dispatch, so the
    // old runtime's route would point the next engine (Pi, or a plugin engine without cindy_helper)
    // at the wrong or a missing tool. Queued dispatch reads the same predicate.
    h.pendingSwitch.set('s', { targetAgentKind: 'acp' });
    expect(deps.sendToSessionHint('s')).toBeUndefined();
    // A steer reaches the running runtime without the send transaction's switch, so it keeps the route.
    expect(deps.sendToSessionHint('s', 'live')).toBe(hint);
    h.pendingSwitch.set('s', { targetAgentKind: 'pi' });
    expect(deps.sendToSessionHint('s')).toBeUndefined();
    // A same-engine model/provider selection (SET_MODEL) keeps the identical helper route.
    h.pendingSwitch.set('s', { targetAgentKind: 'claude-code', sameAgentSelection: true });
    expect(deps.sendToSessionHint('s')).toBe(hint);
    expect(registerSource).toMatch(/new AgentInputCoordinator\(\{\s*sendToSessionHint: confirmedSendToSessionHint,/);
  });

  it('reads an active companion role only while its link and profile are active', async () => {
    const h = recoveryFixture(); const deps = await recoveryAssembly(h.bindings);
    expect(await deps.getSessionRow('s')).toMatchObject({ botRole: 'canonical' });
    h.row.botStatus = 'inactive';
    expect(await deps.getSessionRow('s')).toMatchObject({ botRole: null });
  });

  it('classifies only the recorded history and refuses an owner change across inspection', async () => {
    const h = recoveryFixture(); const deps = await recoveryAssembly(h.bindings);
    expect(await deps.classifyCodexHistory('thread')).toBe('healthy');
    h.setCurrent(false);
    await expect(deps.classifyCodexHistory('thread')).rejects.toThrow('owner changed');
    h.setCurrent(true);
    (h.bindings.readCodexThreadStorageReadOnly as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
    expect(await deps.classifyCodexHistory('thread')).toBe('unknown');
  });

  it('commits before zero-usage projection and tolerates a derived card failure', async () => {
    const h = recoveryFixture(); const deps = await recoveryAssembly(h.bindings);
    await deps.commitRebuild('s', 'handoff', { reason: 'context-overflow', sourceUserClientId: 'u' });
    expect(h.order).toEqual(['read', 'commit', 'project', 'card', 'warn']);
    expect(h.bindings.broadcastSessionPatched).toHaveBeenCalledWith('s', expect.objectContaining({
      sdkSessionId: null, contextTokens: 0, contextWindow: 1000,
    }), 'owner');
    h.order.length = 0; h.setCurrent(false);
    await expect(deps.commitRebuild('s', 'handoff', {})).rejects.toThrow('owner changed before commit');
    expect(h.order).toEqual(['read']);
    h.setCurrent(true);
    (h.bindings.commitContextRebuild as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      h.order.push('commit'); h.db.clientEpoch++; return { updatedAt: 123 };
    });
    await expect(deps.commitRebuild('s', 'handoff', {})).rejects.toThrow('owner changed after commit');
    expect(h.order).toEqual(['read', 'read', 'commit']);
  });

  // clearError returns a projection object in the real Desktop coordinator.
  // The void callback contract must ignore it rather than treating it as a Promise.
  it.each(['rebuild', 'rebuild-during-pre-send-auto-resume', 'queued-input'])('keeps %s synchronous when clearError returns a projection', async (entry) => {
    const h = recoveryFixture(); const deps = await recoveryAssembly(h.bindings);
    if (entry === 'rebuild') {
      expect(deps.onRebuilt('s')).toBeUndefined();
      expect(h.order).toEqual(['clear', 'reset']);
    } else if (entry === 'rebuild-during-pre-send-auto-resume') {
      // Pre-send rebuild for an in-flight auto-resume must reset wire notes
      // without calling clearError, which cancels/supersedes that retry's own
      // pendingAutoResumeRecoveries and autoResumeAttemptToken.
      (h.coordinator as Record<string, unknown>).hasInFlightPreSendAutoResume = vi.fn(() => true);
      expect(deps.onRebuilt('s')).toBeUndefined();
      expect(h.order).toEqual(['reset']);
    } else {
      expect((deps.getRecoveryAbortSignal('s') as AbortSignal).aborted).toBe(false);
      h.coordinator.hasPendingQueuedWork.mockReturnValue(true);
      const signal = deps.getRecoveryAbortSignal('s');
      expect(signal).toBeInstanceOf(AbortSignal);
      expect((signal as AbortSignal).aborted).toBe(true);
      expect(h.order).toEqual(['clear']);
    }
  });

  it('rechecks continuation ownership before sending and preserves authored recovery intent', async () => {
    const h = recoveryFixture(); const deps = await recoveryAssembly(h.bindings);
    const recovery = { continueFromHistory: true, sourceUserContent: 'author', sourceUserClientId: 'u',
      sourceCapabilitySelectionText: 'capability', signal: new AbortController().signal };
    expect(await deps.replayUserMessage('s', 'continue', undefined, recovery)).toEqual({ accepted: true });
    expect(h.order).toEqual(['read', 'read', 'project-use', 'send']);
    const send = h.bindings.sendToAgentAcceptedUnlocked as ReturnType<typeof vi.fn>;
    const opts = send.mock.calls[0][3];
    expect(opts[h.bindings.AUTO_REVIEW_SOURCE_CONTENT as symbol]).toBe('author');
    expect(opts[h.bindings.AUTO_REVIEW_USER_INTENT as symbol]).toBe('authored-intent');
    h.row.status = 'archived';
    expect(await deps.replayUserMessage('s', 'continue', undefined, recovery)).toEqual({ accepted: false });
    expect(send).toHaveBeenCalledTimes(1);
    const cancelled = new AbortController(); cancelled.abort();
    expect(await deps.replayUserMessage('s', 'continue', undefined, { signal: cancelled.signal })).toEqual({ accepted: false });
  });
});
