import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { Session } from '@cindy/maker-core';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { parseScheduledModelBaseline } from '../../shared/scheduledModelBaseline';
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
import { buildUserReplayHandoff, createAgentHandoffPendingRegistry } from '../maker-ipc/agentHandoff';
import {
  createContextOverflowRollover, errorContentToData, readPiRequestBodyRejectionError, isContextOverflowErrorData, isOversizedHistoryErrorData,
  isUnsupportedRequestOptionErrorData, type OverflowSourceMessage,
} from '../maker-ipc/contextOverflowRollover';
import {
  claimContextRecoveryTerminal, deferContextRecoveryTerminal, settleContextRecoveryTerminal,
  type ContextRecoveryTerminalPorts,
} from '../maker-ipc/contextRecoveryTerminal';
import { isTerminalTurnErrorEvent } from '../maker-ipc/sessionTurnActivityTracker';
import { resolveAgentSendToSessionHint } from '@cindy/maker-shared/agent-input-projection';
import { listMessagesForAgentHandoff } from '../localDb/agentHandoffHistory';
import { findLatestContextRebuildMeta, findLatestUserMessageForRebuild } from '../localDb/contextRebuildQueries';
import {
  compactOversizedCompanionSession, COMPACT_STILL_TOO_LARGE_MARKER, COMPACT_RECOVERY_FAILED_MARKER,
  tryCompactOversizedCompanionWithPorts,
} from '../maker-ipc/companionRequestTooLargeRecovery';
import { UI_ACTION_TRIGGER_PREFIX } from '../../shared/interruptedTurn';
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
const coldPiRehydrationBindingSource = readFileSync(
  resolve(mainRoot, 'maker-ipc/coldPiRehydrationBinding.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');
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

const runtimeSelectionApplySource = readFileSync(
  resolve(mainRoot, 'maker-ipc/sessionRuntimeSelectionApply.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');
const runtimeSelectionLandingSource = readFileSync(
  resolve(mainRoot, 'maker-ipc/sessionRuntimeSelectionLanding.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');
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
const registerWithRuntimeSelectionSource = `${registerSource}\n${runtimeSelectionApplySource}\n${runtimeSelectionLandingSource}`;
function setModelSource(): string {
  return handlerBody(runtimeSelectionApplySource, 'const handleSetModel = async (', '  return handleSetModel;')
    + handlerBody(registerSource, 'const handleSetModel = createHandleSetModel(', 'const recoverRemoteRuntimeAxisPersistence')
    + handlerBody(runtimeSelectionLandingSource, 'export function createRecoverRenamedSessionModelOnSend(', '\n}\n');
}
function handlerBody(source: string, channel: string, nextChannel: string): string {
  const start = source.indexOf(channel);
  const end = source.indexOf(nextChannel, start + channel.length);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe('live shared quota route admissions', () => {
  it('revokes recovery before credential registration can wait on persistence', async () => {
    const controller = new AbortController();
    const owner = { cancelLiveQuotaRecovery: vi.fn(() => controller.abort()) };
    const registerPending = vi.fn(async () => { expect(controller.signal.aborted).toBe(true); });
    const source = handlerBody(registerSource, 'export async function registerPendingCredentialSwitchForSession(',
      'export function clearPendingCredentialSwitchForSession(').replace('export ', '');
    const compiled = ts.transpileModule(source + '\nreturn registerPendingCredentialSwitchForSession;', {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const register = new Function('agentInputCoordinatorHolder', 'registerPendingCredentialSwitchWith',
      'pendingCredentialSwitchPorts', compiled)(owner, registerPending, () => ({}));

    await register('task', { model: 'alternative', providerId: 'provider' });
    expect(owner.cancelLiveQuotaRecovery).toHaveBeenCalledExactlyOnceWith('task');
    expect(registerPending).toHaveBeenCalledOnce();
  });

  it('revokes recovery before an admitted provider-group reassignment waits for the old turn', async () => {
    const controller = new AbortController();
    const owner = { cancelLiveQuotaRecovery: vi.fn(() => controller.abort()) };
    const superseded = 'Provider group switch superseded';
    const waiting = new Error('Reached the idle boundary');
    const waitForIdle = vi.fn(async () => {
      expect(controller.signal.aborted).toBe(true);
      throw waiting;
    });
    const source = handlerBody(registerSource, '    switchAgentLocation: async (sessionId, route, switchOptions) => {',
      '    isTurnRunning: (sessionId) => maker.getSession(sessionId)?.isTurnRunning() ?? false,');
    const compiled = ts.transpileModule('return ({' + source + '}).switchAgentLocation;', {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const reassign = new Function('agentInputCoordinatorHolder', 'waitForProviderGroupTurnIdle',
      'PROVIDER_GROUP_SUPERSEDED_ERROR', compiled)(owner, waitForIdle, superseded);

    await expect(reassign('task', {}, { isCurrent: () => false })).rejects.toThrow(superseded);
    expect(owner.cancelLiveQuotaRecovery).not.toHaveBeenCalled();
    await expect(reassign('task', {}, { isCurrent: () => true })).rejects.toBe(waiting);
    expect(owner.cancelLiveQuotaRecovery).toHaveBeenCalledExactlyOnceWith('task');
    expect(waitForIdle).toHaveBeenCalledExactlyOnceWith('task');
  });
});


const axisHandlers = new Map<string, string>();
const registerAst = ts.createSourceFile('register.ts', registerSource, ts.ScriptTarget.Latest, true);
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
      parseScheduledModelBaseline,
      sessionId: 'archived-task', effort, enabled: true, taskChoice,
      updateRouteEffort: vi.fn(async () => deferredRoute), rememberTaskEffort: vi.fn(),
      updateDeferredRouteFastMode: vi.fn(async () => deferredRoute),
      sessions: {}, eq: vi.fn(), getDbClient: () => ({ drizzle: { select: () => query } }),
      remoteResponse: response, persistSessionFields: persist, agentSwitchPending: pending,
      readSessionRuntimeProfiles: async () => ({
        baseline: { providerId: 'next-provider', agentDeviceId: null },
        effective: { providerId: 'next-provider', agentDeviceId: null },
      }),
      getSessionProvider: () => 'next-provider',
      getPendingCredentialSwitchHolder: () => null,
      createSubscriptionFastPolicy: () => ({ isAllowed: () => true }),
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
      h.pending.clear();
      expect(h.row).toEqual({ status: 'archived', effort: 'low', fastMode: false });
    } else {
      expect(h.persist).toHaveBeenCalledOnce();
      expect(h.row).toMatchObject({ [field]: value });
    }
    expect(h.getSession).not.toHaveBeenCalled();
  });
});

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
      parseScheduledModelBaseline,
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
      expect(handle.getFastMode!()).toBe(false);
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
    expect(capabilities).toContain('supportsOrcaAgentRelocation: true');
    expect(capabilities).toContain('supportsOrcaRemoteWorkerAgentRelocation: true');
  });

  it('authenticates Desktop package-command entry points before minting Main context', () => {
    const legacySend = handlerBody(
      registerSource,
      'registerMakerSessionSendHandler(',
      'MAKER_INVOKE.STEER,',
    );
    expect(legacySend).toContain('assertTrustedAppRendererEvent(');
    expect(legacySend).toContain('stampDirectDeviceInput(message, sendOpts, attachTrustedDesktopSendContext)');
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
      'if (deviceLinkInvoke || !allowPiCommand || !canTrustDesktopPiCommand(item)) return explicitUserItem',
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
      'stampTrustedDesktopQueuedOrigin(stampMobileClientOrigin(updated, editor.isMobile), remote, { preserveSemanticOrigin: true, rendererInput: true })',
    );
    expect(updateText).toContain('if (!remote) assertTrustedAppRendererEvent(event);');
    expect(updateText).toContain('stampQueuedEditProvenance(sid, updated, remote, editor, previous)');
    const updateContent = handlerBody(
      registerSource,
      'MAKER_INVOKE.INPUT_UPDATE_CONTENT,',
      'MAKER_INVOKE.INPUT_MOVE,',
    );
    expect(updateContent).toContain('if (!remote) assertTrustedAppRendererEvent(event);');
    expect(updateContent).toContain('stampQueuedEditProvenance(sid, updated, remote, editor, previous)');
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
      "import started from 'electron-squirrel-startup'",
    );
    expect(body).toContain('sidebarTabWindowsController.destroyAllWindows();');
    expect(body.indexOf('clearAllSessionAttention();')).toBeGreaterThan(-1);
    expect(body.indexOf('clearAllSessionAttention();')).toBeLessThan(
      body.indexOf('authManager.setStableOwnerPostCommitTask('),
    );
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
      'MAKER_INVOKE.MEMORY_GET',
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
    expect(setModel).toContain(
      "effortExplicit: internalOptions.effortExplicit\n            ?? (internalOptions.source === 'user' && internalOptions.configStaged !== true)",
    );
    expect(setModel).toContain(
      "fastExplicit: internalOptions.fastExplicit\n            ?? (internalOptions.source === 'user' && internalOptions.configStaged !== true)",
    );
    expect(setModel).toContain("allowFixedEffortPlaceholder: internalOptions.source === 'user'");
    expect(axisValidation).toBeLessThan(setModel.indexOf('applyRuntimeSetModelChange({'));
    expect(axisValidation).toBeLessThan(setModel.indexOf('persistSessionFields(sessionId, patch, modelChoiceCommit ? { modelChoiceCommit } : undefined)'));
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
      'await persistSessionFields(sessionId, patch, modelChoiceCommit ? { modelChoiceCommit } : undefined)',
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
    const persist = setModel.indexOf('await persistSessionFields(sessionId, patch, modelChoiceCommit ? { modelChoiceCommit } : undefined)', persistGate);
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
    expect(setModel).not.toContain(
      'if (requestedProviderId === undefined && !hasSessionProvider(sessionId)) {',
    );
    const requested = setModel.indexOf('const requestedProviderId = normalizeSessionProviderId(');
    const restore = setModel.indexOf('if (!hasSessionProvider(sessionId)) {');
    const hydrate = setModel.indexOf('hydrateSessionProvider(sessionId, persistedProviderId);');
    const current = setModel.indexOf('const currentProviderId = internalOptions.previousPiRoute');
    const catalogCurrent = setModel.indexOf('const switchWindows = resolveModelSwitchWindows({');
    expect(requested).toBeGreaterThan(-1);
    expect(restore).toBeGreaterThan(requested);
    expect(hydrate).toBeGreaterThan(restore);
    expect(current).toBeGreaterThan(hydrate);
    expect(catalogCurrent).toBeGreaterThan(current);
    expect(setModel).toContain('currentRuntimeModel, currentProviderId, piPreview, liveCurrentWindow,');
    expect(modelSwitchGateInputSource).toContain('const catalogCurrentWindow =');
    expect(modelSwitchGateInputSource).toContain(
      'lookupVerifiedContextWindow(\n    resolveRouteWindow,\n    model,\n    targetRouteProviderId,',
    );
    expect(setModel).toContain('const targetProviderId =');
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
    expect(setModel).toContain('resolveModelSwitchContextTokens(runtimeStatus, liveContextTokens)');
    expect(modelSwitchGateInputSource).toContain("typeof runtimeStatus.contextTokens === 'number'");
    expect(modelSwitchGateInputSource).toContain('runtimeStatus.contextTokens >= 0');
    const persistFinalRoute = setModel.indexOf('await persistSessionFields(sessionId, patch, modelChoiceCommit ? { modelChoiceCommit } : undefined)');
    const projectFinalWindow = setModel.indexOf(
      'if (modelWindowRebuilt && targetContextWindow) {',
      persistFinalRoute,
    );
    expect(persistFinalRoute).toBeGreaterThan(-1);
    expect(projectFinalWindow).toBeGreaterThan(persistFinalRoute);
    const projectFinalWindowBlock = setModel.slice(
      projectFinalWindow,
      setModel.indexOf('\n          }', projectFinalWindow),
    );
    expect(projectFinalWindowBlock).toContain('broadcastSessionPatched(');
    expect(projectFinalWindowBlock).toContain('contextTokens: 0,');
    expect(projectFinalWindowBlock).toContain('contextWindow: targetContextWindow,');
    expect(projectFinalWindowBlock).toContain('routeProjectionOwnerScope,');
    expect(setModel).toContain(
      'const routeProjectionOwnerScope = captureDataOwnerBroadcastScope();',
    );
  });

  it('omits effort from the DB patch for fixed-effort models (sessions.effort NOT NULL)', () => {
    const setModel = setModelSource();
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
    expect(`${registerSource}\n${runtimeAxisSettingsSource}`).toContain(
      'if (!sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) return;',
    );
  });

  it('allows only user picks and explicit tool picks to stage on archived tasks inside the shared route lock', () => {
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
    expect(archiveAdmission).toContain("(internalOptions.source === 'user' || explicitAgentSelection)");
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
    const earlyStart = body.indexOf(
      'const stagePendingSelection = async () => {',
    );
    expect(earlyStart).toBeGreaterThan(-1);
    const early = body.slice(earlyStart, body.indexOf('const axisPatch:', earlyStart));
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
    const earlyStart = body.indexOf(
      'const stagePendingSelection = async () => {',
    );
    expect(earlyStart).toBeGreaterThan(-1);
    const early = body.slice(earlyStart, body.indexOf('const axisPatch:', earlyStart));
    expect(early).toContain('{ thinking: atomicSelection.thinking }');
    expect(registerWithRuntimeSelectionSource).toContain('{ thinking: intent.thinking }');
    expect(runtimeControlSettlementSource).toContain('{ thinking: pending.thinking }');
    expect(
      registerWithRuntimeSelectionSource.split('{ thinking: atomicSelection.thinking }').length,
    ).toBeGreaterThanOrEqual(3);
    const defer = body.slice(
      body.indexOf('const deferLockedSelection = async () =>'),
      body.indexOf('if (runtimeStatus.remoteHostId && isSessionInTurn(sessionId)) {'),
    );
    expect(defer).toContain('acceptSessionRuntimeMutation({');
    expect(defer).toContain('deferSessionRuntimeAxisMutation({');
    expect(
      defer.split('{ thinking: atomicSelection.thinking }').length - 1,
    ).toBeGreaterThanOrEqual(2);
    expect(registerWithRuntimeSelectionSource).toContain(
      "runtimeAgentKind === 'pi' && atomicSelection?.thinking !== undefined",
    );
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
    expect(body).toContain('internalOptions.applyingUnattendedSelection === true && localWindowRebuild');
    expect(body.match(/\| unattendedWindowRebuild \|\|/g)).toHaveLength(2);
    const lockedOptions = handlerBody(runtimeSelectionApplySource, 'export function piModelSelectionUnderLockOptions(', '\n}');
    expect(lockedOptions).toContain(
      "...(options?.applyingUnattendedSelection ? { applyingUnattendedSelection: true } : {}),",
    );
    expect(lockedOptions).toContain('...(options?.routeChangeAttribution ? { routeChangeAttribution: options.routeChangeAttribution } : {}),');
    expect(handlerBody(registerSource, 'applyPiImModelSelectionHolder = async (', 'if (result.superseded)'))
      .toContain('piModelSelectionUnderLockOptions(previousRoute, options)');
    expect(handlerBody(hostRuntimeSelectionSource, 'async applyPiImModelSelectionUnderLock(', 'if (result.superseded'))
      .toContain('...piModelSelectionUnderLockOptions(previousRoute, options)');
    expect(body).toContain('internalOptions.applyingUserSelectionOnSend === true');
    expect(body).toContain('if (atomicSelection.effort !== null)');
    expect(runtimeSelectionLandingSource).toContain(
      'sessionLockHeld: true, applyingUserSelectionOnSend: applyNow',
    );
  });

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
      const pendingSelectionStart = body.indexOf('if (userIntent?.rememberAgentSelection || isUserPendingAgentSwitchIntent(userIntent))');
      expect(pendingSelectionStart).toBeGreaterThan(-1);
      expect(archiveStart).toBeGreaterThan(pendingSelectionStart);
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

  it('counts fallback eligibility across the whole interrupted-turn episode', () => {
    expect(autoResumeHooksSource).toContain(
      'decision.episodeAttempt,\n                  decision.attemptToken,',
    );
  });

  it('records failed fallback routes without allowing stale owner work to mutate state', () => {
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
  });

  it('rehydrates a cold Pi runtime before model-window assessment', () => {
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
      'const pendingCredentialSwitchService = createPendingCredentialSwitchService({',
    );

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
    expect(setModel).toContain('reportColdPiRehydrationFailure(');
    expect(coldPiRehydrationFailureSource).toContain('Pi current runtime could not be verified');
  });

  it('surfaces why a cold Pi rehydration failed instead of swallowing the error (#5508)', () => {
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
    expect(catchBlock.match(/reportColdPiRehydrationFailure\(/g)).toHaveLength(1);
    expect(catchBlock).toContain("new ColdPiRehydrationError('runtime-not-live'");
    expect(catchBlock).toContain('log,');
    expect(catchBlock).toContain('throwIpcError,');
    expect(catchBlock).toContain("coldPiRehydrationOutcome === 'fail-closed'");
    expect(catchBlock.match(/localModelWindowSwitchErrorCode\('MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN'\)/g)).toHaveLength(1);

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
    expect(catchOnly).toContain('coldPiRehydrationFailed = true;');
    expect(catchOnly).not.toContain('coldPiRouteWithoutLiveWindowCheck = true;');
    expect(catchOnly).not.toContain('throwIpcError');
    expect(catchOnly).not.toContain('reportColdPiRehydrationFailure');
    const recovery = setModel.slice(postRehydrate, setModel.indexOf('rehydratedColdPiRuntime = liveSessionBeforeRouteChange;'));
    expect(recovery).toContain('rehydrationFailed: coldPiRehydrationFailed,');
    expect(recovery).toContain('liveAfterBootstrap: !!liveSessionBeforeRouteChange,');
    expect(recovery).toContain("coldPiRouteWithoutLiveWindowCheck = coldPiRehydrationOutcome === 'degraded';");
  });

  it('skips the cold Pi window rehydration when the live usage leaves the target headroom', () => {
    const setModel = setModelSource();
    const pressurePreflight = setModel.indexOf('shouldSkipColdPiWindowRehydration({');
    const rehydrate = setModel.indexOf(
      'await rehydrateColdPiRuntimeForWindowVerification(sessionId)',
    );
    expect(pressurePreflight).toBeGreaterThan(-1);
    expect(pressurePreflight).toBeLessThan(rehydrate);
    const liveUsageRead = setModel.indexOf('getSessionLastLiveUsage(sessionId)');
    expect(liveUsageRead).toBeGreaterThan(-1);
    expect(liveUsageRead).toBeLessThan(pressurePreflight);
    const budgetRead = setModel.indexOf('await readStoredSessionContextWindowBudget(sessionId)');
    const targetWindowResolve = setModel.indexOf('const coldPiTargetContextWindow');
    expect(budgetRead).toBeGreaterThan(-1);
    expect(budgetRead).toBeLessThan(targetWindowResolve);
    expect(targetWindowResolve).toBeLessThan(pressurePreflight);
    expect(
      setModel.slice(targetWindowResolve, pressurePreflight).includes('sessionContextWindowBudget'),
    ).toBe(true);
    expect(
      setModel.split('await readStoredSessionContextWindowBudget(sessionId)').length - 1,
    ).toBe(1);
    expect(setModel).toContain('set-model: skipped cold Pi window verification');
    expect(setModel).toContain('coldPiRouteWithoutLiveWindowCheck = true;');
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
    const persist = setModel.indexOf('await persistSessionFields(sessionId, patch, modelChoiceCommit ? { modelChoiceCommit } : undefined)');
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

  it('forwards the owner assertion and ordinary desktop personalization opt-in into the startup funnel', () => {
    expect(wiringBlock()).toContain(
      'createScheduledSessionBootstrap((options, assertAccess, inheritDesktopPrompt) =>',
    );
    expect(wiringBlock()).toContain(
      'bootstrapSession(options as MakerSessionCreateOpts, assertAccess, false, undefined, inheritDesktopPrompt)',
    );
  });

  it('never snapshots the data owner for automations at registration time', () => {
    expect(wiringBlock()).not.toContain('captureDataOwnerBroadcastScope');
  });
});

it.each([
  ['createScheduledModelScope({', 'removedAccount: removedScheduledTaskAccount,'],
  ['const applyScheduledProfile = async (', 'recordAccount: (route) => recordScheduledTaskAccountBeforeMove(sessionId, route)'],
  ['createUpdateScheduledPreference({', 'releaseRemovedAccount: releaseRemovedScheduledTaskAccount,'],
])('connects %s to the removed account checks', (factory, option) => {
  const start = registerSource.indexOf(factory);
  expect(start).toBeGreaterThan(-1);
  expect(registerSource.slice(start, registerSource.indexOf('\n  });', start))).toContain(option);
});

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
    dbToMakerEngineKind: (x: unknown) => x,
    applySessionRuntimeOverrideForStart: vi.fn(), readProviderGroupBinding: vi.fn(),
    readCodexThreadStorageReadOnly: vi.fn(async () => ({ rolloutPath: '/fixture/history' })),
    classifyCodexHistoryOversized: vi.fn(async () => 'healthy'),
    DEFAULT_MODEL_COMPACTION_PCT: 80, getActiveCatalog: vi.fn(), getDesktopProviderModelAccessCatalog: vi.fn(), dbToMakerAgentKind: (x: unknown) => x,
    resolveConfiguredContextWindow: vi.fn(), resolveDesktopHandoffWindow: vi.fn(async () => null),
    listMessagesForAgentHandoff: vi.fn(),
    listBotRecallSessionIds: vi.fn(), COMPANION_SESSION_IDS_LIMIT: 10,
    findLatestUserMessageForRebuild: vi.fn(), findLatestContextRebuildMeta: vi.fn(),
    rehydrateColdPiRuntimeForWindowVerification: vi.fn(), drainPersistQueue: vi.fn(),
    commitContextRebuild: vi.fn(async () => { order.push('commit'); return { updatedAt: 123 }; }),
    clearUnusedNativeSessionInDb: vi.fn(async () => ({ updatedAt: 123 })),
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

describe('cold companion compaction request ownership', () => {
  it.each<{
    mode: string;
    message?: { role: string; content: string; clientId?: string; agentMeta?: Record<string, unknown> };
    hasProgress?: boolean;
  }>([
    { mode: 'same request', message: { role: 'assistant', content: '' } },
    { mode: 'assistant progress', message: { role: 'assistant', content: 'Continued the task' }, hasProgress: true },
    { mode: 'tool progress', message: { role: 'tool_result', content: 'Read another image' }, hasProgress: true },
    {
      mode: 'failed assistant turn',
      message: { role: 'assistant', content: 'Partial streamed text', agentMeta: { turnCompleted: false } },
    },
    {
      mode: 'authorization card',
      message: { role: 'assistant', content: 'Authorize this action', agentMeta: { botAuthorization: {} } },
    },
    {
      mode: 'collaboration entry',
      message: { role: 'assistant', content: 'Joined the task', clientId: 'collab-entry:worker:target' },
    },
    { mode: 'empty assistant array', message: { role: 'assistant', content: '[]' } },
    { mode: 'empty assistant object', message: { role: 'assistant', content: '{}' } },
    { mode: 'null tool result', message: { role: 'tool_result', content: 'null' } },
    { mode: 'new request' },
    { mode: 'read failed' },
    { mode: 'owner changed' },
    { mode: 'cleared' },
    { mode: 'lookup limit' },
  ])(
    'handles a request outside the handoff window ($mode)', async ({ mode, message, hasProgress }) => {
      const { bindings, row, setCurrent, coordinator } = recoveryFixture();
      const sessionId = 'cold-companion';
      const sqlite = new Database(':memory:');
      const client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite, { schema }) });
      sqlite.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, created_at INTEGER, cleared_at INTEGER, agent_kind TEXT);
        CREATE TABLE messages (session_id TEXT, client_id TEXT, role TEXT, content TEXT,
          tool_use_id TEXT, agent_meta TEXT, rewind_at INTEGER, created_at INTEGER);
        INSERT INTO sessions VALUES ('cold-companion', 'bot', 0, 1, 'pi');
      `);
      const insert = sqlite.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, NULL, ?, ?, ?)');
      const rejection = JSON.stringify({
        sdkError: hasProgress ? 'Payload Too Large'
          : '413 {"error":{"type":"proxy_error","reason":"recovered_body_too_large","message":"request body too large"}}',
      });
      insert.run(sessionId, 'a', 'user', 'Request A', null, null, 2);
      insert.run(sessionId, 'rebuild-a', 'context_rebuild', '{"sourceUserClientId":"a"}', null, null,
        mode === 'new request' ? 3 : 405);
      if (mode === 'cleared') sqlite.prepare('UPDATE sessions SET cleared_at = 2 WHERE id = ?').run(sessionId);
      if (mode === 'new request') insert.run(sessionId, 'b', 'user', 'Request B', null, null, 4);
      for (let i = 0; i < 400; i++) insert.run(sessionId, `tool-${i}`, 'tool_result', 'result', null, null, 5 + i);
      insert.run(sessionId, 'withdrawn', 'user', 'Withdrawn', null, 406, 405);
      insert.run('other-session', 'unrelated', 'user', 'Unrelated', null, null, 405);
      const continues = mode === 'lookup limit' ? 30 : 1;
      for (let i = 0; i < continues; i++) {
        insert.run(sessionId, `continue-${i}`, 'user', JSON.stringify([
          { type: 'text', text: `${UI_ACTION_TRIGGER_PREFIX} continue` },
        ]), null, null, 406 + i);
      }
      if (message) {
        insert.run(sessionId, message.clientId ?? 'progress', message.role, message.content,
          message.agentMeta ? JSON.stringify(message.agentMeta) : null, null, 407);
      }
      insert.run(sessionId, 'rejection', 'error', rejection, null, null, 406 + continues);

      const dispatchQueued = vi.fn();
      const rebuild = vi.fn(async (_id, _fresh, _explicit, onCommitted: () => Promise<void>) => {
        await onCommitted();
        coordinator.clearError();
        dispatchQueued();
        return true;
      });
      const persist = vi.fn(async () => ({ clientId: 'rejection' }));
      const resume = Object.assign(vi.fn(), { release: vi.fn() });
      const readRequest = vi.fn(async (id: string) => {
        if (mode === 'read failed') throw new Error('read failed');
        const request = await findLatestUserMessageForRebuild(id);
        if (mode === 'owner changed') setCurrent(false);
        return request;
      });
      Object.assign(row, { agentKind: 'pi', source: 'bot', providerId: 'xd' });
      Object.assign(bindings, {
        getDbClient: () => client, sessions: schema.sessions, eq, readContextRecoverySession: async () => row,
        withSendToSessionLock: (_id: string, run: () => unknown) => run(),
        isBotChatContext: () => true, throwIpcError, errorContentToData,
        compactOversizedCompanionSession, tryCompactOversizedCompanionWithPorts, readPiRequestBodyRejectionError, COMPACT_RECOVERY_FAILED_MARKER,
        listMessagesForAgentHandoff, findLatestContextRebuildMeta,
        findLatestUserMessageForRebuild: readRequest,
        contextOverflowRolloverHolder: { prepareUnhealthySession: rebuild },
        updateMessageContent: persist, getOrResumeSessionForHistory: resume,
      });
      const { compactSessionFromHost } = collectCompanionCompactEntry(bindings);
      setCurrentDbClient(client, 'companion-owner');
      try {
        const recovery = compactSessionFromHost(sessionId);
        if (mode === 'new request' || hasProgress) {
          await expect(recovery).resolves.toEqual({ estimatedTokensAfter: 0 });
          expect(rebuild).toHaveBeenCalledOnce();
          expect(persist).toHaveBeenCalledOnce();
          expect(coordinator.clearError).toHaveBeenCalledOnce();
          expect(dispatchQueued).toHaveBeenCalledOnce();
        } else {
          const expected = message ? COMPACT_STILL_TOO_LARGE_MARKER
            : mode === 'owner changed' ? 'The session owner changed during compaction'
            : COMPACT_RECOVERY_FAILED_MARKER;
          await expect(recovery).rejects.toThrow(expected);
          expect(rebuild).not.toHaveBeenCalled();
          expect(persist).not.toHaveBeenCalled();
          expect(coordinator.clearError).not.toHaveBeenCalled();
          expect(dispatchQueued).not.toHaveBeenCalled();
        }
        expect(readRequest).toHaveBeenCalledExactlyOnceWith(sessionId);
        expect(resume).not.toHaveBeenCalled();
      } finally {
        clearCurrentDbClient();
        sqlite.close();
      }
    },
  );
});

function collectCompanionCompactEntry(bindings: Record<string, unknown>) {
  let entry: ts.FunctionDeclaration | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'compactSessionFromHost') entry = node;
    ts.forEachChild(node, visit);
  };
  visit(registerAst);
  if (!entry) throw new Error('Companion compact entry is missing');
  const code = ts.transpileModule(entry.getText(registerAst), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function(...Object.keys(bindings), `${code}\nreturn { compactSessionFromHost };`)(
    ...Object.values(bindings),
  ) as { compactSessionFromHost(sessionId: string): Promise<unknown> };
}

describe('manual compact control entry', () => {
  it('retries a failed runtime-refresh close through control_session', async () => {
    let entry: ts.ArrowFunction | undefined;
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAssignment(node) && node.name.getText(registerAst) === 'compact'
        && ts.isArrowFunction(node.initializer)) entry = node.initializer;
      ts.forEachChild(node, visit);
    };
    visit(registerAst);
    expect(entry).toBeDefined();
    const code = ts.transpileModule(entry!.getText(registerAst), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText.trim().replace(/;$/, '');
    const assertCompactAuthority = vi.fn();
    const assertCurrent = vi.fn(() => assertCompactAuthority());
    const captureAcpCompactAuthority = vi.fn(() => assertCurrent);
    const readSharedTaskTaskCreateOpts = vi.fn(async () => ({ agentKind: 'acp' }));
    const compactSessionFromHost = vi.fn(async () => ({ tokensBefore: 100 }));
    const beforeMutation = vi.fn(async () => {});
    const beforeDelivery = vi.fn(async () => {});
    const fn = new Function(
      'captureAcpCompactAuthority', 'readSharedTaskTaskCreateOpts', 'compactSessionFromHost',
      'throwIpcError', 'inputCoordinator', `return (${code});`,
    )(
      captureAcpCompactAuthority, readSharedTaskTaskCreateOpts, compactSessionFromHost,
      (code: string, message: string) => { throw Object.assign(new Error(message), { code }); },
      { compact: vi.fn() },
    ) as (
      id: string, instructions: string | undefined, beforeMutation: () => Promise<void>,
      beforeDelivery: () => Promise<void>, assertCompactAuthority: () => void,
    ) => Promise<unknown>;
    await expect(fn('task', 'focus', beforeMutation, beforeDelivery, assertCompactAuthority))
      .resolves.toEqual({ tokensBefore: 100 });
    expect(captureAcpCompactAuthority).toHaveBeenCalledWith(assertCompactAuthority);
    expect(compactSessionFromHost).toHaveBeenCalledWith(
      'task', 'focus', beforeMutation, beforeDelivery, { retryFailedClose: true }, assertCurrent,
    );
  });
});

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
      resolveAgentSendToSessionHint, options: { supportsRemoteSessionHandoff: true },
    };
    new Function(...Object.keys(bindings), code)(...Object.values(bindings));
    const session: Record<string, unknown> = { id: 'local', close: vi.fn() };
    const localMaker = { getSession: () => undefined, createSession: vi.fn(async () => session) };
    const opened = await factory!(localMaker).open({ id: 'local', agentKind: 'claude-code', providerId: 'p' });
    expect(opened).toBe(session);
    expect(opened.sendToSessionHint).toBeUndefined();
  });
});

describe('Desktop recovery assembly ordering and fences', () => {
  it.each([
    'history', 'unused', 'dismissed', 'automatic', 'automatic-omitted', 'manual', 'manual-noop', 'manual-error', 'continue',
  ])('keeps the failed input available for one manual retry across account selection (%s)', async mode => {
    const h = recoveryFixture();
    const id = 'account-retry';
    const text = 'failed user input';
    const automatic = mode.startsWith('automatic') || mode === 'continue';
    const history: OverflowSourceMessage[] = [
      { role: 'user', content: 'previous question', clientId: 'previous', createdAt: 1 },
      { role: 'user', content: text, clientId: 'failed', createdAt: 2 },
    ];
    let running = false;
    const send = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(async (_id, _message, _opts, options) => {
      options.onVendorTurnReserved?.(1);
      await options.persistUserMessage?.onPersisted?.();
      running = true;
      return { kind: 'session-dispatch', source: 'fixture', dispatched: true };
    });
    const runtime = {
      isTurnRunning: () => running,
      getTurnGeneration: () => 1,
      closeSessionForRebuild: vi.fn(async () => { running = false; }),
    };
    const coordinator = new AgentInputCoordinator({
      ...runtime,
      sendToAgent: send, steerToAgent: vi.fn(), abortSession: vi.fn(),
      hasPendingInteraction: () => false, hasAssistantProgressAfter: async () => mode === 'continue',
      supersedeRetriedUserTurn: async (_id, { supersededUserClientId }) => {
        if (mode === 'manual-error') throw new Error('rewind failed');
        return mode === 'manual' ? [supersededUserClientId] : [];
      },
      isResumableTurnErrorCandidate: () => automatic && send.mock.calls.length === 1,
      onResumableTurnError: () => automatic && send.mock.calls.length === 1
        ? { error: 'turn failed', attempt: 1, maxAttempts: 2, sessionTotal: 1 } : null,
      getAgentKind: () => 'codex', getSdkSessionId: async () => undefined,
      createUserMessage: vi.fn(), touchUserSend: vi.fn(async () => {}), emitProjection: vi.fn(),
    });
    const handoff = createAgentHandoffPendingRegistry(async () => null);
    Object.assign(h.row, { sdkSessionId: 'old-account', contextTokens: mode === 'unused' ? 0 : 12, botRole: null });
    Object.assign(h.bindings, {
      agentInputCoordinatorHolder: coordinator, createContextOverflowRollover, agentHandoffPending: handoff,
      withRehydrateCloseSuppressed: (_id: string, run: () => Promise<void>) => run(),
      readReplayHistoryPage: async () => ({ messages: mode === 'unused' ? [] : history, complete: true }),
    });
    const rollover = await recoveryAssembly<ReturnType<typeof createContextOverflowRollover>>(h.bindings);
    coordinator.enqueue(id, {
      clientId: 'failed', text, persistedContent: text, model: 'm', effort: 'medium', permissionMode: 'default', workingDir: '/fixture',
      chatMessage: { clientId: 'failed', role: 'user', content: text, isStreaming: false, createdAt: '2026-01-01T00:00:00Z' },
      createOpts: { agentKind: 'codex', workingDir: '/fixture', model: 'm', effort: 'medium', permissionMode: 'default',
        userPrompt: '', makerMemoryEnabled: true, displayReasoning: 'summarized' },
    });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(coordinator.accountSelectionReplay(id, 'failed')).toBeUndefined();
    running = false;
    coordinator.onTurnEvent(id, 'error', 'turn failed');
    let failedId = 'failed';
    if (automatic || mode.startsWith('manual')) {
      if (automatic) expect(await coordinator.autoRetryLastError(id, 1)).toBe('resumed');
      else await coordinator.retryLastError(id);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      const attempt = send.mock.calls[1]![3].persistUserMessage!;
      failedId = attempt.clientId;
      expect(failedId).not.toBe('failed');
      if (automatic) {
        expect(attempt.automaticReplaySourceClientId).toBe(mode === 'continue' ? undefined : 'failed');
        if (mode !== 'automatic-omitted') history.push({
          ...history[1]!, clientId: failedId, createdAt: 3, agentMeta: { autoResume: true },
        });
      } else if (mode === 'manual') history[1]!.clientId = failedId;
      else history.push({ ...history[1]!, clientId: failedId, createdAt: 3 });
      running = false;
      coordinator.onTurnEvent(id, 'error', 'retry failed');
    }
    expect(coordinator.getProjection(id).recovery?.kind).toBe('active-turn');
    await rollover.prepareNativeSessionRecovery(id, 'retain-route', vi.fn(), undefined,
      { accountSelection: true, replay: coordinator.accountSelectionReplay(id) });
    expect(h.order).toContain('reset');
    expect(coordinator.getProjection(id).recovery?.kind).toBe('active-turn');
    if (mode === 'dismissed') coordinator.clearError(id);
    const beforeRetry = send.mock.calls.length;
    await coordinator.retryLastError(id);
    if (mode !== 'dismissed') await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(beforeRetry + 1));
    else expect(send).toHaveBeenCalledTimes(beforeRetry);
    expect(runtime.closeSessionForRebuild).not.toHaveBeenCalled();
    if (mode !== 'dismissed') {
      const opts = send.mock.lastCall![3];
      const target = coordinator.accountSelectionReplay(id, opts.persistUserMessage!.clientId);
      if (mode === 'continue') expect(target).toBeUndefined();
      else {
        const deferred = buildUserReplayHandoff(history, { fromLabel: 'worker', toLabel: 'local' }, target);
        expect(deferred?.userClientId).toBe(failedId);
        expect(deferred?.text).toContain('previous question');
        expect(deferred?.text).not.toContain(text);
      }
    }
    if (mode !== 'unused') {
      expect(await handoff.peek(id)).toContain(text);
      expect(await handoff.peek(id, 'unrelated')).toContain(text);
      if (automatic) expect(await handoff.peek(id, 'failed')).toContain(text);
      if (mode === 'continue') expect(await handoff.peek(id, failedId)).toContain(text);
      else {
        if (mode !== 'dismissed') expect(send.mock.lastCall![3].retryUserClientId).toBe(failedId);
        expect(await handoff.peek(id, failedId)).toContain('previous question');
        expect(await handoff.peek(id, failedId)).not.toContain(text);
      }
    }
  });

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
        closeSessionForRebuild: async () => {},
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
    h.pendingSwitch.set('s', { targetAgentKind: 'acp' });
    expect(deps.sendToSessionHint('s')).toBeUndefined();
    expect(deps.sendToSessionHint('s', 'live')).toBe(hint);
    h.pendingSwitch.set('s', { targetAgentKind: 'pi' });
    expect(deps.sendToSessionHint('s')).toBeUndefined();
    h.pendingSwitch.set('s', { targetAgentKind: 'claude-code', sameAgentSelection: true });
    expect(deps.sendToSessionHint('s')).toBe(hint);
    expect(registerSource).toMatch(/new AgentInputCoordinator\(\{\s*sendToSessionHint: confirmedSendToSessionHint,/);
  });

  it('preserves initiatorSessionId when confirmedSendToSessionHint dynamically reads an ACP session hint', async () => {
    const h = recoveryFixture(); const deps = await recoveryAssembly(h.bindings);
    let helperEnabled = true;
    const acpSession = {
      sendToSessionInitiatorId: 'initiator-1',
      sendToSessionHint: { agentKind: 'acp', supportsRemote: false, initiatorSessionId: 'initiator-1' },
      readSendToSessionHint: vi.fn(async () => helperEnabled ? { agentKind: 'acp', supportsRemote: false } : undefined),
    };
    const getSession = (h.bindings.maker as { getSession: ReturnType<typeof vi.fn> }).getSession;
    getSession.mockReturnValue(acpSession);

    expect(await deps.sendToSessionHint('s', 'send')).toEqual({
      agentKind: 'acp',
      supportsRemote: false,
      initiatorSessionId: 'initiator-1',
    });
    expect(await deps.sendToSessionHint('s', 'live')).toEqual({
      agentKind: 'acp',
      supportsRemote: false,
      initiatorSessionId: 'initiator-1',
    });

    helperEnabled = false;
    expect(await deps.sendToSessionHint('s', 'send')).toBeUndefined();

    helperEnabled = true;
    h.pendingSwitch.set('s', { targetAgentKind: 'codex' });
    expect(await deps.sendToSessionHint('s', 'send')).toBeUndefined();
    expect(await deps.sendToSessionHint('s', 'live')).toEqual({
      agentKind: 'acp',
      supportsRemote: false,
      initiatorSessionId: 'initiator-1',
    });
    h.pendingSwitch.clear();

    acpSession.readSendToSessionHint.mockImplementationOnce(async () => {
      getSession.mockReturnValue({ id: 'replacement' });
      return { agentKind: 'acp', supportsRemote: false };
    });
    expect(await deps.sendToSessionHint('s', 'send')).toBeUndefined();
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

  it.each(['rebuild', 'rebuild-during-pre-send-auto-resume', 'queued-input'])('keeps %s synchronous when clearError returns a projection', async (entry) => {
    const h = recoveryFixture(); const deps = await recoveryAssembly(h.bindings);
    if (entry === 'rebuild') {
      expect(deps.onRebuilt('s')).toBeUndefined();
      expect(h.order).toEqual(['clear', 'reset']);
    } else if (entry === 'rebuild-during-pre-send-auto-resume') {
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
