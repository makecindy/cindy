import { Maker, type AgentSessionHandle, type BaseAgent, type SessionMeta } from '@cindy/maker-core';
import { clearOrcaMcpHydrated, isOrcaMcpHydrated, markOrcaMcpHydratedIfNeeded, releaseOrcaWorkerRuntime } from '../orcaMcpHydrationCache.js';
import { describe, expect, it, vi } from 'vitest';
import {
  ORCA_REMOTE_WORKER_CAPS_CHANNEL,
  ORCA_REMOTE_WORKER_MODELS_CHANNEL,
  ORCA_REMOTE_WORKER_OPEN_CHANNEL,
  ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL,
  ORCA_REMOTE_WORKER_RELEASE_CHANNEL,
  ORCA_REMOTE_WORKER_VERSION,
  ORCA_REMOTE_WORKER_WORKTREE_CHANNEL,
} from '@cindy/device-link';

import {
  createOrcaRemoteWorkerHost,
  createOrcaRemoteWorkerSessionOpener,
  registerOrcaRemoteWorkerHandlers,
  resolveRemoteDeviceWorkerSelection,
  type OrcaRemoteWorkerCaller,
  type OrcaRemoteWorkerExistingSession,
  type OrcaRemoteWorkerHostDeps,
} from '../orcaRemoteWorkerHost.js';
import { readDeviceProviderCatalog } from '../../remote-agent/controller/deviceCatalog.js';
import type { OrcaRemoteLead } from '../../../shared/orcaRemoteWorker.js';
import { remoteAgentInvoker } from '../../remote-agent/controller/runClient.js';

const request = {
  sessionId: 'w_remote_1',
  agentKind: 'claude-code',
  permissionMode: 'auto',
  title: 'Worker · 转写',
  lead: { leadSessionId: 'lead-1', leadTitle: '整理产品访谈报告', workerLabel: '转写' },
};

const localModelReaders = {
  readLocalDraftDefault: () => undefined,
  readVisibleLocalModels: async () => [],
  discoverVisibleLocalModels: null,
};

const { archiveLog, debugLog } = vi.hoisted(() => ({ archiveLog: vi.fn(), debugLog: vi.fn() }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: archiveLog, debug: debugLog }) }));

function setup(
  options: {
    caller?: OrcaRemoteWorkerCaller | null;
    existing?: OrcaRemoteWorkerExistingSession | null;
  } = {},
) {
  const sessions = new Map<string, OrcaRemoteWorkerExistingSession>();
  if (options.existing) sessions.set(request.sessionId, options.existing);
  const deps: OrcaRemoteWorkerHostDeps = {
    getCaller: () =>
      options.caller === undefined
        ? { controllerDeviceId: 'dev-xdpc', controllerName: 'XD-PC' }
        : options.caller,
    readSession: vi.fn(async (id: string) => sessions.get(id) ?? null),
    openSession: vi.fn(async (req, lead: OrcaRemoteLead) => {
      sessions.set(req.sessionId, {
        status: 'active',
        orcaRemoteLead: lead,
        workingDir: req.workingDir ?? '/Users/demo/Cindy/dialogues/w_remote_1',
        model: 'claude-opus-5-5',
        agentKind: req.agentKind,
        effort: req.effort ?? 'medium',
      });
      return {
        workingDir: req.workingDir ?? '/Users/demo/Cindy/dialogues/w_remote_1',
        model: 'claude-opus-5-5',
        agentKind: req.agentKind,
        effort: req.effort ?? 'medium',
      };
    }),
    writeRemoteLead: vi.fn(async (id: string, lead: OrcaRemoteLead) => {
      const current = sessions.get(id);
      if (current) sessions.set(id, { ...current, orcaRemoteLead: lead });
    }),
    withSessionLock: vi.fn(async (_id, task) => task()),
    now: () => 1_000,
  };
  return { deps, sessions, host: createOrcaRemoteWorkerHost(deps) };
}

