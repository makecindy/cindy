import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';

beforeEach(() => {
  vi.resetModules();
});

function stubElectron() {
  const makerSpies = {
    submitRemotePluginSecret: vi.fn().mockResolvedValue({accepted: true}),
    submitRemotePluginConnection: vi.fn().mockResolvedValue({accepted: true}),
    setModel: vi.fn(),
    setEffort: vi.fn(),
    fork: vi.fn(),
    forkStripEncrypted: vi.fn(),
    rewindPreview: vi.fn(),
    rewindCommit: vi.fn(),
    getContextUsage: vi.fn(),
    getContextBreakdown: vi.fn(),
    setExtraDirs: vi.fn(),
    closeSession: vi.fn(),
    compactSession: vi.fn().mockResolvedValue({ tokensBefore: 100, estimatedTokensAfter: 20 }),
    enableOrca: vi.fn(),
    dispatchOrcaUiAssignment: vi.fn(),
    disableOrca: vi.fn(),
    regenerateSessionTitle: vi.fn().mockResolvedValue({ title: 'local title' }),
    predictNextPrompt: vi.fn().mockResolvedValue({ prompt: 'local prompt' }),
    getSessionTurnActive: vi.fn().mockResolvedValue({ inTurn: false }),
    plugins: { getState: vi.fn().mockResolvedValue({ effectiveEnabled: true }) },
    input: { clearSession: vi.fn(), compact: vi.fn() },
  };
  const orcaWorkflows = {
    getByLeadSession: vi.fn(),
    getByWorkerSession: vi.fn(),
    listWorkersByLead: vi.fn(),
    createWorker: vi.fn(),
    switchFocus: vi.fn(),
    idleWorker: vi.fn(),
    archiveWorker: vi.fn(),
    endTeam: vi.fn(),
    getCollaborationSettings: vi.fn(),
  };
  const localMessages = {
    estimatedSessionValue: vi.fn().mockResolvedValue({ totalValueUsd: 0, entries: [] }),
    navIndex: vi.fn().mockResolvedValue({ entries: [], hasMore: false, nextCursor: null, clearedAtMs: null }),
  };
  const localSessions = {
    resolveReferences: vi.fn(async ([sessionId]: string[]) => [{ sessionId, state: 'missing' }]),
    get: vi.fn().mockRejectedValue(new Error('[NOT_FOUND] Session does not exist')),
    update: vi.fn(),
  };
  const invoke = vi.fn().mockResolvedValue(undefined);
  const getState = vi.fn().mockResolvedValue({ disabledControlDeviceIds: [] });
  vi.stubGlobal('window', {
    electronAPI: {
      maker: makerSpies,
      localDb: { orcaWorkflows, messages: localMessages, sessions: localSessions },
      deviceLink: { invoke, getState },
    },
  });
  return { makerSpies, orcaWorkflows, localMessages, localSessions, invoke, getState };
}

const sess = (id: string): Session => ({ id }) as unknown as Session;

describe('makerApiFor 远端会话来源', () => {
  async function setupOrigin() {
    const { invoke, localSessions } = stubElectron();
    Object.assign(window, { addEventListener: vi.fn() });
    const { confirmSessionOrigin } = await import('@/features/device-link/confirmSessionOrigin');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    const { getSessionFor } = await import('@/lib/makerTransport');
    return { invoke, localSessions, confirmSessionOrigin, remoteProjectsStore, getSessionFor };
  }

  let origin: Awaited<ReturnType<typeof setupOrigin>>;

  beforeEach(async () => {
    origin = await setupOrigin();
  });

  it('keeps a pending device hint out of ID-only transport and preserves a newer remote owner', async () => {
    const { invoke, localSessions, confirmSessionOrigin, remoteProjectsStore, getSessionFor } = origin;
    const id = 'worker';
    const local = sess(id);
    localSessions.get.mockResolvedValue(local);
    let finish!: (row: Session | null) => void;
    invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = confirmSessionOrigin(id, 'hint', () => true);
    expect(await getSessionFor(id)).toBe(local);
    finish(null);
    await expect(pending).rejects.toThrow('missing');
    invoke.mockRejectedValueOnce(new Error('offline'));
    await expect(confirmSessionOrigin(id, 'hint', () => true)).rejects.toThrow('offline');
    expect(await getSessionFor(id)).toBe(local);
    invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const stale = confirmSessionOrigin(id, 'hint', () => true);
    remoteProjectsStore.setDeviceSessions('owner', 'Owner', [sess(id)]);
    finish(sess(id));
    await expect(stale).rejects.toThrow('Conflicting');
    remoteProjectsStore.clear();
    invoke.mockRejectedValueOnce(new Error('offline'));
    await expect(getSessionFor(id)).rejects.toThrow('offline');
    expect(invoke).toHaveBeenLastCalledWith('owner', 'local-db:sessions:get', [id]);
    expect(localSessions.get).toHaveBeenCalledTimes(2);
  });
  it('opens an archived remote reference without marking its device archive list complete', async () => {
    const { invoke, confirmSessionOrigin, remoteProjectsStore, getSessionFor } = origin;
    const archived = { ...sess('archive'), status: 'archived' };
    invoke.mockResolvedValue(archived);
    await confirmSessionOrigin('archive', 'host', () => true);
    expect(remoteProjectsStore.getDeviceSessions('host', 'archived')).toHaveLength(1);
    expect(remoteProjectsStore.hasLoadedSessionStatus('host', 'archived')).toBe(false);
    await getSessionFor('archive');
    expect(invoke).toHaveBeenLastCalledWith('host', 'local-db:sessions:get', ['archive']);
  });
  it.each(['cold', 'mirrored', 'pushed'])('keeps the verified %s owner across a conflicting snapshot', async mode => {
    const { invoke, confirmSessionOrigin, remoteProjectsStore, getSessionFor } = origin;
    const row = sess('same-id');
    if (mode === 'mirrored') remoteProjectsStore.setDeviceSessions('first', 'First', [row]);
    invoke.mockImplementation(async () => {
      if (mode === 'pushed') remoteProjectsStore.setDeviceSessions('first', 'First', [row]);
      return row;
    });
    await confirmSessionOrigin(row.id, 'first', () => true);
    remoteProjectsStore.setDeviceSessions('second', 'Second', [row]);
    await expect(confirmSessionOrigin(row.id, 'second', () => true)).rejects.toThrow('Conflicting');
    await getSessionFor(row.id);
    expect(invoke).toHaveBeenLastCalledWith('first', 'local-db:sessions:get', [row.id]);
  });
});

