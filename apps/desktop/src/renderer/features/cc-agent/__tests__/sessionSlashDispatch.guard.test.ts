import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import { createHostIpcProxy } from '../../../../main/host-ipc-proxy';
import { findHostIpcEntry, hostIpcFingerprint, HOST_IPC_MANIFEST_PATH, HOST_IPC_PROTOCOL } from '@cindy/maker-shared/host-ipc-registry';
import { registerClientDesktopCommands } from '../../../../main/commands/clientIpc';
import { matchWindowSlashCommandName } from '../../../lib/navigationCommands';
import { startReviewOnDevice } from '../../../lib/startReviewOnDevice';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as slash from '../../../lib/slashCommands';
import { rebaseQueueComposerEditContentAfterSlashCommandRewrite } from '../../../lib/queueComposerEdit';
import { toRemoteInputInvokeArgs } from '../../../../shared/remoteInputWire';

const source = ts.createSourceFile('CCAgentSessionView.tsx', readFileSync(
  new URL('../CCAgentSessionView.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks = new Map<string, string>();
const reviewPageEffects: string[] = [];
const allCommandsEffects: string[] = [];
const allCommandsSessionEffects: string[] = [];
function visit(node: ts.Node) {
  if (ts.isCallExpression(node) && node.expression.getText(source) === 'useLayoutEffect' &&
      node.arguments[0]?.getText(source).includes('reviewPageRef')) {
    reviewPageEffects.push(node.getText(source));
  }
  if (ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect' &&
      node.arguments[0]?.getText(source).includes('allCommandsReuseKeyRef')) {
    allCommandsEffects.push(node.getText(source));
  }
  if (ts.isCallExpression(node) && node.expression.getText(source) === 'useLayoutEffect' &&
      node.arguments[0]?.getText(source).includes('allCommandsSessionIdRef')) {
    allCommandsSessionEffects.push(node.getText(source));
  }
  if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)) {
    const call = node.initializer as ts.CallExpression;
    if (call.expression.getText(source) === 'useCallback') {
      callbacks.set(node.name.getText(source), ts.transpileModule(`(${call.arguments[0].getText(source)})`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
      }).outputText);
    }
  }
  ts.forEachChild(node, visit);
}
visit(source);

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function harness(agentKind = 'pi', remoteDeviceId?: string, runtimeOnly = false) {
  vi.stubGlobal('window', { setTimeout });
  const discovered: slash.UnifiedCommand = {
    kind: 'agent-skill', source: 'skill', name: 'demo', scope: 'repo', runtimeStatus: 'discovered',
  };
  const loaded: slash.UnifiedCommand = { ...discovered, runtimeStatus: 'loaded', runtimeCommandName: 'skill:demo' };
  let ready = false;
  let release!: () => void;
  const preparation = new Promise<void>(resolve => { release = () => { ready = true; resolve(); }; });
  const create = vi.fn((..._args: any[]) => preparation.then((): { accepted: boolean; piRuntimePrepared?: true } => ({ accepted: true, piRuntimePrepared: true })));
  const send = vi.fn(async (..._args: any[]) => false);
  const session = { id: 'cold', agentKind, model: 'saved-model', effort: 'high', permissionMode: 'ask',
    workingDir: '/project', status: 'active', source: 'user', orcaRole: null,
    extraDirs: ['/reference', 'cindy-library:/library'], writableDirs: ['/output'] };
  const environment: Record<string, any> = {
    ...slash, toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn() }, extractIpcError: () => null, session, sessionId: session.id, remoteDeviceId, catalogDeviceId: remoteDeviceId,
    pluginEngineTask: false,
    pluginEngineSwitchIntent: null,
    effectiveManagedBinding: null, usageSwitchPending: false, allowManagedSourceSwitch: false,
    dbToMakerAgentKind: (kind: string) => kind,
    buildCreateOptsForCurrentSession: (_id: string, model: string, effort: string, permissionMode: string, workingDir: string) =>
      ({ model, effort, permissionMode, workingDir }),
    window: { setTimeout, electronAPI: { maker: { prewarmSession: create }, deviceLink: { invoke: create } } },
    prewarmSessionOnDevice: (deviceId: string, id: string, createOpts: unknown) =>
      create(deviceId, 'maker:session:prewarm', toRemoteInputInvokeArgs('maker:session:prewarm', [id, createOpts])),
    CINDY_MAKE_ENABLED: true, allCommandsRef: { current: [discovered] }, allCommandsSessionIdRef: { current: session.id },
    getHelpCommandsSnapshot: async () => [discovered],
    loadAllCommands: async () => ready ? [loaded] : runtimeOnly ? [] : [discovered],
    setAllCommands: vi.fn(), isRemoteSession: false,
    readOnly: false, cindyMakeInputLocked: false, awaitingSessionCreation: false, creationFailed: false,
    invalidateHistoryRecoveryNavigation: vi.fn(),
    matchNavigationCommandName: () => null, tryHandleNavigationCommand: async () => false,
    navigate: vi.fn(), t: (key: string) => key, canNavigateSession: true, navigationMode: 'default',
    maybeShowContextUsage: async () => false, sessionRef: { current: session },
    displayAgentKind: agentKind, isCodex: agentKind === 'codex', agentSwitchIntent: null,
    vendorAuthGate: { checkAndConfirm: async () => ({ proceed: true }) },
    folderPickerOpen: false, sessionHandoffPreparing: false, isOrcaLeadSession: () => false,
    isRunningRef: { current: true }, botChatIdentity: null,
    readSendFollowCancelGeneration: () => 0, requestFollowLatest: vi.fn(), sendMessage: send, steerMessage: send,
  };
  const bind = (name: string) => {
    const code = callbacks.get(name);
    if (!code) return undefined;
    return environment[name] = runInNewContext(code, environment);
  };
  bind('preparePiRuntimeForDispatch');
  bind('maybeDispatchDesktopSlashCommand');
  const handleSend = bind('handleSend');
  return { create, send, release, environment, handleSend, bind };
}