describe('orca remote worker host', () => {
  it('serves Agent locations only to an authorized device caller', async () => {
    const { deps } = setup();
    deps.readModels = vi.fn(async input => ({ agentDeviceId: input.agentDeviceId ?? null,
      locations: [{ agentDeviceId: 'provider-pc', name: 'Provider PC' }], codex: [{ id: 'remote-only', label: 'Remote model' }] }));
    const host = createOrcaRemoteWorkerHost(deps);
    expect(host.caps()).toMatchObject({ agentDevice: true });
    await expect(host.models({ agent: 'codex', agentDeviceId: 'provider-pc' })).resolves.toMatchObject({ agentDeviceId: 'provider-pc', codex: [{ id: 'remote-only' }] });
    const guest = createOrcaRemoteWorkerHost({ ...deps, getCaller: () => ({ controllerDeviceId: 'guest', sharedTask: {} }) });
    await expect(guest.models({})).rejects.toThrow(/PERMISSION_DENIED/);
    expect(deps.readModels).toHaveBeenCalledTimes(1);
  });

  it.each([['codex', 'openai'], ['acp', 'acp-plugin:example:engine']] as const)(
    'persists the %s model route with the Worker’s directory before bootstrap', async (agentKind, providerId) => {
    const row = { id: 'w_remote_1', agentKind, model: 'remote-only', agentDeviceId: 'provider-pc',
      providerId, workingDir: '/worker/project', effort: 'low', fastMode: false };
    const insertSession = vi.fn(), bootstrapSession = vi.fn(), broadcastSessionCreated = vi.fn();
    const openSession = vi.fn(async (input, commit) => { expect(input.body).toMatchObject({
      agentKind, agentDeviceId: 'provider-pc', providerId, model: 'remote-only', workingDir: '/worker/project' });
      const value = await commit(row, () => {}); return { row, value }; });
    const resolveAgentSelection = vi.fn(async input => ({ ...input, model: 'remote-only', providerId }));
    const opener = createOrcaRemoteWorkerSessionOpener({
      ...localModelReaders,
      openSession: openSession as unknown as Parameters<typeof createOrcaRemoteWorkerSessionOpener>[0]['openSession'],
      insertSession, bootstrapSession, broadcastSessionCreated, resolveAgentSelection,
    });
    await expect(opener({ ...request, agentKind, permissionMode: 'auto', agentDeviceId: 'provider-pc', workingDir: '/worker/project' },
      { leadDeviceId: 'lead-pc', leadDeviceName: 'Lead', leadSessionId: 'lead-1', leadTitle: 'Lead', workerLabel: 'test' })).resolves.toMatchObject({
        agentKind, agentDeviceId: 'provider-pc', providerId, model: 'remote-only', workingDir: '/worker/project' });
    expect(insertSession).toHaveBeenCalledWith(row);
    expect(bootstrapSession).toHaveBeenCalledWith(row, expect.any(Function));
  });
  it('returns the model computer refusal to the Lead before opening the remote Worker', async () => {
    const openSession = vi.fn();
    const opener = createOrcaRemoteWorkerSessionOpener({
      ...localModelReaders,
      openSession, insertSession: vi.fn(), bootstrapSession: vi.fn(), broadcastSessionCreated: vi.fn(),
      resolveAgentSelection: async () => { throw Object.assign(new Error('denied'), { code: 'ACCESS_REVOKED' }); },
    });
    await expect(opener({ ...request, agentKind: 'codex', permissionMode: 'auto', agentDeviceId: 'provider-pc' },
      { leadDeviceId: 'lead-pc', leadDeviceName: 'Lead', leadSessionId: 'lead-1', leadTitle: 'Lead', workerLabel: 'test' }))
      .rejects.toThrow('[DEVICE_LINK_ACCESS_REVOKED]');
    expect(openSession).not.toHaveBeenCalled();
  });

  it('rejects an owner switch while resolving the model computer', async () => {
    const openSession = vi.fn();
    let current = true;
    const opener = createOrcaRemoteWorkerSessionOpener({ ...localModelReaders, openSession,
      captureOwner: () => () => { if (!current) throw new Error('owner changed'); },
      resolveAgentSelection: async input => { current = false; return input; },
      insertSession: vi.fn(), bootstrapSession: vi.fn(), broadcastSessionCreated: vi.fn(),
    });
    await expect(opener({ ...request, agentKind: 'codex', permissionMode: 'auto', agentDeviceId: 'provider-pc' },
      { leadDeviceId: 'lead-pc', leadDeviceName: 'Lead', leadSessionId: 'lead-1', leadTitle: 'Lead', workerLabel: 'test' }))
      .rejects.toThrow('owner changed');
    expect(openSession).not.toHaveBeenCalled();
  });

  it('only answers device-link callers', async () => {
    const { host } = setup({ caller: null });
    expect(() => host.caps()).toThrow(/PRECONDITION_FAILED/);
    await expect(host.open(request)).rejects.toThrow(/PRECONDITION_FAILED/);
    await expect(host.release({ sessionId: 'w_remote_1' })).rejects.toThrow(/PRECONDITION_FAILED/);
  });

  it('refuses shared-task guests', async () => {
    const { host } = setup({ caller: { controllerDeviceId: 'guest', sharedTask: {} } });
    await expect(host.open(request)).rejects.toThrow(/PERMISSION_DENIED/);
  });

  it('reports its protocol version', () => {
    expect(setup().host.caps()).toEqual({ version: ORCA_REMOTE_WORKER_VERSION, workerBridge: true, archiveReasons: true });
  });

  it('opens a worker task stamped with the server-verified caller, ignoring payload claims', async () => {
    const { host, deps } = setup();
    const result = await host.open({
      ...request,
      leadDeviceId: 'spoofed',
      leadDeviceName: 'spoofed',
    });
    expect(result).toEqual({
      sessionId: 'w_remote_1',
      workingDir: '/Users/demo/Cindy/dialogues/w_remote_1',
      model: 'claude-opus-5-5',
      agentKind: 'claude-code',
      effort: 'medium',
    });
    expect(deps.openSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'w_remote_1', permissionMode: 'auto' }),
      {
        leadDeviceId: 'dev-xdpc',
        leadDeviceName: 'XD-PC',
        leadSessionId: 'lead-1',
        leadTitle: '整理产品访谈报告',
        workerLabel: '转写',
      },
    );
    expect(deps.withSessionLock).toHaveBeenCalledWith('w_remote_1', expect.any(Function));
  });

  it.each([
    { agentKind: 'pi' as const, routeTaskEffort: 'medium', expected: 'medium' },
    { agentKind: 'pi' as const, routeTaskEffort: 'future-tier', expected: 'high' },
    { agentKind: 'pi' as const, routeTaskEffort: null, expected: undefined },
    { agentKind: 'acp' as const, routeTaskEffort: undefined, expected: 'high' },
  ])('admits and replays a routed $agentKind Worker once with requested effort $routeTaskEffort', async ({ agentKind, routeTaskEffort, expected }) => {
    debugLog.mockClear();
    const { deps, sessions } = setup();
    const row = { id: request.sessionId, agentKind, model: 'worker-model',
      providerId: agentKind === 'acp' ? 'acp-plugin:fixture:engine' : 'worker-provider',
      agentDeviceId: null, workingDir: '/worker/project', effort: 'low', fastMode: false };
    const bootstrapSession = vi.fn();
    const prepare = vi.fn(async () => ({
      token: 'group-receipt',
      route: { agentKind, model: row.model, providerId: row.providerId, agentDeviceId: null, effort: 'low' },
    }));
    const resolveAgentSelection: NonNullable<Parameters<typeof createOrcaRemoteWorkerSessionOpener>[0]['resolveAgentSelection']> = async request => {
      expect(request).not.toHaveProperty('modelGroup');
      expect(request).toMatchObject({ agentKind: 'acp', model: row.model, effort: 'low' });
      return request;
    };
    const admit = vi.fn(resolveAgentSelection);
    const openSession = vi.fn(async (input, commit) => {
      expect(input.body).toMatchObject({ agentKind, model: row.model, providerId: row.providerId, effort: 'low' });
      return { row, value: await commit({ ...row, orcaRemoteLead: input.body.orcaRemoteLead }, () => {}) };
    });
    const host = createOrcaRemoteWorkerHost({
      ...deps,
      supportsModelGroup: true,
      supportsPluginEngines: true,
      openSession: createOrcaRemoteWorkerSessionOpener({
        ...localModelReaders,
        resolveAgentSelection: admit,
        openSession: openSession as unknown as Parameters<typeof createOrcaRemoteWorkerSessionOpener>[0]['openSession'],
        modelGroupStart: { prepare }, bootstrapSession, broadcastSessionCreated: vi.fn(),
        insertSession: vi.fn(async (opened) => {
          sessions.set(opened.id, { ...row, status: 'active', agentKind, orcaRemoteLead: opened.orcaRemoteLead ?? null });
        }),
      }),
    });

    expect(host.caps()).toMatchObject({ modelGroup: true });
    const first = await host.open({ ...request, modelGroup: 'coding', effort: 'high', lead: { ...request.lead, routeTaskEffort } });
    expect(first).toMatchObject({ agentKind, model: row.model, providerId: row.providerId, agentDeviceId: null, effort: 'low' });
    expect(prepare).toHaveBeenCalledExactlyOnceWith('coding', {
      keptModelName: '',
      ...(expected ? { context: { effort: expected, taskEffort: true } } : {}),
    });
    expect(admit).toHaveBeenCalledTimes(agentKind === 'acp' ? 1 : 0);
    expect(bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({ id: row.id }), expect.any(Function), 'group-receipt');
    await expect(host.open({ ...request, modelGroup: 'coding' })).resolves.toEqual(first);
    expect(prepare).toHaveBeenCalledOnce();
    expect(debugLog.mock.calls).toEqual(
      routeTaskEffort === 'future-tier' ? [['Ignoring unknown Worker route task effort']] : [],
    );
  });

  it('is idempotent for the same caller and lead', async () => {
    const { host, deps } = setup();
    const first = await host.open(request);
    const second = await host.open(request);
    expect(second).toEqual(first);
    expect(deps.openSession).toHaveBeenCalledTimes(1);
  });

  it('does not acknowledge a retry when a persisted companion binding is absent', async () => {
    const { host, deps } = setup();
    await host.open({ ...request, botId: 'buddy' });
    await expect(host.open({ ...request, botId: 'buddy' })).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(deps.openSession).toHaveBeenCalledOnce();
  });

  it.each(['archived', 'deleted'] as const)('does not reopen a %s task after rebuilding the host', async status => {
    const { host, deps, sessions } = setup();
    await host.open(request);
    sessions.set(request.sessionId, { ...sessions.get(request.sessionId)!, status });

    await expect(createOrcaRemoteWorkerHost(deps).open(request)).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(deps.openSession).toHaveBeenCalledOnce();
    expect(deps.writeRemoteLead).not.toHaveBeenCalled();
    expect(sessions.get(request.sessionId)?.status).toBe(status);
    expect(sessions.get(request.sessionId)?.orcaRemoteLead?.releasedAt).toBeUndefined();
  });

  it('replays the stored effort instead of a changed request or device default', async () => {
    const { host, deps } = setup();
    await host.open({ ...request, effort: 'low' });
    await expect(host.open({ ...request, effort: 'high' })).resolves.toMatchObject({ effort: 'low' });
    expect(deps.openSession).toHaveBeenCalledOnce();
  });

  it.each([false, true])('replays stored Fast %s after rebuilding the host instead of a changed request', async fastMode => {
    const { host, deps, sessions } = setup();
    deps.openSession = vi.fn(async (req, lead) => {
      const stored = { status: 'active' as const, orcaRemoteLead: lead, workingDir: '/remote', model: 'm',
        agentKind: req.agentKind, fastMode };
      sessions.set(req.sessionId, stored);
      return stored;
    });
    await expect(host.open({ ...request, fastMode: !fastMode })).resolves.toMatchObject({ fastMode });
    await expect(createOrcaRemoteWorkerHost(deps).open({ ...request, fastMode: !fastMode }))
      .resolves.toMatchObject({ fastMode });
    expect(deps.openSession).toHaveBeenCalledOnce();
  });

  it('refuses an id already used by another task or device', async () => {
    const plain = setup({
      existing: { status: 'active', orcaRemoteLead: null, workingDir: '/x', model: 'm', agentKind: 'codex' },
    });
    await expect(plain.host.open(request)).rejects.toThrow(/ALREADY_EXISTS/);

    const other = setup();
    await other.host.open(request);
    const foreign = createOrcaRemoteWorkerHost({
      ...other.deps,
      getCaller: () => ({ controllerDeviceId: 'dev-other' }),
    });
    await expect(foreign.open(request)).rejects.toThrow(/ALREADY_EXISTS/);
  });

  it('does not reopen a released worker under the same id', async () => {
    const { host } = setup();
    await host.open(request);
    await host.release({ sessionId: 'w_remote_1' });
    await expect(host.open(request)).rejects.toThrow(/ALREADY_EXISTS/);
  });

  it('retries a failed close, then replays its durable receipt without closing a later session', async () => {
    const { deps, host, sessions } = setup();
    await host.open(request);
    deps.closeRuntime = vi.fn().mockRejectedValueOnce(new Error('process still running')).mockResolvedValue(undefined);
    const raw = { sessionId: request.sessionId };
    const foreign = createOrcaRemoteWorkerHost({ ...deps, getCaller: () => ({ controllerDeviceId: 'foreign' }) });
    await expect(foreign.archive(raw)).rejects.toThrow(/NOT_FOUND/);
    await expect(host.archive(raw)).rejects.toThrow('process still running');
    expect(sessions.get(request.sessionId)?.orcaRemoteLead?.releasedAt).toBeUndefined();
    await expect(host.archive(raw)).resolves.toEqual({ runtimeClosed: true });
    const closeLaterSession = vi.fn();
    const restarted = createOrcaRemoteWorkerHost({ ...deps, liveAgentDeviceId: () => 'later-agent-pc', closeRuntime: closeLaterSession });
    await expect(restarted.archive(raw)).resolves.toEqual({ runtimeClosed: true });
    expect(closeLaterSession).not.toHaveBeenCalled();
    expect(deps.closeRuntime).toHaveBeenCalledTimes(2);
  });

  it.each([
    { liveDevice: 'third-pc', savedDevice: null },
    { liveDevice: undefined, savedDevice: 'third-pc' },
  ])('preserves the Worker when the Agent runs on another device: $liveDevice / $savedDevice', async ({ liveDevice, savedDevice }) => {
    const { deps, host, sessions } = setup();
    await host.open(request);
    const row = sessions.get(request.sessionId)!;
    sessions.set(request.sessionId, { ...row, agentDeviceId: savedDevice });
    deps.liveAgentDeviceId = () => liveDevice;
    deps.closeRuntime = vi.fn(async () => undefined);
    const raw = { sessionId: request.sessionId };
    await expect(host.archive(raw)).rejects.toThrow(/UNSUPPORTED_CAPABILITY.*无法确认/);
    expect(deps.closeRuntime).not.toHaveBeenCalled();
    expect(deps.writeRemoteLead).not.toHaveBeenCalled();
    expect(sessions.get(request.sessionId)?.orcaRemoteLead).toEqual(row.orcaRemoteLead);
    deps.liveAgentDeviceId = () => null;
    await expect(host.archive(raw)).resolves.toEqual({ runtimeClosed: true });
    expect(deps.closeRuntime).toHaveBeenCalledWith(request.sessionId, 'orca-archive');
  });

  it.each(['B', null])('requires the retired provider receipt before releasing a Worker on %s', async device => {
    const { host, deps, sessions } = setup();
    await host.open(request);
    const row = sessions.get(request.sessionId)!;
    row.agentDeviceId = device;
    row.orcaRemoteLead!.previousProviderDevices = ['A'];
    deps.localRuntimeInstanceId = () => 'local-instance';
    deps.closeRuntime = vi.fn(async () => {});
    deps.providerArchive = vi.fn(async (_device, sessionId, runId) => ({
      sessionId, runId: 'new', ...(runId ? { runtimeClosed: true } : {}),
    }));
    const old = vi.fn(async (_device: string, sessionId: string) => ({ sessionId, runId: 'old', runtimeClosed: false }));
    deps.previousProviderReceipt = old;
    const pinned = await host.archive({ sessionId: request.sessionId, prepare: true });
    await expect(host.archive(pinned)).rejects.toThrow(/先前供应电脑/);
    expect(deps.writeRemoteLead).not.toHaveBeenCalled();
    expect(deps.closeRuntime).not.toHaveBeenCalled();
    old.mockRejectedValueOnce(new Error('offline'));
    await expect(host.archive(pinned)).rejects.toThrow('offline');
    old.mockResolvedValueOnce({ sessionId: request.sessionId, runId: 'old', runtimeClosed: true });
    await expect(host.archive(pinned)).resolves.toEqual({ runtimeClosed: true });
    expect(old).toHaveBeenCalledWith('A', request.sessionId);
    expect(deps.closeRuntime).toHaveBeenCalledOnce();
  });

  it.each([
    ['share:friend', undefined],
    ['share:friend', ['share:earlier']],
    [null, ['share:friend']],
  ])('archives a Worker on shared provider %s after shared providers %s by closing its own runtime', async (device, previous) => {
    const { host, deps, sessions } = setup();
    await host.open(request);
    const row = sessions.get(request.sessionId)!;
    row.agentDeviceId = device;
    row.orcaRemoteLead!.previousProviderDevices = previous;
    deps.localRuntimeInstanceId = () => 'local-instance';
    deps.closeRuntime = vi.fn(async () => undefined);
    deps.providerArchive = vi.fn();
    deps.previousProviderReceipt = vi.fn();
    const pinned = await host.archive({ sessionId: request.sessionId, prepare: true });
    expect(pinned).toEqual({ sessionId: request.sessionId, target: { deviceId: null, runId: 'local-instance' } });
    await expect(host.archive(pinned)).resolves.toEqual({ runtimeClosed: true });
    expect(deps.closeRuntime).toHaveBeenCalledExactlyOnceWith(request.sessionId, 'orca-archive');
    expect(sessions.get(request.sessionId)?.orcaRemoteLead).toMatchObject({ releasedAt: 1_000, runtimeClosed: true });
    expect(deps.providerArchive).not.toHaveBeenCalled();
    expect(deps.previousProviderReceipt).not.toHaveBeenCalled();
  });

  it.each(['close-failed', 'replaced'] as const)('keeps a shared-provider Worker when its own runtime is %s', async failure => {
    const { host, deps, sessions } = setup();
    await host.open(request);
    sessions.get(request.sessionId)!.agentDeviceId = 'share:friend';
    let instance = 'first';
    deps.localRuntimeInstanceId = () => instance;
    deps.closeRuntime = vi.fn(async () => { throw new Error('close failed'); });
    const pinned = await host.archive({ sessionId: request.sessionId, prepare: true });
    if (failure === 'replaced') instance = 'second';
    await expect(host.archive(pinned)).rejects.toThrow(failure === 'replaced' ? /WORKER_STATE_CHANGED/ : 'close failed');
    expect(deps.closeRuntime).toHaveBeenCalledTimes(failure === 'replaced' ? 0 : 1);
    expect(deps.writeRemoteLead).not.toHaveBeenCalled();
  });

  it.each(['current', 'previous'] as const)('still requires the same-account %s provider receipt beside a shared provider', async which => {
    const { host, deps, sessions } = setup();
    await host.open(request);
    const row = sessions.get(request.sessionId)!;
    row.agentDeviceId = which === 'current' ? 'A' : 'share:friend';
    row.orcaRemoteLead!.previousProviderDevices = [which === 'current' ? 'share:friend' : 'A'];
    deps.localRuntimeInstanceId = () => 'local-instance';
    deps.closeRuntime = vi.fn(async () => undefined);
    let stopped = false;
    const receipt = async (_device: string, sessionId: string) => {
      if (!stopped) throw new Error('[REMOTE_AGENT_WORKER_UNCLOSED] provider reply');
      return { sessionId, runId: 'run-1', runtimeClosed: true };
    };
    deps.providerArchive = vi.fn(async (device, sessionId, runId) => runId ? receipt(device, sessionId) : { sessionId, runId: 'run-1' });
    deps.previousProviderReceipt = vi.fn(receipt);
    const pinned = await host.archive({ sessionId: request.sessionId, prepare: true });
    await expect(host.archive(pinned)).rejects.toThrow(/UNSUPPORTED_CAPABILITY/);
    expect(deps.closeRuntime).not.toHaveBeenCalled();
    expect(deps.writeRemoteLead).not.toHaveBeenCalled();
    stopped = true;
    await expect(host.archive(pinned)).resolves.toEqual({ runtimeClosed: true });
    for (const [device] of [...vi.mocked(deps.providerArchive).mock.calls, ...vi.mocked(deps.previousProviderReceipt).mock.calls]) {
      expect(device).toBe('A');
    }
  });

  it.each([false, true])('rejects an old confirmation but lets a fresh archive select the replacement run (lost stop reply=%s)', async lostReply => {
    const { host, deps } = setup();
    await host.open(request);
    deps.liveAgentDeviceId = () => 'dev-xdpc';
    deps.closeRuntime = vi.fn(async () => undefined);
    let generation = 'first';
    let offline = false;
    const stopped: string[] = [];
    deps.providerArchive = vi.fn(async (_device, sessionId, runId) => {
      if (offline && !lostReply) throw new Error('offline');
      if (runId && runId !== generation) throw new Error('stale run');
      if (runId) stopped.push(runId);
      if (offline) throw new Error('offline');
      return { sessionId, runId: generation, ...(runId ? { runtimeClosed: true } : {}) };
    });
    const prepare = { sessionId: request.sessionId, prepare: true };
    const old = await host.archive(prepare);
    offline = true;
    await expect(host.archive(old)).rejects.toThrow('offline');
    offline = false;
    generation = 'second';
    const restarted = createOrcaRemoteWorkerHost(deps);
    await expect(restarted.archive(old)).rejects.toThrow('stale run');
    expect(deps.closeRuntime).not.toHaveBeenCalled();
    const fresh = await restarted.archive(prepare);
    expect(fresh).toMatchObject({ target: { deviceId: 'dev-xdpc', runId: 'second' } });
    await expect(restarted.archive(fresh)).resolves.toEqual({ runtimeClosed: true });
    await expect(restarted.archive(old)).resolves.toEqual({ runtimeClosed: true });
    expect(deps.closeRuntime).toHaveBeenCalledExactlyOnceWith(request.sessionId, 'orca-archive', 'second');
    expect(stopped).toEqual(lostReply ? ['first', 'second'] : ['second']);
  });

  it.each([
    ['REMOTE_AGENT_WORKER_UNCLOSED', 'current', /^\[UNSUPPORTED_CAPABILITY\] 供应电脑上这个 Worker 还有未确认关闭的运行实例，Worker 已保留。若一直如此，可在供应电脑上重启 Cindy 后重试归档。$/],
    ['REMOTE_AGENT_PEER_TOO_OLD', 'current', /^\[UNSUPPORTED_CAPABILITY\] 请更新供应电脑上的 Cindy 后重试归档。$/],
    ['REMOTE_AGENT_INVALID', 'current', /^\[UNSUPPORTED_CAPABILITY\] 供应电脑无法识别或未授权处理此次归档，Worker 已保留。若该电脑上的 Cindy 不是最新版本，请更新后重试归档；否则请确认已登录后重试归档。$/],
    ['REMOTE_AGENT_UNAVAILABLE', 'current', /^\[UNSUPPORTED_CAPABILITY\] 供应电脑暂时无法确认此 Worker 的运行状态，Worker 已保留。请确认该电脑上的 Cindy 正在运行后重试归档。$/],
    ['REMOTE_AGENT_OFFLINE', 'current', /^\[UNSUPPORTED_CAPABILITY\] 暂时连不上供应电脑，无法确认 Worker 已停止，Worker 已保留。请等它在线后重试归档。$/],
    ['REMOTE_AGENT_TIMEOUT', 'current', /^\[UNSUPPORTED_CAPABILITY\] 暂时连不上供应电脑，无法确认 Worker 已停止，Worker 已保留。请等它在线后重试归档。$/],
    ['REMOTE_AGENT_BUSY', 'current', /^\[WORKER_STATE_CHANGED\] 供应电脑上的 Worker 仍在执行任务或正在启动，请稍后重试归档。$/],
    ['REMOTE_AGENT_WORKER_UNCLOSED', 'previous', /^\[UNSUPPORTED_CAPABILITY\] 先前的供应电脑上这个 Worker 还有未确认关闭的运行实例，Worker 已保留。若一直如此，可在先前的供应电脑上重启 Cindy 后重试归档。$/],
    ['REMOTE_AGENT_INVALID', 'previous', /^\[UNSUPPORTED_CAPABILITY\] 先前的供应电脑无法识别或未授权处理此次归档，Worker 已保留。若该电脑上的 Cindy 不是最新版本，请更新后重试归档；否则请确认已登录后重试归档。$/],
  ])('keeps the Worker and explains %s from the %s provider', async (code, which, explanation) => {
    const { host, deps, sessions } = setup();
    await host.open(request);
    deps.liveAgentDeviceId = () => 'dev-xdpc';
    deps.closeRuntime = vi.fn(async () => undefined);
    const refusal = new Error(`[${code}] provider reply`);
    deps.providerArchive = vi.fn(async (_device, sessionId, runId) => {
      if (which === 'current' && runId) throw refusal;
      return { sessionId, runId: 'run-1', ...(runId ? { runtimeClosed: true } : {}) };
    });
    if (which === 'previous') {
      sessions.get(request.sessionId)!.orcaRemoteLead!.previousProviderDevices = ['A'];
      deps.previousProviderReceipt = vi.fn(async () => { throw refusal; });
    }
    const pinned = await host.archive({ sessionId: request.sessionId, prepare: true });
    await expect(host.archive(pinned)).rejects.toThrow(explanation);
    if (code === 'REMOTE_AGENT_UNAVAILABLE') {
      await expect(host.archive(pinned)).rejects.not.toThrow(/更新/);
    }
    expect(deps.closeRuntime).not.toHaveBeenCalled();
    expect(deps.writeRemoteLead).not.toHaveBeenCalled();
  });

  it('tells the user to update an older provider whose Cindy cannot recognize worker-archive', async () => {
    const { host, deps } = setup();
    await host.open(request);
    deps.liveAgentDeviceId = () => 'dev-xdpc';
    deps.deviceDisplayName = () => 'Provider PC';
    deps.closeRuntime = vi.fn(async () => undefined);
    deps.providerArchive = vi.fn(async (deviceId, sessionId, runId) => {
      const invoke = remoteAgentInvoker(deviceId, async (_target, _channel, args) => {
        const payload = (args as unknown[])[0] as { runId?: string };
        return payload.runId
          ? { ok: false, error: { code: 'IPC_ERROR', message: '[REMOTE_AGENT_INVALID] invalid remote agent request' } }
          : { ok: true, result: { sessionId, runId: 'run-1' } };
      });
      return invoke([{ op: 'worker-archive', sessionId, ...(runId ? { runId } : {}), acceptsArchiveReasons: true }]);
    });
    const pinned = await host.archive({ sessionId: request.sessionId, prepare: true });
    await expect(host.archive(pinned)).rejects.toThrow(/^\[UNSUPPORTED_CAPABILITY\] 供应电脑（Provider PC）无法识别或未授权处理此次归档，Worker 已保留。若该电脑上的 Cindy 不是最新版本，请更新后重试归档；否则请确认已登录后重试归档。$/);
    expect(deps.closeRuntime).not.toHaveBeenCalled();
    expect(deps.writeRemoteLead).not.toHaveBeenCalled();
  });

  it('names the provider computer when archive failures identify the device', async () => {
    const { host, deps, sessions } = setup();
    await host.open(request);
    deps.liveAgentDeviceId = () => 'dev-xdpc';
    deps.deviceDisplayName = deviceId => deviceId === 'dev-xdpc' ? 'Provider PC' : 'Old PC';
    deps.closeRuntime = vi.fn(async () => undefined);
    deps.providerArchive = vi.fn(async (_device, sessionId, runId) => {
      if (runId) throw new Error('[REMOTE_AGENT_PEER_TOO_OLD] provider reply');
      return { sessionId, runId: 'run-1' };
    });
    const pinned = await host.archive({ sessionId: request.sessionId, prepare: true });
    await expect(host.archive(pinned)).rejects.toThrow(/^\[UNSUPPORTED_CAPABILITY\] 请更新供应电脑（Provider PC）上的 Cindy 后重试归档。$/);
    deps.providerArchive = vi.fn(async (_device, sessionId, runId) => {
      if (runId) throw new Error('[REMOTE_AGENT_INVALID] provider reply');
      return { sessionId, runId: 'run-1' };
    });
    await expect(host.archive(pinned)).rejects.toThrow(/^\[UNSUPPORTED_CAPABILITY\] 供应电脑（Provider PC）无法识别或未授权处理此次归档/);
    deps.liveAgentDeviceId = () => null;
    deps.localRuntimeInstanceId = () => 'local-instance';
    sessions.get(request.sessionId)!.agentDeviceId = null;
    sessions.get(request.sessionId)!.orcaRemoteLead!.previousProviderDevices = ['A'];
    deps.previousProviderReceipt = vi.fn(async () => { throw new Error('[REMOTE_AGENT_PEER_TOO_OLD] provider reply'); });
    const localPinned = await host.archive({ sessionId: request.sessionId, prepare: true });
    await expect(host.archive(localPinned)).rejects.toThrow(/^\[UNSUPPORTED_CAPABILITY\] 请更新先前的供应电脑（Old PC）上的 Cindy 后重试归档。$/);
  });

  it('reports a transport policy denial from the provider as unavailable instead of outdated', async () => {
    const { host, deps } = setup();
    await host.open(request);
    deps.liveAgentDeviceId = () => 'dev-xdpc';
    deps.closeRuntime = vi.fn(async () => undefined);
    const denial = { message: 'Transport disabled by current host policy' };
    deps.providerArchive = vi.fn(async (deviceId, sessionId, runId) => {
      const invoke = remoteAgentInvoker(deviceId, async (_target, _channel, args) => {
        const payload = (args as unknown[])[0] as { runId?: string };
        return payload.runId
          ? { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: denial.message } }
          : { ok: true, result: { sessionId, runId: 'run-1' } };
      });
      return invoke([{ op: 'worker-archive', sessionId, ...(runId ? { runId } : {}), acceptsArchiveReasons: true }]);
    });
    const pinned = await host.archive({ sessionId: request.sessionId, prepare: true });
    await expect(host.archive(pinned)).rejects.toThrow(/^\[UNSUPPORTED_CAPABILITY\] 供应电脑暂时无法确认此 Worker 的运行状态/);
    denial.message = "channel 'maker:remote-agent:v1' not allowed remotely";
    const fresh = await host.archive({ sessionId: request.sessionId, prepare: true });
    await expect(host.archive(fresh)).rejects.toThrow(/^\[UNSUPPORTED_CAPABILITY\] 请更新供应电脑上的 Cindy 后重试归档。$/);
  });

  it.each([
    ['ACCESS_REVOKED', 'current', /^\[UNSUPPORTED_CAPABILITY\] 未获准访问供应电脑（Provider PC）或对方已关闭远程控制，无法确认 Worker 已停止，Worker 已保留。请先检查供应电脑（Provider PC）的远程访问设置后重试归档。$/],
    ['REMOTE_DISABLED', 'current', /^\[UNSUPPORTED_CAPABILITY\] 未获准访问供应电脑（Provider PC）或对方已关闭远程控制，无法确认 Worker 已停止，Worker 已保留。请先检查供应电脑（Provider PC）的远程访问设置后重试归档。$/],
    ['DEVICE_LINK_ACCESS_REVOKED', 'previous', /^\[UNSUPPORTED_CAPABILITY\] 未获准访问先前的供应电脑（Old PC）或对方已关闭远程控制，无法确认 Worker 已停止，Worker 已保留。请先检查先前的供应电脑（Old PC）的远程访问设置后重试归档。$/],
    ['REMOTE_AGENT_ACCESS_DENIED', 'current', /^\[UNSUPPORTED_CAPABILITY\] 未获准访问供应电脑（Provider PC）或对方已关闭远程控制，无法确认 Worker 已停止，Worker 已保留。请先检查供应电脑（Provider PC）的远程访问设置后重试归档。$/],
    ['REMOTE_AGENT_ACCOUNT_CHANGED', 'current', /^\[UNSUPPORTED_CAPABILITY\] Worker 所在电脑的账号已变更，无法向供应电脑（Provider PC）确认停机，Worker 已保留。请确认两台电脑登录同一账号后重试归档。$/],
  ] as const)('reports %s from the %s provider as unauthorized or account changed instead of generic or outdated', async (code, which, expected) => {
    const { host, deps, sessions } = setup();
    await host.open(request);
    deps.liveAgentDeviceId = () => 'dev-xdpc';
    deps.deviceDisplayName = deviceId => deviceId === 'dev-xdpc' ? 'Provider PC' : 'Old PC';
    deps.closeRuntime = vi.fn(async () => undefined);
    const makeInvoke = (deviceId: string) => remoteAgentInvoker(deviceId, async (_target, _channel, args) => {
      const payload = (args as unknown[])[0] as { runId?: string };
      if ((which === 'current' && !payload.runId) || (which === 'previous' && deviceId === 'dev-xdpc')) {
        return { ok: true, result: { sessionId: request.sessionId, runId: 'run-1' } };
      }
      if (code === 'REMOTE_AGENT_ACCOUNT_CHANGED') throw new Error('[PRECONDITION_FAILED] Worker account changed');
      return {
        ok: false,
        error: code.startsWith('REMOTE_AGENT_')
          ? { code: 'IPC_ERROR', message: `[${code}] denied` }
          : { code, message: 'denied' },
      };
    });
    deps.providerArchive = vi.fn(async (deviceId, sessionId, runId) =>
      makeInvoke(deviceId)([{ op: 'worker-archive', sessionId, ...(runId ? { runId } : {}), acceptsArchiveReasons: true }]));
    if (which === 'previous') {
      sessions.get(request.sessionId)!.orcaRemoteLead!.previousProviderDevices = ['A'];
      deps.previousProviderReceipt = vi.fn(async (deviceId, sessionId) =>
        makeInvoke(deviceId)([{ op: 'worker-archive', sessionId, acceptsArchiveReasons: true }]));
    }
    const pinned = await host.archive({ sessionId: request.sessionId, prepare: true });
    await expect(host.archive(pinned)).rejects.toThrow(expected);
    await expect(host.archive(pinned)).rejects.not.toThrow(/更新/);
    expect(deps.closeRuntime).not.toHaveBeenCalled();
    expect(deps.writeRemoteLead).not.toHaveBeenCalled();
  });

  it('archives a Worker whose current provider run ended at startup', async () => {
    const { host, deps } = setup();
    await host.open(request);
    deps.liveAgentDeviceId = () => 'dev-xdpc';
    deps.closeRuntime = vi.fn(async () => undefined);
    deps.providerArchive = vi.fn(async (_device, sessionId) => ({ sessionId, runId: 'failed', startupEnded: true }));
    const prepared = await host.archive({ sessionId: request.sessionId, prepare: true });
    await expect(host.archive(prepared)).resolves.toEqual({ runtimeClosed: true });
    expect(deps.providerArchive).toHaveBeenLastCalledWith('dev-xdpc', request.sessionId, 'failed');
    expect(deps.closeRuntime).toHaveBeenCalledExactlyOnceWith(request.sessionId, 'orca-archive', 'failed');
  });

  it('explicitly archives the selected local runtime even with an active turn, and rejects replacement instances', async () => {
    const { host, deps } = setup();
    await host.open(request);
    const running = { instanceId: 'first', isTurnRunning: () => true };
    deps.liveAgentDeviceId = () => null;
    deps.localRuntimeInstanceId = () => running.instanceId;
    deps.closeRuntime = vi.fn(async () => { expect(running.isTurnRunning()).toBe(true); });
    const prepare = { sessionId: request.sessionId, prepare: true };
    const old = await host.archive(prepare);
    running.instanceId = 'replacement';
    archiveLog.mockClear();
    await expect(host.archive(old)).rejects.toThrow(/WORKER_STATE_CHANGED/);
    expect(deps.closeRuntime).not.toHaveBeenCalled();
    expect(archiveLog).not.toHaveBeenCalled();
    const selected = await host.archive(prepare);
    await expect(host.archive(selected)).resolves.toEqual({ runtimeClosed: true });
    await expect(host.archive(selected)).resolves.toEqual({ runtimeClosed: true });
    expect(deps.closeRuntime).toHaveBeenCalledExactlyOnceWith(request.sessionId, 'orca-archive');
    expect(archiveLog).toHaveBeenCalledExactlyOnceWith('Worker archive receipt recorded', {
      sessionId: request.sessionId, origin: 'orca-archive', runtimeClosed: true,
    });
  });

  it('marks release once and keeps the task', async () => {
    const { host, deps, sessions } = setup();
    deps.releaseLiveWorker = vi.fn(async id => {
      expect(sessions.get(id)?.orcaRemoteLead?.releasedAt).toBe(1_000);
    });
    await host.open(request);
    await expect(host.release({ sessionId: 'w_remote_1' })).resolves.toEqual({ released: true });
    await expect(host.release({ sessionId: 'w_remote_1' })).resolves.toEqual({ released: true });
    expect(deps.writeRemoteLead).toHaveBeenCalledTimes(1);
    expect(deps.releaseLiveWorker).toHaveBeenCalledTimes(2);
    expect(sessions.get('w_remote_1')?.orcaRemoteLead?.releasedAt).toBe(1_000);
  });

  it('keeps release retryable if the live update fails, and skips it if the write fails', async () => {
    const { host, deps, sessions } = setup();
    deps.releaseLiveWorker = vi.fn(async () => {});
    await host.open(request);
    vi.mocked(deps.writeRemoteLead).mockRejectedValueOnce(new Error('write failed'));
    const release = () => host.release({ sessionId: request.sessionId });
    await expect(release()).rejects.toThrow('write failed');
    expect(deps.releaseLiveWorker).not.toHaveBeenCalled();
    vi.mocked(deps.releaseLiveWorker).mockRejectedValueOnce(new Error('live update failed'));
    await expect(release()).rejects.toThrow('live update failed');
    expect(sessions.get(request.sessionId)?.orcaRemoteLead?.releasedAt).toBe(1_000);
    await expect(release()).resolves.toEqual({ released: true });
    expect(deps.writeRemoteLead).toHaveBeenCalledTimes(2);
    expect(deps.releaseLiveWorker).toHaveBeenCalledTimes(2);
  });

  it('retries a real Maker release during abort without mutating a later ordinary instance', async () => {
    const { host, deps } = setup();
    const rows = new Map<string, SessionMeta>();
    const abort = Promise.withResolvers<void>();
    const patch = vi.fn(async () => {}).mockRejectedValueOnce(new Error('adapter unavailable'));
    const makeHandle = () => {
      const closed = Promise.withResolvers<void>();
      return { id: '<pending>', agentKind: 'claude-code', setInteractionResolver() {},
        setVendorOptions: patch, abort: () => abort.promise,
        async close() { closed.resolve(); }, async *events() { await closed.promise; } } as unknown as AgentSessionHandle;
    };
    const options = { id: request.sessionId, agentKind: 'claude-code' as const, workingDir: '/repo', model: 'model' };
    const maker = new Maker({
      agents: { 'claude-code': { capabilities: { availableModels: [] }, async dispose() {}, async startSession() { return makeHandle(); } } as unknown as BaseAgent },
      storage: {
        async create(meta) { const row = { ...meta, createdAt: 1, updatedAt: 1 }; rows.set(row.id, row); return row; },
        async get(id) { return rows.get(id) ?? null; }, async list() { return [...rows.values()]; },
        async update(id, changes) { const row = { ...rows.get(id)!, ...changes }; rows.set(id, row); return row; },
        async compareAndClearSdkSessionId() { return false; }, async delete(id) { rows.delete(id); },
      },
      logger: { child() { return this; }, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} },
    });
    deps.releaseLiveWorker = (id, guard) => releaseOrcaWorkerRuntime(maker, id, () => guard?.());
    try {
      await host.open(request);
      const workerOptions = { ...options, vendorOptions: { orcaRemoteWorker: true } };
      const worker = await maker.createSession(workerOptions);
      markOrcaMcpHydratedIfNeeded(worker.id, workerOptions);
      const stopping = worker.abort();
      expect(worker.getStatus()).toBe('aborting');
      await expect(host.release({ sessionId: worker.id })).rejects.toThrow('adapter unavailable');
      expect(worker.blocksOrcaUserQuestions()).toBe(true);
      expect(isOrcaMcpHydrated(worker.id)).toBe(true);
      await expect(host.release({ sessionId: worker.id })).resolves.toEqual({ released: true });
      expect(worker.blocksOrcaUserQuestions()).toBe(false);
      expect(isOrcaMcpHydrated(worker.id)).toBe(false);
      expect(maker.getSession(worker.id)).toBe(worker);
      abort.resolve();
      await stopping;
      await maker.closeSession(worker.id);
      const ordinary = await maker.createSession(options);
      markOrcaMcpHydratedIfNeeded(ordinary.id, { vendorOptions: { orcaRole: 'lead' } });
      await expect(host.release({ sessionId: ordinary.id })).resolves.toEqual({ released: true });
      expect(patch).toHaveBeenCalledTimes(2);
      expect(maker.getSession(ordinary.id)).toBe(ordinary);
      expect(isOrcaMcpHydrated(ordinary.id)).toBe(true);
    } finally {
      abort.resolve();
      clearOrcaMcpHydrated(options.id);
      await maker.shutdown();
    }
  });

  it('treats a task deleted on this computer as released', async () => {
    await expect(setup().host.release({ sessionId: 'w_remote_1' })).resolves.toEqual({
      released: true,
    });
  });

  it('refuses to release a task owned by another device', async () => {
    const { host, deps } = setup();
    await host.open(request);
    const foreign = createOrcaRemoteWorkerHost({
      ...deps,
      getCaller: () => ({ controllerDeviceId: 'dev-other' }),
    });
    await expect(foreign.release({ sessionId: 'w_remote_1' })).rejects.toThrow(/NOT_FOUND/);
  });

  it('advertises and forwards snapshot parameters only when the catalog supports them', async () => {
    const { deps } = setup();
    const readModels = vi.fn(async () => ({ agentDeviceId: null, codex: [] }));
    const legacy = createOrcaRemoteWorkerHost({ ...deps, readModels });
    const request = { agentDeviceId: null, snapshotOnly: true, omitLocations: true };
    expect(legacy.caps().modelCatalogSnapshot).toBeUndefined();
    await expect(legacy.models(request)).rejects.toThrow(/UNSUPPORTED_CAPABILITY/);
    expect(readModels).not.toHaveBeenCalled();
    const host = createOrcaRemoteWorkerHost({ ...deps, readModels, supportsModelCatalogSnapshot: true });
    expect(host.caps().modelCatalogSnapshot).toBe(true);
    await host.models(request);
    expect(readModels).toHaveBeenCalledExactlyOnceWith(request);
  });

  it('registers the three device-link channels', async () => {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const { host } = setup();
    registerOrcaRemoteWorkerHandlers(
      { handle: (channel, handler) => handlers.set(channel, handler) },
      host,
    );
    expect([...handlers.keys()].sort()).toEqual(
      [
        ORCA_REMOTE_WORKER_CAPS_CHANNEL,
        ORCA_REMOTE_WORKER_MODELS_CHANNEL,
        ORCA_REMOTE_WORKER_OPEN_CHANNEL,
        ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL,
        ORCA_REMOTE_WORKER_RELEASE_CHANNEL,
      ].sort(),
    );
    await expect(
      handlers.get(ORCA_REMOTE_WORKER_OPEN_CHANNEL)!({}, request),
    ).resolves.toMatchObject({
      sessionId: 'w_remote_1',
    });
  });

  it('advertises companionWorker cap and binds a local companion on remote Worker open', async () => {
    const events: string[] = [];
    const resolveBotWorkerSpec = vi.fn(async (botId: string) => ({
      ok: true as const,
      botId,
      displayName: 'Win 测试搭子',
      avatar: '🧪',
      avatarColor: '#3b82f6',
      agent: 'codex' as const,
      model: 'gpt-6.2-sol',
      providerId: 'openai',
      effort: 'high',
      fast: false,
    }));
    const linkBotToCollabSession = vi.fn(async () => {
      events.push('link');
      return true;
    });
    const unlinkBotCollabSession = vi.fn(async () => {
      events.push('unlink');
    });
    const notifyBotJoinedCollab = vi.fn(async () => {
      events.push('notify');
    });
    const openSession = vi.fn(async (input: { id?: string; body: Record<string, unknown> }, persist: (opened: Record<string, unknown>, assertCurrent: () => void) => Promise<void>) => {
      const row = {
        id: input.id ?? 'w_remote_bot_1',
        workingDir: String(input.body.workingDir ?? '/win/work'),
        model: String(input.body.model ?? 'gpt-6.2-sol'),
        agentKind: String(input.body.agentKind ?? 'codex'),
        effort: String(input.body.effort ?? 'high'),
        fastMode: Boolean(input.body.fastMode),
        providerId: input.body.providerId ?? null,
        agentDeviceId: input.body.agentDeviceId ?? null,
      };
      await persist(row, () => {});
      return { row };
    });
    const opener = createOrcaRemoteWorkerSessionOpener({
      ...localModelReaders,
      openSession: openSession as never,
      insertSession: vi.fn(async () => { events.push('insert'); }),
      bootstrapSession: vi.fn(async () => { events.push('bootstrap'); }),
      broadcastSessionCreated: vi.fn(),
      resolveBotWorkerSpec,
      linkBotToCollabSession,
      unlinkBotCollabSession,
      notifyBotJoinedCollab,
    });
    const host = createOrcaRemoteWorkerHost({
      getCaller: () => ({ controllerDeviceId: 'dev-mac', controllerName: 'Mac Studio' }),
      supportsCompanionWorker: true,
      readSession: vi.fn(async () => null),
      openSession: opener,
      writeRemoteLead: vi.fn(async () => {}),
      withSessionLock: async (_id, task) => task(),
      now: () => 2_000,
    });

    expect(host.caps()).toMatchObject({ version: ORCA_REMOTE_WORKER_VERSION, companionWorker: true });

    const opened = await host.open({
      ...request,
      sessionId: 'w_remote_bot_1',
      botId: 'bot_win_qa',
      useCompanionModelDefaults: true,
    });
    expect(resolveBotWorkerSpec).toHaveBeenCalledWith('bot_win_qa');
    expect(events).toEqual(['insert', 'link', 'bootstrap', 'notify']);
    expect(opened).toMatchObject({
      sessionId: 'w_remote_bot_1',
      agentKind: 'codex',
      model: 'gpt-6.2-sol',
      companion: { id: 'bot_win_qa', name: 'Win 测试搭子', avatar: '🧪', avatarColor: '#3b82f6' },
    });
    expect(notifyBotJoinedCollab).toHaveBeenCalledWith({
      botId: 'bot_win_qa',
      leadSessionId: 'lead-1',
      leadTitle: '整理产品访谈报告',
      workerSessionId: 'w_remote_bot_1',
    });
  });

  it('treats a companion saved speed as a preference, not a request', async () => {
    const resolveAgentSelection = vi.fn(async () => { throw new Error('stop'); });
    const opener = createOrcaRemoteWorkerSessionOpener({
      ...localModelReaders,
      openSession: vi.fn() as never,
      insertSession: vi.fn(async () => {}),
      bootstrapSession: vi.fn(async () => {}),
      broadcastSessionCreated: vi.fn(),
      resolveAgentSelection,
      linkBotToCollabSession: vi.fn(async () => true),
      resolveBotWorkerSpec: vi.fn(async (botId: string) => ({
        ok: true as const, botId, displayName: 'QA', agent: 'acp' as const, providerId: 'acp-plugin:example:engine', model: 'm', fast: true as const,
      })),
    });
    await expect(opener(
      { ...request, agentKind: 'claude-code', permissionMode: 'auto', sessionId: 'w_speed', botId: 'bot_speed', useCompanionModelDefaults: true },
      { leadDeviceId: 'dev-mac', leadDeviceName: 'Mac', leadSessionId: 'lead-1', leadTitle: 'T', workerLabel: 'w' },
    )).rejects.toThrow('stop');
    expect(resolveAgentSelection).toHaveBeenCalledWith(expect.objectContaining({ agentKind: 'acp', carriedFastMode: true }));
    expect(resolveAgentSelection.mock.calls[0]).not.toHaveProperty('0.fastMode');
  });

  it('reads a carried speed from the calling computer as a preference', async () => {
    const resolveAgentSelection = vi.fn(async (_request: object) => { throw new Error('stop'); });
    const opener = createOrcaRemoteWorkerSessionOpener({
      ...localModelReaders, openSession: vi.fn() as never, insertSession: vi.fn(async () => {}), bootstrapSession: vi.fn(async () => {}),
      broadcastSessionCreated: vi.fn(), resolveAgentSelection,
    });
    await expect(opener(
      { ...request, agentKind: 'acp', providerId: 'acp-plugin:example:engine', model: 'm', permissionMode: 'auto', sessionId: 'w_carried', fastMode: true, fastModeCarried: true },
      { leadDeviceId: 'dev-mac', leadDeviceName: 'Mac', leadSessionId: 'lead-1', leadTitle: 'T', workerLabel: 'w' },
    )).rejects.toThrow('stop');
    expect(resolveAgentSelection.mock.calls[0]![0]).toMatchObject({ carriedFastMode: true });
    expect((resolveAgentSelection.mock.calls[0]![0] as { fastMode?: unknown }).fastMode).toBeUndefined();
  });

  it('unlinks companion collab binding when remote Worker bootstrap fails', async () => {
    const unlinkBotCollabSession = vi.fn(async () => {});
    const opener = createOrcaRemoteWorkerSessionOpener({
      ...localModelReaders,
      openSession: (async (input: { id?: string; body: Record<string, unknown> }, persist: (opened: Record<string, unknown>, assertCurrent: () => void) => Promise<void>) => {
        const row = { id: input.id ?? 'w_fail', workingDir: '/tmp', model: 'm', agentKind: 'cc' };
        await persist(row, () => {});
        return { row };
      }) as never,
      insertSession: vi.fn(async () => {}),
      bootstrapSession: vi.fn(async () => { throw new Error('bootstrap boom'); }),
      broadcastSessionCreated: vi.fn(),
      resolveBotWorkerSpec: vi.fn(async (botId: string) => ({ ok: true as const, botId, displayName: 'Win 搭子' })),
      linkBotToCollabSession: vi.fn(async () => true),
      unlinkBotCollabSession,
    });
    await expect(
      opener(
        { ...request, sessionId: 'w_fail', agentKind: 'claude-code', permissionMode: 'auto', botId: 'bot_win_1' },
        { leadDeviceId: 'dev-mac', leadDeviceName: 'Mac', leadSessionId: 'lead-1', leadTitle: 'T', workerLabel: 'w' },
      ),
    ).rejects.toThrow('bootstrap boom');
    expect(unlinkBotCollabSession).toHaveBeenCalledWith('w_fail');
  });

  it('propagates hidden flag to openSession and skips broadcastSessionCreated for hidden remote Workers', async () => {
    const broadcastSessionCreated = vi.fn();
    const openSession = vi.fn(async (input: { id?: string; hiddenAt?: number; body: Record<string, unknown> }, persist: (opened: Record<string, unknown>, assertCurrent: () => void) => Promise<void>) => {
      const row = {
        id: input.id ?? 'w_hidden_remote',
        workingDir: String(input.body.workingDir ?? '/tmp/eval'),
        model: String(input.body.model ?? 'gpt-5.5'),
        agentKind: String(input.body.agentKind ?? 'codex'),
        effort: String(input.body.effort ?? 'high'),
        fastMode: Boolean(input.body.fastMode),
        hiddenAt: input.hiddenAt ?? null,
      };
      await persist(row, () => {});
      return { row };
    });
    const opener = createOrcaRemoteWorkerSessionOpener({
      ...localModelReaders,
      openSession: openSession as never,
      insertSession: vi.fn(async () => {}),
      bootstrapSession: vi.fn(async () => {}),
      broadcastSessionCreated,
    });

    await opener(
      { ...request, sessionId: 'w_hidden_remote', agentKind: 'codex', permissionMode: 'auto', hidden: true },
      { leadDeviceId: 'dev-mac', leadDeviceName: 'Mac', leadSessionId: 'lead-hidden', leadTitle: 'Eval', workerLabel: 'eval-1' },
    );

    expect(openSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'w_hidden_remote', hiddenAt: expect.any(Number) }),
      expect.any(Function),
    );
    expect(broadcastSessionCreated).not.toHaveBeenCalled();
  });
});

