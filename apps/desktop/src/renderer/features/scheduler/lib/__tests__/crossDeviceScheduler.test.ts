// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act, renderHook } from '@testing-library/react';
import { DeviceLinkError, InvokeScheduler, resolveInvokePriority } from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schedule } from '@cindy/maker-scheduler';

import {
  loadDeviceScope,
  persistDeviceScope,
  resolveEffectiveDeviceScope,
} from '../deviceScopeStorage';
import { makeFormFromSchedule, useScheduleForm } from '../../hooks/useScheduleForm';
import {
  buildScheduleInput,
  sanitizeDuplicateFormValues,
  type ScheduleFormState,
} from '../scheduleFormLogic';
import { flattenVisualScheduleKeys } from '../../components/TaskListPane';
import {
  pruneDisallowedRemoteBuckets,
  pruneDisallowedRemoteRefs,
  reconcileRemoteFullScheduleCache,
  resolveCachedRemoteFullSchedule,
  selectAggregatedRemoteDevices,
} from '../../hooks/useMultiDeviceSchedules';
import {
  collectActionableUnreadRuns,
  markScopedSchedulesRead,
} from '../../hooks/useScheduleUnreadRunCounts';
import {
  ALL_SCHEDULE_DEVICES,
  LOCAL_SCHEDULE_DEVICE,
  createScheduleOnDevice,
  deleteScheduleOnDevice,
  listScheduleRunsOnDevice,
  listSchedulesOnDevice,
  pauseScheduleOnDevice,
  resumeScheduleOnDevice,
  runNowScheduleOnDevice,
  scheduleItemKey,
  updateScheduleOnDevice,
  type ScopedSchedule,
} from '../schedulerTransport';

describe('deviceScopeStorage', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it('defaults to local when nothing is persisted', () => {
    expect(loadDeviceScope()).toBe(LOCAL_SCHEDULE_DEVICE);
  });

  it('persists and restores user-selected device scope', () => {
    persistDeviceScope(ALL_SCHEDULE_DEVICES);
    expect(loadDeviceScope()).toBe(ALL_SCHEDULE_DEVICES);

    persistDeviceScope('dev-mac-1');
    expect(loadDeviceScope()).toBe('dev-mac-1');
  });

  it('keeps persisted remote scope while device directory is still loading', () => {
    expect(resolveEffectiveDeviceScope('dev-mac-1', new Set(), false)).toBe('dev-mac-1');
    expect(resolveEffectiveDeviceScope(ALL_SCHEDULE_DEVICES, new Set(), false)).toBe(
      ALL_SCHEDULE_DEVICES,
    );
  });

  it('falls back to local once directory settles without the saved device', () => {
    expect(resolveEffectiveDeviceScope('dev-mac-1', new Set(), true)).toBe(LOCAL_SCHEDULE_DEVICE);
    expect(resolveEffectiveDeviceScope(ALL_SCHEDULE_DEVICES, new Set(), true)).toBe(
      LOCAL_SCHEDULE_DEVICE,
    );
    expect(resolveEffectiveDeviceScope('dev-mac-1', new Set(['dev-mac-2']), true)).toBe(
      LOCAL_SCHEDULE_DEVICE,
    );
  });

  it('preserves valid remote scope and all-devices scope when peers exist', () => {
    const peers = new Set(['dev-mac-1', 'dev-linux-2']);
    expect(resolveEffectiveDeviceScope('dev-mac-1', peers, true)).toBe('dev-mac-1');
    expect(resolveEffectiveDeviceScope(ALL_SCHEDULE_DEVICES, peers, true)).toBe(
      ALL_SCHEDULE_DEVICES,
    );
  });
});