function clearHarness(remoteDeviceId?: string) {
  const h = harness('codex', remoteDeviceId);
  const clearSession = vi.fn(async (_id: string) => {});
  const executeDesktopCommand = vi.fn();
  const accepted = vi.fn();
  const env = h.environment;
  const catalog = [{ kind: 'desktop', name: 'clear' }];
  Object.assign(env, {
    allCommandsRef: { current: catalog }, makerChatStore: { clearSession },
    dataOwnerId: 'sender', dataOwnerGeneration: 1,
    isDataOwnerGenerationCurrent: (owner: { dataOwnerId: string; generation: number }) =>
      owner.dataOwnerId === 'sender' && owner.generation === 1,
    getStickySessionDeviceId: () => remoteDeviceId,
    dispatchDeferredUiAssignment: async () => {},
  });
  env.window.electronAPI.maker.executeDesktopCommand = executeDesktopCommand;
  vi.stubGlobal('window', env.window);
  const submit = (message = '/clear') => h.handleSend(message, 'chosen-model', 'medium', 'ask', [], [], { onDeferredAccepted: accepted });
  return { ...h, submit, clearSession, executeDesktopCommand, accepted, catalog };
}

it.each(['stay', 'discovery', 'accepted'])('starts one clear on the submitting task (switch=%s)', async switchAt => {
  const h = clearHarness();
  h.environment.allCommandsRef.current = [];
  h.environment.getHelpCommandsSnapshot = async () => {
    if (switchAt === 'discovery') h.environment.sessionRef.current = { id: 'other' };
    return h.catalog;
  };
  h.accepted.mockImplementation(() => {
    expect(h.clearSession).toHaveBeenCalledWith('cold');
    if (switchAt === 'accepted') h.environment.sessionRef.current = { id: 'other' };
  });
  await expect(h.submit()).resolves.toBe(true);
  expect(h.accepted).toHaveBeenCalledOnce();
  expect(h.clearSession).toHaveBeenCalledOnce();
  expect(h.executeDesktopCommand).not.toHaveBeenCalled();
  expect(h.send).not.toHaveBeenCalled();
});

it('handles a multiline /clear argument as part of the desktop command', async () => {
  const h = clearHarness();
  await expect(h.submit('/CLEAR\n\nNext draft')).resolves.toBe(true);
  expect(h.clearSession).toHaveBeenCalledExactlyOnceWith('cold');
  expect(h.accepted).toHaveBeenCalledOnce();
  expect(h.send).not.toHaveBeenCalled();
});

it.each(['skill', 'desktop', 'unavailable'])('reports the dispatched kind of a refused /clear placeholder (%s)', async kind => {
  const h = harness('pi');
  const env = h.environment;
  const placeholder = { kind: 'desktop', name: 'clear' };
  const skill = { kind: 'agent-skill', source: 'skill', name: 'clear', scope: 'repo', runtimeStatus: 'loaded', runtimeCommandName: 'skill:clear' };
  const clearSession = vi.fn().mockRejectedValue(new Error('unavailable'));
  Object.assign(env, {
    allCommandsRef: { current: [placeholder] }, makerChatStore: { clearSession },
    loadAllCommands: async (...args: any[]) => {
      if (kind === 'unavailable') return [{ ...skill, runtimeStatus: 'discovered', runtimeCommandName: undefined }];
      args[2].onPiRuntimeStatus('loaded');
      return [kind === 'skill' ? skill : placeholder];
    },
    dataOwnerId: 'sender', dataOwnerGeneration: 1,
    isDataOwnerGenerationCurrent: () => true, getStickySessionDeviceId: () => undefined,
  });
  h.create.mockRejectedValue(new Error('runtime unavailable'));
  const resolved = vi.fn();
  const sent = h.handleSend('/clear old prompt', 'chosen-model', 'medium', 'ask', [], [], { onLocalClearResolved: resolved });
  if (kind === 'unavailable') await expect(sent).rejects.toThrow('runtime unavailable');
  else await expect(sent).resolves.toBe(false);
  if (kind === 'unavailable') expect(resolved).not.toHaveBeenCalled();
  else expect(resolved).toHaveBeenCalledExactlyOnceWith(kind === 'desktop');
  expect(clearSession).toHaveBeenCalledTimes(kind === 'desktop' ? 1 : 0);
  if (kind === 'skill') expect(h.send.mock.calls[0][0]).toBe('/skill:clear old prompt');
  else expect(h.send).not.toHaveBeenCalled();
});

it.each([
  { kind: 'desktop', message: 'Newer draft\n\n/clear old prompt', cleared: false, sent: 'Newer draft\n\n/clear old prompt' },
  { kind: 'skill', message: 'Newer draft\n\n/clear old prompt', cleared: false, sent: 'Newer draft\n\n/clear old prompt' },
  { kind: 'desktop', message: '/clear old prompt\n\nNewer draft', cleared: true, sent: undefined },
  { kind: 'skill', message: '/clear old prompt\n\nNewer draft', cleared: false, sent: '/skill:clear old prompt\n\nNewer draft' },
])('routes combined text by its leading command only ($kind, $message)', async ({ kind, message, cleared, sent }) => {
  const h = harness('pi');
  const clearSession = vi.fn(async () => {});
  const skill = { kind: 'agent-skill', source: 'skill', name: 'clear', scope: 'repo', runtimeStatus: 'loaded', runtimeCommandName: 'skill:clear' };
  Object.assign(h.environment, {
    allCommandsRef: { current: [{ kind: 'desktop', name: 'clear' }] }, makerChatStore: { clearSession },
    loadAllCommands: async (...args: any[]) => {
      args[2].onPiRuntimeStatus('loaded');
      return [kind === 'skill' ? skill : { kind: 'desktop', name: 'clear' }];
    },
    dataOwnerId: 'sender', dataOwnerGeneration: 1, isDataOwnerGenerationCurrent: () => true,
    getStickySessionDeviceId: () => undefined, dispatchDeferredUiAssignment: async () => {},
  });
  h.send.mockResolvedValue(true);
  await expect(h.handleSend(message, 'chosen-model', 'medium', 'ask', [], [], {})).resolves.toBe(true);
  expect(clearSession).toHaveBeenCalledTimes(cleared ? 1 : 0);
  expect(h.send.mock.calls[0]?.[0]).toBe(sent);
});