it('keeps the worktree request outside the legacy receiver before session writes', () => {
  const { host, deps } = setup();
  const registry = new Map();
  registerOrcaRemoteWorkerHandlers({ handle: (channel, handler) => { registry.set(channel, handler); } }, host);
  expect(host.caps()).not.toHaveProperty('ownedWorktree');
  expect(registry.has(ORCA_REMOTE_WORKER_WORKTREE_CHANNEL)).toBe(false);
  expect(deps.openSession).not.toHaveBeenCalled();
  expect(deps.writeRemoteLead).not.toHaveBeenCalled();
});

describe('remote agentDeviceId Worker model visibility', () => {
  const remoteLead = {
    leadDeviceId: 'lead-pc',
    leadDeviceName: 'Lead',
    leadSessionId: 'lead-1',
    leadTitle: 'Lead',
    workerLabel: 'worker',
  };

  function makeRemoteCatalog(opts: {
    wholeHidden?: boolean;
    overrides?: Record<string, boolean>;
    includeVisible?: boolean;
    providers?: Array<Record<string, unknown>>;
  } = {}) {
    const model = (id: string, defaultEnabled = true) => ({
      id,
      name: id,
      contextWindow: 128_000,
      efforts: ['medium', 'high'],
      defaultEffort: 'medium',
      defaultEnabled,
    });
    const providers = opts.providers ?? [
      {
        id: 'openai',
        name: 'OpenAI',
        source: 'builtin',
        connected: true,
        remoteInvocationEnabled: true,
        ...(opts.wholeHidden ? { hidden: true } : {}),
        agents: ['codex'],
        routing: { codex: {} },
        models: {
          codex: [
            model('gpt-shared'),
            ...(opts.includeVisible === false ? [] : [model('gpt-visible')]),
          ],
        },
      },
      {
        id: 'alternate',
        name: 'Alternate',
        source: 'builtin',
        connected: true,
        remoteInvocationEnabled: true,
        agents: ['codex'],
        routing: { codex: {} },
        models: {
          codex: [
            model('gpt-shared'),
          ],
        },
      },
    ];
    return vi.fn(async () => ({
      ok: true,
      result: {
        providers,
        modelVisibilityOverrides: opts.overrides ?? {},
      },
    }));
  }

  function makeOpener(invoke: ReturnType<typeof makeRemoteCatalog>) {
    const openSession = vi.fn(async (input, persist) => {
      const row = {
        id: input.id,
        workingDir: String(input.body.workingDir ?? ''),
        model: String(input.body.model ?? ''),
        providerId: input.body.providerId ?? null,
        agentDeviceId: input.body.agentDeviceId ?? null,
        agentKind: String(input.body.agentKind ?? 'codex'),
        effort: String(input.body.effort ?? ''),
        fastMode: Boolean(input.body.fastMode),
      };
      await persist(row, () => {});
      return { row };
    });
    const opener = createOrcaRemoteWorkerSessionOpener({
      ...localModelReaders,
      openSession: openSession as never,
      insertSession: vi.fn(async () => {}),
      bootstrapSession: vi.fn(async () => {}),
      broadcastSessionCreated: vi.fn(),
      resolveAgentSelection: input => resolveRemoteDeviceWorkerSelection(
        input,
        async (deviceId, options) => (await readDeviceProviderCatalog(invoke, deviceId, {
          ...options,
          readDisableOverrides: () => ({ disabledModels: {}, disabledProviders: {}, hiddenProviders: {} }),
        })).views,
      ),
    });
    return { opener, openSession };
  }

  it('skips whole-hidden providers and hidden models when model and providerId are omitted', async () => {
    const invoke = makeRemoteCatalog({
      wholeHidden: true,
      overrides: { 'codex:alternate:gpt-shared': false },
      providers: [
        {
          id: 'hidden-provider',
          name: 'Hidden',
          source: 'builtin',
          connected: true,
          hidden: true,
          remoteInvocationEnabled: true,
          agents: ['codex'],
          routing: { codex: {} },
          models: {
            codex: [{ id: 'gpt-from-hidden-provider', name: 'Hidden', contextWindow: 128_000, efforts: [], defaultEffort: null, defaultEnabled: true }],
          },
        },
        {
          id: 'alternate',
          name: 'Alternate',
          source: 'builtin',
          connected: true,
          remoteInvocationEnabled: true,
          agents: ['codex'],
          routing: { codex: {} },
          models: {
            codex: [
              { id: 'gpt-shared', name: 'Shared', contextWindow: 128_000, efforts: [], defaultEffort: null, defaultEnabled: true },
              { id: 'gpt-visible', name: 'Visible', contextWindow: 128_000, efforts: [], defaultEffort: null, defaultEnabled: true },
            ],
          },
        },
      ],
    });
    const { opener, openSession } = makeOpener(invoke);
    const result = await opener(
      { ...request, agentKind: 'codex', agentDeviceId: 'provider-pc', permissionMode: 'auto' },
      remoteLead,
    );
    expect(result).toMatchObject({ agentDeviceId: 'provider-pc', providerId: 'alternate', model: 'gpt-visible' });
    expect(openSession).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({ providerId: 'alternate', model: 'gpt-visible' }),
      }),
      expect.any(Function),
    );
  });

  it('routes an explicit model to the visible provider when the default provider is hidden or hides the model', async () => {
    const invokeWholeHidden = makeRemoteCatalog({ wholeHidden: true });
    const first = makeOpener(invokeWholeHidden);
    await expect(first.opener(
      { ...request, agentKind: 'codex', agentDeviceId: 'provider-pc', model: 'gpt-shared', permissionMode: 'auto' },
      remoteLead,
    )).resolves.toMatchObject({ agentDeviceId: 'provider-pc', providerId: 'alternate', model: 'gpt-shared' });

    const invokeModelHidden = makeRemoteCatalog({ overrides: { 'codex:openai:gpt-shared': false } });
    const second = makeOpener(invokeModelHidden);
    await expect(second.opener(
      { ...request, agentKind: 'codex', agentDeviceId: 'provider-pc', model: 'gpt-shared', permissionMode: 'auto' },
      remoteLead,
    )).resolves.toMatchObject({ agentDeviceId: 'provider-pc', providerId: 'alternate', model: 'gpt-shared' });
  });

  it('preserves an explicit providerId even when that provider or model is hidden', async () => {
    const invoke = makeRemoteCatalog({ wholeHidden: true, overrides: { 'codex:openai:gpt-shared': false } });
    const { opener } = makeOpener(invoke);
    await expect(opener(
      { ...request, agentKind: 'codex', agentDeviceId: 'provider-pc', providerId: 'openai', model: 'gpt-shared', permissionMode: 'auto' },
      remoteLead,
    )).resolves.toMatchObject({ agentDeviceId: 'provider-pc', providerId: 'openai', model: 'gpt-shared' });
  });

  it('rejects with PROVIDER_ROUTE_UNAVAILABLE when providerId is omitted and no visible model matches', async () => {
    const invokeAllHidden = makeRemoteCatalog({
      wholeHidden: true,
      overrides: { 'codex:alternate:gpt-shared': false },
    });
    const first = makeOpener(invokeAllHidden);
    await expect(first.opener(
      { ...request, agentKind: 'codex', agentDeviceId: 'provider-pc', permissionMode: 'auto' },
      remoteLead,
    )).rejects.toThrow(/PROVIDER_ROUTE_UNAVAILABLE/);
    expect(first.openSession).not.toHaveBeenCalled();

    const second = makeOpener(invokeAllHidden);
    await expect(second.opener(
      { ...request, agentKind: 'codex', agentDeviceId: 'provider-pc', model: 'gpt-shared', permissionMode: 'auto' },
      remoteLead,
    )).rejects.toThrow(/PROVIDER_ROUTE_UNAVAILABLE/);
    expect(second.openSession).not.toHaveBeenCalled();
  });
});
