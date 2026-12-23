import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { DeviceLinkError, type InvokeResultPayload } from '@cindy/device-link';
import scheduleUnsupportedReceipts from '../../../../../host/src/test-support/schedule-unsupported-receipts.json';
import { createMainI18n } from '../../i18n.js';
import { createSchedulerRemoteDeps } from '../schedulerDevices.js';
import { getPluginHostToolCaller, runPluginHostToolCall } from '../hostToolCaller.js';

type Invoke = (
  deviceId: string,
  channel: string,
  args: unknown[],
  options?: { preSend?: () => void },
) => Promise<InvokeResultPayload>;

function setup(invoke = vi.fn<Invoke>(async () => ({ ok: true, result: [] }))) {
  let owner = 1;
  const captureAccess = () => {
    const captured = owner;
    return () => {
      if (captured !== owner) throw new Error('Owner changed');
    };
  };
  return {
    invoke,
    changeOwner: () => owner++,
    remote: createSchedulerRemoteDeps({ invoke, captureAccess, listDevices: async () => [] }),
  };
}

describe('desktop scheduler cross-device transport', () => {
  it('refuses a remote write revoked while the connection is pending', async () => {
    let enabled = true, connect!: () => void;
    const waiting = new Promise<void>(resolve => { connect = resolve; });
    const sent = vi.fn();
    const invoke = vi.fn<Invoke>(async (_device, _channel, _args, options) => {
      await waiting; options?.preSend?.(); sent(); return { ok: true, result: null };
    });
    const remote = createSchedulerRemoteDeps({ invoke, captureAccess: () => () => {}, listDevices: async () => [],
      captureInvocationGuard: () => getPluginHostToolCaller()?.assertCurrent });
    const result = runPluginHostToolCall({ caller: { kind: 'plugin', pluginId: 'reader', dataOwnerId: 'owner', ownerGeneration: 1 },
      server: 'cindy_scheduler', tool: 'schedule_delete', argsJson: '["schedule"]',
      assertCurrent: () => { if (!enabled) throw new Error('PERMISSION_DENIED'); } }, () => remote.invoke('other', 'delete', ['schedule']));
    enabled = false; connect();
    await expect(result).rejects.toThrow('PERMISSION_DENIED');
    expect(sent).not.toHaveBeenCalled();
  });

  it.each([
    { receiver: 'cloud', url: 'https://webhook.example/hooks/whk_test', hasSecret: true },
    null,
  ])('reads webhook status from the same target when getting a webhook schedule: %s', async (webhookStatus) => {
    const s = setup();
    const schedule = { id: 's1', webhookTrigger: { endpointId: 'whk_test' } };
    s.invoke.mockResolvedValueOnce({ ok: true, result: schedule });
    s.invoke.mockResolvedValueOnce({ ok: true, result: webhookStatus });
    expect(await s.remote.invoke('mac', 'get', ['s1'])).toEqual({
      ok: true,
      data: webhookStatus ? { ...schedule, webhookStatus } : schedule,
    });
    expect(s.invoke.mock.calls.map(([device, channel, args]) => [device, channel, args])).toEqual([
      ['mac', 'maker:schedule:get', ['s1']],
      ['mac', 'maker:schedule:webhook-status', ['s1']],
    ]);
    expect(s.invoke.mock.calls[1][3]?.preSend).toBe(s.invoke.mock.calls[0][3]?.preSend);
    expect(s.invoke.mock.calls[1][3]?.preSend).toEqual(expect.any(Function));
  });

  it('does not request webhook status for a missing schedule', async () => {
    const s = setup();
    s.invoke.mockResolvedValueOnce({ ok: true, result: null });
    expect(await s.remote.invoke('mac', 'get', ['missing'])).toEqual({ ok: true, data: null });
    expect(s.invoke).toHaveBeenCalledTimes(1);
  });

  it('enriches a bound remote schedule with target deferral and tolerates older peers', async () => {
    const s = setup();
    const schedule = { id: 's1', targetSessionId: 'session-1' };
    s.invoke.mockResolvedValueOnce({ ok: true, result: schedule });
    s.invoke.mockResolvedValueOnce({ ok: true, result: { deferredSchedules: [
      { scheduleId: 's1', count: 2, firstAt: 100, lastReason: 'session-running' },
    ] } });
    expect(await s.remote.invoke('mac', 'get', ['s1'])).toEqual({ ok: true, data: {
      ...schedule, deferral: { count: 2, firstAt: 100, lastReason: 'session-running' },
    } });
    expect(s.invoke.mock.calls.map(([, channel]) => channel)).toEqual([
      'maker:schedule:get', 'maker:schedule:get-runtime-state',
    ]);
    expect(s.invoke.mock.calls[1][3]?.preSend).toBe(s.invoke.mock.calls[0][3]?.preSend);

    const old = setup();
    old.invoke.mockResolvedValueOnce({ ok: true, result: schedule });
    old.invoke.mockResolvedValueOnce({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'unsupported' } });
    expect(await old.remote.invoke('mac', 'get', ['s1'])).toEqual({ ok: true, data: schedule });
  });

  it.each([
    { outcome: { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'unsupported' } } as InvokeResultPayload, code: 'REMOTE_UNSUPPORTED' },
    { outcome: new DeviceLinkError('INVOKE_TIMEOUT', 'slow'), code: 'REMOTE_TIMEOUT' },
  ])('reports a failed webhook status read instead of a complete schedule: $code', async ({ outcome, code }) => {
    const s = setup();
    s.invoke.mockResolvedValueOnce({ ok: true, result: { id: 's1', webhookTrigger: { endpointId: 'whk_test' } } });
    s.invoke.mockImplementationOnce(async () => {
      if (outcome instanceof Error) throw outcome;
      return outcome;
    });
    const result = await s.remote.invoke('mac', 'get', ['s1']);
    expect(result).toMatchObject({ ok: false, code });
    expect(result).not.toHaveProperty('data');
    expect(s.invoke).toHaveBeenCalledTimes(2);
  });

  it.each(['maker:schedule:get', 'maker:schedule:webhook-status'])(
    'does not expose webhook results after ownership changes during %s', async (changedDuring) => {
      const s = setup();
      s.invoke.mockImplementation(async (_device, channel, _args, options) => {
        options?.preSend?.();
        if (channel === changedDuring) s.changeOwner();
        return { ok: true, result: channel === 'maker:schedule:get'
          ? { id: 's1', webhookTrigger: { endpointId: 'whk_test' } }
          : { receiver: 'cloud', url: 'https://webhook.example/hooks/whk_test', hasSecret: true } };
      });
      const result = await s.remote.invoke('mac', 'get', ['s1']);
      expect(result).toMatchObject({ ok: false, code: 'REMOTE_UNAVAILABLE' });
      expect(result).not.toHaveProperty('data');
      expect(s.invoke).toHaveBeenCalledTimes(changedDuring === 'maker:schedule:get' ? 1 : 2);
    },
  );

  it.each([
    { op: 'create' as const, supported: true, receiver: 'cloud', trigger: {}, ok: true },
    { op: 'update' as const, supported: true, receiver: 'cloud', trigger: {}, ok: true },
    { op: 'update' as const, supported: false, receiver: 'cloud', trigger: {}, ok: false },
    { op: 'update' as const, supported: true, receiver: 'signed-out', trigger: {}, ok: false },
    { op: 'create' as const, supported: true, receiver: 'unavailable', trigger: {}, ok: false },
    { op: 'update' as const, supported: true, receiver: 'signed-out', trigger: null, ok: true },
  ])('negotiates webhook writes on the target: $op/$supported/$receiver/$trigger', async ({ op, supported, receiver, trigger, ok }) => {
    const s = setup();
    s.invoke.mockImplementation(async (_device, channel) => ({ ok: true, result:
      channel === 'maker:get-capabilities' ? { supportsRemoteScheduleDirectoryCheck: true, supportsScheduleWebhookTrigger: supported }
      : channel === 'maker:schedule:webhook-receiver' ? receiver : { id: 's1' },
    }));
    const patch = { webhookTrigger: trigger };
    const args = op === 'create' ? [patch] : ['s1', patch];
    expect((await s.remote.invoke('mac', op, args)).ok).toBe(ok);
    const channels = s.invoke.mock.calls.map(([, channel]) => channel);
    expect(channels).toEqual(['maker:get-capabilities',
      ...(supported && trigger ? ['maker:schedule:webhook-receiver'] : []),
      ...(ok ? [`maker:schedule:${op}`] : []),
    ]);
  });

  it.each([
    ['create', false, false], ['create', true, false],
    ['update', false, false], ['update', true, false],
    ['update', false, true], ['update', true, true],
  ] as const)('negotiates group delivery before %s (supported=%s, clear=%s)', async (op, supported, clear) => {
    const { remote, invoke } = setup();
    invoke.mockImplementation(async (_device, channel) => ({
      ok: true,
      result: channel === 'maker:get-capabilities'
        ? { supportsRemoteScheduleDirectoryCheck: true, ...(supported ? { supportsScheduleGroupDelivery: true } : {}) }
        : { id: 's1' },
    }));
    const groupDelivery = clear ? null : { groupId: 'group-1', sender: 'assistant' };
    const patch = { groupDelivery };
    const result = await remote.invoke('mac', op, op === 'create' ? [patch] : ['s1', patch]);
    expect(result.ok).toBe(supported);
    expect(invoke.mock.calls.map(([, channel]) => channel))
      .toEqual(['maker:get-capabilities', ...(supported ? [`maker:schedule:${op}`] : [])]);
    if (supported) expect(invoke.mock.calls.at(-1)?.[2][op === 'create' ? 0 : 1]).toMatchObject(patch);
    else expect(result).toMatchObject({ code: 'REMOTE_UNSUPPORTED' });
  });

  it.each([
    { pluginEvents: true, ok: true },
    { pluginEvents: false, ok: false },
  ])('negotiates plugin event triggers without the receiver check: supported=$pluginEvents', async ({ pluginEvents, ok }) => {
    const s = setup();
    s.invoke.mockImplementation(async (_device, channel) => ({ ok: true, result:
      channel === 'maker:get-capabilities' ? { supportsScheduleWebhookTrigger: true, supportsSchedulePluginEventTrigger: pluginEvents }
      : channel === 'maker:schedule:webhook-receiver' ? 'signed-out' : { id: 's1' },
    }));
    const patch = { webhookTrigger: { source: { preset: 'plugin', sources: [{ plugin: 'public/chat' }] } } };
    expect((await s.remote.invoke('mac', 'update', ['s1', patch])).ok).toBe(ok);
    expect(s.invoke.mock.calls.map(([, channel]) => channel))
      .toEqual(['maker:get-capabilities', ...(ok ? ['maker:schedule:update'] : [])]);
  });

  it.each([
    { op: 'create' as const, maxRuns: 5, supported: true, ok: true },
    { op: 'create' as const, maxRuns: 5, supported: false, ok: false },
    { op: 'update' as const, maxRuns: 5, supported: false, ok: false },
    { op: 'update' as const, maxRuns: null, supported: false, ok: true },
  ])('requires supportsScheduleWebhookMaxRuns for non-null maxRuns: $op/$maxRuns/$supported', async ({ op, maxRuns, supported, ok }) => {
    const s = setup();
    s.invoke.mockImplementation(async (_device, channel) => ({ ok: true, result:
      channel === 'maker:get-capabilities' ? {
        supportsRemoteScheduleDirectoryCheck: true,
        supportsScheduleWebhookTrigger: true,
        supportsSchedulePluginEventTrigger: true,
        supportsScheduleWebhookMaxRuns: supported,
      } : { id: 's1' },
    }));
    const patch = {
      webhookTrigger: {
        source: { preset: 'plugin', sources: [{ plugin: 'public/chat' }] },
        maxRuns,
      },
    };
    const result = await s.remote.invoke('mac', op, op === 'create' ? [patch] : ['s1', patch]);
    expect(result.ok).toBe(ok);
    if (!ok) expect(result).toMatchObject({ code: 'REMOTE_UNSUPPORTED' });
    const channels = s.invoke.mock.calls.map(([, channel]) => channel);
    expect(channels).toEqual(['maker:get-capabilities', ...(ok ? [`maker:schedule:${op}`] : [])]);
  });

  it.each([
    { op: 'create' as const, modelGroup: 'daily', supported: true, ok: true },
    { op: 'create' as const, modelGroup: 'daily', supported: false, ok: false },
    { op: 'update' as const, modelGroup: 'daily', supported: false, ok: false },
    { op: 'update' as const, modelGroup: null, supported: false, ok: true },
  ])('requires the target to store a model group: $op/$modelGroup/$supported', async ({ op, modelGroup, supported, ok }) => {
    const s = setup();
    s.invoke.mockImplementation(async (_device, channel) => ({ ok: true, result:
      channel === 'maker:get-capabilities' ? { supportsRemoteScheduleDirectoryCheck: true, supportsScheduleModelGroup: supported } : { id: 's1' },
    }));
    const patch = { modelGroup };
    const result = await s.remote.invoke('mac', op, op === 'create' ? [patch] : ['s1', patch]);
    expect(result.ok).toBe(ok);
    if (!ok) expect(result).toMatchObject({ code: 'REMOTE_UNSUPPORTED' });
    const channels = s.invoke.mock.calls.map(([, channel]) => channel);
    if (ok) expect(channels).toContain(`maker:schedule:${op}`);
    else expect(channels).not.toContain(`maker:schedule:${op}`);
  });

  it('does not write after ownership changes during the webhook receiver check', async () => {
    const s = setup();
    s.invoke.mockImplementation(async (_device, channel) => {
      if (channel === 'maker:get-capabilities') return { ok: true, result: { supportsScheduleWebhookTrigger: true } };
      s.changeOwner();
      return { ok: true, result: 'cloud' };
    });
    expect(await s.remote.invoke('mac', 'update', ['s1', { webhookTrigger: {} }])).toMatchObject({ ok: false });
    expect(s.invoke.mock.calls.map(([, channel]) => channel)).toEqual(['maker:get-capabilities', 'maker:schedule:webhook-receiver']);
  });

  it('reports a lost webhook preflight reply as a read failure without sending the write', async () => {
    const s = setup();
    s.invoke.mockResolvedValueOnce({ ok: true, result: { supportsScheduleWebhookTrigger: true } });
    s.invoke.mockRejectedValueOnce(Object.assign(new DeviceLinkError('NOT_CONNECTED', 'dropped'), { inFlight: true }));
    expect(await s.remote.invoke('mac', 'update', ['s1', { webhookTrigger: {} }]))
      .toMatchObject({ ok: false, code: 'REMOTE_UNAVAILABLE' });
    expect(s.invoke.mock.calls.map(([, channel]) => channel)).toEqual(['maker:get-capabilities', 'maker:schedule:webhook-receiver']);
  });
  it.each([
    { capabilities: {}, patch: { modelAgentKind: 'codex', model: 'gpt-5' }, supported: false },
    { capabilities: { supportsScheduleModelSelection: false }, patch: { modelAgentKind: 'codex', model: 'gpt-5' }, supported: false },
    { capabilities: { supportsScheduleAgentDeviceSelection: true }, patch: { modelAgentKind: 'codex', model: 'gpt-5' }, supported: false },
    { capabilities: { supportsScheduleModelSelection: true }, patch: { modelAgentKind: 'codex', model: 'gpt-5' }, supported: true },
    { capabilities: { supportsScheduleModelSelection: true }, patch: { modelAgentKind: 'codex', model: 'gpt-5', modelAgentDeviceId: '' }, supported: false },
    { capabilities: { supportsScheduleModelSelection: true, supportsScheduleAgentDeviceSelection: true }, patch: { modelAgentKind: 'codex', model: 'gpt-5', modelAgentDeviceId: '' }, supported: true },
    { capabilities: { supportsScheduleModelSelection: true, supportsScheduleLocalModelSelection: true }, patch: { modelAgentKind: 'codex', model: 'gpt-5', modelAgentDeviceId: '' }, supported: true },
    { capabilities: { supportsScheduleModelSelection: true, supportsScheduleLocalModelSelection: true }, patch: { modelAgentKind: 'codex', model: 'gpt-5', modelAgentDeviceId: 'shared:owner' }, supported: false },
  ])('checks explicit engine support before remote writes: $capabilities / $patch', async ({ capabilities, patch, supported }) => {
    const s = setup();
    s.invoke.mockResolvedValueOnce({ ok: true, result: capabilities });
    s.invoke.mockResolvedValueOnce({ ok: true, result: { id: 's1' } });
    const result = await s.remote.invoke('mac', 'update', ['s1', patch]);
    expect(result).toMatchObject(supported ? { ok: true, data: { id: 's1' } } : { ok: false, code: 'REMOTE_UNSUPPORTED' });
    expect(s.invoke.mock.calls[0].slice(0, 3)).toEqual(['mac', 'maker:get-capabilities', ['claude-code']]);
    expect(s.invoke).toHaveBeenCalledTimes(supported ? 2 : 1);
    if (supported) expect(s.invoke.mock.calls[1].slice(0, 3)).toEqual(['mac', 'maker:schedule:update', ['s1', patch]]);
  });

  it('does not send an engine update after the account changes during capability lookup', async () => {
    const s = setup();
    s.invoke.mockImplementationOnce(async () => {
      s.changeOwner();
      return { ok: true, result: { supportsScheduleModelSelection: true } };
    });
    expect(await s.remote.invoke('mac', 'update', ['s1', { modelAgentKind: 'codex', model: 'gpt-5' }]))
      .toMatchObject({ ok: false });
    expect(s.invoke.mock.calls.map(([, channel]) => channel)).toEqual(['maker:get-capabilities']);
  });

  it.each([
    ['modelAgentDeviceId', false],
    ['modelAgentDeviceId', true],
    ['agentDeviceId', false],
    ['agentDeviceId', true],
  ] as const)('checks remote schedule location support for %s before writing (%s)', async (field, supported) => {
    const s = setup();
    s.invoke.mockResolvedValueOnce({ ok: true, result: { supportsScheduleAgentDeviceSelection: supported } });
    s.invoke.mockResolvedValueOnce({ ok: true, result: { id: 's1' } });
    const result = await s.remote.invoke('mac', 'update', ['s1', { [field]: 'shared:owner' }]);
    expect(s.invoke.mock.calls[0].slice(0, 3)).toEqual(['mac', 'maker:get-capabilities', ['claude-code']]);
    expect(s.invoke).toHaveBeenCalledTimes(supported ? 2 : 1);
    expect(result.ok).toBe(supported);
    if (!supported) expect(result).toMatchObject({ code: 'REMOTE_UNSUPPORTED' });
  });
  it('rejects a Host plan that places its Agent elsewhere before writing, with a local reason', async () => {
    const s = setup();
    const remote = createSchedulerRemoteDeps({
      invoke: s.invoke, captureAccess: () => () => {}, listDevices: async () => [],
      translate: key => key === 'logic.errors.scheduleRemoteAgentLocationUnsupported'
        ? 'LOCAL_REMOTE_AGENT_UNSUPPORTED' : key,
    });
    s.invoke.mockResolvedValueOnce({ ok: true, result: {
      supportsRemoteScheduleDirectoryCheck: true, supportsScheduleLocalModelSelection: true,
    } });
    const result = await remote.invoke('host', 'create', [{ agentDeviceId: 'desktop', name: 'test' }]);
    expect(result).toMatchObject({ ok: false, code: 'REMOTE_UNSUPPORTED', message: 'LOCAL_REMOTE_AGENT_UNSUPPORTED' });
    expect(s.invoke.mock.calls.map(([, channel]) => channel)).toEqual(['maker:get-capabilities']);
  });
  it.each([
    ['desktop-notifications', { notify: { desktop: true } }, '这台设备暂不支持桌面通知'],
    ['agent-location', { agentDeviceId: 'other-device' }, '这台设备暂不支持在其他设备上运行定时任务的 Agent'],
    ['bound-model-selection', { modelAgentKind: 'pi', model: 'chosen-model' }, '这台设备暂不支持覆盖绑定任务的模型、供应商或推理设置'],
  ] as const)('renders the Host %s refusal in the controller language', async (reason, patch, message) => {
    const s = setup();
    const remote = createSchedulerRemoteDeps({
      invoke: s.invoke, captureAccess: () => () => {}, listDevices: async () => [],
      translate: createMainI18n(() => ['zh-CN']).t,
    });
    s.invoke.mockResolvedValueOnce({ ok: true, result: {
      supportsScheduleDesktopNotification: true, supportsScheduleAgentDeviceSelection: true,
      supportsScheduleModelSelection: true, supportsScheduleLocalModelSelection: true,
    } });
    s.invoke.mockResolvedValueOnce({ ok: false, error: { code: 'IPC_ERROR',
      message: scheduleUnsupportedReceipts[reason] } });
    expect(await remote.invoke('host', 'update', ['plan', patch]))
      .toEqual({ ok: false, code: 'INVALID_PARAMS', message });
  });
  it('rejects an explicit desktop notification on a Host before the schedule write', async () => {
    const s = setup();
    const remote = createSchedulerRemoteDeps({
      invoke: s.invoke, captureAccess: () => () => {}, listDevices: async () => [],
      translate: key => key === 'logic.errors.scheduleDesktopNotificationUnsupported'
        ? 'LOCAL_DESKTOP_NOTIFICATION_UNSUPPORTED' : key,
    });
    s.invoke.mockResolvedValueOnce({ ok: true, result: { supportsScheduleDesktopNotification: false } });
    expect(await remote.invoke('host', 'update', ['plan', { notify: { desktop: true } }]))
      .toMatchObject({ ok: false, code: 'INVALID_PARAMS', message: 'LOCAL_DESKTOP_NOTIFICATION_UNSUPPORTED' });
    expect(s.invoke.mock.calls.map(([, channel]) => channel)).toEqual(['maker:get-capabilities']);
  });
  it('does not send an explicit desktop notification when the capability read fails', async () => {
    const s = setup();
    const remote = createSchedulerRemoteDeps({
      invoke: s.invoke, captureAccess: () => () => {}, listDevices: async () => [],
    });
    s.invoke.mockResolvedValueOnce({ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'offline' } });
    expect(await remote.invoke('host', 'update', ['plan', { notify: { desktop: true } }]))
      .toMatchObject({ ok: false });
    expect(s.invoke.mock.calls.map(([, channel]) => channel)).toEqual(['maker:get-capabilities']);
  });
  it.each([
    { capabilities: { supportsScheduleAgentDeviceSelection: false }, supported: false },
    { capabilities: { supportsScheduleAgentDeviceSelection: true }, supported: true },
    { capabilities: { supportsScheduleLocalModelSelection: true }, supported: true },
  ])('checks support before forwarding null model axes ($capabilities)', async ({ capabilities, supported }) => {
    const s = setup();
    const patch = { modelAgentKind: null, model: null, providerId: null, effort: null };
    s.invoke.mockResolvedValueOnce({ ok: true, result: capabilities });
    s.invoke.mockResolvedValueOnce({ ok: true, result: { id: 's1' } });
    const result = await s.remote.invoke('mac', 'update', ['s1', patch]);
    expect(result.ok).toBe(supported);
    expect(s.invoke).toHaveBeenCalledTimes(supported ? 2 : 1);
    if (supported) expect(s.invoke.mock.calls[1].slice(0, 3)).toEqual(['mac', 'maker:schedule:update', ['s1', patch]]);
    else expect(result).toMatchObject({ code: 'REMOTE_UNSUPPORTED' });
  });
  it('reuses the existing remote-control schedule channels with their argument shapes', async () => {
    const s = setup();
    await s.remote.invoke('mac', 'list', [{ status: 'active' }]);
    await s.remote.invoke('mac', 'list-runs', ['s1', 5]);
    for (const op of ['get', 'pause', 'resume', 'delete', 'run-now'] as const) {
      s.invoke.mockResolvedValueOnce({
        ok: true,
        result: op === 'delete' ? undefined : { id: 's1' },
      });
      expect(await s.remote.invoke('mac', op, ['s1'])).toEqual({
        ok: true,
        data: op === 'delete' ? null : { id: 's1' },
      });
    }
    s.invoke.mockResolvedValueOnce({ ok: true, result: { id: 's1' } });
    await s.remote.invoke('mac', 'update', ['s1', { name: 'n' }]);
    expect(s.invoke.mock.calls.map(([device, channel, args]) => [device, channel, args])).toEqual([
      ['mac', 'maker:schedule:list', [{ status: 'active' }]],
      ['mac', 'maker:schedule:list-runs', ['s1', 5]],
      ['mac', 'maker:schedule:get', ['s1']],
      ['mac', 'maker:schedule:pause', ['s1']],
      ['mac', 'maker:schedule:resume', ['s1']],
      ['mac', 'maker:schedule:delete', ['s1']],
      ['mac', 'maker:schedule:run-now', ['s1']],
      ['mac', 'maker:schedule:update', ['s1', { name: 'n' }]],
    ]);
  });

  it('reports an older peer, offline, disabled, timeout and remote business errors explicitly', async () => {
    const cases: Array<[InvokeResultPayload | Error, string]> = [
      [{ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'no' } }, 'REMOTE_UNSUPPORTED'],
      [
        {
          ok: false,
          error: {
            code: 'IPC_ERROR',
            message: 'Error invoking remote method: Error: [NOT_FOUND] Schedule not found: s1',
          },
        },
        'NOT_FOUND',
      ],
      [
        { ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] invalid cron' } },
        'INVALID_PARAMS',
      ],
      [new DeviceLinkError('DEVICE_OFFLINE', 'offline'), 'REMOTE_DEVICE_OFFLINE'],
      [new DeviceLinkError('REMOTE_DISABLED', 'off'), 'REMOTE_DISABLED'],
      [new DeviceLinkError('INVOKE_TIMEOUT', 'slow'), 'REMOTE_TIMEOUT'],
      [
        new Error('[DEVICE_LINK_CONTROL_DISABLED] device control is disabled locally'),
        'REMOTE_DISABLED',
      ],
      [new Error('[DEVICE_LINK_STANDBY] owned elsewhere'), 'DEVICE_LINK_NOT_READY'],
      [new Error('boom'), 'REMOTE_UNAVAILABLE'],
    ];
    for (const [outcome, code] of cases) {
      const s = setup(
        vi.fn<Invoke>(async () => {
          if (outcome instanceof Error) throw outcome;
          return outcome as InvokeResultPayload;
        }),
      );
      expect(await s.remote.invoke('mac', 'pause', ['s1'])).toMatchObject({ ok: false, code });
    }
  });

  it('reports a write as possibly applied whenever the request left without a trustworthy result', async () => {
    const lost = Object.assign(new DeviceLinkError('NOT_CONNECTED', 'dropped'), { inFlight: true });
    const postHandler = {
      ok: false as const,
      error: { code: 'IPC_ERROR' as const, message: '[NOT_FOUND] Session does not exist' },
    };
    for (const outcome of [lost, postHandler]) {
      for (const op of ['update', 'pause', 'resume', 'delete', 'run-now'] as const) {
        const s = setup(
          vi.fn<Invoke>(async () => {
            if (outcome instanceof Error) throw outcome;
            return outcome as InvokeResultPayload;
          }),
        );
        const result = await s.remote.invoke('mac', op, ['s1']);
        expect(result).toMatchObject({ ok: false, code: 'REMOTE_RESULT_UNKNOWN' });
        expect(result.ok === false && result.message).toContain('可能已生效');
      }
      const read = setup(
        vi.fn<Invoke>(async () => {
          if (outcome instanceof Error) throw outcome;
          return outcome as InvokeResultPayload;
        }),
      );
      expect(await read.remote.invoke('mac', 'get', ['s1'])).toMatchObject({
        ok: false,
        code: 'REMOTE_UNAVAILABLE',
      });
    }
    for (const message of ['[INTERNAL] emit failed after save', 'Error: boom']) {
      const internal = setup(
        vi.fn<Invoke>(async () => ({ ok: false, error: { code: 'IPC_ERROR', message } })),
      );
      expect(await internal.remote.invoke('mac', 'run-now', ['s1'])).toMatchObject({
        ok: false,
        code: 'REMOTE_RESULT_UNKNOWN',
      });
      expect(await internal.remote.invoke('mac', 'get', ['s1'])).toMatchObject({ ok: false });
      expect(await internal.remote.invoke('mac', 'get', ['s1'])).not.toMatchObject({
        code: 'REMOTE_RESULT_UNKNOWN',
      });
    }
    for (const [message, code] of [
      ['[INVALID_PARAMS] invalid cron', 'INVALID_PARAMS'],
      ['[INTERNAL] scheduler not ready: timeout', 'INTERNAL'],
    ]) {
      const early = setup(
        vi.fn<Invoke>(async () => ({ ok: false, error: { code: 'IPC_ERROR', message } })),
      );
      expect(await early.remote.invoke('mac', 'pause', ['s1'])).toMatchObject({ ok: false, code });
    }
    const notFound = setup(
      vi.fn<Invoke>(async () => ({
        ok: false,
        error: { code: 'IPC_ERROR', message: '[NOT_FOUND] Schedule not found: s1' },
      })),
    );
    expect(await notFound.remote.invoke('mac', 'delete', ['s1'])).toMatchObject({
      ok: false,
      code: 'NOT_FOUND',
    });
  });

  it('does not read a reply that arrives after the local account changed', async () => {
    const s = setup(
      vi.fn<Invoke>(async () => {
        s.changeOwner();
        return { ok: true, result: { id: 's1', name: 'old account schedule' } };
      }),
    );
    const write = await s.remote.invoke('mac', 'pause', ['s1']);
    expect(write).toMatchObject({ ok: false, code: 'REMOTE_RESULT_UNKNOWN' });
    expect(JSON.stringify(write)).not.toContain('old account schedule');
  });

  it('keeps the post-handler rejection text in sync with the dispatcher', () => {
    const dispatch = readFileSync(
      fileURLToPath(new URL('../../device-link/dispatch.ts', import.meta.url)),
      'utf8',
    );
    expect(dispatch).toContain("throw new Error('[NOT_FOUND] Session does not exist')");
    const schedule = readFileSync(
      fileURLToPath(new URL('../../maker-ipc/schedule.ts', import.meta.url)),
      'utf8',
    );
    expect(schedule).toContain('`scheduler not ready: ${');
  });

  it('refuses remote create on a peer that cannot check workingDir', async () => {
    const s = setup(vi.fn<Invoke>(async () => ({ ok: true, result: {} })));
    const result = await s.remote.invoke('mac', 'create', [{ name: 'radar', workingDir: '/missing' }]);
    expect(result).toMatchObject({ ok: false, code: 'REMOTE_UNSUPPORTED' });
    expect(s.invoke).toHaveBeenCalledTimes(1);
    expect(s.invoke.mock.calls[0].slice(0, 2)).toEqual(['mac', 'maker:get-capabilities']);
  });

  it('keeps the desktop notification default for peers that predate its capability flag', async () => {
    const s = setup();
    s.invoke
      .mockResolvedValueOnce({ ok: true, result: { supportsRemoteScheduleDirectoryCheck: true } })
      .mockResolvedValueOnce({ ok: true, result: { id: 'created' } });
    const result = await s.remote.invoke('mac', 'create', [{ name: 'radar' }]);
    expect(result).toMatchObject({ ok: true, data: { id: 'created' } });
    expect(s.invoke.mock.calls[1].slice(0, 3)).toEqual([
      'mac', 'maker:schedule:create', [{ name: 'radar', notify: { desktop: true, feishu: false } }],
    ]);
  });

  it('rejects a malformed list and never sends after the account changes', async () => {
    const malformed = setup(vi.fn<Invoke>(async () => ({ ok: true, result: { not: 'a list' } })));
    expect(await malformed.remote.invoke('mac', 'list', [undefined])).toMatchObject({
      ok: false,
      code: 'REMOTE_INVALID_RESPONSE',
    });
    const s = setup(
      vi.fn<Invoke>(async (_d, _c, _a, options) => {
        s.changeOwner();
        options?.preSend?.();
        return { ok: true, result: [] };
      }),
    );
    expect(await s.remote.invoke('mac', 'list', [undefined])).toMatchObject({ ok: false });
  });

  it('enforces readOnly mode by blocking all remote write ops before capability probes or RPCs while keeping read ops working', async () => {
    const invoke = vi.fn<Invoke>(async (_device, channel) => {
      if (channel === 'maker:schedule:list') return { ok: true, result: [{ id: 's1' }] };
      if (channel === 'maker:schedule:get') return { ok: true, result: { id: 's1' } };
      if (channel === 'maker:schedule:list-runs') return { ok: true, result: [{ id: 'run-1' }] };
      return { ok: true, result: { unexpected: true } };
    });
    const listDeviceDirectory = vi.fn(async () => ({
      devices: [{ deviceId: 'local', deviceName: 'Local', local: true, available: true }],
      partial: true,
    }));
    const remote = createSchedulerRemoteDeps({
      readOnly: true,
      isAvailable: () => true,
      listDevices: async () => [],
      listDeviceDirectory,
      captureAccess: () => () => {},
      invoke,
    });

    expect(remote.readOnly).toBe(true);
    expect(await remote.invoke('mac', 'list', [undefined])).toEqual({ ok: true, data: [{ id: 's1' }] });
    expect(await remote.invoke('mac', 'get', ['s1'])).toEqual({ ok: true, data: { id: 's1' } });
    expect(await remote.invoke('mac', 'list-runs', ['s1', 5])).toEqual({ ok: true, data: [{ id: 'run-1' }] });
    invoke.mockClear();

    for (const [op, args] of [
      ['create', [{ name: 'n', prompt: 'p' }]],
      ['update', ['s1', { name: 'n2', modelAgentKind: 'codex', webhookTrigger: {} }]],
      ['pause', ['s1']],
      ['resume', ['s1']],
      ['delete', ['s1']],
      ['run-now', ['s1']],
      ['webhook-restore', ['s1']],
    ] as const) {
      const result = await remote.invoke('mac', op, [...args]);
      expect(result).toMatchObject({ ok: false, code: 'REMOTE_UNSUPPORTED' });
    }
    expect(invoke).not.toHaveBeenCalled();

    const runNowInvoke = vi.fn<Invoke>(async (_device, channel) => {
      if (channel === 'maker:schedule:run-now') return { ok: true, result: { runId: 'run-42' } };
      return { ok: true, result: null };
    });
    const runNowRemote = createSchedulerRemoteDeps({
      readOnly: true,
      allowedWriteOps: ['run-now'],
      isAvailable: () => true,
      listDevices: async () => [],
      captureAccess: () => () => {},
      invoke: runNowInvoke,
    });
    expect(await runNowRemote.invoke('mac', 'run-now', ['s1'])).toEqual({ ok: true, data: { runId: 'run-42' } });
    expect(runNowInvoke).toHaveBeenCalledTimes(1);
    runNowInvoke.mockClear();
    for (const op of ['create', 'update', 'pause', 'resume', 'delete', 'webhook-restore'] as const) {
      expect(await runNowRemote.invoke('mac', op, ['s1'])).toMatchObject({ ok: false, code: 'REMOTE_UNSUPPORTED' });
    }
    expect(runNowInvoke).not.toHaveBeenCalled();
  });

  it('preserves definitive ACCESS_REVOKED, REMOTE_DISABLED, and INVOKE_TIMEOUT errors even when marked inFlight, while keeping transport drops as unknown outcomes', async () => {
    for (const [code, expected] of [
      ['ACCESS_REVOKED', 'REMOTE_ACCESS_REVOKED'],
      ['REMOTE_DISABLED', 'REMOTE_DISABLED'],
      ['INVOKE_TIMEOUT', 'REMOTE_TIMEOUT'],
    ] as const) {
      const s = setup(vi.fn<Invoke>(async () => {
        throw Object.assign(new DeviceLinkError(code, code), { inFlight: true });
      }));
      expect(await s.remote.invoke('mac', 'list', [undefined])).toMatchObject({ ok: false, code: expected });
    }

    const droppedRead = setup(vi.fn<Invoke>(async () => {
      throw Object.assign(new DeviceLinkError('NOT_CONNECTED', 'socket closed'), { inFlight: true });
    }));
    expect(await droppedRead.remote.invoke('mac', 'list', [undefined])).toMatchObject({
      ok: false,
      code: 'REMOTE_UNAVAILABLE',
    });

    const droppedWrite = setup(vi.fn<Invoke>(async () => {
      throw Object.assign(new DeviceLinkError('NOT_CONNECTED', 'socket closed'), { inFlight: true });
    }));
    expect(await droppedWrite.remote.invoke('mac', 'delete', ['s1'])).toMatchObject({
      ok: false,
      code: 'REMOTE_RESULT_UNKNOWN',
    });

    const revokedMidWrite = setup(vi.fn<Invoke>(async () => {
      throw Object.assign(new DeviceLinkError('ACCESS_REVOKED', 'revoked mid-flight'), { inFlight: true });
    }));
    expect(await revokedMidWrite.remote.invoke('mac', 'delete', ['s1'])).toMatchObject({
      ok: false,
      code: 'REMOTE_RESULT_UNKNOWN',
    });

    const timeoutMidWrite = setup(vi.fn<Invoke>(async () => {
      throw Object.assign(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out mid-flight'), { inFlight: true });
    }));
    expect(await timeoutMidWrite.remote.invoke('mac', 'run-now', ['s1'])).toMatchObject({
      ok: false,
      code: 'REMOTE_RESULT_UNKNOWN',
    });
    expect(await timeoutMidWrite.remote.invoke('mac', 'delete', ['s1'])).toMatchObject({
      ok: false,
      code: 'REMOTE_RESULT_UNKNOWN',
    });
  });
});