it.each(['codex', 'pi'])('accepts a send deferred for a working directory exactly once (%s)', async agentKind => {
  const h = harness(agentKind);
  const env = h.environment;
  const message = agentKind === 'pi' ? '/clear old prompt' : 'Plain message';
  const skill = { kind: 'agent-skill', source: 'skill', name: 'clear', scope: 'repo', runtimeStatus: 'loaded', runtimeCommandName: 'skill:clear' };
  env.session.workingDir = null;
  Object.assign(env, {
    allCommandsRef: { current: [{ kind: 'desktop', name: 'clear' }] },
    loadAllCommands: async (...args: any[]) => {
      args[2].onPiRuntimeStatus('loaded');
      return [skill];
    },
    pendingSendRef: { current: null }, setFolderPickerOpen: vi.fn(), refreshServerSession: vi.fn(),
    dispatchDeferredUiAssignment: async () => {}, log: { warn: vi.fn(), error: vi.fn() },
  });
  const accepted = vi.fn();
  const resolved = vi.fn();
  await expect(h.handleSend(message, 'chosen-model', 'medium', 'ask', [], [], { onDeferredAccepted: accepted, onLocalClearResolved: resolved })).resolves.toBe(false);
  expect(resolved).toHaveBeenLastCalledWith(false);
  expect(env.setFolderPickerOpen).toHaveBeenCalledWith(true);
  expect(accepted).not.toHaveBeenCalled();
  h.send.mockResolvedValue(true);
  h.release();
  const change = h.bind('handleWorkingDirChange');
  change('/selected-project');
  await vi.waitFor(() => expect(accepted).toHaveBeenCalledOnce());
  change('/selected-project');
  await Promise.resolve();
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.send.mock.calls[0][0]).toBe(agentKind === 'pi' ? '/skill:clear old prompt' : message);
  expect(accepted).toHaveBeenCalledOnce();
});

it.each(['owner', 'origin'])('rejects a local clear if the %s changes during command discovery', async change => {
  const h = clearHarness();
  h.environment.allCommandsRef.current = [];
  h.environment.getHelpCommandsSnapshot = async () => {
    if (change === 'owner') h.environment.isDataOwnerGenerationCurrent = () => false;
    else h.environment.getStickySessionDeviceId = () => 'peer';
    return h.catalog;
  };
  await expect(h.submit()).resolves.toBe(false);
  expect(h.clearSession).not.toHaveBeenCalled();
  expect(h.executeDesktopCommand).not.toHaveBeenCalled();
  expect(h.accepted).not.toHaveBeenCalled();
});

it('keeps a failed clear unaccepted and reports it without dispatching a second time', async () => {
  const h = clearHarness();
  h.clearSession.mockRejectedValueOnce(new Error('unavailable'));
  await expect(h.submit()).resolves.toBe(false);
  expect(h.environment.toast.error).toHaveBeenCalledOnce();
  expect(h.accepted).not.toHaveBeenCalled();
  expect(h.executeDesktopCommand).not.toHaveBeenCalled();
});

it.each(['readOnly', 'agent', 'device', 'ssh'])('preserves the %s boundary for /clear', async origin => {
  const h = clearHarness(origin === 'device' ? 'peer' : undefined);
  if (origin === 'readOnly') h.environment.readOnly = true;
  if (origin === 'agent') h.environment.allCommandsRef.current = [{ kind: 'agent-skill', name: 'clear' }];
  if (origin === 'ssh') {
    h.environment.isRemoteSession = true;
    h.environment.session.remoteHostId = 'ssh';
  }
  await h.submit();
  expect(h.clearSession).not.toHaveBeenCalled();
  expect(h.executeDesktopCommand).toHaveBeenCalledTimes(origin === 'device' || origin === 'ssh' ? 1 : 0);
  expect(h.send).toHaveBeenCalledTimes(origin === 'agent' ? 1 : 0);
});

it.each(['queue', 'steer'])('waits beyond the retry budget before sending a cold skill (%s)', async deliveryMode => {
  vi.useFakeTimers();
  const h = harness();
  const submission = h.handleSend('/demo hello', 'chosen-model', 'medium', 'ask', [], [], {
    deliveryMode, pastedTextRanges: [{ start: 6, end: 11 }],
  });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(h.send).not.toHaveBeenCalled();
  expect(h.create).toHaveBeenCalledOnce();
  h.release();
  await submission;
  expect(h.send.mock.calls[0][0]).toBe('/skill:demo hello');
  expect(h.send.mock.calls[0][7].pastedTextRanges).toEqual([{ start: 12, end: 17 }]);
  expect(h.create.mock.calls[0][1]).toMatchObject({
    purpose: 'pi-skill-dispatch', model: 'chosen-model', workingDir: '/project',
  });
  expect(h.create.mock.calls[0][1].extraDirs).toBeUndefined();
  expect(h.create.mock.calls[0][1].writableDirs).toBeUndefined();
});

it('prepares on the controlled device for callers without a custom preparation callback', async () => {
  const h = harness('pi', 'controlled-device');
  const dispatch = h.environment.maybeDispatchDesktopSlashCommand('/demo', [], {
    allowDesktopDispatch: false, piRuntimeRetryDelaysMs: [], workingDirOverride: '/selected-project',
  });
  h.release();
  await expect(dispatch).resolves.toMatchObject({ message: '/skill:demo', handled: false });
  expect(h.create.mock.calls[0]).toEqual(['controlled-device', 'maker:session:prewarm', ['cold', expect.objectContaining({
    purpose: 'pi-skill-dispatch', workingDir: '/selected-project', model: 'saved-model',
  })]]);
});

it('keeps the draft when a legacy controlled Desktop only schedules prewarming', async () => {
  const h = harness('pi', 'controlled-device');
  h.create.mockResolvedValueOnce({ accepted: true });
  await expect(h.handleSend('/demo', 'chosen-model', 'medium', 'ask')).rejects.toThrow();
  expect(h.send).not.toHaveBeenCalled();
});

it.each(['failed', 'unknown'])('reconciles a transient %s catalog until the alias loads', async status => {
  const h = harness();
  const load = h.environment.loadAllCommands;
  h.environment.loadAllCommands = async (...args: any[]) => {
    args.find(arg => arg?.onPiRuntimeStatus)?.onPiRuntimeStatus(status);
    return load(...args);
  };
  const sent = h.handleSend('/demo', 'chosen-model', 'medium', 'ask');
  await vi.waitFor(() => expect(h.create).toHaveBeenCalledOnce());
  h.release();
  await sent;
  expect(h.send.mock.calls[0][0]).toBe('/skill:demo');
});