describe('schedulerTransport', () => {
  const invoke = vi.fn();
  const localScheduleApi = {
    list: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    runNow: vi.fn(),
    listRuns: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    window.electronAPI = {
      maker: { schedule: localScheduleApi },
      deviceLink: { invoke },
    } as unknown as typeof window.electronAPI;
  });

  it('produces isolated composite keys per device', () => {
    expect(scheduleItemKey(null, 's1')).toBe('local:s1');
    expect(scheduleItemKey(undefined, 's1')).toBe('local:s1');
    expect(scheduleItemKey('dev-a', 's1')).toBe('dev-a:s1');
    expect(scheduleItemKey('dev-b', 's1')).not.toBe(scheduleItemKey('dev-a', 's1'));
  });

  it('routes local calls to window.electronAPI.maker.schedule', async () => {
    localScheduleApi.list.mockResolvedValue([{ id: 's1' }]);
    localScheduleApi.create.mockResolvedValue({ id: 's2' });
    localScheduleApi.update.mockResolvedValue({ id: 's2', name: 'Renamed' });
    localScheduleApi.listRuns.mockResolvedValue([{ id: 'r1' }]);

    expect(await listSchedulesOnDevice(null)).toEqual([{ id: 's1' }]);
    expect(await createScheduleOnDevice(null, { name: 'New' } as never)).toEqual({ id: 's2' });
    expect(await updateScheduleOnDevice(null, 's2', { name: 'Renamed' })).toEqual({
      id: 's2',
      name: 'Renamed',
    });
    await pauseScheduleOnDevice(null, 's2');
    await resumeScheduleOnDevice(null, 's2');
    await runNowScheduleOnDevice(null, 's2');
    await deleteScheduleOnDevice(null, 's2');
    expect(await listScheduleRunsOnDevice(null, 's2', 20)).toEqual([{ id: 'r1' }]);

    expect(invoke).not.toHaveBeenCalled();
    expect(localScheduleApi.pause).toHaveBeenCalledWith('s2');
    expect(localScheduleApi.resume).toHaveBeenCalledWith('s2');
    expect(localScheduleApi.runNow).toHaveBeenCalledWith('s2');
    expect(localScheduleApi.delete).toHaveBeenCalledWith('s2');
    expect(localScheduleApi.listRuns).toHaveBeenCalledWith('s2', 20);
  });

  it('sends an explicit clear across JSON when moving a model back to its automation host', async () => {
    await updateScheduleOnDevice('dev-a', 'rs2', {
      model: 'same-model', modelAgentDeviceId: '', agentDeviceId: undefined,
    });
    expect(JSON.parse(JSON.stringify(invoke.mock.calls[0]))).toEqual([
      'dev-a', 'maker:schedule:update', ['rs2', { model: 'same-model', modelAgentDeviceId: '', agentDeviceId: null }],
    ]);
  });

  it('sends explicit clears across JSON for an unbound conversation and a cleared model group', async () => {
    const bound = { targetSessionId: 'worker-a', modelGroup: 'daily' };
    await updateScheduleOnDevice('dev-a', 'rs-clear', {
      name: 'Renamed', targetSessionId: undefined, modelGroup: undefined,
    }, bound);
    await updateScheduleOnDevice('dev-a', 'rs-keep', { name: 'Renamed' });
    await updateScheduleOnDevice('dev-a', 'rs-replace', { targetSessionId: 'worker-b', modelGroup: 'weekly' });
    const wire = invoke.mock.calls.map((call) => JSON.parse(JSON.stringify(call))[2][1]);
    expect(wire[0]).toEqual({ name: 'Renamed', targetSessionId: null, modelGroup: null });
    expect(wire[1]).toEqual({ name: 'Renamed' });
    expect(wire[2]).toEqual({ targetSessionId: 'worker-b', modelGroup: 'weekly' });
  });

  it.each(['follow', 'reselect'] as const)('clears a remote bound model group when choosing %s', async (choice) => {
    const configured = {
      modelAgentKind: 'codex' as const, model: 'saved-model', providerId: 'openai', modelAgentDeviceId: '',
      effort: 'high', fastMode: false,
    };
    const saved: Schedule = {
      id: 'rs-model-group', name: 'Bound', prompt: 'Run checks', kind: 'cron',
      cronExpr: '0 9 * * *', timezone: 'UTC', recurring: true, manual: false,
      agentKind: 'codex', modelGroup: 'daily', targetSessionId: 'worker-a',
      workspaceKind: 'dialogue', useWorktree: false, persistentSession: false,
      notify: { desktop: false, feishu: false }, status: 'active', createdAt: 1, updatedAt: 1,
      ...(choice === 'reselect' ? configured : {}),
    };
    const { result } = renderHook(() => useScheduleForm(saved));
    act(() => {
      result.current.selectModelConfiguration(choice === 'follow' ? null : {
        agentKind: 'codex', model: 'saved-model', providerId: 'openai',
        modelAgentDeviceId: '', effort: 'high', fastMode: false,
      });
    });
    expect(result.current.form.modelGroup).toBeUndefined();
    await updateScheduleOnDevice('dev-a', saved.id, result.current.toInput(), saved);
    const [device, channel, [id, wire]] = JSON.parse(JSON.stringify(invoke.mock.calls[0]));
    expect([device, channel, id]).toEqual(['dev-a', 'maker:schedule:update', saved.id]);
    expect(wire).toHaveProperty('modelGroup', null);
    expect(wire).toHaveProperty('targetSessionId', 'worker-a');
  });

  it('sends a null targetSessionId over the wire when the real form switches a bound automation to a fresh run', async () => {
    const saved: Schedule = {
      id: 'rs-unbind', name: 'Bound', prompt: 'Run checks', kind: 'cron',
      cronExpr: '0 9 * * *', timezone: 'UTC', recurring: true, manual: false,
      agentKind: 'codex', targetSessionId: 'worker-a',
      workspaceKind: 'dialogue', useWorktree: false, persistentSession: false,
      notify: { desktop: false, feishu: false }, status: 'active', createdAt: 1, updatedAt: 1,
    };
    const { result } = renderHook(() => useScheduleForm(saved));
    act(() => { result.current.setRunMode('fresh'); });
    const input = result.current.toInput();
    expect(Object.prototype.hasOwnProperty.call(input, 'targetSessionId')).toBe(true);
    expect(input.targetSessionId).toBeUndefined();
    await updateScheduleOnDevice('dev-a', saved.id, input, saved);
    const wire = JSON.parse(JSON.stringify(invoke.mock.calls[0]))[2][1];
    expect(wire).toHaveProperty('targetSessionId', null);
    expect(buildScheduleInput(makeFormFromSchedule(saved))).toHaveProperty('targetSessionId', 'worker-a');
  });

  const modelKeys = ['model', 'providerId', 'modelAgentKind', 'modelAgentDeviceId', 'effort'] as const;
  const concreteModel: Schedule = {
    id: 'rs-follow', name: 'Bound', prompt: 'Run checks', kind: 'cron',
    cronExpr: '0 9 * * *', timezone: 'UTC', recurring: true, manual: false,
    agentKind: 'codex', targetSessionId: 'worker-a', model: 'saved-model', providerId: 'openai',
    modelAgentKind: 'codex', modelAgentDeviceId: 'peer-device', effort: 'high', fastMode: false,
    workspaceKind: 'dialogue', useWorktree: false, persistentSession: false,
    notify: { desktop: false, feishu: false }, status: 'active', createdAt: 1, updatedAt: 1,
  };
  const wireOf = () => JSON.parse(JSON.stringify(invoke.mock.calls[0]))[2][1] as Record<string, unknown>;

  it('clears the concrete remote model route when the real form switches back to following', async () => {
    const { result } = renderHook(() => useScheduleForm(concreteModel));
    act(() => { result.current.selectModelConfiguration(null); });
    await updateScheduleOnDevice('dev-a', concreteModel.id, result.current.toInput(), concreteModel);
    const wire = wireOf();
    for (const key of modelKeys) expect(wire).toHaveProperty(key, null);
    expect(wire).toHaveProperty('targetSessionId', 'worker-a');
  });

  it.each([true, 'ultrafast'] as const)('turns off an explicit speed of %s when returning to the task', async (fastMode) => {
    const original = { ...concreteModel, fastMode };
    const { result } = renderHook(() => useScheduleForm(original));
    act(() => { result.current.selectModelConfiguration(null); });
    await updateScheduleOnDevice('dev-a', original.id, result.current.toInput(), original);
    expect(wireOf()).toMatchObject({ fastMode: false, targetSessionId: 'worker-a' });
  });

  it('preserves the selected speed on rename without writing a default for a task that was already following', async () => {
    const original = { ...concreteModel, fastMode: true };
    const { result } = renderHook(() => useScheduleForm(original));
    act(() => { result.current.setField('name', 'Renamed'); });
    await updateScheduleOnDevice('dev-a', original.id, result.current.toInput(), original);
    expect(wireOf().fastMode).toBe(true);
    invoke.mockClear();
    await updateScheduleOnDevice('dev-a', original.id, { name: 'Again', model: undefined, fastMode: undefined }, {});
    expect(wireOf()).not.toHaveProperty('fastMode');
  });

  it('keeps the model route when only renaming or reselecting the same model', async () => {
    const { result } = renderHook(() => useScheduleForm(concreteModel));
    act(() => { result.current.setField('name', 'Renamed'); });
    await updateScheduleOnDevice('dev-a', concreteModel.id, result.current.toInput(), concreteModel);
    for (const key of modelKeys) expect(wireOf()[key]).not.toBeNull();
    invoke.mockClear();
    act(() => { result.current.selectModelConfiguration({ agentKind: 'codex', model: 'saved-model', providerId: 'openai',
      modelAgentDeviceId: 'peer-device', effort: 'high', fastMode: false }); });
    await updateScheduleOnDevice('dev-a', concreteModel.id, result.current.toInput(), concreteModel);
    const wire = wireOf();
    expect(wire).toMatchObject({ model: 'saved-model', providerId: 'openai', modelAgentKind: 'codex' });
    for (const key of modelKeys) expect(wire[key]).not.toBeNull();
  });

  it('does not clear a model route the opened automation never had', async () => {
    const opened = { ...concreteModel, model: undefined, providerId: undefined, modelAgentKind: undefined,
      modelAgentDeviceId: undefined, effort: undefined };
    const { result } = renderHook(() => useScheduleForm(opened));
    act(() => { result.current.setField('name', 'Renamed'); });
    await updateScheduleOnDevice('dev-a', opened.id, result.current.toInput(), opened);
    for (const key of modelKeys) expect(wireOf()).not.toHaveProperty(key, null);
  });

  const hooked: Schedule = {
    ...concreteModel, id: 'rs-hook', targetSessionId: undefined, modelAgentKind: undefined, modelAgentDeviceId: undefined,
    preRunHook: { command: 'node check.mjs', timeoutMs: 5_000 },
  };

  it.each(['disable', 'plugin'] as const)('clears the remote pre-run script when the real form chooses %s', async (choice) => {
    const { result } = renderHook(() => useScheduleForm(hooked));
    act(() => {
      if (choice === 'disable') result.current.setField('preRunHookEnabled', false);
      else {
        result.current.setField('preRunSource', 'plugin');
        result.current.setField('preRunPluginId', 'gate');
      }
    });
    await updateScheduleOnDevice('dev-a', hooked.id, result.current.toInput(), hooked);
    expect(wireOf()).toHaveProperty('preRunHook', null);
  });

  it('keeps the remote pre-run script when only renaming', async () => {
    const { result } = renderHook(() => useScheduleForm(hooked));
    act(() => { result.current.setField('name', 'Renamed'); });
    await updateScheduleOnDevice('dev-a', hooked.id, result.current.toInput(), hooked);
    expect(wireOf()).toMatchObject({ name: 'Renamed', preRunHook: hooked.preRunHook });
  });

  it('clears the remote script config when the real form switches back to running an agent', async () => {
    const scripted: Schedule = {
      ...hooked, preRunHook: undefined, executionMode: 'script', workspaceKind: 'project', workingDir: '/repo',
      scriptConfig: { command: 'node job.mjs', capabilities: [] },
    };
    const { result } = renderHook(() => useScheduleForm(scripted));
    act(() => { result.current.setField('executionMode', 'agent'); });
    await updateScheduleOnDevice('dev-a', scripted.id, result.current.toInput(), scripted);
    expect(wireOf()).toMatchObject({ executionMode: 'agent', scriptConfig: null });
  });

  it('clears a legacy remote agent device when the real form switches to script only', async () => {
    const placed: Schedule = {
      ...hooked, agentDeviceId: 'studio', workspaceKind: 'project', workingDir: '/repo',
    };
    const { result } = renderHook(() => useScheduleForm(placed));
    act(() => {
      result.current.setField('executionMode', 'script');
      result.current.setField('scriptCommand', 'node job.mjs');
    });
    await updateScheduleOnDevice('dev-a', placed.id, result.current.toInput(), placed);
    expect(wireOf()).toMatchObject({ executionMode: 'script', agentDeviceId: null });
  });

  it('never sends clears for fields the remote peer did not return', async () => {
    const opened: Schedule = { ...hooked, preRunHook: undefined };
    const { result } = renderHook(() => useScheduleForm(opened));
    await updateScheduleOnDevice('dev-a', opened.id, result.current.toInput(), opened);
    for (const key of ['preRunHook', 'scriptConfig', 'agentDeviceId']) expect(wireOf()).not.toHaveProperty(key);
  });

  it('routes remote calls over deviceLink.invoke with summaryOnly and full CRUD channels', async () => {
    invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:list') return [{ id: 'rs1' }];
      if (channel === 'maker:schedule:create') return { id: 'rs2' };
      if (channel === 'maker:schedule:update') return { id: 'rs2', name: 'Updated' };
      if (channel === 'maker:schedule:list-runs') return [{ id: 'rr1' }];
      return {};
    });

    expect(await listSchedulesOnDevice('dev-a', { summaryOnly: true })).toEqual([{ id: 'rs1' }]);
    expect(await createScheduleOnDevice('dev-a', { name: 'Remote' } as never)).toEqual({
      id: 'rs2',
    });
    expect(await updateScheduleOnDevice('dev-a', 'rs2', { name: 'Updated' })).toEqual({
      id: 'rs2',
      name: 'Updated',
    });
    await pauseScheduleOnDevice('dev-a', 'rs2');
    await resumeScheduleOnDevice('dev-a', 'rs2');
    await runNowScheduleOnDevice('dev-a', 'rs2');
    await deleteScheduleOnDevice('dev-a', 'rs2');
    expect(await listScheduleRunsOnDevice('dev-a', 'rs2', 30)).toEqual([{ id: 'rr1' }]);

    expect(localScheduleApi.list).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith('dev-a', 'maker:schedule:list', [null, { summaryOnly: true }]);
    expect(invoke).toHaveBeenCalledWith('dev-a', 'maker:schedule:create', [{ name: 'Remote' }]);
    expect(invoke).toHaveBeenCalledWith('dev-a', 'maker:schedule:update', [
      'rs2',
      { name: 'Updated' },
    ]);
    expect(invoke).toHaveBeenCalledWith('dev-a', 'maker:schedule:pause', ['rs2']);
    expect(invoke).toHaveBeenCalledWith('dev-a', 'maker:schedule:resume', ['rs2']);
    expect(invoke).toHaveBeenCalledWith('dev-a', 'maker:schedule:run-now', ['rs2']);
    expect(invoke).toHaveBeenCalledWith('dev-a', 'maker:schedule:delete', ['rs2']);
    expect(invoke).toHaveBeenCalledWith('dev-a', 'maker:schedule:list-runs', ['rs2', 30]);
  });

  it('turns off requested desktop notifications only when a remote computer does not support them', async () => {
    invoke
      .mockRejectedValueOnce(new Error("Agent 'claude-code' is not registered"))
      .mockResolvedValueOnce({ supportsScheduleDesktopNotification: false })
      .mockResolvedValueOnce({ id: 'created-host' });
    await expect(createScheduleOnDevice('host-1', {
      name: 'Host job', agentKind: 'claude-code', notify: { desktop: true, feishu: false },
    } as never)).resolves.toEqual({ id: 'created-host' });
    expect(invoke.mock.calls[1]).toEqual(['host-1', 'maker:get-capabilities', ['codex'], { background: false }]);
    expect(invoke.mock.calls[2]).toEqual(['host-1', 'maker:schedule:create', [
      expect.objectContaining({ notify: { desktop: false, feishu: false } }),
    ]]);

    invoke.mockReset();
    invoke
      .mockResolvedValueOnce({ supportsScheduleDesktopNotification: true })
      .mockResolvedValueOnce({ id: 'created-desktop' });
    await createScheduleOnDevice('desktop-1', {
      name: 'Desktop job', agentKind: 'codex', notify: { desktop: true, feishu: false },
    } as never);
    expect(invoke.mock.calls[1][2][0]).toMatchObject({ notify: { desktop: true } });

    invoke.mockReset();
    invoke
      .mockRejectedValueOnce(new Error('capabilities probe failed'))
      .mockResolvedValueOnce({ id: 'created-legacy' });
    await expect(createScheduleOnDevice('legacy-1', {
      name: 'Legacy job', agentKind: 'pi', notify: { desktop: true, feishu: false },
    } as never)).resolves.toEqual({ id: 'created-legacy' });
    expect(invoke.mock.calls[1][2][0]).toMatchObject({ notify: { desktop: true } });
  });

  it('probes desktop notification support outside the background queue during relay connectivity checks', async () => {
    const created: Array<Record<string, unknown>> = [];
    const invoke = vi.fn(async (
      _deviceId: string,
      channel: string,
      args: unknown[],
      scheduling?: { background?: boolean },
    ) => {
      if (resolveInvokePriority(channel, scheduling?.background, args) === 'background') {
        throw new Error('[BACKPRESSURE] background refresh paused while checking relay connectivity');
      }
      if (channel === 'maker:get-capabilities') return { supportsScheduleDesktopNotification: false };
      if (channel === 'maker:schedule:create') {
        const input = args[0] as { notify?: { desktop?: boolean } };
        if (input.notify?.desktop) {
          throw new Error('[INVALID_PARAMS] This Host does not yet support desktop notifications in scheduled tasks.');
        }
        created.push(input as Record<string, unknown>);
        return { id: 'created-connectivity-check', ...(input as object) };
      }
      throw new Error(`unexpected channel ${channel}`);
    });
    window.electronAPI = {
      maker: { schedule: localScheduleApi },
      deviceLink: { invoke },
    } as unknown as typeof window.electronAPI;
    await expect(createScheduleOnDevice('host-1', {
      name: 'Host job', agentKind: 'codex', notify: { desktop: true, feishu: false },
    } as never)).resolves.toMatchObject({ id: 'created-connectivity-check' });
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ notify: { desktop: false } });
  });

  it('saves on a remote Host while background capability reads fill the invoke queue', async () => {
    vi.useFakeTimers();
    const scheduler = new InvokeScheduler();
    let releaseBlockers!: () => void;
    const blockersGate = new Promise<void>((resolve) => { releaseBlockers = resolve; });
    try {
      const created: Array<Record<string, unknown>> = [];
      const invoke = vi.fn(async (
        deviceId: string,
        channel: string,
        args: unknown[],
        scheduling?: { background?: boolean },
      ) => {
        if (channel === 'maker:get-capabilities') {
          return scheduler.run(
            deviceId,
            resolveInvokePriority(channel, scheduling?.background, args),
            30_000,
            async () => ({ supportsScheduleDesktopNotification: false }),
          );
        }
        if (channel === 'maker:schedule:create') {
          const input = args[0] as { notify?: { desktop?: boolean } };
          if (input.notify?.desktop) {
            throw new Error('[INVALID_PARAMS] This Host does not yet support desktop notifications in scheduled tasks.');
          }
          created.push(input as Record<string, unknown>);
          return { id: 'created-busy-host', ...(input as object) };
        }
        throw new Error(`unexpected channel ${channel}`);
      });
      window.electronAPI = {
        maker: { schedule: localScheduleApi },
        deviceLink: { invoke },
      } as unknown as typeof window.electronAPI;
      const blockingReads = Array.from({ length: 4 }, () =>
        scheduler.run('host-busy', 'background', 30_000, () => blockersGate));
      const saving = createScheduleOnDevice('host-busy', {
        name: 'Host job', agentKind: 'codex', notify: { desktop: true, feishu: false },
      } as never).then(
        (schedule) => ({ schedule, error: undefined }),
        (error: unknown) => ({ schedule: undefined, error }),
      );
      await vi.advanceTimersByTimeAsync(4_100);
      const outcome = await saving;
      expect(outcome.error).toBeUndefined();
      expect(outcome.schedule).toMatchObject({ id: 'created-busy-host' });
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({ notify: { desktop: false } });
      releaseBlockers();
      await Promise.all(blockingReads);
    } finally {
      scheduler.clear(new DeviceLinkError('NOT_CONNECTED', 'test cleanup'));
      releaseBlockers();
      vi.useRealTimers();
    }
  });
});

