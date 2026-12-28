import { DeviceLinkError, parseRemoteActionInvokeRequest, sharedTaskGuestPeer, providerShareGuestPeer } from '@cindy/device-link';
import type { PluginRecommendationPublishers } from '@cindy/plugin-protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemotePluginManagement, type RemotePluginManagementDeps } from '../remotePluginManagement';
import { GHOST_PIPE_CALL_MAX_TOTAL_MS, ghostInstallApprovalToken, type GhostPipeToolCall, type InstalledGhost } from '../../../shared/ghost';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity';
import type { PluginManagementReceipt } from '../../../shared/pluginManagement';
import type { PluginMarketInstallResult, PluginMarketItem } from '../../../shared/pluginMarket';
import { createRemotePluginAgent } from '../../mcp-integrations/remotePluginAgent';
import { executePluginSettings } from '../agentPluginManagement';
import { bindAgentPluginUninstall, createAgentPluginUninstallPreparer } from '../agentPluginUninstall';
import { GhostPipeDispatcher } from '../pipeDispatcher';

vi.mock('node:timers/promises', async (load) => ({
  ...await load<typeof import('node:timers/promises')>(),
  setTimeout: async () => undefined,
}));

function operationIdFrom(result: Record<string, unknown>): string {
  if (typeof result.operation_id !== 'string') throw new Error('Expected a remote operation ID');
  return result.operation_id;
}