it.each([true, false])('waits for late Pi capture and preserves input on exhaustion (recovers=%s)', async recovers => {
  vi.useFakeTimers();
  const h = harness();
  const first = await h.environment.loadAllCommands();
  const start = Date.now();
  h.environment.loadAllCommands = async () => recovers && Date.now() - start >= 53_000
    ? [{ ...first[0], runtimeStatus: 'loaded', runtimeCommandName: 'skill:demo' }] : first;
  h.release();
  const sent = h.handleSend('/demo', 'chosen-model', 'medium', 'ask');
  const outcome = recovers ? sent : expect(sent).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(8_000);
  expect(h.send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(55_000);
  await outcome;
  if (recovers) expect(h.send.mock.calls[0][0]).toBe('/skill:demo');
  else expect(h.send).not.toHaveBeenCalled();
});

it.each([true, false])('admits an archived Skill send before activating the task (allowed=%s)', async allowed => {
  const h = harness();
  const env = h.environment;
  env.session.status = 'archived';
  env.vendorAuthGate.checkAndConfirm = vi.fn(async () => ({ proceed: allowed }));
  let persisted = false;
  env.sessionService = { setStatus: vi.fn(async () => { await Promise.resolve(); persisted = true; }) };
  env.patchLocalSession = env.setServerSession = env.emitRefresh = vi.fn();
  h.create.mockImplementation(async () => {
    expect(persisted).toBe(true);
    h.release();
    return { accepted: true, piRuntimePrepared: true };
  });
  await h.handleSend('/demo', 'chosen-model', 'medium', 'ask');
  expect(env.sessionService.setStatus).toHaveBeenCalledTimes(allowed ? 1 : 0);
  expect(h.create).toHaveBeenCalledTimes(allowed ? 1 : 0);
  if (allowed) expect(h.send.mock.calls[0][0]).toBe('/skill:demo');
  else expect(h.send).not.toHaveBeenCalled();
});

it.each(['queue', 'steer'] as const)('uses the selected engine only for the next %s input', async deliveryMode => {
  const h = harness('codex');
  h.environment.agentSwitchIntent = { target: 'pi', model: 'chosen-model' };
  h.environment.displayAgentKind = 'pi';
  h.create.mockImplementation(async () => {
    h.release();
    return { accepted: true, piRuntimePrepared: true, pendingRouteApplied: true };
  });
  await h.handleSend('/demo', 'chosen-model', 'medium', 'ask', [], [], { deliveryMode });
  expect(h.create).toHaveBeenCalledTimes(deliveryMode === 'steer' ? 0 : 1);
  expect(h.send.mock.calls[0][0]).toBe(deliveryMode === 'steer' ? '/demo' : '/skill:demo');
});

it('ignores the previous Pi alias when the next input switches away from Pi', async () => {
  const h = harness();
  h.environment.agentSwitchIntent = { target: 'codex' };
  h.environment.displayAgentKind = 'codex';
  h.environment.allCommandsRef.current = [{ name: 'demo', kind: 'agent-skill', runtimeCommandName: 'skill:demo' }];
  h.environment.loadAllCommands = async () => [];
  await h.handleSend('/demo', 'chosen-model', 'medium', 'ask');
  expect(h.create).not.toHaveBeenCalled();
  expect(h.send.mock.calls[0][0]).toBe('/demo');
});

it.each(['literal', 'codex', 'claude-code'])('leaves %s input unchanged without starting Pi', async kind => {
  const h = harness(kind === 'literal' ? 'pi' : kind);
  await h.handleSend('/demo hello', 'chosen-model', 'medium', 'ask', [], [], { literalText: kind === 'literal' });
  expect(h.create).not.toHaveBeenCalled();
  expect(h.send.mock.calls[0][0]).toBe('/demo hello');
});

it('does not send plain text after runtime preparation fails', async () => {
  const h = harness();
  h.create.mockRejectedValueOnce(new Error('runtime unavailable'));
  await expect(h.handleSend('/demo', 'chosen-model', 'medium', 'ask')).rejects.toThrow('runtime unavailable');
  expect(h.environment.toast.error).toHaveBeenCalledWith(expect.stringContaining('runtime unavailable'));
  expect(h.send).not.toHaveBeenCalled();
});

it('keeps unknown commands literal without starting Pi', async () => {
  const h = harness();
  await h.handleSend('/unknown hello', 'chosen-model', 'medium', 'ask');
  expect(h.create).not.toHaveBeenCalled();
  expect(h.send.mock.calls[0][0]).toBe('/unknown hello');
});

it('waits for a cold skill before saving a queue edit and rebases its metadata', async () => {
  const h = harness();
  const update = vi.fn(async () => true);
  Object.assign(h.environment, {
    activeQueueComposerEdit: { clientId: 'queued', sessionId: 'cold', draftKey: 'draft' },
    queueComposerEditSavingRef: { current: false },
    isQueueComposerEditSaving: () => false,
    setQueueComposerEditSaving: vi.fn(() => true),
    completeQueueComposerEditSession: vi.fn(),
    discardQueueComposerEditSession: vi.fn(),
    rebaseQueueComposerEditContentAfterSlashCommandRewrite, updateQueueItemContent: update,
    clearComposerDraftAndNotify: vi.fn(), isCurrentQueueComposerEdit: () => false,
    hasComposerVoiceDictation: () => false,
  });
  const submission = h.bind('submitQueueComposerEdit')('queued', {
    text: '/demo hello', pastedTextRanges: [{ start: 6, end: 11 }], agentReferences: [], slashCommandRanges: [],
  }, []);
  await vi.waitFor(() => expect(h.create).toHaveBeenCalledOnce());
  expect(update).not.toHaveBeenCalled();
  h.release();
  await expect(submission).resolves.toBe(true);
  expect(update).toHaveBeenCalledWith('queued', expect.objectContaining({ content: expect.objectContaining({
    text: '/skill:demo hello', pastedTextRanges: [{ start: 12, end: 17 }],
  }) }));
});

it.each([undefined, 'controlled-device'])('resumes directory selection with the pending model and rewritten skill (device: %s)', async remoteDeviceId => {
  const h = harness('pi', remoteDeviceId, true);
  let completed!: () => void;
  const submission = new Promise<void>(resolve => { completed = resolve; });
  Object.assign(h.environment, {
    refreshServerSession: vi.fn(), log: { warn: vi.fn() },
    pendingSendRef: { current: {
      message: '/demo hello', model: 'pending-model', effort: 'medium', permissionMode: 'ask',
      files: [], mentions: [], pastedTextRanges: [{ start: 6, end: 11 }], resolveSubmission: completed,
    } },
  });
  h.bind('handleWorkingDirChange')('/selected-project');
  await vi.waitFor(() => expect(h.create).toHaveBeenCalledOnce());
  expect(h.send).not.toHaveBeenCalled();
  h.release();
  await submission;
  expect(h.send.mock.calls[0][0]).toBe('/skill:demo hello');
  expect(h.send.mock.calls[0][4]).toBe('/selected-project');
  expect(h.send.mock.calls[0][7].pastedTextRanges).toEqual([{ start: 12, end: 17 }]);
  const createOpts = expect.objectContaining({ model: 'pending-model', effort: 'medium', permissionMode: 'ask', workingDir: '/selected-project' });
  expect(h.create.mock.calls[0]).toEqual(remoteDeviceId
    ? [remoteDeviceId, 'maker:session:prewarm', ['cold', createOpts]]
    : ['cold', createOpts]);
});

it('invalidates a pending review on task or owner change without losing the live Host connection', () => {
  const effects: { dependencies?: unknown[]; dispose?: () => void }[] = [];
  const reviewPageRef = { current: { connected: true } };
  let effectIndex = 0;
  let reportState: (state: { status: string; connection?: number }) => void = () => {};
  const stop = vi.fn();
  const subscribe = vi.fn((listener: typeof reportState) => { reportState = listener; return stop; });
  const scope = {
    sessionId: 'first', dataOwnerGeneration: 1, remoteDeviceId: undefined,
    reviewPageRef, setCommandConnection: vi.fn(),
    window: { electronAPI: { hostClientMode: true, hostConnection: { onStateChanged: subscribe } } },
    useLayoutEffect(effect: () => (() => void) | undefined, dependencies: unknown[]) {
      const index = effectIndex++;
      const previous = effects[index];
      if (previous?.dependencies?.every((value, position) => value === dependencies[position])) return;
      previous?.dispose?.();
      effects[index] = { dependencies, dispose: effect() };
    },
  };
  const script = ts.transpileModule(reviewPageEffects.join(';'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const render = () => { effectIndex = 0; runInNewContext(script, scope); };
  render();
  reportState({ status: 'connected', connection: 1 });
  const first = reviewPageRef.current;
  scope.sessionId = 'second';
  render();
  expect(reviewPageRef.current).not.toBe(first);
  const second = reviewPageRef.current;
  scope.dataOwnerGeneration++;
  render();
  expect(reviewPageRef.current).not.toBe(second);
  expect(reviewPageRef.current.connected).toBe(true);
  expect(subscribe).toHaveBeenCalledOnce();
  expect(stop).not.toHaveBeenCalled();
  reportState({ status: 'reconnecting' });
  expect(reviewPageRef.current.connected).toBe(false);
});

it.each([true, false])('routes /review on the same page across Host reconnections (offered=%s)', async offered => {
  const handlers = new Map<string, Parameters<IpcMain['handle']>[1]>();
  let available: boolean | null = offered ? null : true;
  const entry = findHostIpcEntry('maker:review:start')!;
  const proxy = createHostIpcProxy({ baseUrl: 'http://127.0.0.1', token: 'fixture', instanceId: 'host', applyAuthState() {},
    readOwner: () => ({ dataOwnerId: 'fixture', ownerGeneration: 1, canEnterApp: true }), fetch: async url => {
      expect(new URL(String(url)).pathname).toBe(HOST_IPC_MANIFEST_PATH);
      if (available === null) return new Response(null, { status: 503 });
      return Response.json({ protocol: HOST_IPC_PROTOCOL, instanceId: 'host',
        entries: available ? [{ channel: entry.channel, fingerprint: hostIpcFingerprint(entry) }] : [] });
    } });
  registerClientDesktopCommands({ handle: (key, fn) => { handlers.set(key, fn); } },
    () => null, () => {}, () => proxy.supports(entry));
  const h = harness('codex');
  const review = vi.fn().mockResolvedValue(undefined);
  const api = { hostClientMode: true, maker: { startReview: review, listDesktopCommands: async () =>
    handlers.get('maker:list-desktop-commands')!({} as IpcMainInvokeEvent) } };
  vi.stubGlobal('window', { electronAPI: api });
  const read = (agent: 'codex', dir: string, options: Parameters<typeof slash.loadAllCommands>[2]) =>
    slash.loadAllCommands(agent, dir, { ...options, skipAgentCommands: true, skipAgentSkills: true });
  const catalog = await read('codex', '/project', {});
  expect(catalog.some(cmd => cmd.name === 'review')).toBe(!offered);
  Object.assign(h.environment, { window, allCommandsRef: { current: catalog }, startReviewOnDevice, matchWindowSlashCommandName,
    loadAllCommands: read, getDataOwnerGeneration: () => 1, isDataOwnerGenerationCurrent: () => true,
    reviewPageRef: { current: { connected: true } }, agentDeviceId: null, rightSidebarDeviceLinkDeviceId: null, dispatchDeferredUiAssignment: async () => {} });
  const captureReviewAction = vi.fn<(sourceSessionId: string) => string | null>(() => 'original-click');
  const submit = () => h.handleSend('/review', 'chosen-model', 'medium', 'ask', [], [], { captureReviewAction });
  available = offered;
  proxy.invalidate();
  await submit();
  await submit();
  expect(h.send.mock.calls.map(call => call[0])).toEqual(offered ? [] : ['/review', '/review']);
  expect(h.environment.allCommandsRef.current.some((cmd: slash.UnifiedCommand) => cmd.name === 'review')).toBe(offered);
  expect(review.mock.calls).toEqual(offered ? Array(2).fill([{ sourceSessionId: 'cold', reviewActionId: 'original-click' }]) : []);
  expect(captureReviewAction.mock.calls).toEqual(offered ? [['cold'], ['cold']] : []);
  available = null;
  proxy.invalidate();
  await expect(submit()).resolves.toBe(false);
  available = offered;
  h.environment.isDataOwnerGenerationCurrent = () => false;
  await expect(submit()).resolves.toBe(false);
  expect(captureReviewAction).toHaveBeenCalledTimes(offered ? 2 : 0);
  if (offered) {
    h.environment.isDataOwnerGenerationCurrent = () => true;
    captureReviewAction.mockReturnValueOnce(null);
    await expect(submit()).resolves.toBe(false);
  }
  expect(h.send).toHaveBeenCalledTimes(offered ? 0 : 2);
  expect(review).toHaveBeenCalledTimes(offered ? 2 : 0);
});

it('isolates allCommandsRef across directory, engine, owner switches and ignores stale responses while falling back on immediate /clear', async () => {
  expect(allCommandsEffects).toHaveLength(1);
  expect(allCommandsSessionEffects).toHaveLength(1);
  const effects: { dependencies?: unknown[]; dispose?: () => void }[] = [];
  const sessionEffects: { dependencies?: unknown[]; dispose?: () => void }[] = [];
  const allCommandsRef = { current: [] as slash.UnifiedCommand[] };
  const allCommandsReuseKeyRef = { current: '' };
  const allCommandsSessionIdRef = { current: 's1' as string | undefined };
  const pending: Array<{ sessionId?: string; resolve: (cmds: slash.UnifiedCommand[]) => void }> = [];
  const loadAllCommands = vi.fn((_kind: unknown, _wd: unknown, opts: { sessionId?: string }) =>
    new Promise<slash.UnifiedCommand[]>((resolve) => {
      pending.push({ sessionId: opts.sessionId, resolve });
    }),
  );
  const scope = {
    allCommandsRef,
    allCommandsReuseKeyRef,
    allCommandsSessionIdRef,
    awaitingCreation: false,
    remoteDeviceId: undefined as string | undefined,
    commandConnection: 1,
    isRemoteSession: false,
    dataOwnerId: 'owner-1',
    dataOwnerGeneration: 1,
    session: { id: 's1', agentKind: 'claude-code', agentDeviceId: null, workingDir: '/project-a' } as {
      id: string;
      agentKind: string;
      agentDeviceId: null;
      workingDir: string;
    },
    window: { electronAPI: { hostClientMode: false } },
    dbToMakerAgentKind: (kind?: string) => kind ?? 'claude-code',
    isPluginEngineKind: () => false,
    loadAllCommands,
    useEffect(effect: () => (() => void) | undefined, dependencies: unknown[]) {
      const previous = effects[0];
      if (previous?.dependencies?.every((value, idx) => value === dependencies[idx])) return;
      previous?.dispose?.();
      effects[0] = { dependencies, dispose: effect() };
    },
    useLayoutEffect(effect: () => (() => void) | undefined, dependencies: unknown[]) {
      const previous = sessionEffects[0];
      if (previous?.dependencies?.every((value, idx) => value === dependencies[idx])) return;
      previous?.dispose?.();
      sessionEffects[0] = { dependencies, dispose: effect() };
    },
  };
  const script = ts.transpileModule(allCommandsEffects[0]!, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const sessionScript = ts.transpileModule(allCommandsSessionEffects[0]!, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const render = () => {
    runInNewContext(sessionScript, scope);
    runInNewContext(script, scope);
  };

  const cmdA: slash.UnifiedCommand = { kind: 'agent-skill', name: 'skill-a', source: 'skill' };
  const cmdB: slash.UnifiedCommand = { kind: 'agent-skill', name: 'skill-b', source: 'skill' };

  render();
  expect(pending).toHaveLength(1);
  pending.shift()!.resolve([cmdA]);
  await Promise.resolve();
  expect(allCommandsRef.current).toEqual([cmdA]);

  scope.session = { id: 's2', agentKind: 'claude-code', agentDeviceId: null, workingDir: '/project-a' };
  render();
  expect(allCommandsRef.current).toEqual([]);
  expect(allCommandsSessionIdRef.current).toBe('s2');
  const s2Flight = pending.shift()!;

  const sameDirectorySkillHandle = harness('claude-code');
  const sameDirectorySkillClear = vi.fn().mockResolvedValue(undefined);
  const sameDirectorySkillSnapshot = vi.fn().mockResolvedValue([{ kind: 'agent-skill', name: 'clear' } as slash.UnifiedCommand]);
  Object.assign(sameDirectorySkillHandle.environment, {
    allCommandsRef,
    allCommandsSessionIdRef,
    getHelpCommandsSnapshot: sameDirectorySkillSnapshot,
    makerChatStore: { clearSession: sameDirectorySkillClear },
    sessionId: 's2',
    session: { id: 's2', agentKind: 'claude-code', workingDir: '/project-a' },
    dataOwnerId: 'owner-1',
    dataOwnerGeneration: 1,
    isDataOwnerGenerationCurrent: () => true,
    getStickySessionDeviceId: () => undefined,
    readOnly: false,
    dispatchDeferredUiAssignment: async () => {},
    window: { electronAPI: { hostClientMode: false } },
  });
  await expect(sameDirectorySkillHandle.handleSend('/clear', 'model', 'medium', 'ask', [], [])).resolves.toBe(false);
  expect(sameDirectorySkillSnapshot).toHaveBeenCalledOnce();
  expect(sameDirectorySkillClear).not.toHaveBeenCalled();
  expect(sameDirectorySkillHandle.send).toHaveBeenCalledWith('/clear', 'model', 'medium', 'ask', '/project-a', [], [], expect.anything());

  const sameDirectoryHandle = harness('claude-code');
  const sameDirectoryClear = vi.fn().mockResolvedValue(undefined);
  const sameDirectorySnapshot = vi.fn().mockResolvedValue([{ kind: 'desktop', name: 'clear' } as slash.UnifiedCommand]);
  Object.assign(sameDirectoryHandle.environment, {
    allCommandsRef,
    allCommandsSessionIdRef,
    getHelpCommandsSnapshot: sameDirectorySnapshot,
    makerChatStore: { clearSession: sameDirectoryClear },
    sessionId: 's2',
    session: { id: 's2', agentKind: 'claude-code', workingDir: '/project-a' },
    dataOwnerId: 'owner-1',
    dataOwnerGeneration: 1,
    isDataOwnerGenerationCurrent: () => true,
    getStickySessionDeviceId: () => undefined,
    readOnly: false,
    dispatchDeferredUiAssignment: async () => {},
    window: { electronAPI: { hostClientMode: false } },
  });
  await expect(sameDirectoryHandle.handleSend('/clear', 'model', 'medium', 'ask', [], [])).resolves.toBe(true);
  expect(sameDirectorySnapshot).toHaveBeenCalledOnce();
  expect(sameDirectoryClear).toHaveBeenCalledWith('s2');

  scope.session = { id: 's3', agentKind: 'claude-code', agentDeviceId: null, workingDir: '/project-b' };
  render();
  expect(allCommandsRef.current).toEqual([]);
  const s3Flight = pending.shift()!;

  s2Flight.resolve([cmdA]);
  await Promise.resolve();
  expect(allCommandsRef.current).toEqual([]);

  const h = harness('claude-code');
  const clearSession = vi.fn().mockResolvedValue(undefined);
  const freshSnapshot = vi.fn().mockResolvedValue([{ kind: 'desktop', name: 'clear' } as slash.UnifiedCommand]);
  Object.assign(h.environment, {
    allCommandsRef,
    getHelpCommandsSnapshot: freshSnapshot,
    makerChatStore: { clearSession },
    sessionId: 's3',
    session: { id: 's3', agentKind: 'claude-code', workingDir: '/project-b' },
    dataOwnerId: 'owner-1',
    dataOwnerGeneration: 1,
    isDataOwnerGenerationCurrent: () => true,
    getStickySessionDeviceId: () => undefined,
    readOnly: false,
    dispatchDeferredUiAssignment: async () => {},
    window: { electronAPI: { hostClientMode: false } },
  });
  await expect(h.handleSend('/clear', 'model', 'medium', 'ask', [], [])).resolves.toBe(true);
  expect(freshSnapshot).toHaveBeenCalledTimes(1);
  expect(clearSession).toHaveBeenCalledWith('s3');

  s3Flight.resolve([cmdB]);
  await Promise.resolve();
  expect(allCommandsRef.current).toEqual([cmdB]);

  scope.dataOwnerId = 'owner-2';
  scope.dataOwnerGeneration = 2;
  render();
  expect(allCommandsRef.current).toEqual([]);
});

describe('desktop slash command attachment guard and dispatch acceptance', () => {
  const sampleAttachment = {
    id: 'att-1',
    name: 'shot.png',
    path: '/tmp/shot.png',
    ext: '.png',
    size: 16,
    category: 'image' as const,
    mimeType: 'image/png',
    url: 'xdt-image://cold/shot.png',
  };

  it.each(['help', 'clear', 'workflows', 'goal', 'learn', 'cmd', 'future-desktop-cmd'])(
    'blocks /%s when attachments are present without executing it',
    async (commandName) => {
      const h = harness('codex');
      const clearSession = vi.fn(async () => {});
      const executeDesktopCommand = vi.fn(async () => ({ accepted: true }));
      const accepted = vi.fn();
      const localClearResolved = vi.fn();
      Object.assign(h.environment, {
        allCommandsRef: { current: [{ kind: 'desktop', name: commandName }] },
        makerChatStore: { clearSession },
        dataOwnerId: 'sender',
        dataOwnerGeneration: 1,
        isDataOwnerGenerationCurrent: () => true,
        getStickySessionDeviceId: () => undefined,
        dispatchDeferredUiAssignment: async () => {},
        t: (key: string, params?: Record<string, string>) =>
          params?.command ? `${key}:${params.command}` : key,
      });
      h.environment.window.electronAPI.maker.executeDesktopCommand = executeDesktopCommand;
      vi.stubGlobal('window', h.environment.window);

      await expect(
        h.handleSend(`/${commandName} extra`, 'chosen-model', 'medium', 'ask', [sampleAttachment], [], {
          onDeferredAccepted: accepted,
          onLocalClearResolved: localClearResolved,
        }),
      ).resolves.toBe(false);

      expect(h.environment.toast.warning).toHaveBeenCalledWith(
        `commands.toast.attachmentsUnsupported:${commandName}`,
      );
      expect(executeDesktopCommand).not.toHaveBeenCalled();
      expect(clearSession).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
      expect(accepted).not.toHaveBeenCalled();
      if (commandName === 'clear') {
        expect(localClearResolved).toHaveBeenCalledExactlyOnceWith(false);
      }
    },
  );

  it('blocks renderer-side /context, client-mode /help, and /jump-session when attachments are present', async () => {
    const h = harness('claude-code');
    const insertSystemCard = vi.fn();
    const maybeShowContextUsage = vi.fn(async () => true);
    const tryHandleNavigationCommand = vi.fn(async (msg: string) => msg.startsWith('/jump-session'));
    Object.assign(h.environment, {
      insertSystemCard,
      maybeShowContextUsage,
      tryHandleNavigationCommand,
      matchNavigationCommandName: (msg: string) =>
        msg.startsWith('/jump-session') ? 'jump-session' : null,
      matchWindowSlashCommandName,
      commandsForHelpCard: () => [],
      getHelpCommandsSnapshot: async () => [{ kind: 'desktop', name: 'help' }],
      isDataOwnerGenerationCurrent: () => true,
      getDataOwnerGeneration: () => ({ dataOwnerId: 'sender', generation: 1 }),
      t: (key: string, params?: Record<string, string>) =>
        params?.command ? `${key}:${params.command}` : key,
    });
    h.environment.window.electronAPI.hostClientMode = true;
    vi.stubGlobal('window', h.environment.window);

    await expect(
      h.handleSend('/context', 'chosen-model', 'medium', 'ask', [sampleAttachment], []),
    ).resolves.toBe(false);
    expect(maybeShowContextUsage).not.toHaveBeenCalled();
    expect(h.environment.toast.warning).toHaveBeenLastCalledWith(
      'commands.toast.attachmentsUnsupported:context',
    );

    await expect(
      h.handleSend('/help', 'chosen-model', 'medium', 'ask', [sampleAttachment], []),
    ).resolves.toBe(false);
    expect(insertSystemCard).not.toHaveBeenCalled();
    expect(h.environment.toast.warning).toHaveBeenLastCalledWith(
      'commands.toast.attachmentsUnsupported:help',
    );

    tryHandleNavigationCommand.mockClear();
    await expect(
      h.handleSend('/jump-session target-1', 'chosen-model', 'medium', 'ask', [sampleAttachment], []),
    ).resolves.toBe(false);
    expect(tryHandleNavigationCommand).not.toHaveBeenCalled();
    expect(h.environment.toast.warning).toHaveBeenLastCalledWith(
      'commands.toast.attachmentsUnsupported:jump-session',
    );
  });

  it('still allows attachments for allowlisted /side and /issue desktop commands and agent skills', async () => {
    const h = harness('codex');
    const executeDesktopCommand = vi.fn(async () => ({ accepted: true }));
    const openSideChatTab = vi.fn(async () => true);
    const pendingIssueFilesRef: { current: unknown } = { current: undefined };
    Object.assign(h.environment, {
      allCommandsRef: {
        current: [
          { kind: 'desktop', name: 'side' },
          { kind: 'desktop', name: 'issue' },
          { kind: 'agent-skill', name: 'my-skill', source: 'skill' },
        ],
      },
      sideChatBlockedKey: null,
      openSideChatTab,
      pendingIssueFilesRef,
      dispatchDeferredUiAssignment: async () => {},
    });
    h.environment.window.electronAPI.maker.executeDesktopCommand = executeDesktopCommand;
    vi.stubGlobal('window', h.environment.window);

    await expect(
      h.handleSend('/side inspect this', 'chosen-model', 'medium', 'ask', [sampleAttachment], []),
    ).resolves.toBe(true);
    expect(openSideChatTab).toHaveBeenCalledWith('cold', {
      prompt: 'inspect this',
      attachments: [sampleAttachment],
    });

    await expect(
      h.handleSend('/issue bug report', 'chosen-model', 'medium', 'ask', [sampleAttachment], []),
    ).resolves.toBe(true);
    expect(pendingIssueFilesRef.current).toEqual([sampleAttachment]);
    expect(executeDesktopCommand).toHaveBeenCalledWith(
      'issue',
      expect.objectContaining({ sessionId: 'cold', args: 'bug report' }),
    );
    expect(h.environment.toast.warning).not.toHaveBeenCalled();

    h.send.mockResolvedValueOnce(true);
    await expect(
      h.handleSend('/my-skill check', 'chosen-model', 'medium', 'ask', [sampleAttachment], []),
    ).resolves.toBe(true);
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.environment.toast.warning).not.toHaveBeenCalled();
  });

  it('returns false without double-toasting when /goal or /learn returns accepted: false', async () => {
    const h = harness('codex');
    const executeDesktopCommand = vi.fn(async () => ({ accepted: false }));
    const accepted = vi.fn();
    Object.assign(h.environment, {
      allCommandsRef: {
        current: [
          { kind: 'desktop', name: 'goal' },
          { kind: 'desktop', name: 'learn' },
        ],
      },
      dispatchDeferredUiAssignment: async () => {},
    });
    h.environment.window.electronAPI.maker.executeDesktopCommand = executeDesktopCommand;
    vi.stubGlobal('window', h.environment.window);

    await expect(
      h.handleSend('/goal ship fix', 'chosen-model', 'medium', 'ask', [], [], {
        onDeferredAccepted: accepted,
      }),
    ).resolves.toBe(false);
    await expect(
      h.handleSend('/learn deploy', 'chosen-model', 'medium', 'ask', [], [], {
        onDeferredAccepted: accepted,
      }),
    ).resolves.toBe(false);

    expect(executeDesktopCommand).toHaveBeenCalledTimes(2);
    expect(accepted).not.toHaveBeenCalled();
    expect(h.environment.toast.error).not.toHaveBeenCalled();
  });

  it('accepts /cmd without waiting for the shell command to finish', async () => {
    const h = harness('codex');
    let finish!: () => void;
    const executeDesktopCommand = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const accepted = vi.fn();
    Object.assign(h.environment, {
      allCommandsRef: { current: [{ kind: 'desktop', name: 'cmd' }] },
      dispatchDeferredUiAssignment: async () => {},
    });
    h.environment.window.electronAPI.maker.executeDesktopCommand = executeDesktopCommand;
    vi.stubGlobal('window', h.environment.window);

    vi.useFakeTimers();
    const settled = vi.fn();
    void h.handleSend('/cmd sleep 20', 'chosen-model', 'medium', 'ask', [], [], {
      onDeferredAccepted: accepted,
    }).then(settled);
    await vi.advanceTimersByTimeAsync(2_000);
    const settledBeforeFinish = settled.mock.calls.length;
    finish();
    await vi.advanceTimersByTimeAsync(0);

    expect(settledBeforeFinish).toBe(1);
    expect(settled).toHaveBeenCalledExactlyOnceWith(true);
    expect(accepted).toHaveBeenCalledOnce();
    expect(executeDesktopCommand).toHaveBeenCalledOnce();
  });

  it('returns false and shows an error toast when executeDesktopCommand IPC throws (including /cmd and /issue), staying silent on OWNER_CHANGED', async () => {
    const h = harness('codex');
    const pendingIssueFilesRef: { current: unknown } = { current: undefined };
    const executeDesktopCommand = vi
      .fn()
      .mockRejectedValueOnce(new Error('[UNSUPPORTED_CAPABILITY] client mode'))
      .mockRejectedValueOnce(new Error('[INVALID_PARAMS] bad params'))
      .mockRejectedValueOnce(new Error('[OWNER_CHANGED] Active account changed'));
    Object.assign(h.environment, {
      allCommandsRef: {
        current: [
          { kind: 'desktop', name: 'cmd' },
          { kind: 'desktop', name: 'issue' },
        ],
      },
      pendingIssueFilesRef,
      extractIpcError: (err: unknown) => {
        const msg = err instanceof Error ? err.message : '';
        const match = msg.match(/^\[([A-Z_]+)\]/);
        return match ? { code: match[1], message: msg } : null;
      },
      dispatchDeferredUiAssignment: async () => {},
    });
    h.environment.window.electronAPI.maker.executeDesktopCommand = executeDesktopCommand;
    vi.stubGlobal('window', h.environment.window);

    await expect(
      h.handleSend('/cmd ls -la', 'chosen-model', 'medium', 'ask', [], []),
    ).resolves.toBe(false);
    expect(h.environment.toast.error).toHaveBeenLastCalledWith('ipcError.INTERNAL');

    await expect(
      h.handleSend('/issue broken', 'chosen-model', 'medium', 'ask', [sampleAttachment], []),
    ).resolves.toBe(false);
    expect(h.environment.toast.error).toHaveBeenLastCalledWith('ipcError.INVALID_PARAMS');
    expect(pendingIssueFilesRef.current).toBeUndefined();

    const errorCallsBeforeOwnerChange = h.environment.toast.error.mock.calls.length;
    await expect(
      h.handleSend('/cmd pwd', 'chosen-model', 'medium', 'ask', [], []),
    ).resolves.toBe(false);
    expect(h.environment.toast.error).toHaveBeenCalledTimes(errorCallsBeforeOwnerChange);
  });
});