describe('makerApiFor 路由(完整对等会话级操作)', () => {
  it('accepts deferred switch outcomes only from the owning remote device and session', async () => {
    stubElectron();
    let listener: ((push: { deviceId: string; channel: string; payload: unknown }, stamp?: unknown) => void) | undefined;
    const off = vi.fn();
    window.electronAPI.deviceLink.onRemotePush = vi.fn((callback) => {
      listener = callback as typeof listener;
      return off;
    });
    const { setDataOwnerGeneration } = await import('@/contexts/dataOwnerGeneration');
    setDataOwnerGeneration('owner-a', 1);
    const { subscribeRemoteCredentialSwitchOutcome } = await import('@/lib/makerTransport');
    const outcomes: unknown[] = [];
    const dispose = subscribeRemoteCredentialSwitchOutcome('session-a', 'device-a', (value) => outcomes.push(value));
    listener?.({ deviceId: 'device-a', channel: 'maker:session-credential-switch-failed',
      payload: { sessionId: 'session-a', reason: 'apply-failed' } }, { dataOwnerId: 'owner-a', ownerGeneration: 0 });
    listener?.({ deviceId: 'device-b', channel: 'maker:session-credential-switch-failed', payload: { sessionId: 'session-a', reason: 'apply-failed' } });
    listener?.({ deviceId: 'device-a', channel: 'maker:session-credential-switch-failed', payload: { sessionId: 'session-b', reason: 'apply-failed' } });
    listener?.({ deviceId: 'device-a', channel: 'maker:session-credential-switch-failed', payload: { sessionId: 'session-a', reason: 'unexpected' } });
    listener?.({ deviceId: 'device-a', channel: 'maker:session-credential-switch-failed', payload: { sessionId: 'session-a', reason: 'apply-failed', error: 'never show secret' } });
    listener?.({ deviceId: 'device-a', channel: 'maker:session-credential-switch-failed',
      payload: { sessionId: 'session-a', reason: 'apply-failed', previousSettingsRetained: true } });
    listener?.({ deviceId: 'device-a', channel: 'maker:session-credential-switch-applied', payload: { sessionId: 'session-a', model: 'next', providerId: null } });
    expect(outcomes).toEqual([
      { kind: 'failed', sessionId: 'session-a', reason: 'apply-failed' },
      { kind: 'failed', sessionId: 'session-a', reason: 'apply-failed', previousSettingsRetained: true },
      { kind: 'applied', sessionId: 'session-a' },
    ]);
    dispose();
    expect(off).toHaveBeenCalledOnce();
  });
  it('routes connection input only through the dedicated local Main bridge', async () => {
    const {makerSpies, invoke} = stubElectron();
    const {submitRemotePluginConnection} = await import('@/lib/makerTransport');
    const {remoteProjectsStore} = await import('@/features/device-link/remoteProjectsStore');
    remoteProjectsStore.setDeviceSessions('cloud', 'Cloud', [sess('connection-task')]);
    const request = { ghostId: 'plugin', requestId: 'card', actionId: 'manage_connection:connection:service', expectedRevision: 0,
      value: { host: 'git.example.test', token: 'synthetic-pat' },
      presentation: { ghostName: 'Plugin', title: 'Connect', description: '', intro: '', connectionKey: 'service' } };
    await expect(submitRemotePluginConnection('connection-task', request)).resolves.toEqual({accepted: true});
    expect(makerSpies.submitRemotePluginConnection).toHaveBeenCalledWith({deviceId: 'cloud', ...request});
    expect(invoke).not.toHaveBeenCalled();
    await expect(submitRemotePluginConnection('unknown-local-task', request)).rejects.toThrow();
  });
  it('routes cloud key input only through the dedicated local Main bridge, never generic invoke', async () => {
    const {makerSpies, invoke} = stubElectron();
    const {submitRemotePluginSecret} = await import('@/lib/makerTransport');
    const {remoteProjectsStore} = await import('@/features/device-link/remoteProjectsStore');
    remoteProjectsStore.setDeviceSessions('cloud', 'Cloud', [sess('remote-task')]);
    const request = {ghostId: 'plugin', requestId: 'card', actionId: 'action', expectedRevision: 0,
      value: 'synthetic-pat', presentation: {ghostName: 'Plugin', title: 'Key', description: '', intro: '',
        fieldLabel: 'API key', fieldDescription: '', maxLength: 200}};
    await expect(submitRemotePluginSecret('remote-task', request)).resolves.toEqual({accepted: true});
    expect(makerSpies.submitRemotePluginSecret).toHaveBeenCalledWith({deviceId: 'cloud', ...request});
    expect(invoke).not.toHaveBeenCalled();
    await expect(submitRemotePluginSecret('unknown-local-task', request)).rejects.toThrow();
    expect(makerSpies.submitRemotePluginSecret).toHaveBeenCalledTimes(1);
  });
  it('远程 device-link 会话:每个任务级操作命中对应隧道 channel + 原样转发 args', async () => {
    const { invoke } = stubElectron();
    const { makerApiFor } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    remoteProjectsStore.setDeviceSessions('dev-1', 'Mac', [sess('rs')]);

    const api = makerApiFor('rs');
    await expect(api.input.merge('rs', ['a', 'b'])).rejects.toThrow('QUEUE_MANUAL_MERGE_UNAVAILABLE');
    expect(invoke).not.toHaveBeenCalled();
    api.fork('rs', 'msg');
    api.forkStripEncrypted('rs');
    api.rewindPreview('rs', 'c1');
    api.rewindCommit('rs', 'c1');
    api.getContextUsage('rs', { agentKind: 'codex', workingDir: '/w', model: 'm' });
    api.setExtraDirs('rs', ['/a']);
    api.closeSession('rs');
    api.compactSession('rs', 'focus on API design');
    api.enableOrca('rs', { workerAgent: 'codex' });
    api.dispatchOrcaUiAssignment('rs', 'worker-1', 'Review this PR', 123, true);
    api.disableOrca('rs');
    api.input.compact(
      'rs',
      { agentKind: 'claude-code', workingDir: '/w', model: 'm' },
      { userName: 'Carol' },
    );
    api.input.clearSession('rs');
    const replacement = { clientId: 'q1' } as never;
    api.input.updateContent('rs', 'q1', replacement);

    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:fork', ['rs', 'msg']);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:fork-strip-encrypted', ['rs']);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:rewind:preview', ['rs', 'c1']);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:rewind:commit', ['rs', 'c1']);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:get-context-usage', [
      'rs',
      { agentKind: 'codex', workingDir: '/w', model: 'm' },
    ]);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:set-extra-dirs', ['rs', ['/a']]);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:close-session', ['rs']);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:compact-session', ['rs', 'focus on API design']);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:session:enable-orca', [
      'rs',
      { workerAgent: 'codex' },
    ]);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:worker:dispatch-ui-assignment', [
      'rs',
      'worker-1',
      'Review this PR',
      123,
      true,
    ]);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:session:disable-orca', ['rs']);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:input:compact', [
      'rs',
      { agentKind: 'claude-code', workingDir: '/w', model: 'm' },
      { userName: 'Carol' },
    ]);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:input:clear-session', ['rs']);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:input:update-content', [
      'rs',
      'q1',
      replacement,
    ]);
  });

  it('已捕获的 deviceId 在 session origin 暂时消失后仍固定走远程隧道', async () => {
    const { makerSpies, invoke } = stubElectron();
    const { makerApiForDevice } = await import('@/lib/makerTransport');

    const api = makerApiForDevice('dev-sticky');
    await api.setModel('rs', 'claude-fable-5');
    await api.setEffort('rs', 'xhigh');

    expect(invoke).toHaveBeenCalledWith('dev-sticky', 'maker:set-model', ['rs', 'claude-fable-5']);
    expect(invoke).toHaveBeenCalledWith('dev-sticky', 'maker:set-effort', ['rs', 'xhigh']);
    expect(makerSpies.setModel).not.toHaveBeenCalled();
    expect(makerSpies.setEffort).not.toHaveBeenCalled();
  });

  it('远程 compactSession 裁掉尾部 undefined，同时保留显式空 instructions', async () => {
    const { invoke } = stubElectron();
    const { makerApiForDevice } = await import('@/lib/makerTransport');
    const api = makerApiForDevice('dev-wire');

    await api.compactSession('rs');
    await api.compactSession('rs', '');

    expect(invoke).toHaveBeenNthCalledWith(1, 'dev-wire', 'maker:compact-session', ['rs']);
    expect(invoke).toHaveBeenNthCalledWith(2, 'dev-wire', 'maker:compact-session', ['rs', '']);
  });

  it('远程 setModel 压缩 JSON 可选参数,保留中间占位且裁掉尾部 null', async () => {
    const { invoke } = stubElectron();
    const { makerApiForDevice } = await import('@/lib/makerTransport');
    const api = makerApiForDevice('dev-wire');
    const selection = { effort: 'high', fastMode: true };

    await api.setModel('rs', 'model-only');
    await api.setModel('rs', 'with-provider', 'provider-a');
    await api.setModel('rs', 'with-revision', null, 7);
    await api.setModel('rs', 'with-selection', 'provider-b', undefined, selection);

    expect(invoke).toHaveBeenCalledWith('dev-wire', 'maker:set-model', ['rs', 'model-only']);
    expect(invoke).toHaveBeenCalledWith('dev-wire', 'maker:set-model', [
      'rs',
      'with-provider',
      'provider-a',
    ]);
    expect(invoke).toHaveBeenCalledWith('dev-wire', 'maker:set-model', [
      'rs',
      'with-revision',
      null,
      7,
    ]);
    expect(invoke).toHaveBeenCalledWith('dev-wire', 'maker:set-model', [
      'rs',
      'with-selection',
      'provider-b',
      null,
      selection,
    ]);
    const lastArgs = invoke.mock.calls.at(-1)?.[2] as unknown[];
    expect(lastArgs).toHaveLength(5);
    expect(lastArgs.at(-1)).toBe(selection);
  });

  it('远程 setModel 拒绝省略 provider 但携带 revision 或 selection 的歧义调用', async () => {
    const { invoke } = stubElectron();
    const { makerApiForDevice } = await import('@/lib/makerTransport');
    const api = makerApiForDevice('dev-ambiguous');

    await expect(api.setModel('rs', 'with-revision', undefined, 7)).rejects.toThrow(
      /providerId is required/,
    );
    await expect(
      api.setModel('rs', 'with-selection', undefined, undefined, {
        effort: 'high',
        fastMode: true,
      }),
    ).rejects.toThrow(/providerId is required/);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('getSessionFor:镜像清空期间仍从最后已知设备读取任务元数据', async () => {
    const { invoke } = stubElectron();
    invoke.mockResolvedValue({ id: 'rs', workingDir: '/remote/worktree' });
    const { getSessionFor } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');

    remoteProjectsStore.setDeviceSessions('dev-1', 'Mac', [sess('rs')]);
    await getSessionFor('rs');
    invoke.mockClear();
    remoteProjectsStore.clear();

    await getSessionFor('rs');

    expect(invoke).toHaveBeenCalledWith('dev-1', 'local-db:sessions:get', ['rs']);
  });

  it('history link origin routes an unmirrored archived task through its device', async () => {
    const { invoke, localSessions } = stubElectron();
    invoke.mockResolvedValue({ id: 'archived-task', status: 'archived' });
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    const { resolveSessionRoute } = await import('@/lib/orcaSessionIdentity');

    remoteProjectsStore.pinSessionOrigin('history-host', 'archived-task');
    await expect(resolveSessionRoute('archived-task')).resolves.toBe('/cc-agent/archived-task');

    expect(invoke).toHaveBeenCalledWith('history-host', 'local-db:sessions:get', ['archived-task']);
    expect(localSessions.get).not.toHaveBeenCalled();
  });

  it('regenerateSessionTitleFor:镜像清空期间仍在被控端自动起名，不回落控制端本机', async () => {
    const { makerSpies, invoke } = stubElectron();
    invoke.mockResolvedValue({ title: 'remote title' });
    const { regenerateSessionTitleFor } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');

    remoteProjectsStore.setDeviceSessions('dev-1', 'Mac', [sess('rs')]);
    await regenerateSessionTitleFor('rs');
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:regenerate-title', [{ sessionId: 'rs' }]);

    invoke.mockClear();
    remoteProjectsStore.clear();
    await regenerateSessionTitleFor('rs');

    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:regenerate-title', [{ sessionId: 'rs' }]);
    expect(makerSpies.regenerateSessionTitle).not.toHaveBeenCalled();
  });

  it('regenerateSessionTitleFor:从未有远程归属的会话仍走本机', async () => {
    const { makerSpies, invoke } = stubElectron();
    const { regenerateSessionTitleFor } = await import('@/lib/makerTransport');

    await regenerateSessionTitleFor('local-only');

    expect(makerSpies.regenerateSessionTitle).toHaveBeenCalledWith('local-only');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('输入框推荐在远程会话由被控端生成，不回落到控制端', async () => {
    const { makerSpies, invoke } = stubElectron();
    const { makerApiFor } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    remoteProjectsStore.setDeviceSessions('dev-1', 'Mac', [sess('rs')]);

    const request = {
      sessionId: 'rs', agentKind: 'codex' as const, messages: [], turnGen: 2, completionRevision: 9,
    };
    await makerApiFor('rs').predictNextPrompt(request);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:predict-prompt', [request]);
    expect(makerSpies.predictNextPrompt).not.toHaveBeenCalled();
  });

  it('远程会话 patchMeta(删/归档/改名/置顶)经隧道 local-db:sessions:patch-meta', async () => {
    const { invoke } = stubElectron();
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    const sessionService = await import('@/lib/sessionService');
    remoteProjectsStore.setDeviceSessions('dev-1', 'Mac', [sess('rs')]);

    await sessionService.setStatus('rs', 'deleted');
    expect(invoke).toHaveBeenCalledWith('dev-1', 'local-db:sessions:patch-meta', [
      'rs',
      { status: 'deleted' },
    ]);
    await sessionService.patchMeta('rs', { title: 'New' });
    expect(invoke).toHaveBeenCalledWith('dev-1', 'local-db:sessions:patch-meta', [
      'rs',
      { title: 'New' },
      { titleRepeatsInput: false },
    ]);

    remoteProjectsStore.clear();
    await sessionService.setStatus('rs', 'active');
    expect(invoke).toHaveBeenCalledWith('dev-1', 'local-db:sessions:patch-meta', [
      'rs',
      { status: 'active' },
    ]);
  });

  it.each([
    ['archived', { status: 'archived', pinnedAt: null }],
    ['deleted', { status: 'deleted' }],
  ] as const)(
    'setStatus routes a disabled remote-id collision to the verified local row for %s',
    async (status, expectedPatch) => {
      const { getState, invoke, localSessions } = stubElectron();
      const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
      const { getStickySessionDeviceId } = await import(
        '@/features/device-link/stickySessionOrigin'
      );
      const sessionService = await import('@/lib/sessionService');
      const localRow = sess('collision');

      remoteProjectsStore.setDeviceSessions('dev-disabled', 'Old desktop', [localRow]);
      expect(getStickySessionDeviceId('collision')).toBe('dev-disabled');
      remoteProjectsStore.removeDevice('dev-disabled');
      getState.mockResolvedValue({ disabledControlDeviceIds: ['dev-disabled'] });
      localSessions.get.mockResolvedValue(localRow);
      localSessions.update.mockResolvedValue({ ...localRow, status });

      await sessionService.setStatus('collision', status);

      expect(getState).toHaveBeenCalledOnce();
      expect(localSessions.get).toHaveBeenCalledWith('collision');
      expect(localSessions.update).toHaveBeenCalledWith('collision', expectedPatch);
      expect(invoke).not.toHaveBeenCalled();
    },
  );

  it('setStatus keeps a disabled true remote session pinned when no local row exists', async () => {
    const { getState, invoke, localSessions } = stubElectron();
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    const { getStickySessionDeviceId } = await import(
      '@/features/device-link/stickySessionOrigin'
    );
    const sessionService = await import('@/lib/sessionService');

    remoteProjectsStore.setDeviceSessions('dev-disabled', 'Old desktop', [sess('remote-only')]);
    expect(getStickySessionDeviceId('remote-only')).toBe('dev-disabled');
    remoteProjectsStore.removeDevice('dev-disabled');
    getState.mockResolvedValue({ disabledControlDeviceIds: ['dev-disabled'] });

    await sessionService.setStatus('remote-only', 'archived');

    expect(getState).toHaveBeenCalledOnce();
    expect(localSessions.get).toHaveBeenCalledWith('remote-only');
    expect(localSessions.update).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith('dev-disabled', 'local-db:sessions:patch-meta', [
      'remote-only',
      { status: 'archived', pinnedAt: null },
    ]);
  });

  it('本机会话:走本地 maker,不经隧道', async () => {
    const { makerSpies, invoke } = stubElectron();
    const { makerApiFor } = await import('@/lib/makerTransport');
    const api = makerApiFor('local-sess');
    api.fork('local-sess', 'm');
    api.closeSession('local-sess');

    expect(makerSpies.fork).toHaveBeenCalledWith('local-sess', 'm');
    expect(makerSpies.closeSession).toHaveBeenCalledWith('local-sess');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('detached 子窗口依赖的远程 Orca lead 操作经隧道,不查控制端本机空库', async () => {
    const { orcaWorkflows, invoke } = stubElectron();
    const { orcaWorkflowsFor } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    remoteProjectsStore.setDeviceSessions('dev-1', 'Mac', [sess('remote-lead')]);

    const api = orcaWorkflowsFor('remote-lead');
    await api.listWorkersByLead('remote-lead');
    await api.endTeam('remote-lead');

    expect(invoke).toHaveBeenCalledWith('dev-1', 'local-db:orca-workflows:list-workers-by-lead', [
      'remote-lead',
    ]);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:team:end', ['remote-lead']);
    expect(orcaWorkflows.listWorkersByLead).not.toHaveBeenCalled();
    expect(orcaWorkflows.endTeam).not.toHaveBeenCalled();
  });

  it('getSessionTurnActiveOn:远程问被控端 maker:session-in-turn,本机问本机 main', async () => {
    const { invoke, makerSpies } = stubElectron();
    invoke.mockResolvedValue(true);
    const { getSessionTurnActiveOn } = await import('@/lib/makerTransport');

    await expect(getSessionTurnActiveOn('rs', 'dev-1')).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:session-in-turn', ['rs']);
    expect(makerSpies.getSessionTurnActive).not.toHaveBeenCalled();

    invoke.mockRejectedValueOnce(new Error('[DEVICE_OFFLINE]'));
    await expect(getSessionTurnActiveOn('rs', 'dev-1')).rejects.toThrow('DEVICE_OFFLINE');

    invoke.mockClear();
    makerSpies.getSessionTurnActive.mockResolvedValueOnce({ inTurn: true });
    await expect(getSessionTurnActiveOn('local-sess', null)).resolves.toBe(true);
    expect(makerSpies.getSessionTurnActive).toHaveBeenCalledWith('local-sess');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('estimatedSessionValueFor:远程经隧道查被控端汇总;本机查本地库(不经隧道)', async () => {
    const { localMessages, invoke } = stubElectron();
    invoke.mockResolvedValue({ totalValueUsd: 1.5, entries: [{ clientId: 'a', costUsd: 1.5 }] });
    const { estimatedSessionValueFor } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    remoteProjectsStore.setDeviceSessions('dev-1', 'Mac', [sess('rs')]);

    await expect(estimatedSessionValueFor('rs')).resolves.toEqual({
      totalValueUsd: 1.5,
      entries: [{ clientId: 'a', costUsd: 1.5 }],
    });
    expect(invoke).toHaveBeenCalledWith('dev-1', 'local-db:messages:estimatedSessionValue', ['rs']);
    expect(localMessages.estimatedSessionValue).not.toHaveBeenCalled();

    invoke.mockClear();
    await estimatedSessionValueFor('local-sess');
    expect(localMessages.estimatedSessionValue).toHaveBeenCalledWith('local-sess');
    expect(invoke).not.toHaveBeenCalled();

    const options = { includeBreakdown: true, clientId: 'answer' };
    await estimatedSessionValueFor('local-sess', options);
    expect(localMessages.estimatedSessionValue).toHaveBeenLastCalledWith('local-sess', options);
    await estimatedSessionValueFor('rs', options);
    expect(invoke).toHaveBeenLastCalledWith('dev-1', 'local-db:messages:estimatedSessionValue', ['rs', options]);
  });

  it('makerApiForSticky:注册表被清空后仍走隧道,不退回本机', async () => {
    const { makerSpies, invoke } = stubElectron();
    const { makerApiFor, makerApiForSticky } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    const { getStickySessionDeviceId } = await import('@/features/device-link/stickySessionOrigin');

    remoteProjectsStore.setDeviceSessions('dev-1', 'Mac', [sess('lead')]);
    expect(getStickySessionDeviceId('lead')).toBe('dev-1');

    remoteProjectsStore.setDeviceSessions('dev-1', 'Mac', []);
    await makerApiFor('lead').enableOrca('lead', { workerAgent: 'codex' });
    expect(makerSpies.enableOrca).toHaveBeenCalled();

    invoke.mockClear();
    makerSpies.enableOrca.mockClear();
    makerSpies.compactSession.mockClear();
    await makerApiForSticky('lead').enableOrca('lead', { workerAgent: 'codex' });
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:session:enable-orca', [
      'lead',
      { workerAgent: 'codex' },
    ]);
    expect(makerSpies.enableOrca).not.toHaveBeenCalled();
    await makerApiForSticky('lead').compactSession('lead', 'focus on API design');
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:compact-session', [
      'lead',
      'focus on API design',
    ]);
    expect(makerSpies.compactSession).not.toHaveBeenCalled();
  });

  it('makerApiForSticky:从未解析过归属的本机会话仍走本机(零回归)', async () => {
    const { makerSpies, invoke } = stubElectron();
    const { makerApiForSticky } = await import('@/lib/makerTransport');

    await makerApiForSticky('local-only').disableOrca('local-only');
    expect(makerSpies.disableOrca).toHaveBeenCalledWith('local-only');
    expect(invoke).not.toHaveBeenCalled();
    await makerApiForSticky('local-only').compactSession('local-only');
    expect(makerSpies.compactSession).toHaveBeenCalledWith('local-only');
  });

  it('后台任务停止:远程走隧道;本机库有该会话才走本机;归属未解析时拒绝', async () => {
    const { makerSpies, localSessions, invoke } = stubElectron();
    const stopAgentTask = vi.fn().mockResolvedValue({ ok: true });
    const stopSessionBackgroundTasks = vi.fn().mockResolvedValue({ ok: true });
    Object.assign(makerSpies, { stopAgentTask, stopSessionBackgroundTasks });
    invoke.mockResolvedValue({ ok: true });
    const { stopAgentTaskFor, stopSessionBackgroundTasksFor } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    remoteProjectsStore.setDeviceSessions('dev-1', 'Mac', [sess('rs')]);

    await stopAgentTaskFor('rs', 't1');
    await stopSessionBackgroundTasksFor('rs');
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:agent-task:stop', ['rs', 't1']);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:session-background-tasks:stop', ['rs']);
    expect(localSessions.get).not.toHaveBeenCalled();

    await expect(stopAgentTaskFor('unknown', 't1')).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
    await expect(stopSessionBackgroundTasksFor('unknown')).rejects.toThrow(
      'DEVICE_LINK_NOT_CONNECTED',
    );
    expect(stopAgentTask).not.toHaveBeenCalled();
    expect(stopSessionBackgroundTasks).not.toHaveBeenCalled();

    localSessions.get.mockResolvedValue({ id: 'local-sess' });
    invoke.mockClear();
    await stopAgentTaskFor('local-sess', 't2');
    await stopSessionBackgroundTasksFor('local-sess');
    expect(stopAgentTask).toHaveBeenCalledWith('local-sess', 't2');
    expect(stopSessionBackgroundTasks).toHaveBeenCalledWith('local-sess');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('后台任务停止:本机查询在途期间远程注册表完成水合 → 仍走远程,不落到同 id 本机会话', async () => {
    const { makerSpies, localSessions, invoke } = stubElectron();
    const stopAgentTask = vi.fn().mockResolvedValue({ ok: true });
    Object.assign(makerSpies, { stopAgentTask });
    invoke.mockResolvedValue({ ok: true });
    const { stopAgentTaskFor } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    localSessions.get.mockImplementation(async () => {
      remoteProjectsStore.setDeviceSessions('dev-1', 'Mac', [sess('dup')]);
      return { id: 'dup' };
    });

    await stopAgentTaskFor('dup', 't1');
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:agent-task:stop', ['dup', 't1']);
    expect(stopAgentTask).not.toHaveBeenCalled();
  });

  it('pluginEnableStateFor:传了 deviceId 就隧道查被控端;没传才查本机', async () => {
    const { makerSpies, invoke } = stubElectron();
    invoke.mockResolvedValue({ effectiveEnabled: false });
    const { pluginEnableStateFor } = await import('@/lib/makerTransport');

    await expect(pluginEnableStateFor('dev-1', 'collab', '/host/proj', 'project')).resolves.toEqual(
      {
        effectiveEnabled: false,
      },
    );
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:plugins:get-state', [
      'collab',
      '/host/proj',
      'project',
    ]);
    expect(makerSpies.plugins.getState).not.toHaveBeenCalled();

    invoke.mockClear();
    await pluginEnableStateFor(null, 'collab', '/local/proj', 'project');
    expect(makerSpies.plugins.getState).toHaveBeenCalledWith('collab', '/local/proj', 'project');
    expect(invoke).not.toHaveBeenCalled();

    invoke.mockClear();
    makerSpies.plugins.getState.mockClear();
    await pluginEnableStateFor('dev-1', 'collab', undefined);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:plugins:get-state', ['collab', undefined]);
    await pluginEnableStateFor(undefined, 'collab', undefined);
    expect(makerSpies.plugins.getState).toHaveBeenCalledWith('collab', undefined);
  });

  it('navIndexPageFor:本机与新远端走分页通道，旧被控端仅在 CHANNEL_NOT_ALLOWED 时按倒序与有界截断回退', async () => {
    const { localMessages, invoke } = stubElectron();
    const localPage = {
      entries: [{ id: 'l1', preview: '本地问题', sender: {}, isOwn: true }],
      hasMore: true,
      nextCursor: { createdAt: 1000, rowid: 1 },
      clearedAtMs: null,
    };
    localMessages.navIndex.mockResolvedValue(localPage);
    const { navIndexPageFor } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');

    await expect(navIndexPageFor('local-s')).resolves.toMatchObject({
      ...localPage,
      source: 'native',
    });
    expect(localMessages.navIndex).toHaveBeenCalledWith('local-s', undefined);
    expect(invoke).not.toHaveBeenCalled();

    remoteProjectsStore.setDeviceSessions('dev-new', 'NewMac', [sess('remote-new')]);
    const remotePage = {
      entries: [{ id: 'r1', preview: '远程问题', sender: {}, isOwn: true }],
      hasMore: false,
      nextCursor: null,
      clearedAtMs: null,
    };
    invoke.mockResolvedValueOnce(remotePage);
    await expect(navIndexPageFor('remote-new', { limit: 100 })).resolves.toMatchObject({
      ...remotePage,
      source: 'native',
    });
    expect(invoke).toHaveBeenCalledWith('dev-new', 'local-db:messages:nav-index', [
      'remote-new',
      { limit: 100 },
    ]);

    remoteProjectsStore.setDeviceSessions('dev-old', 'OldMac', [sess('remote-old')]);
    const channelErr = new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] not allowed');
    invoke.mockRejectedValueOnce(channelErr);
    invoke.mockResolvedValueOnce({
      items: [
        {
          clientId: 'img-only',
          role: 'user',
          content: { text: '', images: [{ url: 'xdt-image://1', mimeType: 'image/png' }] },
          agentMeta: null,
          createdAt: 2800,
        },
        {
          clientId: 'json-prompt',
          role: 'user',
          content: '{"foo":"bar"}',
          agentMeta: null,
          createdAt: 2700,
        },
        {
          clientId: 'num-prompt',
          role: 'user',
          content: '123',
          agentMeta: null,
          createdAt: 2600,
        },
        {
          clientId: 'after-answer',
          role: 'assistant',
          content: '清空后回答',
          agentMeta: { turnCompleted: true },
          createdAt: 2600,
        },
        {
          clientId: 'after-clear',
          role: 'user',
          content: '清空后提问',
          agentMeta: null,
          createdAt: 2000,
        },
      ],
      hasMore: false,
      nextCursor: null,
    });
    const fallbackPage = await navIndexPageFor('remote-old', { clearedAtMs: 1500 });
    expect(fallbackPage.source).toBe('legacy');
    expect(fallbackPage.hasMore).toBe(false);
    expect(fallbackPage.entries).toEqual([
      {
        id: 'after-clear',
        preview: '清空后提问',
        sender: { createdAt: new Date(2000).toISOString() },
        isOwn: true,
        answerExcerpt: '清空后回答',
      },
      {
        id: 'num-prompt',
        preview: '123',
        sender: { createdAt: new Date(2600).toISOString() },
        isOwn: true,
      },
      {
        id: 'json-prompt',
        preview: '{"foo":"bar"}',
        sender: { createdAt: new Date(2700).toISOString() },
        isOwn: true,
      },
      {
        id: 'img-only',
        preview: '',
        attachmentsOnly: 1,
        attachmentKind: 'image',
        sender: { createdAt: new Date(2800).toISOString() },
        isOwn: true,
      },
    ]);
    expect(invoke).toHaveBeenNthCalledWith(3, 'dev-old', 'local-db:history:messages', [
      expect.objectContaining({
        sessionId: 'remote-old',
        fromMs: 1501,
        roles: ['user', 'assistant', 'ask_user'],
        includeRewound: false,
        order: 'desc',
        contentCharLimit: 4000,
      }),
    ]);

    invoke.mockClear();
    invoke.mockResolvedValueOnce({ items: [], hasMore: false, nextCursor: null });
    await navIndexPageFor('remote-old', { clearedAtMs: 1500 });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(
      'dev-old',
      'local-db:history:messages',
      [expect.objectContaining({ roles: ['user', 'assistant', 'ask_user'], order: 'desc', contentCharLimit: 4000 })],
    );
  });

  it('navIndexPageFor:旧被控端硬上限 12 页/2MiB 预算后立即收口，共享任务访客不请求 history:messages', async () => {
    const { invoke } = stubElectron();
    const { navIndexPageFor } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    const { sharedTaskHostPeer } = await import('@cindy/device-link');

    remoteProjectsStore.setDeviceSessions('dev-paged', 'PagedOldMac', [sess('remote-paged')]);
    invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] not allowed'));

    for (let i = 15; i >= 1; i -= 1) {
      invoke.mockResolvedValueOnce({
        items: [
          {
            clientId: `u-${i}`,
            role: 'user',
            content: `第 ${i} 问`,
            agentMeta: null,
            createdAt: i * 1_000,
          },
        ],
        hasMore: i > 1,
        nextCursor: i > 1 ? { createdAt: i * 1_000, id: `row-${i}`, rowid: i } : null,
      });
    }

    const capped = await navIndexPageFor('remote-paged');
    expect(capped.source).toBe('legacy');
    expect(capped.hasMore).toBe(false);
    expect(capped.budgetExhausted).toBe(true);
    expect(capped.entries).toHaveLength(12);
    expect(capped.entries[0].id).toBe('u-4');
    expect(capped.entries[11].id).toBe('u-15');
    expect(invoke).toHaveBeenCalledTimes(13);

    invoke.mockReset();
    const sharedPeer = sharedTaskHostPeer('host-old', 'shared-s1');
    remoteProjectsStore.setDeviceSessions(sharedPeer, 'SharedHost', [sess('shared-s1')]);
    invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] not allowed'));
    const guestResult = await navIndexPageFor('shared-s1');
    expect(guestResult).toMatchObject({
      entries: [],
      hasMore: false,
      nextCursor: null,
      source: 'legacy',
      budgetExhausted: true,
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalledWith(sharedPeer, 'local-db:history:messages', expect.anything());
  });

  it('navIndexPageFor:消费端取消 AbortSignal 后立刻中止旧端分页扫描，不再发出后续页请求', async () => {
    const { invoke } = stubElectron();
    const { navIndexPageFor } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');

    remoteProjectsStore.setDeviceSessions('dev-abort', 'AbortOldMac', [sess('remote-abort')]);
    invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] not allowed'));

    let resolvePage1!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { resolvePage1 = resolve; }));
    invoke.mockResolvedValueOnce({
      items: [{ clientId: 'u-2', role: 'user', content: '第二页不该被拉取', agentMeta: null, createdAt: 2000 }],
      hasMore: false,
      nextCursor: null,
    });

    const controller = new AbortController();
    const pending = navIndexPageFor('remote-abort', { signal: controller.signal });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));

    controller.abort();
    resolvePage1({
      items: [{ clientId: 'u-1', role: 'user', content: '第一页', agentMeta: null, createdAt: 1000 }],
      hasMore: true,
      nextCursor: { createdAt: 1000, id: 'row-1', rowid: 1 },
    });

    const result = await pending;
    expect(result.source).toBe('aborted');
    expect(result.hasMore).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('navIndexPageFor:REMOTE_NAV_INDEX_TOO_LARGE 不再转拉全正文 history:messages，也不污染整台设备', async () => {
    const { invoke } = stubElectron();
    const { navIndexPageFor } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');

    remoteProjectsStore.setDeviceSessions('dev-oversized', 'HugeMac', [
      sess('remote-huge'),
      sess('remote-normal'),
    ]);
    invoke.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] REMOTE_NAV_INDEX_TOO_LARGE'));

    await expect(navIndexPageFor('remote-huge')).rejects.toThrow('REMOTE_NAV_INDEX_TOO_LARGE');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenNthCalledWith(1, 'dev-oversized', 'local-db:messages:nav-index', ['remote-huge']);

    invoke.mockClear();
    invoke.mockResolvedValueOnce({
      entries: [{ id: 'u-normal', preview: '普通会话提问', isOwn: true, sender: {} }],
      hasMore: false,
      nextCursor: null,
      clearedAtMs: null,
    });
    const normalResult = await navIndexPageFor('remote-normal');
    expect(normalResult.entries.map((entry) => entry.id)).toEqual(['u-normal']);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('dev-oversized', 'local-db:messages:nav-index', ['remote-normal']);
  });
});

