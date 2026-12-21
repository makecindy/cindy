import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import { createHostIpcProxy } from '../../../../main/host-ipc-proxy';
import { findHostIpcEntry, hostIpcFingerprint, HOST_IPC_MANIFEST_PATH, HOST_IPC_PROTOCOL } from '@cindy/maker-shared/host-ipc-registry';
import { registerClientDesktopCommands } from '../../../../main/commands/clientIpc';
import { matchWindowSlashCommandName } from '../../../lib/navigationCommands';
import { startReviewOnDevice } from '../../../lib/startReviewOnDevice';
import { afterEach, expect, it, vi } from 'vitest';
import * as slash from '../../../lib/slashCommands';
import { rebaseQueueComposerEditContentAfterSlashCommandRewrite } from '../../../lib/queueComposerEdit';

const source = ts.createSourceFile('CCAgentSessionView.tsx', readFileSync(
  new URL('../CCAgentSessionView.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks = new Map<string, string>();
const reviewPageEffects: string[] = [];
function visit(node: ts.Node) {
  if (ts.isCallExpression(node) && node.expression.getText(source) === 'useLayoutEffect' &&
      node.arguments[0]?.getText(source).includes('reviewPageRef')) {
    reviewPageEffects.push(node.getText(source));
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
    ...slash, toast: { error: vi.fn() }, extractIpcError: () => null, session, sessionId: session.id, remoteDeviceId, catalogDeviceId: remoteDeviceId,
    pluginEngineTask: false,
    pluginEngineSwitchIntent: null,
    effectiveManagedBinding: null, usageSwitchPending: false, allowManagedSourceSwitch: false,
    dbToMakerAgentKind: (kind: string) => kind,
    buildCreateOptsForCurrentSession: (_id: string, model: string, effort: string, permissionMode: string, workingDir: string) =>
      ({ model, effort, permissionMode, workingDir }),
    window: { setTimeout, electronAPI: { maker: { prewarmSession: create }, deviceLink: { invoke: create } } },
    CINDY_MAKE_ENABLED: true, allCommandsRef: { current: [discovered] },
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

it.each(['local', 'owner', 'device', 'moving', 'skill', 'edit', 'remote'])(
  'checks the submitting task after refreshing a Pi /clear command (%s)', async scenario => {
    const h = harness('pi', scenario === 'remote' ? 'controlled-device' : undefined);
    const desktop = { kind: 'desktop', name: 'clear', description: 'Clear' } as const;
    const catalog = Promise.withResolvers<slash.UnifiedCommand[]>();
    const clearSession = vi.fn();
    const dispatchCommand = vi.fn();
    const env = h.environment;
    let owner = 1;
    let device = env.remoteDeviceId;
    let moving = false;
    Object.assign(env, {
      confirmedSessionId: env.sessionId, dataOwnerId: 'owner', dataOwnerGeneration: owner,
      isDataOwnerGenerationCurrent: ({ generation }: { generation: number }) => generation === owner,
      getStickySessionDeviceId: () => device,
      sessionsStore: { findById: () => ({ taskMove: moving }) },
      isSessionReadOnly: (row: { taskMove: boolean }) => row.taskMove,
      allCommandsRef: { current: [desktop] }, loadAllCommands: () => catalog.promise, clearSession, dispatchCommand,
    });
    const pending = env.maybeDispatchDesktopSlashCommand('/clear', [], { allowDesktopDispatch: scenario !== 'edit' });
    if (scenario === 'owner') owner++;
    if (scenario === 'device') device = 'new-home';
    if (scenario === 'moving') moving = true;
    catalog.resolve(scenario === 'skill'
      ? [{ kind: 'agent-skill', name: 'clear', source: 'skill', runtimeCommandName: 'skill:clear' }]
      : [desktop]);
    const result = await pending;
    expect(clearSession).toHaveBeenCalledTimes(scenario === 'local' ? 1 : 0);
    expect(result.accepted).toBe(scenario === 'local' || scenario === 'remote');
    if (scenario === 'local') {
      expect(dispatchCommand).toHaveBeenCalledExactlyOnceWith(desktop,
        expect.objectContaining({ sessionId: 'cold', clearHandledBySender: true }));
    } else if (scenario === 'remote') {
      expect(dispatchCommand).toHaveBeenCalledExactlyOnceWith(desktop,
        { sessionId: 'cold', deviceId: 'controlled-device', workingDir: '/project' });
    } else {
      expect(dispatchCommand).not.toHaveBeenCalled();
    }
    if (scenario === 'skill') expect(result).toMatchObject({ handled: false, message: '/skill:clear' });
  },
);

it.each([
  'active', 'missing', 'wrong task', 'deleted', 'ssh', 'owner changed', 'device changed',
  'archiving', 'archived during read', 'moving', 'reloaded as deleted',
])(
  'rechecks an uncached local task before accepting /clear (%s)', async scenario => {
    const { environment: env } = harness();
    const desktop = { kind: 'desktop', name: 'clear', description: 'Clear' } as const;
    const reading = Promise.withResolvers<void>();
    const read = Promise.withResolvers<{ id: string; status: string; remoteHostId?: string }>();
    const get = vi.fn(() => { reading.resolve(); return read.promise; });
    const clearSession = vi.fn();
    const dispatchCommand = vi.fn();
    let current = true;
    let device: string | undefined;
    let cached: { id: string; status: string } | null = null;
    let onPatch!: (id: string, patch: object) => void;
    const unsubscribe = vi.fn();
    Object.assign(env, {
      confirmedSessionId: env.sessionId, dataOwnerId: 'owner', dataOwnerGeneration: 1,
      isDataOwnerGenerationCurrent: () => current, getStickySessionDeviceId: () => device,
      sessionsStore: {
        findById: () => cached,
        subscribePatches: (listener: typeof onPatch) => { onPatch = listener; return unsubscribe; },
        hasPendingStatusTransition: () => scenario === 'archiving',
      },
      sessionService: { get },
      isSessionReadOnly: (row: { status: string } | null) => row?.status === 'deleted',
      allCommandsRef: { current: [desktop] }, loadAllCommands: async () => [desktop], clearSession, dispatchCommand,
    });
    const pending = env.maybeDispatchDesktopSlashCommand('/clear');
    await reading.promise;
    expect(get).toHaveBeenCalledExactlyOnceWith('cold', { dataOwnerId: 'owner', ownerGeneration: 1 });
    expect(clearSession).not.toHaveBeenCalled();
    expect(dispatchCommand).not.toHaveBeenCalled();
    if (scenario === 'owner changed') current = false;
    if (scenario === 'device changed') device = 'other-home';
    onPatch('other', { status: 'archived' });
    if (scenario === 'archived during read') onPatch('cold', { status: 'archived' });
    if (scenario === 'reloaded as deleted') cached = { id: 'cold', status: 'deleted' };
    if (scenario === 'moving') onPatch('cold', { taskMove: true });
    if (scenario === 'missing') read.reject(new Error('NOT_FOUND'));
    else read.resolve({
      ...env.session,
      ...(scenario === 'wrong task' ? { id: 'other' } : {}),
      ...(scenario === 'deleted' ? { status: 'deleted' } : {}),
      ...(scenario === 'ssh' ? { remoteHostId: 'ssh' } : {}),
    });
    expect(await pending).toMatchObject({ handled: true, accepted: scenario === 'active' });
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(clearSession).toHaveBeenCalledTimes(scenario === 'active' ? 1 : 0);
    expect(dispatchCommand).toHaveBeenCalledTimes(scenario === 'active' ? 1 : 0);
  },
);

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
    queueComposerEditSavingRef: { current: false }, queueComposerEditCleanupRef: { current: null },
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
  expect(h.environment.setAllCommands.mock.lastCall[0].some((cmd: slash.UnifiedCommand) => cmd.name === 'review')).toBe(offered);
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