describe('sanitizeDuplicateFormValues', () => {
  const baseForm: ScheduleFormState = {
    name: 'PR Watch',
    prompt: 'Check open PRs',
    executionMode: 'agent',
    scriptCommand: '',
    scriptTimeoutSec: '',
    scriptCapabilities: [],
    cronExpr: '*/20 * * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    manual: false,
    webhookEnabled: true,
    webhookEvents: 'pull_request',
    webhookPreset: 'plugin',
    webhookSigned: true,
    webhookFormat: '',
    agentKind: 'codex',
    model: 'gpt-5.4',
    providerId: 'openai',
    agentDeviceId: 'dev-a',
    modelAgentDeviceId: 'dev-a',
    modelGroup: 'fast',
    effort: 'high',
    fastMode: false,
    workspaceKind: 'project',
    workingDir: 'D:\\workspace\\pr-watch',
    useWorktree: true,
    targetSessionId: 'sess-bound-1',
    persistentSession: true,
    silentWhenIdle: false,
    preRunHookEnabled: true,
    preRunHookCommand: 'bash precheck.sh',
    preRunHookTimeoutSec: '30',
    preRunSource: 'script',
    preRunPluginId: 'plugin-guard',
    preRunPluginOnFailure: 'skip',
    notifyDesktop: true,
    notifyFeishu: false,
  };

  it('unbinds targetSessionId while keeping machine fields on same-device copy', () => {
    const res = sanitizeDuplicateFormValues(baseForm, 'PR Watch (Copy)', false);
    expect(res.name).toBe('PR Watch (Copy)');
    expect(res.targetSessionId).toBe('');
    expect(res.workingDir).toBe('D:\\workspace\\pr-watch');
    expect(res.model).toBe('gpt-5.4');
    expect(res.preRunHookCommand).toBe('bash precheck.sh');
  });

  it('strips all machine-bound fields on cross-device copy while keeping core automation config', () => {
    const res = sanitizeDuplicateFormValues(baseForm, 'PR Watch (Copy)', true);
    expect(res.name).toBe('PR Watch (Copy)');
    expect(res.prompt).toBe('Check open PRs');
    expect(res.cronExpr).toBe('*/20 * * * *');
    expect(res.preRunHookCommand).toBe('bash precheck.sh');
    expect(res.targetSessionId).toBe('');
    expect(res.workingDir).toBe('');
    expect(res.useWorktree).toBe(false);
    expect(res.model).toBe('');
    expect(res.providerId).toBe('');
    expect(res.effort).toBe('');
    expect(res.agentDeviceId).toBe('');
    expect(res.modelAgentDeviceId).toBeUndefined();
    expect(res.modelGroup).toBeUndefined();
    expect(res.preRunPluginId).toBe('');
    expect(res.webhookEnabled).toBe(false);
  });
});