describe('drift 守卫:makerTransport 隧道的每个 channel 都在 REMOTE_INVOKE_ALLOWLIST 内', () => {
  it('适配器里 t(...) / invokeRemote(deviceId, ...) 的 channel 串无一逃出 allowlist', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const { REMOTE_INVOKE_ALLOWLIST } = await import('@cindy/device-link');
    const src = readFileSync(resolve(__dirname, '..', 'lib', 'makerTransport.ts'), 'utf8');
    const channels = new Set<string>();
    for (const m of src.matchAll(/\bt\('([^']+)'\)/g)) channels.add(m[1]);
    for (const m of src.matchAll(/invokeRemote\(deviceId,\s*'([^']+)'/g)) channels.add(m[1]);
    expect(channels.size).toBeGreaterThan(10);
    const offenders = [...channels].filter((c) => !REMOTE_INVOKE_ALLOWLIST.has(c));
    expect(offenders).toEqual([]);
  });
});

describe('远程插件引擎任务的输入线上取值', () => {
  const PLUGIN_PROVIDER = 'acp-plugin:cindy-antigravity-acp:antigravity';
  const pluginCreateOpts = () => ({
    agentKind: 'acp' as const, workingDir: '/repo', model: 'gemini-pro', providerId: PLUGIN_PROVIDER,
    effort: 'high', permissionMode: 'default',
  });
  const pluginItem = (clientId: string) => ({
    clientId, text: 'hello', persistedContent: 'hello', model: 'gemini-pro', effort: 'high',
    permissionMode: 'default', workingDir: '/repo',
    chatMessage: { clientId, role: 'user' as const, content: 'hello', createdAt: '2026-12-25T00:00:00.000Z' },
    createOpts: pluginCreateOpts(),
  });
  const sentCreateOpts = (invoke: ReturnType<typeof vi.fn>, channel: string) => {
    const call = invoke.mock.calls.find(([, name]) => name === channel);
    if (!call) throw new Error(`${channel} was not sent`);
    const args = call[2] as unknown[];
    if (channel === 'maker:input:compact' || channel === 'maker:session:prewarm') return args[1];
    if (channel === 'maker:send') return args[2];
    return (args[channel === 'maker:input:update-content' ? 2 : 1] as { createOpts: unknown }).createOpts;
  };

  it('sends enqueue, steer, edit, compact, send and prewarm to another computer as claude-code', async () => {
    const { invoke } = stubElectron();
    const { makerApiFor, prewarmSessionFor } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    remoteProjectsStore.setDeviceSessions('host-b', 'B', [sess('plugin-task')]);
    const api = makerApiFor('plugin-task');
    const item = pluginItem('c-1');
    await api.input.enqueue('plugin-task', item, { sendAtMs: 1 });
    await api.input.steer('plugin-task', item, { touchUserSend: true });
    await api.input.updateContent('plugin-task', 'c-1', item);
    await api.input.compact('plugin-task', pluginCreateOpts());
    await api.send('plugin-task', { type: 'user', content: 'hello' }, pluginCreateOpts() as unknown as Parameters<typeof api.send>[2]);
    await prewarmSessionFor('plugin-task', pluginCreateOpts());
    for (const channel of ['maker:input:enqueue', 'maker:input:steer', 'maker:input:update-content',
      'maker:input:compact', 'maker:send', 'maker:session:prewarm']) {
      expect(sentCreateOpts(invoke, channel)).toEqual({ ...pluginCreateOpts(), agentKind: 'claude-code' });
    }
    expect(item.createOpts.agentKind).toBe('acp');
    expect(invoke.mock.calls.every(([deviceId]) => deviceId === 'host-b')).toBe(true);
  });

  it('keeps acp for this computer and keeps codex and pi unchanged on the wire', async () => {
    const { invoke, makerSpies } = stubElectron();
    const local = { enqueue: vi.fn(), steer: vi.fn() };
    Object.assign(makerSpies.input, local);
    const { makerApiFor } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    const localItem = pluginItem('local');
    await makerApiFor('local-task').input.enqueue('local-task', localItem);
    expect(local.enqueue).toHaveBeenCalledWith('local-task', localItem);
    expect(localItem.createOpts.agentKind).toBe('acp');
    remoteProjectsStore.setDeviceSessions('host-b', 'B', [sess('builtin-task')]);
    for (const agentKind of ['codex', 'pi', 'claude-code'] as const) {
      invoke.mockClear();
      const item = { ...pluginItem(agentKind), createOpts: { ...pluginCreateOpts(), agentKind } };
      await makerApiFor('builtin-task').input.enqueue('builtin-task', item);
      expect(invoke).toHaveBeenCalledWith('host-b', 'maker:input:enqueue', ['builtin-task', item]);
    }
  });
});