function fixture() {
  let owner = 'owner-a',
    epoch = 0;
  const revoked = new Set<string>();
  const ghosts: InstalledGhost[] = [null, 'org-acme'].map((namespace) => ({
    manifest: {
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: 'weather',
      name: 'Weather',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
    },
    dir: namespace ? '/test/_ns/org-acme/weather' : '/test/weather',
    namespace,
    namespaceState: 'confirmed',
    enabled: true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
  }));
  const deps: RemotePluginManagementDeps & {
    market: NonNullable<RemotePluginManagementDeps['market']>;
  } = {
    list: () => ghosts,
    capture: (peer) => {
      const start = owner,
        generation = epoch;
      return () => owner === start && generation === epoch && !revoked.has(peer);
    },
    captureReceipt: (peer) => {
      const start = owner;
      return () => owner === start && !revoked.has(peer);
    },
    market: {
      snapshot: vi.fn(async () => ({
        items: [],
        unavailableReason: null,
        customSourceNames: [],
        unavailableCustomSourceNames: [],
      })),
      detail: vi.fn(async () => ({}) as never),
      install: vi.fn(async () => ({ ghost: ghosts[0] })),
    },
    setEnabled: vi.fn(async (id, enabled, _approval, current) => {
      current();
      ghosts.find((g) => installedGhostStoragePart(g) === id)!.enabled = enabled;
    }),
    uninstall: vi.fn(async (id, _approval, current) => {
      current();
      ghosts.splice(
        ghosts.findIndex((g) => installedGhostStoragePart(g) === id),
        1,
      );
    }),
  };
  const service = new RemotePluginManagement(deps);
  const invoke = async (
    action: string,
    input: Record<string, unknown>,
    peer = 'desktop-a',
    target?: string,
  ) =>
    (
      await service.invoke(peer, {
        collectionId: 'plugins',
        actionId: `management:${action}`,
        input,
        client: { protocolVersion: 1, primitives: ['action'] },
        ...(target ? { resourceRef: { collectionId: 'plugins', kind: 'plugin', id: target } } : {}),
      })
    ).result as PluginManagementReceipt;
  const begin = (kind: string, id: string, index = 0, peer?: string) =>
    invoke(
      'begin',
      {
        operationId: id,
        kind,
        expectedInstalledApproval: ghostInstallApprovalToken(ghosts[index].approval),
      },
      peer,
      installedGhostStoragePart(ghosts[index]),
    );
  return {
    deps,
    service,
    ghosts,
    invoke,
    begin,
    revoke: (peer: string) => revoked.add(peer),
    disconnect: () => epoch++,
    switchOwner: () => {
      owner = 'owner-b';
    },
  };
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('remote Agent uninstall', () => {
  function uninstallFixture() {
    const f = fixture();
    f.deps.prepareAgentPluginUninstall = createAgentPluginUninstallPreparer(
      f.deps.list,
      ghost => bindAgentPluginUninstall(ghost, id => f.ghosts.find(item => installedGhostStoragePart(item) === id),
        f.deps.uninstall),
    );
    let loseAnswer = false;
    const transport = vi.fn<Parameters<typeof createRemotePluginAgent>[0]['invoke']>(async (device, _channel, args, guards) => {
      expect(device).toBe('desktop-b');
      const request = parseRemoteActionInvokeRequest(args[0]);
      if (!request) throw new Error('Invalid device request');
      guards.preSend();
      guards.beforeDispatch?.();
      const result = await f.service.invoke('desktop-a', request);
      if (loseAnswer && request.actionId === 'management:answer') {
        const error = new DeviceLinkError('INVOKE_TIMEOUT', 'response lost');
        error.inFlight = true;
        throw error;
      }
      return { ok: true, result: structuredClone(result) };
    });
    const remote = createRemotePluginAgent({ device: 'desktop-b', assertCurrent: () => {}, invoke: transport });
    return { ...f, remote, transport, loseAnswer: () => { loseAnswer = true; } };
  }

  it('returns exact candidates and refuses a protected or absent installation before asking', async () => {
    const f = uninstallFixture();
    f.ghosts[0].builtin = true;
    const confirm = vi.fn(async () => true);
    await expect(f.remote.uninstall({ ghostId: 'weather' }, confirm)).resolves.toMatchObject({
      ok: false, errorCode: 'GHOST_AMBIGUOUS',
      candidates: [{ namespace: null, instance_id: 'weather' }, { namespace: 'org-acme', instance_id: '_ns__org-acme__weather' }],
    });
    await expect(f.remote.uninstall({ ghostId: 'weather', namespace: null }, confirm))
      .resolves.toMatchObject({ ok: false, errorCode: 'GHOST_PROTECTED' });
    await expect(f.remote.uninstall({ ghostId: 'weather', namespace: 'other' }, confirm))
      .resolves.toMatchObject({ ok: false, errorCode: 'GHOST_NOT_FOUND' });
    expect(confirm).not.toHaveBeenCalled();
    expect(f.deps.uninstall).not.toHaveBeenCalled();
  });

  it('negotiates support before sending any uninstall request to older targets', async () => {
    const f = uninstallFixture();
    delete f.deps.prepareAgentPluginUninstall;
    const confirm = vi.fn(async () => true);
    await expect(f.remote.uninstall({ ghostId: 'weather' }, confirm))
      .resolves.toMatchObject({ ok: false, errorCode: 'REMOTE_UNSUPPORTED' });
    expect(f.transport).toHaveBeenCalledOnce();
    expect(confirm).not.toHaveBeenCalled();
    expect(f.deps.uninstall).not.toHaveBeenCalled();
  });

  it('waits for the bound confirmation and rejects a replacement at the same version', async () => {
    const f = uninstallFixture();
    const [root, org] = f.ghosts;
    org.enabled = false;
    const target = { ghostId: 'weather', instanceId: installedGhostStoragePart(org) };
    const declined = await f.remote.uninstall(target, async (_signal, confirmed) => {
      expect(confirmed).toMatchObject({ namespace: 'org-acme', installed_version: '1.0.0' });
      expect(f.deps.uninstall).not.toHaveBeenCalled();
      return false;
    });
    expect(declined).toMatchObject({ ok: false, errorCode: 'MUTATION_CANCELLED' });
    expect(f.ghosts).toEqual([root, org]);
    const stale = await f.remote.uninstall(target, async () => {
      org.approval = { state: 'approved', revision: '00000000-0000-4000-8000-000000000002' };
      return true;
    });
    expect(stale).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    expect(f.ghosts).toEqual([root, org]);
  });

  it('recovers a committed uninstall from its original receipt after losing the answer response', async () => {
    const f = uninstallFixture();
    const [root, org] = f.ghosts;
    const id = installedGhostStoragePart(org);
    f.loseAnswer();
    const reply = await f.remote.uninstall({ ghostId: 'weather', namespace: 'org-acme' }, async () => true);
    expect(reply).toMatchObject({ ok: false, errorCode: 'REMOTE_RESULT_UNKNOWN' });
    const operationId = operationIdFrom(reply);
    await f.service.drain();
    expect(f.ghosts).toEqual([root]);
    expect(f.deps.uninstall).toHaveBeenCalledExactlyOnceWith(id, ghostInstallApprovalToken(org.approval), expect.any(Function));
    await expect(f.remote.inspectOperation(operationId)).resolves.toMatchObject({
      ok: true, phase: 'succeeded', status: 'uninstalled', namespace: 'org-acme', instance_id: id,
    });
    await expect(f.invoke('operation', { operationId }, 'desktop-c')).rejects.toThrow();
    expect(f.transport.mock.calls.flatMap(([, , args]) =>
      parseRemoteActionInvokeRequest(args[0])?.actionId ?? [])).not.toContain('management:cancel');
  });
});

it('routes a declared setting to the exact remote instance and reads back the applied value', async () => {
  const f = fixture();
  const [localCopy, orgCopy] = f.ghosts;
  orgCopy.manifest.agentSettings = [{ key: 'digest', scope: 'device', readTool: 'read_digest', updateTool: 'update_digest' }];
  orgCopy.manifest.tools = [
    { name: 'read_digest', description: 'Read digest' },
    { name: 'update_digest', description: 'Update digest' },
  ];
  let value = 'initial';
  let revision = 'r1';
  let competingWrite = false;
  const call = vi.fn(async (request: { tool: string; args: Record<string, unknown> }) => {
    if (request.tool === 'update_digest') {
      if (competingWrite) { revision = 'r3'; value = 'CHANGED_IN_SETTINGS'; }
      if (request.args.revision !== revision) return { ok: true as const, result: { ok: false, errorCode: 'SETTING_REVISION_CHANGED' } };
      value = String(request.args.value).toUpperCase();
      revision = 'r2';
      return { ok: true as const, result: { ok: true, value, revision } };
    }
    return { ok: true as const, result: { value, revision } };
  });
  const execute = vi.fn<NonNullable<RemotePluginManagementDeps['agentOperation']>>(async (ghost, request, current) => {
    expect(ghost).toBe(orgCopy);
    if (request.kind === 'inspect') return { ok: true };
    if (request.kind !== 'settings') throw new Error('Expected a settings operation');
    return executePluginSettings(ghost, request.operation, current, call);
  });
  f.deps.agentOperation = execute;
  let loseNextWriteReply = false;
  const transport = vi.fn<Parameters<typeof createRemotePluginAgent>[0]['invoke']>(async (device, _channel, args, options) => {
    expect(device).toBe('desktop-b');
    options.preSend();
    const request = args[0] as Parameters<typeof f.service.invoke>[1];
    const result = await f.service.invoke('desktop-a', request);
    if (loseNextWriteReply && request.actionId === 'management:begin') {
      loseNextWriteReply = false;
      const error = new DeviceLinkError('INVOKE_TIMEOUT', 'response lost');
      error.inFlight = true;
      throw error;
    }
    return { ok: true, result };
  });
  const device = createRemotePluginAgent({ device: 'desktop-b', assertCurrent: () => {}, invoke: transport });
  const target = { ghostId: 'weather', namespace: 'org-acme' };
  expect(await device.plugin(target, { kind: 'settings', operation: { action: 'list' } }))
    .toMatchObject({ ok: true, settings: [{ key: 'digest', writable: true }] });
  expect(call).not.toHaveBeenCalled();
  expect(await device.plugin(target, { kind: 'settings', operation: { action: 'update', key: 'undeclared', value: 'new', revision: 'r1' } }))
    .toMatchObject({ ok: false, errorCode: 'SETTING_NOT_DECLARED' });
  expect(call).not.toHaveBeenCalled();
  loseNextWriteReply = true;
  const unknown = await device.plugin(target, { kind: 'settings', operation: { action: 'update', key: 'digest', value: 'new', revision: 'r1' } });
  expect(unknown).toMatchObject({ ok: false, errorCode: 'REMOTE_RESULT_UNKNOWN', reason: 'INVOKE_TIMEOUT' });
  await f.service.drain();
  const committed = await device.inspectOperation(operationIdFrom(unknown));
  expect(committed).toMatchObject({ ok: true, key: 'digest', scope: 'device', value: 'NEW', revision: 'r2' });
  expect(call.mock.calls.map(([request]) => request.args)).toEqual([{ key: 'digest' }, { key: 'digest', value: 'new', revision: 'r1' }]);
  expect(await device.plugin(target, { kind: 'settings', operation: { action: 'update', key: 'digest', value: 'stale', revision: 'r1' } }))
    .toMatchObject({ ok: false, errorCode: 'SETTING_REVISION_CHANGED' });
  competingWrite = true;
  expect(await device.plugin(target, { kind: 'settings', operation: { action: 'update', key: 'digest', value: 'would overwrite', revision: 'r2' } }))
    .toMatchObject({ ok: false, errorCode: 'SETTING_REVISION_CHANGED' });
  expect(value).toBe('CHANGED_IN_SETTINGS');
  expect(localCopy.manifest.agentSettings).toBeUndefined();
});

it.each([
  { mode: 'local', completion: 'commit' }, { mode: 'remote', completion: 'commit' },
  { mode: 'local', completion: 'timeout' }, { mode: 'remote', completion: 'timeout' },
  { mode: 'local', completion: 'held-commit' }, { mode: 'remote', completion: 'held-commit' },
])('tracks a slow $mode settings write until its normal $completion outcome', async ({ mode, completion }) => {
  const f = fixture();
  const ghost = f.ghosts[1];
  ghost.manifest.agentSettings = [{ key: 'digest', scope: 'device', readTool: 'read_digest', updateTool: 'update_digest' }];
  ghost.manifest.tools = [{ name: 'read_digest', description: 'Read' }, { name: 'update_digest', description: 'Update' }];
  const instance = installedGhostStoragePart(ghost);
  const pending: { write?: GhostPipeToolCall } = {};
  const dispatcher = new GhostPipeDispatcher({
    getGhost: id => id === instance ? ghost : null, runtimeStateOf: () => 'running',
    spawn: async () => ({ ok: true }),
    sendToGhost: (id, call) => {
      if (call.tool === 'read_digest') dispatcher.handleToolResult(id, {
        type: 'tool-result', callId: call.callId, ok: true, result: { value: 'before', revision: 'r1' },
      });
      else pending.write = call;
      return true;
    },
  });
  const call = dispatcher.callGhostTool.bind(dispatcher);
  const operation = { action: 'update', key: 'digest', value: 'saved', revision: 'r1' } as const;
  f.deps.agentOperation = async (target, request, current) => request.kind === 'settings'
    ? executePluginSettings(target, request.operation, current, call) : { ok: true };
  const local = mode === 'local' ? executePluginSettings(ghost, operation, () => true, call) : null;
  if (mode === 'remote') await f.invoke('begin', {
    operationId: 'slow-settings-write', kind: 'agent-write', expectedInstalledApproval: ghostInstallApprovalToken(ghost.approval),
    agentRequest: { kind: 'settings', operation },
  }, 'desktop-a', instance);
  await vi.advanceTimersByTimeAsync(11_000);
  expect(pending.write).toBeDefined();
  expect(dispatcher.pendingCount()).toBe(1);
  if (mode === 'remote') {
    expect(await f.invoke('operation', { operationId: 'slow-settings-write' })).toMatchObject({ phase: 'running' });
    f.disconnect();
  }
  if (completion === 'held-commit') {
    dispatcher.holdCall(instance, pending.write!.callId, GHOST_PIPE_CALL_MAX_TOTAL_MS);
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    if (mode === 'remote')
      expect(await f.invoke('operation', { operationId: 'slow-settings-write' })).toMatchObject({ phase: 'running' });
  }
  if (completion !== 'timeout') {
    expect(dispatcher.handleToolResult(instance, { type: 'tool-result', callId: pending.write!.callId,
      ok: true, result: { ok: true, value: 'saved', revision: 'r2' } })).toMatchObject({ accepted: true });
  } else await vi.advanceTimersByTimeAsync(330_000);
  const value = completion !== 'timeout' ? { ok: true, value: 'saved', revision: 'r2' } : { ok: false, errorCode: 'TIMEOUT' };
  if (local) expect(await local).toMatchObject(value);
  else {
    await f.service.drain();
    expect(await f.invoke('operation', { operationId: 'slow-settings-write' })).toMatchObject({
      phase: completion !== 'timeout' ? 'succeeded' : 'failed', value,
    });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await expect(f.invoke('operation', { operationId: 'slow-settings-write' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  }
  expect(dispatcher.pendingCount()).toBe(0);
});

it.each([
  { loseReply: false, loaded: true },
  { loseReply: true, loaded: true },
  { loseReply: true, loaded: false },
  { loseReply: false, loaded: true, runningEngineTurnCount: 2, approved: true },
  { loseReply: false, loaded: true, runningEngineTurnCount: 2, approved: false },
])('binds the remote update result to loseReply=$loseReply, loaded=$loaded, runningEngineTurnCount=$runningEngineTurnCount and approved=$approved', async ({ loseReply, loaded, runningEngineTurnCount, approved = true }) => {
  const f = fixture();
  const [publicCopy, orgCopy] = f.ghosts;
  f.deps.agentOperation = async (ghost, request) => {
    if (!loaded && request.kind === 'inspect' && request.observeRuntime) throw new Error('Runtime unavailable');
    return { ok: true, installed_version: ghost.manifest.version,
      loaded_version: ghost.manifest.version === '2.0.0' ? '2.0.0' : null };
  };
  f.deps.market.detail = async () => ({
    pluginId: 'market-org-weather', ghostId: 'weather', namespace: 'org-acme', releaseId: 'release-2',
    version: '2.0.0', installState: 'update-available', manifest: { ...orgCopy.manifest, version: '2.0.0' },
  } as Awaited<ReturnType<typeof f.deps.market.detail>>);
  f.deps.market.install = vi.fn(async (_id, options, prompt, assertCurrent) => {
    assertCurrent();
    const accepted = await prompt({
      initiator: 'user', origin: 'market',
      ...(runningEngineTurnCount === undefined ? {} : { runningEngineTurnCount }),
      facts: { kind: 'update', ghostId: 'weather', name: 'Weather', version: '2.0.0',
        previousVersion: '1.0.0', added: [], removed: [], unchangedCount: 0, builtinOauthClientChanged: false },
    });
    if (!accepted) throw Object.assign(new Error('Update cancelled'), { code: 'MUTATION_CANCELLED' });
    expect(options.expectedInstalledApproval).toBe(ghostInstallApprovalToken(orgCopy.approval));
    orgCopy.manifest = { ...orgCopy.manifest, version: '2.0.0' };
    return { ghost: orgCopy };
  });
  let dropCompletion = loseReply;
  const answers: unknown[] = [];
  const options: Parameters<typeof createRemotePluginAgent>[0] = {
    device: 'desktop-b', assertCurrent: () => {},
    invoke: async (device, _channel, args, options) => {
      expect(device).toBe('desktop-b');
      options.preSend();
      const request = parseRemoteActionInvokeRequest(args[0]);
      if (!request) throw new Error('Invalid device resource request');
      if (request.actionId === 'management:answer') answers.push(request.input);
      const result = await f.service.invoke('desktop-a', request);
      if (dropCompletion && (result.result as PluginManagementReceipt)?.phase === 'succeeded') {
        dropCompletion = false;
        const error = new DeviceLinkError('INVOKE_TIMEOUT', 'receipt response lost');
        error.inFlight = true;
        throw error;
      }
      return { ok: true, result };
    },
  };
  const remote = createRemotePluginAgent(options);
  const consent = vi.fn<Parameters<typeof remote.update>[1]>(async () => approved);
  const bound = { ghostId: 'weather', namespace: 'org-acme', pluginId: 'market-org-weather', releaseId: 'release-2' };
  expect(await remote.update({ ...bound, namespace: null }, consent)).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
  expect(f.deps.market.install).not.toHaveBeenCalled();
  const result = await remote.update(bound, consent);
  expect(consent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ initiator: 'agent' }));
  expect(consent.mock.calls[0][0].runningEngineTurnCount).toBe(runningEngineTurnCount);
  expect(answers).toEqual([{
    operationId: operationIdFrom(result), requestId: expect.any(String), confirmed: approved,
    ...(approved && runningEngineTurnCount ? { interruptEngineTurns: true } : {}),
  }]);
  if (!approved) {
    expect(result).toMatchObject({ ok: false, errorCode: 'MUTATION_CANCELLED' });
    expect(orgCopy.manifest.version).toBe('1.0.0');
    return;
  }
  if (loseReply) {
    expect(result).toMatchObject({ ok: false, errorCode: 'REMOTE_RESULT_UNKNOWN', reason: 'INVOKE_TIMEOUT' });
    orgCopy.manifest = { ...orgCopy.manifest, version: '3.0.0' };
    f.disconnect();
  }
  const receipt = loseReply ? await createRemotePluginAgent(options).inspectOperation(operationIdFrom(result)) : result;
  expect(receipt).toMatchObject({
    ok: true, status: 'update-committed', ghost_id: 'weather', namespace: 'org-acme',
    plugin_id: 'market-org-weather', release_id: 'release-2',
    previous_version: '1.0.0', installed_version: '2.0.0', loaded_version: loaded ? '2.0.0' : null,
  });
  expect(f.deps.market.install).toHaveBeenCalledOnce();
  expect(publicCopy.manifest.version).toBe('1.0.0');
});

it('reads back the chosen host and its existing schedule through the device resource protocol', async () => {
  const f = fixture();
  const orgCopy = f.ghosts[1];
  let deviceId = 'desktop-a';
  let revision = 5;
  const operation = vi.fn<NonNullable<RemotePluginManagementDeps['agentOperation']>>(async (ghost, request, current) => {
    expect(ghost).toBe(orgCopy);
    expect(current()).toBe(true);
    if (request.kind === 'inspect') return { ok: true };
    if (request.kind !== 'automation-host') throw new Error('Expected an automation host operation');
    if (request.operation.action === 'select') {
      if (request.operation.revision !== revision) return { ok: false, errorCode: 'HOST_CHOICE_CHANGED' };
      deviceId = 'desktop-b';
      revision += 1;
    }
    return { ok: true, deviceId, revision, schedules: [{ id: 'morning', status: 'active' }] };
  });
  f.deps.agentOperation = operation;
  const remote = createRemotePluginAgent({
    device: 'desktop-b', assertCurrent: () => {},
    invoke: async (target, channel, args, options) => {
      options.preSend();
      expect(target).toBe('desktop-b');
      expect(channel).toBe('maker:remote-resources:invoke');
      const request = parseRemoteActionInvokeRequest(args[0]);
      if (!request) throw new Error('Invalid device resource request');
      return { ok: true, result: await f.service.invoke('desktop-a', request) };
    },
  });
  const target = { ghostId: 'weather', namespace: 'org-acme' };
  const before = await remote.plugin(target, { kind: 'automation-host', operation: { action: 'read' } });
  expect(before).toMatchObject({ ok: true, deviceId: 'desktop-a', revision: 5 });
  expect(await remote.plugin(target, { kind: 'automation-host', operation: { action: 'select', revision: 4 } }, async () => true))
    .toMatchObject({ ok: false, errorCode: 'HOST_CHOICE_CHANGED' });
  expect(await remote.plugin(target, { kind: 'automation-host', operation: { action: 'select', revision: 5 } }, async () => true))
    .toMatchObject({ ok: true, deviceId: 'desktop-b', revision: 6, schedules: [{ id: 'morning', status: 'active' }] });
  expect(await remote.plugin(target, { kind: 'automation-host', operation: { action: 'select', revision: 6 } }, async () => {
    f.revoke('desktop-a');
    return true;
  }))
    .toMatchObject({ ok: false });
  expect(operation).toHaveBeenCalledTimes(6);
});

it.each(['confirmation', 'queued answer'])('releases abandoned automation host confirmation after stopping during %s', async stoppedDuring => {
  const f = fixture();
  f.deps.agentOperation = vi.fn(async (_ghost, request) => ({ ok: true, selected: request.kind === 'automation-host' }));
  const target = { ghostId: 'weather', namespace: 'org-acme' };
  const request = { kind: 'automation-host', operation: { action: 'select', revision: 5 } } as const;
  let stopOnDispatch: AbortController | undefined;
  const invoke: Parameters<typeof createRemotePluginAgent>[0]['invoke'] = async (_device, _channel, args, options) => {
    const request = args[0] as Parameters<typeof f.service.invoke>[1];
    if (request.actionId === 'management:answer') stopOnDispatch?.abort();
    options.preSend();
    options.beforeDispatch?.();
    return { ok: true, result: await f.service.invoke('desktop-a', request) };
  };
  const abandoned: string[] = [];
  for (let i = 0; i < 8; i++) {
    const stop = new AbortController();
    stopOnDispatch = stoppedDuring === 'queued answer' ? stop : undefined;
    const remoteOptions = {
      device: 'desktop-b', invoke, signal: stop.signal,
      assertCurrent: () => stop.signal.throwIfAborted(),
      assertCleanupCurrent: () => {},
    };
    const remote = createRemotePluginAgent(remoteOptions);
    const result = await remote.plugin(target, request, async () => {
      if (stoppedDuring === 'queued answer') return true;
      stop.abort();
      return false;
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'REMOTE_RESULT_UNKNOWN' });
    abandoned.push(operationIdFrom(result));
  }
  stopOnDispatch = undefined;
  const remote = createRemotePluginAgent({ device: 'desktop-b', invoke, assertCurrent: () => {} });
  expect(await remote.plugin(target, request, async () => true)).toMatchObject({ ok: true, selected: true });
  for (const operationId of abandoned) {
    expect(await f.invoke('operation', { operationId })).toMatchObject({ phase: 'cancelled' });
  }
});

it('expires an abandoned automation host confirmation on the execution device', async () => {
  const f = fixture();
  f.deps.agentOperation = vi.fn(async () => ({ ok: true }));
  const ghost = f.ghosts[1];
  const operationId = 'abandoned-automation-host';
  const receipt = await f.invoke('begin', {
    kind: 'agent-write', operationId, expectedInstalledApproval: ghostInstallApprovalToken(ghost.approval),
    agentRequest: { kind: 'automation-host', operation: { action: 'select', revision: 5 } },
  }, undefined, installedGhostStoragePart(ghost));
  expect(receipt.phase).toBe('confirmation');

  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(await f.invoke('operation', { operationId })).toMatchObject({ phase: 'cancelled' });
  await expect(f.invoke('answer', { operationId, requestId: receipt.writeConfirmationId, confirmed: true }))
    .rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(f.deps.agentOperation).not.toHaveBeenCalled();
});

it('preserves an in-flight host selection when the positive answer response is lost', async () => {
  const f = fixture();
  let complete!: () => void;
  const selecting = new Promise<void>(resolve => { complete = resolve; });
  f.deps.agentOperation = async (_ghost, request, current) => {
    if (request.kind === 'inspect') return { ok: true };
    await selecting;
    return current() ? { ok: true, deviceId: 'desktop-b' } : { ok: false, errorCode: 'MUTATION_CANCELLED' };
  };
  const remote = createRemotePluginAgent({
    device: 'desktop-b', assertCurrent: () => {},
    invoke: async (_device, _channel, args, options) => {
      options.preSend();
      options.beforeDispatch?.();
      const request = args[0] as Parameters<typeof f.service.invoke>[1];
      const result = await f.service.invoke('desktop-a', request);
      if (request.actionId === 'management:answer') {
        const error = new DeviceLinkError('INVOKE_TIMEOUT', 'answer response lost');
        error.inFlight = true;
        throw error;
      }
      return { ok: true, result };
    },
  });
  const result = await remote.plugin({ ghostId: 'weather', namespace: 'org-acme' },
    { kind: 'automation-host', operation: { action: 'select', revision: 5 } }, async () => true);
  complete();
  await f.service.drain();
  expect(result).toMatchObject({ ok: false, errorCode: 'REMOTE_RESULT_UNKNOWN' });
  expect(await remote.inspectOperation(operationIdFrom(result))).toMatchObject({ ok: true, deviceId: 'desktop-b' });
});

it('keeps the published package size in peer snapshots, pages, recommendations, and details', async () => {
  const f = fixture();
  const item: PluginMarketItem = {
    pluginId: 'weather-market', ghostId: 'weather', name: 'Weather', description: null, author: null,
    scope: 'public', publisherKind: 'official', organizationId: null, defaultInstall: false, releaseId: 'release-2',
    version: '2.0.0', publishedAt: '2026-11-25T00:00:00Z', icon: null, installState: 'update-available',
    sourceType: 'server', sourceMarketName: null, enabled: true, sizeBytes: 1_200,
  };
  const snapshot = { items: [item], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] };
  const page = { ...snapshot, nextCursor: null, counts: null };
  f.deps.market.snapshot = async () => snapshot;
  f.deps.market.query = async () => page;
  const community = { ...item, pluginId: 'notes-market', ghostId: 'notes', publisherKind: 'personal' } as const;
  f.deps.market.recommendations = async (publishers: PluginRecommendationPublishers) =>
    publishers === 'public' ? [item, community] : [item];
  f.deps.market.detail = async () => ({ ...item, manifest: f.ghosts[0].manifest });

  const peerItem = { ...item, installedOperationAttribution: 'unattributed' };
  const peerCommunity = { ...community, installedOperationAttribution: 'unattributed' };
  const full = await f.invoke('snapshot', {});
  expect(full).toHaveProperty('market.items', [peerItem]);
  expect(await f.invoke('snapshot', { read: 'catalog' })).toEqual({ ...page, items: [peerItem] });
  expect(await f.invoke('snapshot', { read: 'recommendations' })).toEqual([peerItem]);
  expect(await f.invoke('snapshot', { read: 'recommendations', query: { publishers: ['public'] } })).toEqual([peerItem]);
  expect(await f.invoke('snapshot', { read: 'recommendations', query: { publishers: 'public' } })).toEqual([peerItem, peerCommunity]);
  expect(await f.invoke('market-detail', { pluginId: item.pluginId })).toEqual({ ...peerItem, manifest: f.ghosts[0].manifest });
});

it('uses the platform on the original management request, including requests with an unknown channel', async () => {
  const f = fixture();
  f.deps.market.installSource = true;
  const reporter = { report: vi.fn() };
  f.deps.market.captureInstallationReporter = vi.fn(() => reporter);
  for (const [index, platform, source, expected] of [
    [1, 'ios', 'market_search', 'mobile'], [2, 'win32', 'market_search', 'desktop'],
    [3, 'android', undefined, 'mobile'], [4, undefined, undefined, 'unknown'],
  ] as const) {
    const request = { collectionId: 'plugins', actionId: 'management:begin', client: { protocolVersion: 1 as const, primitives: ['action' as const] },
      input: { operationId: `attribution-${index}`, kind: 'install', pluginId: 'catalog', expectedReleaseId: 'reviewed',
        ...(source ? { installSource: source } : {}) } };
    await f.service.invoke('synthetic-controller', request, platform);
    await f.service.drain();
    await f.service.invoke('synthetic-controller', request, 'ios');
    expect(f.deps.market.install).toHaveBeenCalledTimes(index);
    expect(f.deps.market.install).toHaveBeenLastCalledWith('catalog', expect.objectContaining({
      expectedReleaseId: 'reviewed', ...(source ? { installSource: source } : {}),
    }), expect.any(Function), expect.any(Function), expect.any(Function), expect.any(Object), {
      installInitiator: expected, installReporter: reporter,
    });
  }
});

it('uses one ordinary catalog request for a remote Agent search', async () => {
  const f = fixture();
  const item: PluginMarketItem = {
    pluginId: 'catalog', ghostId: 'calendar', name: 'Synthetic calendar', description: null, author: null,
    scope: 'organization', organizationId: 'synthetic-organization', defaultInstall: false, releaseId: 'reviewed',
    version: '1.0.0', publishedAt: '', icon: null, installState: 'not-installed',
    sourceType: 'server', sourceMarketName: null, enabled: null,
  };
  const query = vi.fn(async () => ({ items: [item], nextCursor: null, counts: null, unavailableReason: null,
    customSourceNames: [], unavailableCustomSourceNames: [] }));
  f.deps.market.query = query;
  const invoke: Parameters<typeof createRemotePluginAgent>[0]['invoke'] = async (_device, _channel, args) => ({
    ok: true, result: await f.service.invoke('synthetic-controller', args[0] as Parameters<typeof f.service.invoke>[1]),
  });
  const options = { device: 'executor', assertCurrent() {}, invoke: vi.fn(invoke) };
  const remote = createRemotePluginAgent(options);
  expect(await remote.search('  synthetic-catalog-term  ')).toMatchObject({ ok: true, items: [{ plugin_id: item.pluginId }] });
  const catalogQuery = { query: 'synthetic-catalog-term', limit: 20, counts: false };
  expect(options.invoke).toHaveBeenCalledExactlyOnceWith('executor', expect.any(String), [
    expect.objectContaining({ actionId: 'management:snapshot', input: { read: 'catalog', query: catalogQuery } }),
  ], expect.any(Object));
  expect(query).toHaveBeenCalledExactlyOnceWith(catalogQuery);
});

it('keeps the team mark on installed plugins in a peer snapshot when the market cannot be read', async () => {
  const f = fixture();
  f.ghosts[0] = { ...f.ghosts[0], organizationAdopted: true, publishingSource: { kind: 'public-market', pluginId: 'weather-market' } };
  f.deps.market.snapshot = async () => ({
    items: [], unavailableReason: 'NETWORK_ERROR', customSourceNames: [], unavailableCustomSourceNames: [],
  });
  const snapshot = (await f.invoke('snapshot', {})) as unknown as {
    ghosts: InstalledGhost[]; market: { items: unknown[]; unavailableReason: string | null };
  };
  expect(snapshot.market).toMatchObject({ items: [], unavailableReason: 'NETWORK_ERROR' });
  const [adopted, organization] = snapshot.ghosts;
  expect(adopted).toMatchObject({ instanceKey: 'weather', organizationAdopted: true });
  expect(adopted).not.toHaveProperty('publishingSource');
  expect(organization).not.toHaveProperty('organizationAdopted');
});

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

describe('remote plugin management receipt lifetime', () => {
  it('expires a waiting confirmation at 15 minutes even when its receipt was just read', async () => {
    const f = fixture();
    const committed: string[] = [];
    f.deps.market.install = vi.fn(async (id, _options, prompt, current) => {
      const accepted = await prompt({
        initiator: 'user',
        origin: 'market',
        facts: { kind: 'install', name: 'QA plugin', version: '1', permissions: [] },
      });
      if (!accepted) throw { code: 'MUTATION_CANCELLED' };
      current();
      committed.push(id);
      return { ghost: f.ghosts[0] };
    });
    await f.invoke('begin', {
      operationId: 'expires-pending',
      kind: 'install',
      pluginId: 'qa-plugin',
      expectedReleaseId: 'qa-release',
    });
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
    const receipt = await f.invoke('operation', { operationId: 'expires-pending' });
    expect(receipt.phase).toBe('confirmation');
    const requestId = receipt.consent!.requestId;
    await vi.advanceTimersByTimeAsync(1);
    await expect(f.invoke('operation', { operationId: 'expires-pending' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      f.invoke('answer', {
        operationId: 'expires-pending',
        requestId,
        confirmed: true,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(committed).toEqual([]);
    expect(f.deps.market.install).toHaveBeenCalledTimes(1);
  });

  it('forgets a completed receipt at 15 minutes without undoing or replaying its mutation', async () => {
    const f = fixture();
    await f.begin('disable', 'expires-completed');
    await flush();
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
    expect((await f.invoke('operation', { operationId: 'expires-completed' })).phase).toBe('succeeded');
    await vi.advanceTimersByTimeAsync(1);
    await expect(f.invoke('operation', { operationId: 'expires-completed' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect((await f.service.invoke('desktop-a', {
      collectionId: 'plugins',
      actionId: 'management:snapshot',
      client: { protocolVersion: 1, primitives: ['action'] },
      input: {},
    })).result).toMatchObject({ ghosts: [{ enabled: false }, { enabled: true }] });
    expect(f.deps.setEnabled).toHaveBeenCalledTimes(1);
  });

  it('exposes committed Host facts after service reconstruction without recovering an old receipt', async () => {
    const f = fixture();
    await f.begin('disable', 'before-restart');
    await flush();
    const restarted = new RemotePluginManagement(f.deps);
    const client = { protocolVersion: 1 as const, primitives: ['action'] };
    await expect(restarted.invoke('desktop-a', {
      collectionId: 'plugins',
      actionId: 'management:operation',
      client,
      input: { operationId: 'before-restart' },
    })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await restarted.invoke('desktop-a', {
      collectionId: 'plugins',
      actionId: 'management:snapshot',
      client,
      input: {},
    })).result).toMatchObject({ ghosts: [{ enabled: false }, { enabled: true }] });
    expect(f.deps.setEnabled).toHaveBeenCalledTimes(1);
  });

  it('keeps a committed result successful when cancellation arrives before the executor returns', async () => {
    const f = fixture();
    let finish!: () => void;
    f.deps.setEnabled = vi.fn(async (id, enabled, _approval, current) => {
      current();
      f.ghosts.find((ghost) => installedGhostStoragePart(ghost) === id)!.enabled = enabled;
      await new Promise<void>((resolve) => { finish = resolve; });
    });
    await f.begin('disable', 'cancel-after-commit');
    expect(f.ghosts.map((ghost) => ghost.enabled)).toEqual([false, true]);
    await f.invoke('cancel', { operationId: 'cancel-after-commit' });
    finish();
    await flush();
    expect((await f.invoke('operation', { operationId: 'cancel-after-commit' })).phase).toBe('succeeded');
    expect((await f.invoke('cancel', { operationId: 'cancel-after-commit' })).phase).toBe('succeeded');
    expect(f.ghosts.map((ghost) => ghost.enabled)).toEqual([false, true]);
    expect(f.deps.setEnabled).toHaveBeenCalledTimes(1);
  });
});

describe('remote plugin management receipt boundaries', () => {
  it('adds only the reconnect location to the snapshot sent to another computer', async () => {
    const f = fixture();
    const plain = await f.invoke('snapshot', {}) as unknown as { ghosts: InstalledGhost[] };
    f.deps.reconnectSuggestion = ghost => ghost.namespace === null ? {} : { sourcePluginName: 'Private source' };
    expect(await f.invoke('snapshot', {})).toEqual({ ...plain, ghosts: [
      { ...plain.ghosts[0], accountReconnect: 'here' }, { ...plain.ghosts[1], accountReconnect: 'source' },
    ] });
    f.deps.reconnectSuggestion = ghost => { if (ghost.namespace === null) throw new Error('unreadable'); return {}; };
    expect(await f.invoke('snapshot', {})).toEqual({ ...plain, ghosts: [
      plain.ghosts[0], { ...plain.ghosts[1], accountReconnect: 'here' },
    ] });
  });
  it('binds preference reads and writes to the physical instance, approval and live controller', async () => {
    const f = fixture();
    const read = vi.fn(() => ({ revision: 'a'.repeat(64), configurationRefs: [] }));
    const update = vi.fn(
      async (
        _id: string,
        _ghost: InstalledGhost,
        _input: Record<string, unknown>,
        current: () => void,
      ) => {
        current();
        return read();
      },
    );
    f.deps.preferences = { read, update } as never;
    const input = { expectedInstalledApproval: ghostInstallApprovalToken(f.ghosts[1].approval) };
    const target = installedGhostStoragePart(f.ghosts[1]);
    await f.invoke('preferences', input, 'desktop-a', target);
    expect(read).toHaveBeenCalledWith(target, f.ghosts[1]);
    await f.invoke(
      'preferences-set',
      { ...input, expectedRevision: 'a'.repeat(64), kind: 'sidebar', visible: true },
      'desktop-a',
      target,
    );
    expect(update.mock.calls[0][0]).toBe(target);
    f.ghosts[1].approval = { state: 'approved', revision: '00000000-0000-4000-8000-000000000002' };
    await expect(f.invoke('preferences-set', input, 'desktop-a', target)).rejects.toThrow();
    f.revoke('desktop-a');
    await expect(
      f.invoke(
        'preferences',
        { expectedInstalledApproval: ghostInstallApprovalToken(f.ghosts[0].approval) },
        'desktop-a',
        installedGhostStoragePart(f.ghosts[0]),
      ),
    ).rejects.toThrow();
    expect(update).toHaveBeenCalledOnce();
  });
  function projectsFixture() {
    const f = fixture();
    const projects = [
      { id: 'project-a', name: 'Cindy', path: '/host/project-a', workdir: '/host/project-a' },
      { id: 'project-b', name: 'Cindy', workdir: 'C:\\host\\project-b' },
    ];
    const disabled = new Map<string, string[]>();
    f.deps.projects = {
      list: vi.fn(async () => projects),
      disabled: (workdir) => disabled.get(workdir) ?? [],
      setDisabled: vi.fn((workdir, id, value, current) => {
        current();
        const next = new Set(disabled.get(workdir));
        if (value) next.add(id);
        else next.delete(id);
        disabled.set(workdir, [...next]);
      }),
    };
    const read = (projectId = 'project-a') =>
      f.invoke('project-state', { projectId }) as unknown as Promise<{
        projectId: string;
        revision: string;
        disabled: string[];
      }>;
    const toggle = async (
      operationId: string,
      kind: string,
      state: Awaited<ReturnType<typeof read>>,
      index = 0,
      peer?: string,
    ) =>
      f.invoke(
        'begin',
        {
          operationId,
          kind,
          projectId: state.projectId,
          expectedProjectRevision: state.revision,
          expectedInstalledApproval: ghostInstallApprovalToken(f.ghosts[index].approval),
        },
        peer,
        installedGhostStoragePart(f.ghosts[index]),
      );
    return { ...f, projects, disabled, read, toggle };
  }
  it('projects Host-issued identities and read-only display paths without exposing internal records', async () => {
    const f = projectsFixture();
    const value = (await f.invoke('snapshot', {})) as unknown as { projects: unknown[] };
    expect(value.projects).toEqual([
      { id: 'project-a', name: 'Cindy', path: '/host/project-a' },
      { id: 'project-b', name: 'Cindy' },
    ]);
    expect(value.projects[0]).not.toHaveProperty('workdir');
    const old = await fixture().invoke('snapshot', {});
    expect(old).not.toHaveProperty('projects');
  });
  it('resolves a browsed target directory once as a scope, then uses only its Host id for project writes', async () => {
    const f = projectsFixture();
    const browsed = {
      id: 'browsed',
      name: 'Other',
      path: '/target/other',
      workdir: '/target/other',
    };
    f.deps.projects!.resolve = vi.fn(async () => browsed);
    expect(await f.invoke('snapshot', {})).toHaveProperty('projectBrowse', true);
    expect(await f.invoke('project-select', { path: browsed.path })).toEqual({
      id: 'browsed',
      name: 'Other',
      path: browsed.path,
    });
    expect(f.deps.projects!.resolve).toHaveBeenCalledWith(browsed.path);
    expect(f.projects).toHaveLength(2);
    await expect(
      f.invoke('project-state', { projectId: browsed.id }, 'desktop-b'),
    ).rejects.toThrow();
    await expect(f.read(browsed.path)).rejects.toThrow();
    await f.toggle('browsed-disable', 'disable', await f.read(browsed.id));
    await flush();
    expect(f.disabled.get(browsed.workdir)).toEqual(['weather']);
    expect(f.ghosts[0].enabled).toBe(true);
    expect(f.deps.setEnabled).not.toHaveBeenCalled();
    f.deps.projects!.resolve = vi.fn(async () => {
      throw new Error('directory removed');
    });
    await expect(f.read(browsed.id)).rejects.toThrow('directory removed');
    f.switchOwner();
    expect((await f.invoke('snapshot', {})) as unknown as { projects: unknown[] }).toHaveProperty(
      'projects',
      [
        { id: 'project-a', name: 'Cindy', path: '/host/project-a' },
        { id: 'project-b', name: 'Cindy' },
      ],
    );
    await expect(f.read(browsed.id)).rejects.toThrow();
  });
  it('rejects unsupported browsing and late directory resolutions after owner or connection changes', async () => {
    const old = projectsFixture();
    await expect(old.invoke('project-select', { path: '/target/project' })).rejects.toThrow();
    for (const transition of ['switchOwner', 'disconnect'] as const) {
      const f = projectsFixture();
      let resolve!: (value: { id: string; name: string; workdir: string }) => void;
      f.deps.projects!.resolve = vi.fn(
        () =>
          new Promise<{ id: string; name: string; workdir: string }>((done) => {
            resolve = done;
          }),
      );
      const request = f.invoke('project-select', { path: '/target/project' });
      f[transition]();
      resolve({ id: 'late', name: 'Late', workdir: '/target/project' });
      await expect(request).rejects.toThrow();
      await expect(f.read('late')).rejects.toThrow();
    }
  });
  it('writes only the selected project and physical namespace, preserving global and other project switches', async () => {
    const f = projectsFixture();
    await f.toggle('project-disable', 'disable', await f.read(), 1);
    await flush();
    expect(f.ghosts.map((ghost) => ghost.enabled)).toEqual([true, true]);
    expect((await f.read()).disabled).toEqual([installedGhostStoragePart(f.ghosts[1])]);
    expect((await f.read('project-b')).disabled).toEqual([]);
    expect(f.deps.setEnabled).not.toHaveBeenCalled();
    await f.toggle('project-enable', 'enable', await f.read(), 1);
    await flush();
    expect((await f.read()).disabled).toEqual([]);
  });
  it('rejects stale project revision from another controller instead of overwriting exceptions', async () => {
    const f = projectsFixture();
    const state = await f.read();
    await f.toggle('controller-a', 'disable', state, 0);
    await f.toggle('controller-b', 'disable', state, 1, 'desktop-b');
    await flush();
    expect((await f.invoke('operation', { operationId: 'controller-b' }, 'desktop-b')).phase).toBe(
      'failed',
    );
    expect((await f.read()).disabled).toEqual([installedGhostStoragePart(f.ghosts[0])]);
    expect(f.deps.projects!.setDisabled).toHaveBeenCalledTimes(1);
  });
  it('passes the operation and its controller to the installer and projects the evidence only to that controller', async () => {
    const f = fixture();
    await f.invoke('begin', {
      operationId: 'op-0000000000000001', kind: 'install', pluginId: 'plugin-weather', expectedReleaseId: 'release-2',
      expectedInstalledApproval: ghostInstallApprovalToken(f.ghosts[0].approval),
    }, 'phone-a', installedGhostStoragePart(f.ghosts[0]));
    await flush();
    expect(vi.mocked(f.deps.market.install).mock.calls[0]?.[5]).toEqual({ operationId: 'op-0000000000000001', controller: 'phone-a' });

    const item = { pluginId: 'plugin-weather', installState: 'installed', installedOperationId: 'from-service' };
    f.deps.market.detail = vi.fn(async () => item as never);
    expect(await f.invoke('market-detail', { pluginId: 'plugin-weather' }, 'phone-a')).not.toHaveProperty('installedOperationId');
    const installedOperations = vi.fn(async (items: readonly PluginMarketItem[], controller: string) => items.map((entry) => (
      { ...entry, ...(controller === 'phone-a'
        ? { installedOperationId: 'op-0000000000000001', installedOperationAttribution: 'self' as const } : {}) })));
    f.deps.market.installedOperations =
      installedOperations as unknown as NonNullable<NonNullable<RemotePluginManagementDeps['market']>['installedOperations']>;
    expect(await f.invoke('market-detail', { pluginId: 'plugin-weather' }, 'phone-a'))
      .toMatchObject({ installedOperationId: 'op-0000000000000001' });
    expect(installedOperations.mock.calls.at(-1)?.[1]).toBe('phone-a');
    await f.invoke('market-detail', { pluginId: 'plugin-weather' }, 'desktop-b');
    expect(installedOperations.mock.calls.at(-1)?.[1]).toBe('desktop-b');
  });

  it.each([
    ['a valid self attribution', { installState: 'installed', installedOperationAttribution: 'self', installedOperationId: 'op-0000000000000001' },
      { installState: 'installed', installedOperationAttribution: 'self', installedOperationId: 'op-0000000000000001' }],
    ['self without an operation id', { installState: 'installed', installedOperationAttribution: 'self' },
      { installState: 'installed', installedOperationAttribution: 'unattributed' }],
    ['an operation id without the marker', { installState: 'update-available', installedOperationId: 'op-0000000000000001' },
      { installState: 'update-available', installedOperationAttribution: 'unattributed' }],
    ['a malformed operation id', { installState: 'installed', installedOperationAttribution: 'self', installedOperationId: 'bad id' },
      { installState: 'installed', installedOperationAttribution: 'unattributed' }],
    ['an unknown marker', { installState: 'installed', installedOperationAttribution: 'someone-else' },
      { installState: 'installed', installedOperationAttribution: 'unattributed' }],
    ['an item that is not installed', { installState: 'not-installed', installedOperationAttribution: 'self', installedOperationId: 'op-0000000000000001' },
      { installState: 'not-installed' }],
  ])('normalizes %s at the remote exit', async (_label, fromService, expected) => {
    const f = fixture();
    f.deps.market.detail = vi.fn(async () => ({ pluginId: 'plugin-weather', ...fromService }) as never);
    f.deps.market.installedOperations = (async (items: readonly PluginMarketItem[]) => [...items]) as unknown as
      NonNullable<NonNullable<RemotePluginManagementDeps['market']>['installedOperations']>;
    expect(await f.invoke('market-detail', { pluginId: 'plugin-weather' }, 'phone-a'))
      .toEqual({ pluginId: 'plugin-weather', ...expected });
    delete f.deps.market.installedOperations;
    const without = await f.invoke('market-detail', { pluginId: 'plugin-weather' }, 'phone-a');
    expect(without).not.toHaveProperty('installedOperationId');
    if (fromService.installState !== 'not-installed') {
      expect(without).toMatchObject({ installedOperationAttribution: 'unattributed' });
    }
  });

  it('rejects removed projects, arbitrary paths, malformed scope and scoped installation', async () => {
    const f = projectsFixture();
    const state = await f.read();
    f.projects.splice(0, 1);
    await f.toggle('removed', 'disable', state);
    await flush();
    expect((await f.invoke('operation', { operationId: 'removed' })).phase).toBe('failed');
    await expect(f.read('/controller/local-project')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      f.invoke('begin', { operationId: 'bad', kind: 'disable', projectId: 'project-b' }),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(
      f.invoke('begin', {
        operationId: 'install-scope',
        kind: 'install',
        projectId: 'project-b',
        expectedProjectRevision: state.revision,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(f.deps.projects!.setDisabled).not.toHaveBeenCalled();
  });
  it('cannot enable a globally disabled plugin through project settings', async () => {
    const f = projectsFixture();
    const state = await f.read();
    f.ghosts[0].enabled = false;
    await f.toggle('global-off', 'enable', state);
    await flush();
    expect((await f.invoke('operation', { operationId: 'global-off' })).phase).toBe('failed');
    expect(f.deps.projects!.setDisabled).not.toHaveBeenCalled();
    expect(f.ghosts[0].enabled).toBe(false);
  });
  it.each(['disconnect', 'revoke', 'owner', 'approval'])(
    'invalidates pending project mutation on %s',
    async (change) => {
      const f = projectsFixture();
      const state = await f.read();
      let resolve!: (value: typeof f.projects) => void;
      f.deps.projects!.list = vi.fn<() => Promise<typeof f.projects>>(
        () =>
          new Promise<typeof f.projects>((done) => {
            resolve = done;
          }),
      );
      await f.toggle('late-project', 'disable', state);
      if (change === 'disconnect') f.disconnect();
      if (change === 'revoke') f.revoke('desktop-a');
      if (change === 'owner') f.switchOwner();
      if (change === 'approval')
        f.ghosts[0].approval = {
          state: 'approved',
          revision: '00000000-0000-4000-8000-000000000002',
        };
      resolve(f.projects);
      await flush();
      expect(f.deps.projects!.setDisabled).not.toHaveBeenCalled();
    },
  );
  it('uses physical identity for same-name plugins and does not alter the other namespace', async () => {
    const f = fixture();
    await f.begin('disable', 'one', 1);
    await flush();
    expect(f.ghosts.map((g) => g.enabled)).toEqual([true, false]);
    expect((await f.invoke('operation', { operationId: 'one' })).phase).toBe('succeeded');
    await expect(f.invoke('operation', { operationId: 'one' }, 'desktop-b')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
  it('rejects stale approval before any mutation', async () => {
    const f = fixture();
    await expect(
      f.invoke(
        'begin',
        {
          operationId: 'stale',
          kind: 'uninstall',
          expectedInstalledApproval: 'approved:00000000-0000-4000-8000-000000000002',
        },
        undefined,
        installedGhostStoragePart(f.ghosts[0]),
      ),
    ).rejects.toBeTruthy();
    expect(f.deps.uninstall).not.toHaveBeenCalled();
  });
  it('repeated begin returns its receipt after uninstall without executing again', async () => {
    const f = fixture();
    const target = installedGhostStoragePart(f.ghosts[0]);
    const input = {
      operationId: 'delete',
      kind: 'uninstall',
      expectedInstalledApproval: ghostInstallApprovalToken(f.ghosts[0].approval),
    };
    await f.invoke('begin', input, undefined, target);
    await flush();
    expect((await f.invoke('begin', input, undefined, target)).phase).toBe('succeeded');
    expect(f.deps.uninstall).toHaveBeenCalledTimes(1);
  });
  it('passes the fingerprinted approval token from the snapshot to uninstall', async () => {
    const f = fixture();
    const fingerprint = 'a'.repeat(64);
    f.ghosts[0].approval = { state: 'invalid', fingerprint };
    const target = installedGhostStoragePart(f.ghosts[0]);
    await f.invoke('begin', {
      operationId: 'fingerprinted', kind: 'uninstall', expectedInstalledApproval: 'invalid:' + fingerprint,
    }, undefined, target);
    await flush();
    expect(f.deps.uninstall).toHaveBeenCalledExactlyOnceWith(
      target, 'invalid', expect.any(Function), fingerprint,
    );
  });
  it('rejects a stale fingerprinted approval token before uninstalling', async () => {
    const f = fixture();
    f.ghosts[0].approval = { state: 'invalid', fingerprint: 'b'.repeat(64) };
    const target = installedGhostStoragePart(f.ghosts[0]);
    await expect(f.invoke('begin', {
      operationId: 'stale-fingerprint', kind: 'uninstall', expectedInstalledApproval: 'invalid:' + 'a'.repeat(64),
    }, undefined, target)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(f.deps.uninstall).not.toHaveBeenCalled();
  });
  it('keeps a committed receipt across reconnect but invalidates it on owner change or revocation', async () => {
    const f = fixture();
    await f.begin('disable', 'done');
    await flush();
    f.disconnect();
    expect((await f.invoke('operation', { operationId: 'done' })).phase).toBe('succeeded');
    f.revoke('desktop-a');
    await expect(f.invoke('operation', { operationId: 'done' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    const g = fixture();
    await g.begin('enable', 'old');
    await flush();
    g.switchOwner();
    await expect(g.invoke('operation', { operationId: 'old' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
  it('queries unknown results instead of replaying installation', async () => {
    const f = fixture();
    let finish!: () => void;
    f.deps.market.install = vi.fn(
      () =>
        new Promise<PluginMarketInstallResult>((resolve) => {
          finish = () => resolve({ ghost: f.ghosts[0] });
        }),
    );
    await f.invoke('begin', {
      operationId: 'install',
      kind: 'install',
      pluginId: 'market-weather',
      expectedReleaseId: 'r1',
    });
    expect((await f.invoke('operation', { operationId: 'install' })).phase).toBe('running');
    f.disconnect();
    finish();
    await flush();
    expect((await f.invoke('operation', { operationId: 'install' })).phase).toBe('succeeded');
    expect(f.deps.market.install).toHaveBeenCalledTimes(1);
  });
  it('binds actual package confirmation to its controller and refuses replacement after confirmation', async () => {
    const f = fixture();
    let committed = false;
    f.deps.market.install = vi.fn(async (_id, _options, prompt, current) => {
      const accepted = await prompt({
        initiator: 'user',
        origin: 'market',
        facts: { kind: 'install', name: 'Weather', version: '2.0.0', permissions: [] },
      });
      if (!accepted) throw { code: 'MUTATION_CANCELLED' };
      current();
      committed = true;
      return { ghost: f.ghosts[0] };
    });
    const input = {
      operationId: 'update',
      kind: 'install',
      pluginId: 'weather-market',
      expectedReleaseId: 'r2',
      expectedInstalledApproval: ghostInstallApprovalToken(f.ghosts[0].approval),
    };
    await f.invoke('begin', input, undefined, installedGhostStoragePart(f.ghosts[0]));
    const receipt = await f.invoke('operation', { operationId: 'update' });
    expect(receipt.phase).toBe('confirmation');
    await expect(
      f.invoke(
        'answer',
        { operationId: 'update', requestId: receipt.consent!.requestId, confirmed: true },
        'desktop-b',
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    f.ghosts[0].approval = { state: 'approved', revision: '00000000-0000-4000-8000-000000000002' };
    await f.invoke('answer', {
      operationId: 'update',
      requestId: receipt.consent!.requestId,
      confirmed: true,
    });
    await flush();
    expect(committed).toBe(false);
    expect((await f.invoke('operation', { operationId: 'update' })).phase).toBe('failed');
  });
  it.each([false, true])('requires an explicit interruption acknowledgement from remote controllers (ack=%s)', async (acknowledged) => {
    const f = fixture();
    f.deps.market.install = vi.fn(async (_id, _options, prompt, current) => {
      const accepted = await prompt({
        initiator: 'user', origin: 'market', runningEngineTurnCount: 2,
        facts: { kind: 'install', name: 'Weather', version: '2.0.0', permissions: [] },
      });
      if (!accepted) throw { code: 'MUTATION_CANCELLED' };
      current();
      return { ghost: f.ghosts[0] };
    });
    const operationId = 'interrupt-update';
    await f.invoke('begin', {
      operationId, kind: 'install', pluginId: 'weather-market', expectedReleaseId: 'r2',
      expectedInstalledApproval: ghostInstallApprovalToken(f.ghosts[0].approval),
    }, undefined, installedGhostStoragePart(f.ghosts[0]));
    const receipt = await f.invoke('operation', { operationId });
    expect(receipt.consent?.runningEngineTurnCount).toBe(2);
    await f.invoke('answer', {
      operationId, requestId: receipt.consent!.requestId, confirmed: true,
      ...(acknowledged ? { interruptEngineTurns: true } : {}),
    });
    await flush();
    expect((await f.invoke('operation', { operationId })).phase).toBe(acknowledged ? 'succeeded' : 'cancelled');
  });
  it('routes a transferred file to the original peer and physical instance without treating it as a host path', async () => {
    const f = fixture();
    f.deps.installFile = vi.fn(async (_peer, _attachment, _target, _approval, _prompt, current) => {
      current();
    });
    const target = installedGhostStoragePart(f.ghosts[0]);
    const token = ghostInstallApprovalToken(f.ghosts[0].approval);
    await f.invoke(
      'begin',
      {
        operationId: 'file',
        kind: 'install-file',
        attachment: 'attachment:fixture',
        expectedInstalledApproval: token,
      },
      'desktop-a',
      target,
    );
    await flush();
    expect(f.deps.installFile).toHaveBeenCalledExactlyOnceWith(
      'desktop-a',
      'attachment:fixture',
      target,
      token,
      expect.any(Function),
      expect.any(Function),
    );
    expect((await f.invoke('operation', { operationId: 'file' })).phase).toBe('succeeded');
  });

  it('keeps file-update authorization valid while the installer swaps the approved package', async () => {
    const f = fixture();
    const token = ghostInstallApprovalToken(f.ghosts[0].approval);
    f.deps.installFile = vi.fn(
      async (_peer, _attachment, _target, expectedApproval, _prompt, current) => {
        expect(expectedApproval).toBe(token);
        current();
        f.ghosts[0].manifest.version = '1.0.1';
        f.ghosts[0].approval = { state: 'invalid' };
        current();
        f.ghosts[0].approval = {
          state: 'approved',
          revision: '00000000-0000-4000-8000-000000000002',
        };
      },
    );
    await f.invoke(
      'begin',
      {
        operationId: 'file-update',
        kind: 'install-file',
        attachment: 'attachment:fixture',
        expectedInstalledApproval: token,
      },
      'desktop-a',
      installedGhostStoragePart(f.ghosts[0]),
    );
    await flush();
    expect((await f.invoke('operation', { operationId: 'file-update' })).phase).toBe('succeeded');
    expect(f.ghosts[0].manifest.version).toBe('1.0.1');
  });

  it.each(['disconnect', 'revoke', 'owner', 'cancel'])(
    'still rejects file-update commit after %s',
    async (change) => {
      const f = fixture();
      let resume!: () => void;
      let committed = false;
      const gate = new Promise<void>((resolve) => {
        resume = resolve;
      });
      f.deps.installFile = vi.fn(
        async (_peer, _attachment, _target, _approval, _prompt, current) => {
          await gate;
          current();
          committed = true;
        },
      );
      await f.invoke(
        'begin',
        {
          operationId: 'file-update',
          kind: 'install-file',
          attachment: 'attachment:fixture',
          expectedInstalledApproval: ghostInstallApprovalToken(f.ghosts[0].approval),
        },
        'desktop-a',
        installedGhostStoragePart(f.ghosts[0]),
      );
      if (change === 'disconnect') f.disconnect();
      if (change === 'revoke') f.revoke('desktop-a');
      if (change === 'owner') f.switchOwner();
      if (change === 'cancel') await f.invoke('cancel', { operationId: 'file-update' });
      resume();
      await flush();
      expect(committed).toBe(false);
    },
  );

  it.each(['disconnect', 'revoke', 'owner', 'cancel', 'package-swap'])(
    'checks market-install scope at the late commit after %s',
    async (change) => {
      const f = fixture();
      let resume!: () => void;
      const gate = new Promise<void>((resolve) => {
        resume = resolve;
      });
      let committed = false;
      f.deps.market.install = vi.fn(async (_id, _options, _prompt, current, scope) => {
        current();
        await gate;
        scope();
        committed = true;
        return { ghost: f.ghosts[0] };
      });
      await f.invoke(
        'begin',
        {
          operationId: 'market-update',
          kind: 'install',
          pluginId: 'market-plugin',
          expectedReleaseId: 'release',
          expectedInstalledApproval: ghostInstallApprovalToken(f.ghosts[0].approval),
        },
        'desktop-a',
        installedGhostStoragePart(f.ghosts[0]),
      );
      if (change === 'disconnect') f.disconnect();
      if (change === 'revoke') f.revoke('desktop-a');
      if (change === 'owner') f.switchOwner();
      if (change === 'cancel') await f.invoke('cancel', { operationId: 'market-update' });
      if (change === 'package-swap') f.ghosts[0].approval = { state: 'invalid' };
      resume();
      await flush();
      expect(committed).toBe(change === 'package-swap');
    },
  );
  it('rejects the superseded task-card configuration action', async () => {
    const f = fixture();
    await expect(f.begin('configure', 'configure')).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
    });
  });
  it('revokes an offline prompt while retaining a queryable cancelled receipt', async () => {
    const f = fixture();
    f.deps.market.install = vi.fn(async (_id, _opts, prompt) => {
      if (
        !(await prompt({
          initiator: 'user',
          origin: 'market',
          facts: { kind: 'install', name: 'Weather', version: '2', permissions: [] },
        }))
      )
        throw { code: 'MUTATION_CANCELLED' };
      return { ghost: f.ghosts[0] };
    });
    await f.invoke('begin', {
      operationId: 'pending',
      kind: 'install',
      pluginId: 'm',
      expectedReleaseId: 'r',
    });
    f.disconnect();
    f.service.invalidate();
    await flush();
    expect((await f.invoke('operation', { operationId: 'pending' })).phase).toBe('cancelled');
  });
});

describe('remote local share installation', () => {
  const snapshot = { schemaVersion: 1 as const, snapshotId: 'a'.repeat(32), ghostId: 'shared', name: 'Shared',
    version: '1.0.0', sha256: 'a'.repeat(64), sizeBytes: 123, description: null, author: null,
    icon: null, createdAt: '2026-10-28T00:00:00.000Z' };
  const input = { operationId: 'share-operation', kind: 'install-share', expectedSnapshot: snapshot };
  it('advertises support only when the target installer exists', async () => {
    const f = fixture();
    expect(await f.invoke('snapshot', {})).not.toHaveProperty('localShares');
    f.deps.installShare = vi.fn();
    expect(await f.invoke('snapshot', {})).toHaveProperty('localShares', true);
  });
  it('installs the clicked fixed package after original consent and replays only its receipt', async () => {
    const f = fixture();
    const placed: string[] = [];
    f.deps.installShare = vi.fn(async (expected, prompt, current) => {
      if (!await prompt({ initiator: 'user', origin: 'local-file', facts: {
        kind: 'install', name: expected.name, version: expected.version, permissions: [],
      } })) throw { code: 'MUTATION_CANCELLED' };
      current(); placed.push(expected.sha256);
    });
    await f.invoke('begin', input);
    const receipt = await f.invoke('operation', { operationId: input.operationId });
    expect(receipt.phase).toBe('confirmation');
    expect(placed).toEqual([]);
    await f.invoke('answer', { operationId: input.operationId, requestId: receipt.consent!.requestId, confirmed: true });
    await flush();
    expect((await f.invoke('begin', input)).phase).toBe('succeeded');
    expect(placed).toEqual([snapshot.sha256]);
    expect(f.deps.installShare).toHaveBeenCalledOnce();
    await expect(f.invoke('begin', { ...input, expectedSnapshot: { ...snapshot, sha256: 'b'.repeat(64) } }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  it.each(['cancel', 'revoke', 'owner'] as const)('fences %s before the target places the package', async action => {
    const f = fixture();
    let resume!: () => void;
    const placed: string[] = [];
    f.deps.installShare = vi.fn(async (expected, _prompt, current) => {
      await new Promise<void>(resolve => { resume = resolve; });
      current(); placed.push(expected.sha256);
    });
    await f.invoke('begin', input);
    if (action === 'cancel') await f.invoke('cancel', { operationId: input.operationId });
    else if (action === 'revoke') f.revoke('desktop-a');
    else f.switchOwner();
    resume(); await flush();
    expect(placed).toEqual([]);
  });
  it('rejects a URL or a malformed package binding before starting a target install', async () => {
    const f = fixture();
    f.deps.installShare = vi.fn();
    await expect(f.invoke('begin', { ...input, url: 'https://other.test/package' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(f.invoke('begin', { ...input, expectedSnapshot: { ...snapshot, sha256: 'bad' } })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(f.deps.installShare).not.toHaveBeenCalled();
  });
});

describe('interactive page consent transactions', () => {
  function pages() {
    const f = fixture();
    const suppressed = new Set<string>();
    f.deps.ui = {
      suppressed: g => suppressed.has(installedGhostStoragePart(g)),
      defer: (id, current) => { current(); suppressed.add(id); },
      approve: async (id, prompt, current) => {
        const accepted = await prompt({ purpose: 'ui-capability', initiator: 'user', origin: 'local-file',
          facts: { kind: 'install', ghostId: id, name: 'Weather', version: '1.0.0', permissions: [] } });
        current();
        if (accepted) f.ghosts.find(g => installedGhostStoragePart(g) === id)!.uiCapabilityApproved = true;
        return accepted;
      },
    };
    const input = { operationId: 'page-approval', kind: 'approve-ui', uiConsentVersion: 1,
      expectedInstalledApproval: ghostInstallApprovalToken(f.ghosts[0].approval) };
    const start = () => f.invoke('begin', input, 'desktop-a', installedGhostStoragePart(f.ghosts[0]));
    return { ...f, input, start };
  }
  it('projects only pending consent facts and keeps revocation and defer boundaries', async () => {
    const f = pages();
    f.ghosts[0].manifest.tools = [{ name: 'open', description: 'Open page' }];
    f.ghosts[0].manifest.mcpApps = { ui: { resources: [{ uri: 'ui://weather', file: 'ui.html' }],
      tools: { open: { resourceUri: 'ui://weather' } } } };
    f.ghosts[0].iconDataUrl = 'data:image/png;base64,' + 'a'.repeat(1_400_000);
    const read = await f.invoke('ui-consent', {});
    expect(read).toEqual({ version: 1, uiCapabilityApproval: true, item: {
      instanceKey: installedGhostStoragePart(f.ghosts[0]), name: 'Weather',
      approvalToken: ghostInstallApprovalToken(f.ghosts[0].approval),
    } });
    expect(JSON.stringify(read).length).toBeLessThan(512);
    expect(f.deps.market.snapshot).not.toHaveBeenCalled();
    expect(f.ghosts[0].uiCapabilityApproved).toBeUndefined();
    await f.invoke('begin', { ...f.input, kind: 'defer-ui' }, 'desktop-a', installedGhostStoragePart(f.ghosts[0]));
    await flush();
    expect(await f.invoke('ui-consent', {})).not.toHaveProperty('item');
    f.revoke('desktop-a');
    await expect(f.invoke('ui-consent', {})).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  it.each([sharedTaskGuestPeer('task', 'member', 'device'), providerShareGuestPeer('share', 'member', 'device')])('rejects forged page approval from %s', async peer => {
    const f = pages();
    await expect(f.invoke('begin', f.input, peer, installedGhostStoragePart(f.ghosts[0]))).rejects.toBeDefined();
    expect(f.ghosts[0].uiCapabilityApproved).toBeUndefined();
  });
  it('negotiates page consent and shares defer state across same-owner viewers', async () => {
    const f = pages();
    expect(await f.invoke('snapshot', {})).toMatchObject({ uiCapabilityApproval: true });
    await f.invoke('begin', { ...f.input, kind: 'defer-ui' }, 'desktop-a', installedGhostStoragePart(f.ghosts[0]));
    await flush();
    expect(await f.invoke('snapshot', {}, 'phone-b')).toMatchObject({ ghosts: [{ uiPromptSuppressed: true }, {}] });
    await expect(f.begin('approve-ui', 'legacy')).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  });
  it('binds negotiation to fingerprint and consumes the answer once', async () => {
    const f = pages();
    const receipt = await f.start();
    expect(receipt).toMatchObject({ phase: 'confirmation', consent: { purpose: 'ui-capability' } });
    await expect(f.invoke('begin', { ...f.input, uiConsentVersion: undefined }, 'desktop-a', installedGhostStoragePart(f.ghosts[0]))).rejects.toBeDefined();
    const answer = { operationId: f.input.operationId, requestId: receipt.consent!.requestId, confirmed: true };
    await f.invoke('answer', answer);
    await flush();
    expect(f.ghosts[0].uiCapabilityApproved).toBe(true);
    await expect(f.invoke('answer', answer)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  it.each(['owner', 'revision', 'disconnect'] as const)('rejects a late page confirmation after %s changes', async change => {
    const f = pages(); const receipt = await f.start();
    if (change === 'owner') f.switchOwner();
    if (change === 'disconnect') f.disconnect();
    if (change === 'revision') f.ghosts[0].approval = { state: 'approved', revision: '00000000-0000-4000-8000-000000000002' };
    try { await f.invoke('answer', { operationId: f.input.operationId, requestId: receipt.consent!.requestId, confirmed: true }); } catch { }
    await flush();
    expect(f.ghosts[0].uiCapabilityApproved).toBeUndefined();
    if (change === 'revision') expect(await f.invoke('operation', { operationId: f.input.operationId })).toMatchObject({ phase: 'failed', errorCode: 'NOT_FOUND' });
  });
  it('keeps a failed receipt when the UI approval gate returns false after an update', async () => {
    const f = pages();
    const approve = f.deps.ui!.approve;
    f.deps.ui!.approve = async (...args) => { try { return await approve(...args); } catch { return false; } };
    const receipt = await f.start();
    f.ghosts[0].approval = { state: 'approved', revision: '00000000-0000-4000-8000-000000000002' };
    await f.invoke('answer', { operationId: f.input.operationId, requestId: receipt.consent!.requestId, confirmed: true });
    await flush();
    expect(f.ghosts[0].uiCapabilityApproved).toBeUndefined();
    expect(await f.invoke('operation', { operationId: f.input.operationId })).toMatchObject({ phase: 'failed', errorCode: 'NOT_FOUND' });
  });
  it.each([undefined, 1, 2, 3])('ordinary install negotiates page, pet and badge consent separately (version=%s)', async version => {
    const f = pages();
    f.deps.market.install = vi.fn(async (_id, _options, prompt) => {
      expect(prompt.uiCapabilityApproval).toBe(version !== undefined);
      expect(prompt.composerPetApproval).toBe(version === 2 || version === 3);
      expect(prompt.sessionBadgeApproval).toBe(version === 3);
      return { ghost: f.ghosts[0] };
    });
    await f.invoke('begin', { operationId: 'install-page', kind: 'install', pluginId: 'weather', expectedReleaseId: 'r1', ...(version ? { uiConsentVersion: version } : {}) });
    await flush(); expect(f.deps.market.install).toHaveBeenCalledOnce();
  });
});

it('prepares on the target host and binds submission and status to the preparing controller', async () => {
  const f = fixture();
  const ghost = f.ghosts[0];
  ghost.publishingSource = { kind: 'local', source: 'manual' };
  const target = installedGhostStoragePart(ghost);
  const prepared = {
    preparedId: 'preview-on-b',
    instanceId: target,
    version: ghost.manifest.version,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const prepare = vi.fn(async () => prepared);
  const submit = vi.fn(async (_id: string, check: () => Promise<void>) => {
    await check();
    return { localId: 'host-transfer', stage: 'processing' };
  });
  const status = vi.fn(() => ({ stage: 'complete', operation: { status: 'succeeded', receipt: {} } }));
  Object.assign(f.deps, { publication: { prepare, submit, status, discard: vi.fn(async () => {}) } });

  const input = { expectedInstalledApproval: ghostInstallApprovalToken(ghost.approval), expectedVersion: '1.0.0' };
  const handle = { preparedId: prepared.preparedId };
  await expect(f.invoke('publish-prepare', { ...input, expectedVersion: '0.9.0' }, 'desktop-a', target))
    .resolves.toEqual({ errorCode: 'CONTRIBUTION_PACKAGE_CHANGED' });
  expect(prepare).not.toHaveBeenCalled();
  await expect(f.invoke('publish-prepare', input, 'desktop-a', target)).resolves.toMatchObject({ preview: prepared });
  expect(prepare).toHaveBeenCalledWith(target, { directory: ghost.dir, approvalToken: input.expectedInstalledApproval },
    expect.objectContaining({ peer: 'desktop-a' }));
  await expect(f.invoke('publish-submit', handle, 'another-desktop')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(submit).not.toHaveBeenCalled();
  await expect(f.invoke('publish-submit', handle)).resolves.toEqual({ stage: 'pending' });
  f.disconnect();
  await expect(f.invoke('publish-status', handle)).resolves.toEqual({ stage: 'submitted' });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(status).toHaveBeenCalledWith('host-transfer', expect.objectContaining({ peer: 'desktop-a' }));
  status.mockImplementationOnce(() => {
    f.switchOwner();
    return { stage: 'complete', operation: { status: 'succeeded', receipt: {} } };
  });
  await expect(f.invoke('publish-status', handle)).rejects.toMatchObject({ code: 'NOT_FOUND' });
});