describe('flattenVisualScheduleKeys', () => {
  const makeItem = (
    id: string,
    workingDir: string,
    opts: Partial<Schedule> = {},
  ): ScopedSchedule => ({
    key: scheduleItemKey(null, id),
    deviceId: null,
    deviceName: null,
    deviceOnline: true,
    devicePlatform: 'darwin',
    schedule: {
      id,
      name: id,
      prompt: 'p',
      kind: 'cron',
      cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      recurring: true,
      manual: false,
      agentKind: 'codex',
      workspaceKind: 'project',
      workingDir,
      useWorktree: false,
      notify: { desktop: true, feishu: false },
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      ...opts,
    },
  });

  it('matches TaskListPane grouped visual order instead of flat recency order', () => {
    window.electronAPI = { platform: 'darwin' } as unknown as typeof window.electronAPI;
    const items = [
      makeItem('a-user', '/repos/a', { lastFiredAt: 300, source: 'user' }),
      makeItem('b-user', '/repos/b', { lastFiredAt: 200, source: 'user' }),
      makeItem('a-proj', '/repos/a', { lastFiredAt: 100, source: 'project' }),
    ];
    expect(flattenVisualScheduleKeys(items, false)).toEqual([
      'local:a-proj',
      'local:a-user',
      'local:b-user',
    ]);
  });
});

describe('scheduler i18n key completeness invariant', () => {
  function walkTsFiles(dir: string, out: string[] = []): string[] {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '__tests__') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkTsFiles(full, out);
      else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
    }
    return out;
  }

  function lookupKey(obj: Record<string, unknown>, dotted: string): unknown {
    return dotted.split('.').reduce<unknown>((cur, seg) => {
      if (cur && typeof cur === 'object' && seg in (cur as Record<string, unknown>)) {
        return (cur as Record<string, unknown>)[seg];
      }
      return undefined;
    }, obj);
  }

  function hasTranslation(obj: Record<string, unknown>, dotted: string): boolean {
    return (
      typeof lookupKey(obj, dotted) === 'string' ||
      typeof lookupKey(obj, `${dotted}_other`) === 'string' ||
      typeof lookupKey(obj, `${dotted}_one`) === 'string'
    );
  }

  it('every static t("scheduler.*") key in scheduler source exists in both en and zh-CN', () => {
    const schedulerRoot = path.resolve(__dirname, '../..');
    const localesRoot = path.resolve(schedulerRoot, '../../i18n/locales');
    const en = JSON.parse(fs.readFileSync(path.join(localesRoot, 'en/common.json'), 'utf8')) as Record<string, unknown>;
    const zh = JSON.parse(fs.readFileSync(path.join(localesRoot, 'zh-CN/common.json'), 'utf8')) as Record<string, unknown>;

    const missing: string[] = [];
    const keyRe = /\bt\(\s*['"](scheduler\.[a-zA-Z0-9_.-]+)['"]/g;
    for (const file of walkTsFiles(schedulerRoot)) {
      const src = fs.readFileSync(file, 'utf8');
      for (const match of src.matchAll(keyRe)) {
        const key = match[1]!;
        if (!hasTranslation(en, key) || !hasTranslation(zh, key)) {
          missing.push(`${path.relative(schedulerRoot, file)}: ${key}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});

describe('markScopedSchedulesRead failure accounting', () => {
  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  const makeScoped = (deviceId: string | null, id: string): ScopedSchedule => ({
    key: scheduleItemKey(deviceId, id),
    deviceId,
    deviceName: deviceId ? 'Studio' : null,
    deviceOnline: true,
    devicePlatform: 'darwin',
    schedule: {
      id,
      name: id,
      prompt: 'p',
      kind: 'cron',
      cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      recurring: true,
      manual: false,
      agentKind: 'codex',
      workspaceKind: 'dialogue',
      workingDir: '',
      useWorktree: false,
      notify: { desktop: true, feishu: false },
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
    },
  });

  it('counts rejected device run fetches as failures instead of hiding partial or total failures', async () => {
    const markRunRead = vi.fn(async () => undefined);
    const listSidebarIndexRuns = vi.fn(async () => ({
      runs: [
        {
          runId: 'local-run-1',
          scheduleId: 'sched-local',
          status: 'success',
          firedAt: 100,
          readAt: null,
        },
      ],
    }));
    const invoke = vi.fn(async () => {
      throw new Error('device timeout');
    });
    window.electronAPI = {
      maker: { schedule: { markRunRead, listSidebarIndexRuns } },
      deviceLink: { invoke },
    } as unknown as typeof window.electronAPI;

    const localItem = makeScoped(null, 'sched-local');
    const remoteItem = makeScoped('studio', 'sched-remote');
    const unread = new Map<string, number>([
      [localItem.key, 1],
      [remoteItem.key, 1],
    ]);

    await expect(markScopedSchedulesRead([localItem, remoteItem], unread)).resolves.toEqual({
      processed: 1,
      failed: 1,
    });
    await expect(markScopedSchedulesRead([remoteItem], unread)).resolves.toEqual({
      processed: 0,
      failed: 1,
    });
  });
});

describe('reconcileRemoteFullScheduleCache', () => {
  const makeSchedule = (id: string, updatedAt: number, extra: Record<string, unknown> = {}): Schedule =>
    ({
      id,
      name: id,
      prompt: `prompt-${id}`,
      kind: 'cron',
      cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      recurring: true,
      manual: false,
      agentKind: 'codex',
      workspaceKind: 'dialogue',
      workingDir: '',
      useWorktree: false,
      notify: { desktop: true, feishu: false },
      status: 'active',
      createdAt: 1,
      updatedAt,
      ...extra,
    }) as Schedule;

  it('evicts disappeared schedules for the refreshed device while preserving other devices', () => {
    const cache = new Map<string, Map<string, Schedule>>();
    reconcileRemoteFullScheduleCache(cache, 'studio', [
      makeSchedule('s1', 10),
      makeSchedule('s2', 10),
    ]);
    reconcileRemoteFullScheduleCache(cache, 'mini', [makeSchedule('m1', 10)]);
    expect([...(cache.get('studio')?.keys() ?? [])]).toEqual(['s1', 's2']);

    reconcileRemoteFullScheduleCache(cache, 'studio', [
      makeSchedule('s1', 20, { summaryOnly: true }),
    ]);
    expect(cache.has('studio')).toBe(false);
    expect([...(cache.get('mini')?.keys() ?? [])]).toEqual(['m1']);
  });

  it('resolves fresh cached full schedule for offline summary duplication and rejects stale/uncached summaries', () => {
    const cache = new Map<string, Map<string, Schedule>>();
    const full = makeSchedule('s1', 100, { prompt: 'full remote prompt' });
    reconcileRemoteFullScheduleCache(cache, 'studio', [full]);

    const sameVersionSummary = makeSchedule('s1', 100, { prompt: '', summaryOnly: true });
    expect(resolveCachedRemoteFullSchedule(cache, 'studio', sameVersionSummary)).toBe(full);

    const staleSummary = makeSchedule('s1', 200, { prompt: '', summaryOnly: true });
    expect(resolveCachedRemoteFullSchedule(cache, 'studio', staleSummary)).toBeNull();

    const uncachedSummary = makeSchedule('s2', 100, { prompt: '', summaryOnly: true });
    expect(resolveCachedRemoteFullSchedule(cache, 'studio', uncachedSummary)).toBeNull();

    expect(resolveCachedRemoteFullSchedule(cache, null, uncachedSummary)).toBe(uncachedSummary);
    expect(resolveCachedRemoteFullSchedule(cache, 'studio', full)).toBe(full);
  });

  it('excludes revoked devices from aggregated remote lists and evicts their buckets, full caches, and in-flight seqs', () => {
    const devices = [
      { deviceId: 'studio', revoked: false },
      { deviceId: 'revoked-mac', revoked: true },
      { deviceId: 'offline-mini', revoked: false },
    ];
    expect(selectAggregatedRemoteDevices(devices, ALL_SCHEDULE_DEVICES).map((d) => d.deviceId)).toEqual([
      'studio',
      'offline-mini',
    ]);
    expect(selectAggregatedRemoteDevices(devices, 'revoked-mac')).toEqual([]);
    expect(selectAggregatedRemoteDevices(devices, 'offline-mini').map((d) => d.deviceId)).toEqual([
      'offline-mini',
    ]);
    expect(selectAggregatedRemoteDevices(devices, LOCAL_SCHEDULE_DEVICE)).toEqual([]);

    const buckets = {
      studio: { schedules: [makeSchedule('s1', 1)] },
      'revoked-mac': { schedules: [makeSchedule('r1', 1)] },
      'removed-win': { schedules: [makeSchedule('w1', 1)] },
    };
    const fullCache = new Map<string, Map<string, Schedule>>([
      ['studio', new Map([['s1', makeSchedule('s1', 1)]])],
      ['revoked-mac', new Map([['r1', makeSchedule('r1', 1)]])],
      ['removed-win', new Map([['w1', makeSchedule('w1', 1)]])],
    ]);
    const seqByDevice = new Map<string, number>([
      ['studio', 2],
      ['revoked-mac', 3],
      ['removed-win', 4],
    ]);
    const isAllowed = (id: string) => id === 'studio';

    pruneDisallowedRemoteRefs(fullCache, seqByDevice, isAllowed);
    const prunedBuckets = pruneDisallowedRemoteBuckets(buckets, isAllowed);

    expect(Object.keys(prunedBuckets)).toEqual(['studio']);
    expect([...fullCache.keys()]).toEqual(['studio']);
    expect(seqByDevice.get('studio')).toBe(2);
    expect(seqByDevice.get('revoked-mac')).toBe(4);
    expect(seqByDevice.get('removed-win')).toBe(5);
    expect(pruneDisallowedRemoteBuckets(prunedBuckets, isAllowed)).toBe(prunedBuckets);
  });
});

describe('collectActionableUnreadRuns', () => {
  it('excludes hidden schedules, already-read runs, and failures recovered by a later success', () => {
    const visible = new Set(['s1', 's2']);
    const makeRun = (
      runId: string,
      scheduleId: string,
      status: 'success' | 'failed',
      firedAt: number,
      readAt?: number,
    ) => ({
      runId,
      scheduleId,
      scheduleName: scheduleId,
      scheduleStatus: 'active' as const,
      sessionId: `sess-${runId}`,
      status,
      firedAt,
      finishedAt: firedAt + 10,
      ...(readAt !== undefined ? { readAt } : {}),
      silenced: false,
    });
    const runs = [
      makeRun('r-old-err', 's1', 'failed', 100),
      makeRun('r-new-ok', 's1', 'success', 200),
      makeRun('r-active-err', 's2', 'failed', 150),
      makeRun('r-read-ok', 's2', 'success', 120, 130),
      makeRun('r-hidden', 's3', 'success', 300),
    ];

    expect(collectActionableUnreadRuns(runs, visible).map((r) => r.runId)).toEqual([
      'r-new-ok',
      'r-active-err',
    ]);
  });
});
