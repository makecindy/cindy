import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, it, expect, vi } from 'vitest';

import {
  ScheduleConversionError,
  copyProjectScheduleToUser,
  demoteProjectScheduleToUser,
  formToProjectConfig,
  getPromoteUnsupportedFeatures,
  projectAutomationConfigPath,
  promoteScheduleToProject,
  scheduleToProjectConfig,
} from '../projectAutomationConfig';
import {
  Scheduler,
  type Clock,
  type CreateScheduleInput,
  type FireContext,
  type FireResult,
  type ListFilter,
  type Schedule,
  type ScheduleRun,
  type ScheduleRunner,
  type ScheduleStorage,
  type TransientPrecheckOutageState,
  type UpdateScheduleInput,
} from '@cindy/maker-scheduler';
import { MAKER_INVOKE } from '../../../../../main/maker-ipc/channels';
import { createScheduleOperations } from '../../../../../main/maker-ipc/scheduleOperationsCore';
import { stabilizeHookCommand } from '../../../../../main/scheduler-host/hookCommandCore';
import type { DrizzleScheduleStorage } from '../../../../../main/scheduler-host/storage';
import type { ScheduleFormState } from '../scheduleFormLogic';
import { makeFormFromSchedule } from '../../hooks/useScheduleForm';

describe('projectAutomationConfigPath', () => {
  it('posix workingDir 拼出 .cindy/automations/schedules.json', () => {
    expect(projectAutomationConfigPath('/home/user/repo')).toBe(
      '/home/user/repo/.cindy/automations/schedules.json',
    );
  });

  it('windows workingDir 用反斜杠拼接', () => {
    expect(projectAutomationConfigPath('C:\\Users\\admin\\repo\\')).toBe(
      'C:\\Users\\admin\\repo\\.cindy\\automations\\schedules.json',
    );
  });
});

function makeForm(overrides: Partial<ScheduleFormState> = {}): ScheduleFormState {
  return {
    name: 'follow-up',
    prompt: 'check the PR',
    cronExpr: '*/10 * * * *',
    intervalMs: undefined,
    timezone: 'Asia/Shanghai',
    recurring: true,
    manual: false,
    agentKind: 'claude-code',
    model: '',
    providerId: '',
    effort: '',
    fastMode: false,
    workspaceKind: 'project',
    workingDir: '/repo/project',
    useWorktree: true,
    targetSessionId: '',
    persistentSession: false,
    silentWhenIdle: false,
    preRunHookEnabled: false,
    preRunHookCommand: '',
    preRunHookTimeoutSec: '',
    notifyDesktop: true,
    notifyFeishu: false,
    ...overrides,
  } as ScheduleFormState;
}

it('includes desktop notifications in an untouched project schedule form', () => {
  const config = formToProjectConfig(makeFormFromSchedule(null), 'fixture-project-once');
  expect(config.notify).toEqual({ desktop: true, feishu: false, wecomGroup: false });
});

describe('formToProjectConfig fastMode', () => {
  it('serializes fastMode for codex and pi, omits it for claude-code (codex review)', () => {
    expect(formToProjectConfig(makeForm({ agentKind: 'codex', fastMode: true }), 'c1').fastMode).toBe(true);
    expect(formToProjectConfig(makeForm({ agentKind: 'pi', fastMode: true }), 'p1').fastMode).toBe(true);
    expect(formToProjectConfig(makeForm({ agentKind: 'claude-code', fastMode: true }), 'cc1').fastMode).toBeUndefined();
  });
});

describe('project automation model group', () => {
  it('keeps the mode when the form saves and when a schedule is promoted; script tasks have none', () => {
    expect(formToProjectConfig(makeForm({ agentKind: 'codex', model: 'gpt-saved', modelGroup: 'daily' }), 'm1').modelGroup).toBe('daily');
    expect(formToProjectConfig(makeForm({ executionMode: 'script', modelGroup: 'daily' }), 'm2').modelGroup).toBeUndefined();
    expect(scheduleToProjectConfig({ id: 's1', name: 'Daily', prompt: 'Check', cronExpr: '0 9 * * *', timezone: 'UTC',
      agentKind: 'codex', model: 'gpt-saved', modelGroup: 'daily' } as Schedule).modelGroup).toBe('daily');
  });
});

describe('project automation providerId serialization', () => {
  it('preserves the runtime location through promotion and form edits', () => {
    const route = { model: 'remote-model', providerId: 'remote-provider', agentDeviceId: 'studio' };
    const promoted = JSON.parse(JSON.stringify(scheduleToProjectConfig({
      id: 's1', name: 'n', prompt: 'p', cronExpr: '0 9 * * *', ...route,
    } as Schedule, 'daily')));
    expect(promoted).toMatchObject(route);
    const form = makeForm(route);
    expect(JSON.parse(JSON.stringify(formToProjectConfig(form, 'daily')))).toMatchObject(route);
    expect(JSON.parse(JSON.stringify(formToProjectConfig({ ...form, agentDeviceId: undefined }, 'daily'))))
      .not.toHaveProperty('agentDeviceId');
  });

  it('preserves an explicit provider from the form', () => {
    expect(formToProjectConfig(makeForm({ providerId: 'openai' }), 'auto-provider').providerId).toBe(
      'openai',
    );
    expect(formToProjectConfig(makeForm({ providerId: '' }), 'auto-default').providerId).toBeUndefined();
  });

  it('preserves an explicit provider when converting an existing schedule', async () => {
    const { scheduleToProjectConfig } = await import('../projectAutomationConfig');
    const config = scheduleToProjectConfig(
      {
        id: 's1',
        name: 'n',
        prompt: 'p',
        cronExpr: '0 9 * * *',
        providerId: 'openai',
      } as never,
      'auto-provider',
    );
    expect(config.providerId).toBe('openai');
  });
});

describe('project automation explicit Harness serialization', () => {
  it('serializes buddy inheritance for a new default task ID without retaining its old route', () => {
    const config = JSON.parse(JSON.stringify(formToProjectConfig(makeForm({
      followTeammateModel: true, agentKind: 'codex', modelAgentKind: 'codex',
      model: 'old-model', providerId: 'old-provider', modelAgentDeviceId: 'remote',
      agentDeviceId: 'remote', effort: 'high', fastMode: 'ultrafast',
    }), 'future-default-task')));
    expect(config.followTeammateModel).toBe(true);
    for (const key of ['model', 'agentKind', 'modelAgentKind', 'modelAgentDeviceId',
      'providerId', 'agentDeviceId', 'effort', 'fastMode']) expect(config).not.toHaveProperty(key);
  });

  it('preserves the selection through JSON and omits its marker when following', () => {
    const form = makeForm({ agentKind: 'pi', modelAgentKind: 'pi', model: 'test-model',
      providerId: 'custom', effort: 'medium', fastMode: true, persistentSession: true,
      targetSessionId: 'bound-codex' });
    expect(JSON.parse(JSON.stringify(formToProjectConfig(form, 'daily')))).toMatchObject({
      agentKind: 'pi', modelAgentKind: 'pi', model: 'test-model', providerId: 'custom',
      effort: 'medium', fastMode: true, persistentSession: true,
    });
    const followed = JSON.parse(JSON.stringify(formToProjectConfig({ ...form,
      agentKind: 'codex', modelAgentKind: undefined, model: '', providerId: '', effort: '', fastMode: false,
    }, 'daily')));
    expect(followed.agentKind).toBe('codex');
    expect(followed).not.toHaveProperty('modelAgentKind');
    expect(followed).not.toHaveProperty('model');
    expect(followed).not.toHaveProperty('fastMode');
  });

  it('preserves the explicit Harness when exporting an existing schedule', () => {
    const config = scheduleToProjectConfig({
      id: 's1', name: 'n', prompt: 'p', cronExpr: '0 9 * * *',
      agentKind: 'codex', modelAgentKind: 'pi', model: 'test-model', persistentSession: true,
    } as Schedule, 'daily');
    expect(JSON.parse(JSON.stringify(config))).toMatchObject({
      agentKind: 'codex', modelAgentKind: 'pi', model: 'test-model', persistentSession: true,
    });
  });
});

function makeSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'sched-1',
    name: 'Daily Review',
    prompt: 'Check repository status',
    source: 'user',
    kind: 'cron',
    cronExpr: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    manual: false,
    agentKind: 'codex',
    workspaceKind: 'project',
    workingDir: '/repo',
    useWorktree: false,
    persistentSession: false,
    silentWhenIdle: false,
    notify: { desktop: true, feishu: false },
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('schedule conversion between personal and project automation', () => {
  it('names the full-access change when a bound task is dropped, in every locale', () => {
    const localesDir = new URL('../../../../i18n/locales/', import.meta.url);
    const locales = readdirSync(localesDir);
    expect(locales).toContain('en');
    for (const locale of locales) {
      const copy = JSON.parse(readFileSync(new URL(`${locale}/common.json`, localesDir), 'utf8'));
      const fullAccess: string =
        copy.newChat.permissionSelector.modes['claude-code'].bypassPermissions.label;
      const boundTask: string = copy.scheduler.list.promote.unsupported.targetSession;
      expect(boundTask.toLowerCase(), locale).toContain(fullAccess.toLowerCase());
    }
  });

  it('detects unsupported personal-only features and cleans invalid bound acp harness', () => {
    expect(getPromoteUnsupportedFeatures(makeSchedule({
      silentWhenIdle: true,
      preRunHook: { command: 'node gate.mjs', timeoutMs: 15_000 },
      persistentSession: true,
      notify: { desktop: true, feishu: true, wecomGroup: true },
    }))).toEqual([]);

    expect(getPromoteUnsupportedFeatures(makeSchedule({
      prTrigger: { url: 'https://github.com/org/repo/pull/7', change: 'any' },
      webhookTrigger: { endpointId: 'ep-1', events: ['push'] },
      preRunPlugin: { pluginId: 'local/check', onFailure: 'skip' },
      groupDelivery: { groupId: '11111111-1111-4111-8111-111111111111', sender: 'assistant' },
      targetSessionId: 'sess-bound',
      primaryHostKey: 'public/cindy-contacts',
      jobType: 'issue-triage',
    }))).toEqual([
      'prTrigger',
      'webhookTrigger',
      'preRunPlugin',
      'groupDelivery',
      'targetSession',
      'primaryHost',
      'jobType',
    ]);

    expect(getPromoteUnsupportedFeatures(makeSchedule({
      webhookTrigger: {
        endpointId: 'ep-2',
        source: { preset: 'plugin', pluginId: 'local/events', eventType: 'created' } as never,
      },
    }))).toEqual(['pluginEventTrigger']);

    expect(scheduleToProjectConfig(makeSchedule({
      agentKind: 'claude-code',
      targetSessionId: 'sess-builtin',
      modelAgentKind: 'acp',
      providerId: 'acp-plugin:demo:codex',
      model: 'default',
    }), 'auto-acp-override')).toMatchObject({
      agentKind: 'acp',
      modelAgentKind: 'acp',
      providerId: 'acp-plugin:demo:codex',
      model: 'default',
    });

    const boundPluginNoModel = scheduleToProjectConfig(makeSchedule({
      agentKind: 'acp',
      targetSessionId: 'sess-acp',
      providerId: 'acp-plugin:demo:codex',
      modelAgentKind: undefined,
      model: undefined,
    }), 'auto-acp-nomodel');
    expect(boundPluginNoModel.agentKind).toBeUndefined();
    expect(boundPluginNoModel.modelAgentKind).toBeUndefined();
    expect(boundPluginNoModel.providerId).toBeUndefined();

    expect(scheduleToProjectConfig(makeSchedule({
      agentKind: 'acp',
      targetSessionId: 'sess-acp-builtin',
      modelAgentKind: 'codex',
      model: 'gpt-5',
      providerId: 'openai',
    }), 'auto-acp-fallback')).toMatchObject({
      agentKind: 'codex',
      modelAgentKind: 'codex',
      model: 'gpt-5',
      providerId: 'openai',
    });
  });

  it('pauses the new project automation before deleting a paused personal schedule, and rolls back if pause fails', async () => {
    const paused = makeSchedule({ status: 'paused' });
    const removeProjectAutomation = vi.fn(async () => undefined);
    const pauseSchedule = vi.fn(async () => undefined);
    const deleteSchedule = vi.fn(async () => undefined);

    await promoteScheduleToProject(paused, {
      generateId: () => 'auto-paused',
      upsertProjectAutomation: vi.fn(async () => undefined),
      removeProjectAutomation,
      listSchedules: vi.fn(async () => [
        paused,
        makeSchedule({ id: 'proj-created', source: 'project', projectConfigId: 'auto-paused' }),
      ]),
      pauseSchedule,
      deleteSchedule,
    });

    expect(pauseSchedule).toHaveBeenCalledWith('proj-created');
    expect(deleteSchedule).toHaveBeenCalledWith(paused.id);
    expect(pauseSchedule.mock.invocationCallOrder[0]).toBeLessThan(deleteSchedule.mock.invocationCallOrder[0]);
    expect(removeProjectAutomation).not.toHaveBeenCalled();

    const deleteWhenPauseFails = vi.fn();
    await expect(
      promoteScheduleToProject(paused, {
        generateId: () => 'auto-pause-fail',
        upsertProjectAutomation: vi.fn(async () => undefined),
        removeProjectAutomation,
        listSchedules: vi.fn(async () => [
          makeSchedule({ id: 'proj-new', source: 'project', projectConfigId: 'auto-pause-fail' }),
        ]),
        pauseSchedule: vi.fn().mockRejectedValue(new Error('PAUSE_ERR')),
        deleteSchedule: deleteWhenPauseFails,
      }),
    ).rejects.toMatchObject({
      name: 'ScheduleConversionError',
      code: 'PAUSE_FAILED_ROLLED_BACK',
    } satisfies Partial<ScheduleConversionError>);
    expect(removeProjectAutomation).toHaveBeenCalledWith({ workingDir: '/repo', id: 'auto-pause-fail' });
    expect(deleteWhenPauseFails).not.toHaveBeenCalled();

    await expect(
      promoteScheduleToProject(paused, {
        generateId: () => 'auto-pause-rb-fail',
        upsertProjectAutomation: vi.fn(async () => undefined),
        removeProjectAutomation: vi.fn().mockRejectedValue(new Error('RB_ERR')),
        listSchedules: vi.fn(async () => [
          makeSchedule({ id: 'proj-new2', source: 'project', projectConfigId: 'auto-pause-rb-fail' }),
        ]),
        pauseSchedule: vi.fn().mockRejectedValue(new Error('PAUSE_ERR')),
        deleteSchedule: deleteWhenPauseFails,
      }),
    ).rejects.toMatchObject({ code: 'INCOMPLETE_CONVERSION' });
    expect(deleteWhenPauseFails).not.toHaveBeenCalled();
  });

  it('prevents expired one-shot schedules from reviving while leaving already-expired copies untouched', async () => {
    const expiredNoDeadline = makeSchedule({ status: 'expired', recurring: false });
    const pauseRevivedPromote = vi.fn(async () => undefined);
    await promoteScheduleToProject(expiredNoDeadline, {
      generateId: () => 'auto-expired',
      upsertProjectAutomation: vi.fn(async () => undefined),
      removeProjectAutomation: vi.fn(),
      listSchedules: vi.fn(async () => [
        makeSchedule({ id: 'proj-revived', source: 'project', projectConfigId: 'auto-expired', status: 'active' }),
      ]),
      pauseSchedule: pauseRevivedPromote,
      deleteSchedule: vi.fn(async () => undefined),
    });
    expect(pauseRevivedPromote).toHaveBeenCalledWith('proj-revived');

    const pauseAlreadyExpiredPromote = vi.fn(async () => undefined);
    await promoteScheduleToProject(expiredNoDeadline, {
      generateId: () => 'auto-expired-2',
      upsertProjectAutomation: vi.fn(async () => undefined),
      removeProjectAutomation: vi.fn(),
      listSchedules: vi.fn(async () => [
        makeSchedule({ id: 'proj-still-expired', source: 'project', projectConfigId: 'auto-expired-2', status: 'expired' }),
      ]),
      pauseSchedule: pauseAlreadyExpiredPromote,
      deleteSchedule: vi.fn(async () => undefined),
    });
    expect(pauseAlreadyExpiredPromote).not.toHaveBeenCalled();

    const expiredProject = makeSchedule({ source: 'project', projectConfigId: 'auto-exp', status: 'expired', recurring: false });
    const pauseRevivedDemote = vi.fn(async () => undefined);
    const updateRevivedDemote = vi.fn(async (id: string, patch: UpdateScheduleInput) => makeSchedule({
      ...expiredProject,
      id,
      status: 'paused',
      ...(patch.manual !== undefined ? { manual: patch.manual } : {}),
      ...(patch.preRunHook !== undefined ? { preRunHook: patch.preRunHook ?? undefined } : {}),
    }));
    await demoteProjectScheduleToUser(expiredProject, {
      createSchedule: vi.fn(async (input) => makeSchedule({ ...expiredProject, id: 'user-revived', status: 'active', ...input })),
      pauseSchedule: pauseRevivedDemote,
      updateSchedule: updateRevivedDemote,
      deleteSchedule: vi.fn(),
      removeProjectAutomation: vi.fn(async () => undefined),
    });
    expect(pauseRevivedDemote).toHaveBeenCalledWith('user-revived');
    expect(updateRevivedDemote).toHaveBeenCalledWith('user-revived', { manual: false });

    const pauseAlreadyExpiredDemote = vi.fn(async () => undefined);
    const updateAlreadyExpiredDemote = vi.fn(async (id: string, patch: UpdateScheduleInput) => makeSchedule({
      ...expiredProject,
      id,
      status: 'expired',
      ...(patch.manual !== undefined ? { manual: patch.manual } : {}),
      ...(patch.preRunHook !== undefined ? { preRunHook: patch.preRunHook ?? undefined } : {}),
    }));
    await demoteProjectScheduleToUser(expiredProject, {
      createSchedule: vi.fn(async (input) => makeSchedule({ ...expiredProject, id: 'user-still-expired', status: 'expired', ...input })),
      pauseSchedule: pauseAlreadyExpiredDemote,
      updateSchedule: updateAlreadyExpiredDemote,
      deleteSchedule: vi.fn(),
      removeProjectAutomation: vi.fn(async () => undefined),
    });
    expect(pauseAlreadyExpiredDemote).not.toHaveBeenCalled();
    expect(updateAlreadyExpiredDemote).toHaveBeenCalledWith('user-still-expired', { manual: false });
  });

  it('keeps the new schedule intact without rolling back when deleting the original fails', async () => {
    const removeProjectAutomation = vi.fn();
    const pauseSchedule = vi.fn();
    await expect(
      promoteScheduleToProject(makeSchedule(), {
        generateId: () => 'auto-keep',
        upsertProjectAutomation: vi.fn(async () => undefined),
        removeProjectAutomation,
        listSchedules: vi.fn(async () => []),
        pauseSchedule,
        deleteSchedule: vi.fn().mockRejectedValue(new Error('REMOTE_TIMEOUT')),
      }),
    ).rejects.toMatchObject({ code: 'INCOMPLETE_CONVERSION', causeMessage: 'REMOTE_TIMEOUT' });
    expect(removeProjectAutomation).not.toHaveBeenCalled();
    expect(pauseSchedule).not.toHaveBeenCalled();

    const deleteNewUser = vi.fn();
    const updateNewUser = vi.fn();
    await expect(
      demoteProjectScheduleToUser(makeSchedule({ source: 'project', projectConfigId: 'auto-1' }), {
        createSchedule: vi.fn(async () => makeSchedule({ id: 'user-keep' })),
        pauseSchedule,
        updateSchedule: updateNewUser,
        deleteSchedule: deleteNewUser,
        removeProjectAutomation: vi.fn().mockRejectedValue(new Error('REMOVE_TIMEOUT')),
      }),
    ).rejects.toMatchObject({ code: 'INCOMPLETE_CONVERSION', causeMessage: 'REMOVE_TIMEOUT' });
    expect(deleteNewUser).not.toHaveBeenCalled();
    expect(pauseSchedule).not.toHaveBeenCalled();
    expect(updateNewUser).not.toHaveBeenCalled();
  });

  it('demotes project automation with preRunHook, silentWhenIdle, persistent targetSessionId, and paused state', async () => {
    const project = makeSchedule({
      id: 'proj-1',
      source: 'project',
      projectConfigId: 'auto-1',
      status: 'paused',
      silentWhenIdle: true,
      preRunHook: { command: 'node check.mjs', timeoutMs: 20_000 },
      persistentSession: true,
      targetSessionId: 'sess-persist',
      notify: { desktop: true, feishu: true, wecomGroup: true },
    });
    const createSchedule = vi.fn(async (input) => makeSchedule({ id: 'user-new', ...input }));
    const pauseSchedule = vi.fn(async () => undefined);
    const updateSchedule = vi.fn(async (id: string, patch: UpdateScheduleInput) => makeSchedule({
      ...project,
      id,
      status: 'paused',
      ...(patch.manual !== undefined ? { manual: patch.manual } : {}),
      ...(patch.preRunHook !== undefined ? { preRunHook: patch.preRunHook ?? undefined } : {}),
    }));
    const removeProjectAutomation = vi.fn(async () => undefined);

    await demoteProjectScheduleToUser(project, {
      createSchedule,
      pauseSchedule,
      updateSchedule,
      deleteSchedule: vi.fn(),
      removeProjectAutomation,
    });

    expect(createSchedule).toHaveBeenCalledWith(expect.objectContaining({
      silentWhenIdle: true,
      manual: true,
      preRunHook: undefined,
      persistentSession: true,
      targetSessionId: 'sess-persist',
      notify: { desktop: true, feishu: true, wecomGroup: true },
    }));
    expect(pauseSchedule).toHaveBeenCalledWith('user-new');
    expect(updateSchedule).toHaveBeenCalledWith('user-new', {
      preRunHook: { command: 'node check.mjs', timeoutMs: 20_000 },
      manual: false,
    });
    expect(removeProjectAutomation).toHaveBeenCalledWith({ workingDir: '/repo', id: 'auto-1' });
    expect(pauseSchedule.mock.invocationCallOrder[0]).toBeLessThan(
      updateSchedule.mock.invocationCallOrder[0],
    );
    expect(updateSchedule.mock.invocationCallOrder[0]).toBeLessThan(
      removeProjectAutomation.mock.invocationCallOrder[0],
    );
  });
});

class FakeClock implements Clock {
  private current: number;
  constructor(initialMs: number) {
    this.current = initialMs;
  }
  now(): number {
    return this.current;
  }
  advance(ms: number): void {
    this.current += ms;
  }
}

class IsolatedTempScheduleStorage implements ScheduleStorage {
  private readonly schedules = new Map<string, Schedule>();
  private readonly runs = new Map<string, ScheduleRun>();
  private readonly schedulesPath: string;
  private readonly runsPath: string;

  constructor(dir: string) {
    this.schedulesPath = path.join(dir, 'schedules.json');
    this.runsPath = path.join(dir, 'runs.json');
    this.flush();
  }

  private flush(): void {
    writeFileSync(this.schedulesPath, JSON.stringify([...this.schedules.values()], null, 2));
    writeFileSync(this.runsPath, JSON.stringify([...this.runs.values()], null, 2));
  }

  async list(filter?: ListFilter): Promise<Schedule[]> {
    const all = [...this.schedules.values()];
    return filter?.status ? all.filter((s) => s.status === filter.status) : all;
  }
  async listActive(): Promise<Schedule[]> {
    return [...this.schedules.values()].filter((s) => s.status === 'active');
  }
  async get(id: string): Promise<Schedule | null> {
    const s = this.schedules.get(id);
    return s ? { ...s } : null;
  }
  async insert(schedule: Schedule): Promise<Schedule> {
    this.schedules.set(schedule.id, { ...schedule });
    this.flush();
    return { ...schedule };
  }
  async update(id: string, patch: Partial<Schedule>, expected?: Schedule): Promise<Schedule | null> {
    const ex = this.schedules.get(id);
    if (!ex) return null;
    if (expected && ex.status !== expected.status) return null;
    const merged: Schedule = { ...ex, ...patch };
    this.schedules.set(id, merged);
    this.flush();
    return { ...merged };
  }
  async delete(id: string): Promise<void> {
    this.schedules.delete(id);
    this.flush();
  }
  async insertRun(run: ScheduleRun): Promise<ScheduleRun> {
    this.runs.set(run.id, { ...run });
    this.flush();
    return { ...run };
  }
  async updateRun(id: string, patch: Partial<ScheduleRun>): Promise<ScheduleRun | null> {
    const ex = this.runs.get(id);
    if (!ex) return null;
    const merged: ScheduleRun = { ...ex, ...patch };
    this.runs.set(id, merged);
    this.flush();
    return { ...merged };
  }
  async listRuns(scheduleId: string, limit = 50): Promise<ScheduleRun[]> {
    return [...this.runs.values()]
      .filter((r) => r.scheduleId === scheduleId)
      .sort((a, b) => b.firedAt - a.firedAt)
      .slice(0, limit);
  }
  async hasRunningRuns(scheduleId?: string): Promise<boolean> {
    return [...this.runs.values()].some(
      (r) => r.status === 'running' && (scheduleId === undefined || r.scheduleId === scheduleId),
    );
  }
  async hasFreshRunningRuns(scheduleId: string, staleBefore: number): Promise<boolean> {
    return [...this.runs.values()].some(
      (r) => r.scheduleId === scheduleId && r.status === 'running' && (r.heartbeatAt ?? r.firedAt) >= staleBefore,
    );
  }
  async hasUnfinishedRuns(scheduleId: string): Promise<boolean> {
    return [...this.runs.values()].some(
      (r) => r.scheduleId === scheduleId && (r.status === 'running' || r.status === 'interrupted'),
    );
  }
  async getTransientPrecheckOutageState(): Promise<TransientPrecheckOutageState> {
    return { firstUnrecoveredFiredAt: null, lastEscalatedFiredAt: null };
  }
  async deleteRun(id: string): Promise<ScheduleRun | null> {
    const ex = this.runs.get(id);
    if (!ex) return null;
    this.runs.delete(id);
    this.flush();
    return { ...ex };
  }
  async markRunningAsInterrupted(): Promise<string[]> {
    return [];
  }
  async markAllRunsRead(): Promise<number> {
    return 0;
  }
  async touchRunHeartbeats(): Promise<void> {}
  async claimDueFire(id: string, expectedNextFireAt: number, expectedUpdatedAt?: number): Promise<Schedule | null> {
    const ex = this.schedules.get(id);
    if (
      !ex ||
      ex.status !== 'active' ||
      ex.nextFireAt !== expectedNextFireAt ||
      (expectedUpdatedAt !== undefined && ex.updatedAt !== expectedUpdatedAt)
    ) {
      return null;
    }
    ex.nextFireAt = undefined;
    this.flush();
    return { ...ex };
  }
}

const DENY_HOOK_CMD = 'node -e "process.exit(1)"';

function createRealSchedulerHarness(initialMs: number, tempDirs: string[]) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'copy-hook-safe-'));
  tempDirs.push(dir);
  const storage = new IsolatedTempScheduleStorage(dir);
  const clock = new FakeClock(initialMs);
  const hookCalls: Array<{ scheduleId: string; command: string }> = [];
  const bodyCalls: Array<{ scheduleId: string; prompt: string }> = [];
  const runner: ScheduleRunner = {
    fire: vi.fn(async (schedule: Schedule, ctx: FireContext): Promise<FireResult> => {
      if (schedule.preRunHook?.command?.trim()) {
        hookCalls.push({ scheduleId: schedule.id, command: schedule.preRunHook.command });
        return { sessionId: `sess-${ctx.runId}`, skipped: true, preRunCheckSucceeded: false };
      }
      bodyCalls.push({ scheduleId: schedule.id, prompt: schedule.prompt });
      return { sessionId: `sess-${ctx.runId}`, resultText: 'ran-body' };
    }),
  };
  const scheduler = new Scheduler({ storage, runner, clock, tickIntervalMs: 60_000 });
  return { storage, clock, runner, hookCalls, bodyCalls, scheduler };
}

async function advanceDueTicks(clock: FakeClock, scheduler: Scheduler, stepMs = 60_000, count = 3) {
  for (let i = 0; i < count; i++) {
    clock.advance(stepMs);
    await scheduler.tick();
  }
}

function makeForeignProjectSchedule(now: number, overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'proj-paused-hook',
    name: 'Foreign Paused Hook',
    prompt: 'Inspect repo',
    source: 'project',
    projectConfigId: 'auto-foreign-hook',
    kind: 'cron',
    cronExpr: '* * * * *',
    timezone: 'UTC',
    recurring: true,
    manual: false,
    agentKind: 'codex',
    workspaceKind: 'project',
    workingDir: '/repo',
    useWorktree: false,
    persistentSession: false,
    silentWhenIdle: false,
    preRunHook: { command: DENY_HOOK_CMD, timeoutMs: 12_000 },
    notify: { desktop: true, feishu: false },
    status: 'paused',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('copyProjectScheduleToUser with real Scheduler', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('never runs hook or body across 3 due ticks when due before pause, pause+delete fail, create reply drops, or update fails/returns empty', async () => {
    const t0 = Date.parse('2026-12-31T02:00:00.000Z');
    const source = makeForeignProjectSchedule(t0, { intervalMs: 60_000 });

    const hBeforePause = createRealSchedulerHarness(t0, tempDirs);
    const createdCopy = await copyProjectScheduleToUser(source, {
      createSchedule: async (input) => {
        expect(input.manual).toBe(true);
        expect(input.preRunHook).toBeUndefined();
        const created = await hBeforePause.scheduler.create(input);
        await advanceDueTicks(hBeforePause.clock, hBeforePause.scheduler, 60_000, 1);
        return created;
      },
      pauseSchedule: (id) => hBeforePause.scheduler.pause(id),
      updateSchedule: (id, patch) => hBeforePause.scheduler.update(id, patch),
      deleteSchedule: (id) => hBeforePause.scheduler.delete(id),
    });
    await advanceDueTicks(hBeforePause.clock, hBeforePause.scheduler, 60_000, 3);
    expect(createdCopy.status).toBe('paused');
    expect(createdCopy.manual).toBe(false);
    expect(createdCopy.preRunHook).toEqual({ command: DENY_HOOK_CMD, timeoutMs: 12_000 });
    expect(hBeforePause.hookCalls).toHaveLength(0);
    expect(hBeforePause.bodyCalls).toHaveLength(0);
    expect(hBeforePause.runner.fire).not.toHaveBeenCalled();

    const hPauseFail = createRealSchedulerHarness(t0, tempDirs);
    let pauseFailId = '';
    await expect(
      copyProjectScheduleToUser(source, {
        createSchedule: async (input) => {
          const created = await hPauseFail.scheduler.create(input);
          pauseFailId = created.id;
          return created;
        },
        pauseSchedule: async () => { throw new Error('PAUSE_FAILED'); },
        updateSchedule: (id, patch) => hPauseFail.scheduler.update(id, patch),
        deleteSchedule: async () => { throw new Error('DELETE_FAILED'); },
      }),
    ).rejects.toMatchObject({ code: 'INCOMPLETE_CONVERSION', causeMessage: 'PAUSE_FAILED' });
    await advanceDueTicks(hPauseFail.clock, hPauseFail.scheduler, 60_000, 3);
    const leftoverPause = await hPauseFail.storage.get(pauseFailId);
    expect(leftoverPause?.manual).toBe(true);
    expect(leftoverPause?.preRunHook).toBeUndefined();
    expect(hPauseFail.hookCalls).toHaveLength(0);
    expect(hPauseFail.bodyCalls).toHaveLength(0);
    expect(hPauseFail.runner.fire).not.toHaveBeenCalled();

    const hLostReply = createRealSchedulerHarness(t0, tempDirs);
    let lostReplyId = '';
    await expect(
      copyProjectScheduleToUser(source, {
        createSchedule: async (input) => {
          const created = await hLostReply.scheduler.create(input);
          lostReplyId = created.id;
          throw new Error('CREATE_REPLY_LOST');
        },
        pauseSchedule: (id) => hLostReply.scheduler.pause(id),
        updateSchedule: (id, patch) => hLostReply.scheduler.update(id, patch),
        deleteSchedule: (id) => hLostReply.scheduler.delete(id),
      }),
    ).rejects.toThrow('CREATE_REPLY_LOST');
    await advanceDueTicks(hLostReply.clock, hLostReply.scheduler, 60_000, 3);
    const leftoverLost = await hLostReply.storage.get(lostReplyId);
    expect(leftoverLost?.manual).toBe(true);
    expect(leftoverLost?.preRunHook).toBeUndefined();
    expect(hLostReply.hookCalls).toHaveLength(0);
    expect(hLostReply.bodyCalls).toHaveLength(0);
    expect(hLostReply.runner.fire).not.toHaveBeenCalled();

    for (const mode of ['throw', 'empty', 'wrongManual', 'dropHook'] as const) {
      const hUpd = createRealSchedulerHarness(t0, tempDirs);
      let createdId = '';
      await expect(
        copyProjectScheduleToUser(source, {
          createSchedule: async (input) => {
            const created = await hUpd.scheduler.create(input);
            createdId = created.id;
            return created;
          },
          pauseSchedule: (id) => hUpd.scheduler.pause(id),
          updateSchedule: async (id, patch) => {
            if (mode === 'throw') throw new Error('UPDATE_FAILED');
            if (mode === 'empty') return undefined as unknown as Schedule;
            const current = (await hUpd.storage.get(id))!;
            if (mode === 'wrongManual') return { ...current, preRunHook: patch.preRunHook ?? undefined, manual: true };
            return { ...current, manual: false, preRunHook: undefined };
          },
          deleteSchedule: (id) => hUpd.scheduler.delete(id),
        }),
      ).rejects.toThrow();
      expect(await hUpd.storage.get(createdId)).toBeNull();
      await advanceDueTicks(hUpd.clock, hUpd.scheduler, 60_000, 3);
      expect(hUpd.hookCalls).toHaveLength(0);
      expect(hUpd.bodyCalls).toHaveLength(0);
    }

    const hUpdRollbackFail = createRealSchedulerHarness(t0, tempDirs);
    let updRbFailId = '';
    await expect(
      copyProjectScheduleToUser(source, {
        createSchedule: async (input) => {
          const created = await hUpdRollbackFail.scheduler.create(input);
          updRbFailId = created.id;
          return created;
        },
        pauseSchedule: (id) => hUpdRollbackFail.scheduler.pause(id),
        updateSchedule: async () => undefined as unknown as Schedule,
        deleteSchedule: async () => { throw new Error('ROLLBACK_DELETE_FAILED'); },
      }),
    ).rejects.toMatchObject({ code: 'INCOMPLETE_CONVERSION' });
    const leftoverUpd = await hUpdRollbackFail.storage.get(updRbFailId);
    expect(leftoverUpd?.status).toBe('paused');
    await advanceDueTicks(hUpdRollbackFail.clock, hUpdRollbackFail.scheduler, 60_000, 3);
    expect(hUpdRollbackFail.hookCalls).toHaveLength(0);
    expect(hUpdRollbackFail.bodyCalls).toHaveLength(0);
  });

  it('preserves status, hook, timeout, timing, interval, and nextFireAt for paused once, interval, and manual schedules', async () => {
    const t0 = Date.parse('2026-12-31T02:00:00.000Z');
    const h = createRealSchedulerHarness(t0, tempDirs);

    const onceOrigin = await h.scheduler.create({
      name: 'Once',
      prompt: 'One shot',
      kind: 'cron',
      cronExpr: '30 2 * * *',
      timezone: 'UTC',
      recurring: false,
      manual: false,
      agentKind: 'codex',
      workingDir: '/repo',
      useWorktree: false,
      notify: { desktop: true, feishu: false },
      preRunHook: { command: DENY_HOOK_CMD, timeoutMs: 9_000 },
    });
    const oncePaused = await h.scheduler.pause(onceOrigin.id);
    const onceCopy = await copyProjectScheduleToUser(oncePaused, {
      createSchedule: (input) => h.scheduler.create(input),
      pauseSchedule: (id) => h.scheduler.pause(id),
      updateSchedule: (id, patch) => h.scheduler.update(id, patch),
      deleteSchedule: (id) => h.scheduler.delete(id),
    });
    expect(onceCopy).toMatchObject({
      status: 'paused',
      manual: false,
      recurring: false,
      cronExpr: '30 2 * * *',
      timezone: 'UTC',
      intervalMs: undefined,
      nextFireAt: oncePaused.nextFireAt,
      preRunHook: { command: DENY_HOOK_CMD, timeoutMs: 9_000 },
    });

    const intervalOrigin = await h.scheduler.create({
      name: 'Interval',
      prompt: 'Every 5m',
      kind: 'cron',
      cronExpr: '*/5 * * * *',
      timezone: 'UTC',
      recurring: true,
      manual: false,
      intervalMs: 300_000,
      agentKind: 'codex',
      workingDir: '/repo',
      useWorktree: false,
      notify: { desktop: true, feishu: false },
      preRunHook: { command: DENY_HOOK_CMD, timeoutMs: 11_000 },
    });
    const intervalPaused = await h.scheduler.pause(intervalOrigin.id);
    const intervalCopy = await copyProjectScheduleToUser(intervalPaused, {
      createSchedule: (input) => h.scheduler.create(input),
      pauseSchedule: (id) => h.scheduler.pause(id),
      updateSchedule: (id, patch) => h.scheduler.update(id, patch),
      deleteSchedule: (id) => h.scheduler.delete(id),
    });
    expect(intervalCopy).toMatchObject({
      status: 'paused',
      manual: false,
      recurring: true,
      intervalMs: 300_000,
      nextFireAt: intervalPaused.nextFireAt,
      preRunHook: { command: DENY_HOOK_CMD, timeoutMs: 11_000 },
    });

    const manualOrigin = await h.scheduler.create({
      name: 'Manual',
      prompt: 'Manual task',
      kind: 'cron',
      cronExpr: '0 2 * * *',
      timezone: 'UTC',
      recurring: true,
      manual: true,
      agentKind: 'codex',
      workingDir: '/repo',
      useWorktree: false,
      notify: { desktop: true, feishu: false },
      preRunHook: { command: DENY_HOOK_CMD, timeoutMs: 7_000 },
    });
    const manualPaused = await h.scheduler.pause(manualOrigin.id);
    const updateSpy = vi.fn((id: string, patch: UpdateScheduleInput) => h.scheduler.update(id, patch));
    const manualCopy = await copyProjectScheduleToUser(manualPaused, {
      createSchedule: (input) => h.scheduler.create(input),
      pauseSchedule: (id) => h.scheduler.pause(id),
      updateSchedule: updateSpy,
      deleteSchedule: (id) => h.scheduler.delete(id),
    });
    expect(updateSpy).toHaveBeenCalledWith(manualCopy.id, { preRunHook: { command: DENY_HOOK_CMD, timeoutMs: 7_000 } });
    expect(manualCopy).toMatchObject({
      status: 'paused',
      manual: true,
      nextFireAt: undefined,
      preRunHook: { command: DENY_HOOK_CMD, timeoutMs: 7_000 },
    });

    await advanceDueTicks(h.clock, h.scheduler, 30 * 60_000, 3);
    expect(h.hookCalls).toHaveLength(0);
    expect(h.bodyCalls).toHaveLength(0);
  });

  it('keeps paused copy without hook paused, and clones active schedules via single create unchanged', async () => {
    const t0 = Date.parse('2026-12-31T02:00:00.000Z');
    const h = createRealSchedulerHarness(t0, tempDirs);

    const pausedNoHook = makeForeignProjectSchedule(t0, { preRunHook: undefined, intervalMs: 60_000 });
    const pausedNoHookCopy = await copyProjectScheduleToUser(pausedNoHook, {
      createSchedule: (input) => h.scheduler.create(input),
      pauseSchedule: (id) => h.scheduler.pause(id),
      updateSchedule: (id, patch) => h.scheduler.update(id, patch),
      deleteSchedule: (id) => h.scheduler.delete(id),
    });
    expect(pausedNoHookCopy.status).toBe('paused');
    expect(pausedNoHookCopy.manual).toBe(false);
    expect(pausedNoHookCopy.preRunHook).toBeUndefined();
    await advanceDueTicks(h.clock, h.scheduler, 60_000, 3);
    expect(h.bodyCalls).toHaveLength(0);

    const activeSource = makeForeignProjectSchedule(t0, { status: 'active', intervalMs: 60_000 });
    const pauseSpy = vi.fn((id: string) => h.scheduler.pause(id));
    const updateSpy = vi.fn((id: string, patch: UpdateScheduleInput) => h.scheduler.update(id, patch));
    const activeCopy = await copyProjectScheduleToUser(activeSource, {
      createSchedule: (input) => h.scheduler.create(input),
      pauseSchedule: pauseSpy,
      updateSchedule: updateSpy,
      deleteSchedule: (id) => h.scheduler.delete(id),
    });
    expect(activeCopy.status).toBe('active');
    expect(activeCopy.manual).toBe(false);
    expect(activeCopy.preRunHook).toEqual({ command: DENY_HOOK_CMD, timeoutMs: 12_000 });
    expect(pauseSpy).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
  });
});

describe('demoteProjectScheduleToUser with real Scheduler', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('never runs hook or body across 3 due ticks and keeps project original on due-before-pause, pause+delete fail, lost create reply, and update failure/empty', async () => {
    const t0 = Date.parse('2026-12-31T02:00:00.000Z');
    const source = makeForeignProjectSchedule(t0, { intervalMs: 60_000 });

    const hBeforePause = createRealSchedulerHarness(t0, tempDirs);
    const removeOk = vi.fn(async () => undefined);
    const demoted = await demoteProjectScheduleToUser(source, {
      createSchedule: async (input) => {
        expect(input.manual).toBe(true);
        expect(input.preRunHook).toBeUndefined();
        const created = await hBeforePause.scheduler.create(input);
        await advanceDueTicks(hBeforePause.clock, hBeforePause.scheduler, 60_000, 1);
        return created;
      },
      pauseSchedule: (id) => hBeforePause.scheduler.pause(id),
      updateSchedule: (id, patch) => hBeforePause.scheduler.update(id, patch),
      deleteSchedule: (id) => hBeforePause.scheduler.delete(id),
      removeProjectAutomation: removeOk,
    });
    await advanceDueTicks(hBeforePause.clock, hBeforePause.scheduler, 60_000, 3);
    expect(demoted.status).toBe('paused');
    expect(demoted.manual).toBe(false);
    expect(demoted.preRunHook).toEqual({ command: DENY_HOOK_CMD, timeoutMs: 12_000 });
    expect(removeOk).toHaveBeenCalledTimes(1);
    expect(hBeforePause.hookCalls).toHaveLength(0);
    expect(hBeforePause.bodyCalls).toHaveLength(0);
    expect(hBeforePause.runner.fire).not.toHaveBeenCalled();

    const hPauseFail = createRealSchedulerHarness(t0, tempDirs);
    const removeNotCalled1 = vi.fn();
    let pauseFailId = '';
    await expect(
      demoteProjectScheduleToUser(source, {
        createSchedule: async (input) => {
          const created = await hPauseFail.scheduler.create(input);
          pauseFailId = created.id;
          return created;
        },
        pauseSchedule: async () => { throw new Error('PAUSE_FAILED'); },
        updateSchedule: (id, patch) => hPauseFail.scheduler.update(id, patch),
        deleteSchedule: async () => { throw new Error('DELETE_FAILED'); },
        removeProjectAutomation: removeNotCalled1,
      }),
    ).rejects.toMatchObject({ code: 'INCOMPLETE_CONVERSION', causeMessage: 'PAUSE_FAILED' });
    expect(removeNotCalled1).not.toHaveBeenCalled();
    expect(source.preRunHook).toEqual({ command: DENY_HOOK_CMD, timeoutMs: 12_000 });
    const leftoverPause = await hPauseFail.storage.get(pauseFailId);
    expect(leftoverPause?.manual).toBe(true);
    expect(leftoverPause?.preRunHook).toBeUndefined();
    await advanceDueTicks(hPauseFail.clock, hPauseFail.scheduler, 60_000, 3);
    expect(hPauseFail.hookCalls).toHaveLength(0);
    expect(hPauseFail.bodyCalls).toHaveLength(0);

    const hLostReply = createRealSchedulerHarness(t0, tempDirs);
    const removeNotCalled2 = vi.fn();
    let lostReplyId = '';
    await expect(
      demoteProjectScheduleToUser(source, {
        createSchedule: async (input) => {
          const created = await hLostReply.scheduler.create(input);
          lostReplyId = created.id;
          throw new Error('CREATE_REPLY_LOST');
        },
        pauseSchedule: (id) => hLostReply.scheduler.pause(id),
        updateSchedule: (id, patch) => hLostReply.scheduler.update(id, patch),
        deleteSchedule: (id) => hLostReply.scheduler.delete(id),
        removeProjectAutomation: removeNotCalled2,
      }),
    ).rejects.toThrow('CREATE_REPLY_LOST');
    expect(removeNotCalled2).not.toHaveBeenCalled();
    expect((await hLostReply.storage.get(lostReplyId))?.manual).toBe(true);
    await advanceDueTicks(hLostReply.clock, hLostReply.scheduler, 60_000, 3);
    expect(hLostReply.hookCalls).toHaveLength(0);
    expect(hLostReply.bodyCalls).toHaveLength(0);

    for (const mode of ['throw', 'empty', 'wrongManual', 'dropHook'] as const) {
      const hUpd = createRealSchedulerHarness(t0, tempDirs);
      const removeNotCalled = vi.fn();
      let createdId = '';
      await expect(
        demoteProjectScheduleToUser(source, {
          createSchedule: async (input) => {
            const created = await hUpd.scheduler.create(input);
            createdId = created.id;
            return created;
          },
          pauseSchedule: (id) => hUpd.scheduler.pause(id),
          updateSchedule: async (id, patch) => {
            if (mode === 'throw') throw new Error('UPDATE_FAILED');
            if (mode === 'empty') return undefined as unknown as Schedule;
            const current = (await hUpd.storage.get(id))!;
            if (mode === 'wrongManual') return { ...current, preRunHook: patch.preRunHook ?? undefined, manual: true };
            return { ...current, manual: false, preRunHook: undefined };
          },
          deleteSchedule: (id) => hUpd.scheduler.delete(id),
          removeProjectAutomation: removeNotCalled,
        }),
      ).rejects.toThrow();
      expect(removeNotCalled).not.toHaveBeenCalled();
      expect(await hUpd.storage.get(createdId)).toBeNull();
      await advanceDueTicks(hUpd.clock, hUpd.scheduler, 60_000, 3);
      expect(hUpd.hookCalls).toHaveLength(0);
      expect(hUpd.bodyCalls).toHaveLength(0);
    }

    const hUpdRbFail = createRealSchedulerHarness(t0, tempDirs);
    const removeNotCalled3 = vi.fn();
    let rbFailId = '';
    await expect(
      demoteProjectScheduleToUser(source, {
        createSchedule: async (input) => {
          const created = await hUpdRbFail.scheduler.create(input);
          rbFailId = created.id;
          return created;
        },
        pauseSchedule: (id) => hUpdRbFail.scheduler.pause(id),
        updateSchedule: async () => undefined as unknown as Schedule,
        deleteSchedule: async () => { throw new Error('DELETE_FAILED'); },
        removeProjectAutomation: removeNotCalled3,
      }),
    ).rejects.toMatchObject({ code: 'INCOMPLETE_CONVERSION' });
    expect(removeNotCalled3).not.toHaveBeenCalled();
    expect((await hUpdRbFail.storage.get(rbFailId))?.status).toBe('paused');
    await advanceDueTicks(hUpdRbFail.clock, hUpdRbFail.scheduler, 60_000, 3);
    expect(hUpdRbFail.hookCalls).toHaveLength(0);
    expect(hUpdRbFail.bodyCalls).toHaveLength(0);

    const hRemoveFail = createRealSchedulerHarness(t0, tempDirs);
    let keptId = '';
    await expect(
      demoteProjectScheduleToUser(source, {
        createSchedule: async (input) => {
          const created = await hRemoveFail.scheduler.create(input);
          keptId = created.id;
          return created;
        },
        pauseSchedule: (id) => hRemoveFail.scheduler.pause(id),
        updateSchedule: (id, patch) => hRemoveFail.scheduler.update(id, patch),
        deleteSchedule: (id) => hRemoveFail.scheduler.delete(id),
        removeProjectAutomation: async () => { throw new Error('REMOVE_FAILED'); },
      }),
    ).rejects.toMatchObject({ code: 'INCOMPLETE_CONVERSION', causeMessage: 'REMOVE_FAILED' });
    const kept = await hRemoveFail.storage.get(keptId);
    expect(kept).toMatchObject({
      status: 'paused',
      manual: false,
      preRunHook: { command: DENY_HOOK_CMD, timeoutMs: 12_000 },
    });
    await advanceDueTicks(hRemoveFail.clock, hRemoveFail.scheduler, 60_000, 3);
    expect(hRemoveFail.hookCalls).toHaveLength(0);
    expect(hRemoveFail.bodyCalls).toHaveLength(0);
  });

  it('preserves once, interval, manual, and expired schedules on demote and keeps active flow unchanged', async () => {
    const t0 = Date.parse('2026-12-31T02:00:00.000Z');
    const h = createRealSchedulerHarness(t0, tempDirs);

    const oncePaused = await h.scheduler.pause((await h.scheduler.create({
      name: 'Once',
      prompt: 'One shot',
      kind: 'cron',
      cronExpr: '30 2 * * *',
      timezone: 'UTC',
      recurring: false,
      manual: false,
      agentKind: 'codex',
      workingDir: '/repo',
      useWorktree: false,
      notify: { desktop: true, feishu: false },
      preRunHook: { command: DENY_HOOK_CMD, timeoutMs: 9_000 },
    })).id);
    const onceRes = await demoteProjectScheduleToUser(
      { ...oncePaused, source: 'project', projectConfigId: 'auto-once' },
      {
        createSchedule: (input) => h.scheduler.create(input),
        pauseSchedule: (id) => h.scheduler.pause(id),
        updateSchedule: (id, patch) => h.scheduler.update(id, patch),
        deleteSchedule: (id) => h.scheduler.delete(id),
        removeProjectAutomation: vi.fn(async () => undefined),
      },
    );
    expect(onceRes).toMatchObject({
      status: 'paused',
      manual: false,
      recurring: false,
      cronExpr: '30 2 * * *',
      nextFireAt: oncePaused.nextFireAt,
      preRunHook: { command: DENY_HOOK_CMD, timeoutMs: 9_000 },
    });

    const intervalPaused = await h.scheduler.pause((await h.scheduler.create({
      name: 'Interval',
      prompt: 'Every 5m',
      kind: 'cron',
      cronExpr: '*/5 * * * *',
      timezone: 'UTC',
      recurring: true,
      manual: false,
      intervalMs: 300_000,
      agentKind: 'codex',
      workingDir: '/repo',
      useWorktree: false,
      notify: { desktop: true, feishu: false },
      preRunHook: { command: DENY_HOOK_CMD, timeoutMs: 11_000 },
    })).id);
    const intervalRes = await demoteProjectScheduleToUser(
      { ...intervalPaused, source: 'project', projectConfigId: 'auto-interval' },
      {
        createSchedule: (input) => h.scheduler.create(input),
        pauseSchedule: (id) => h.scheduler.pause(id),
        updateSchedule: (id, patch) => h.scheduler.update(id, patch),
        deleteSchedule: (id) => h.scheduler.delete(id),
        removeProjectAutomation: vi.fn(async () => undefined),
      },
    );
    expect(intervalRes).toMatchObject({
      status: 'paused',
      manual: false,
      recurring: true,
      intervalMs: 300_000,
      nextFireAt: intervalPaused.nextFireAt,
      preRunHook: { command: DENY_HOOK_CMD, timeoutMs: 11_000 },
    });

    const manualPaused = await h.scheduler.pause((await h.scheduler.create({
      name: 'Manual',
      prompt: 'Manual task',
      kind: 'cron',
      cronExpr: '0 2 * * *',
      timezone: 'UTC',
      recurring: true,
      manual: true,
      agentKind: 'codex',
      workingDir: '/repo',
      useWorktree: false,
      notify: { desktop: true, feishu: false },
      preRunHook: { command: DENY_HOOK_CMD, timeoutMs: 7_000 },
    })).id);
    const manualRes = await demoteProjectScheduleToUser(
      { ...manualPaused, source: 'project', projectConfigId: 'auto-manual' },
      {
        createSchedule: (input) => h.scheduler.create(input),
        pauseSchedule: (id) => h.scheduler.pause(id),
        updateSchedule: (id, patch) => h.scheduler.update(id, patch),
        deleteSchedule: (id) => h.scheduler.delete(id),
        removeProjectAutomation: vi.fn(async () => undefined),
      },
    );
    expect(manualRes).toMatchObject({
      status: 'paused',
      manual: true,
      nextFireAt: undefined,
      preRunHook: { command: DENY_HOOK_CMD, timeoutMs: 7_000 },
    });

    const expiredOrigin = makeForeignProjectSchedule(t0, {
      status: 'expired',
      expireAt: t0 - 1_000,
      intervalMs: 60_000,
    });
    const pauseExpiredSpy = vi.fn((id: string) => h.scheduler.pause(id));
    const expiredRes = await demoteProjectScheduleToUser(expiredOrigin, {
      createSchedule: (input) => h.scheduler.create(input),
      pauseSchedule: pauseExpiredSpy,
      updateSchedule: (id, patch) => h.scheduler.update(id, patch),
      deleteSchedule: (id) => h.scheduler.delete(id),
      removeProjectAutomation: vi.fn(async () => undefined),
    });
    expect(pauseExpiredSpy).not.toHaveBeenCalled();
    expect(expiredRes).toMatchObject({
      status: 'expired',
      manual: false,
      nextFireAt: undefined,
      preRunHook: { command: DENY_HOOK_CMD, timeoutMs: 12_000 },
    });
    expect((await h.storage.listActive()).map((s) => s.id)).not.toContain(expiredRes.id);

    await advanceDueTicks(h.clock, h.scheduler, 30 * 60_000, 3);
    expect(h.hookCalls).toHaveLength(0);
    expect(h.bodyCalls).toHaveLength(0);

    const activeSource = makeForeignProjectSchedule(t0, { status: 'active', intervalMs: 60_000 });
    const pauseActiveSpy = vi.fn((id: string) => h.scheduler.pause(id));
    const updateActiveSpy = vi.fn((id: string, patch: UpdateScheduleInput) => h.scheduler.update(id, patch));
    const activeRes = await demoteProjectScheduleToUser(activeSource, {
      createSchedule: (input) => h.scheduler.create(input),
      pauseSchedule: pauseActiveSpy,
      updateSchedule: updateActiveSpy,
      deleteSchedule: (id) => h.scheduler.delete(id),
      removeProjectAutomation: vi.fn(async () => undefined),
    });
    expect(activeRes.status).toBe('active');
    expect(activeRes.preRunHook).toEqual({ command: DENY_HOOK_CMD, timeoutMs: 12_000 });
    expect(pauseActiveSpy).not.toHaveBeenCalled();
    expect(updateActiveSpy).not.toHaveBeenCalled();
  });
});

function createHookWorkspaceFixture(tempDirs: string[]): string {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'project-hook-workspace-'));
  tempDirs.push(workDir);
  mkdirSync(path.join(workDir, 'scripts'), { recursive: true });
  writeFileSync(path.join(workDir, 'check.mjs'), 'process.exit(0);\n');
  writeFileSync(path.join(workDir, 'scripts', 'check.mjs'), 'process.exit(0);\n');
  return workDir;
}

function createRealSaveOperationDeps(h: ReturnType<typeof createRealSchedulerHarness>) {
  const ops = createScheduleOperations({
    withScheduler: (fn) => fn({
      scheduler: h.scheduler,
      storage: h.storage as unknown as DrizzleScheduleStorage,
    }),
    isRemoteInvoke: () => false,
    hookPathDeps: {
      resolveSessionWorkDir: async () => undefined,
      stabilizeCommand: async ({ command, workingDir }) => stabilizeHookCommand(command, workingDir),
    },
    broadcast: () => {},
    warn: () => {},
  });
  return {
    createSchedule: (input: CreateScheduleInput) => ops[MAKER_INVOKE.SCHEDULE_CREATE](input) as Promise<Schedule>,
    pauseSchedule: (id: string) => ops[MAKER_INVOKE.SCHEDULE_PAUSE](id),
    updateSchedule: (id: string, patch: UpdateScheduleInput) => ops[MAKER_INVOKE.SCHEDULE_UPDATE](id, patch) as Promise<Schedule>,
    deleteSchedule: (id: string) => ops[MAKER_INVOKE.SCHEDULE_DELETE](id),
  };
}

function extractSavedHookScriptPath(command: string, expectNodePrefix: boolean): string {
  const trimmed = command.trim();
  let rawPath = trimmed;
  if (expectNodePrefix) {
    const match = /^node\s+(.+)$/i.exec(trimmed);
    expect(match).not.toBeNull();
    rawPath = match![1].trim();
  }
  if (rawPath.startsWith('"') && rawPath.endsWith('"') && rawPath.length >= 2) {
    rawPath = rawPath.slice(1, -1);
  } else if (rawPath.startsWith("'") && rawPath.endsWith("'") && rawPath.length >= 2) {
    rawPath = rawPath.slice(1, -1).replace(/'\\''/g, "'");
  }
  return rawPath;
}

describe('copy and demote through real createScheduleOperations and stabilizeHookCommand', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  const matrix = [
    { command: 'node scripts/check.mjs', relScript: path.join('scripts', 'check.mjs'), expectNodePrefix: true, action: 'copy', state: 'paused' },
    { command: 'node scripts/check.mjs', relScript: path.join('scripts', 'check.mjs'), expectNodePrefix: true, action: 'copy', state: 'expired' },
    { command: 'node scripts/check.mjs', relScript: path.join('scripts', 'check.mjs'), expectNodePrefix: true, action: 'demote', state: 'paused' },
    { command: 'node scripts/check.mjs', relScript: path.join('scripts', 'check.mjs'), expectNodePrefix: true, action: 'demote', state: 'expired' },
    { command: './check.mjs', relScript: 'check.mjs', expectNodePrefix: false, action: 'copy', state: 'paused' },
    { command: './check.mjs', relScript: 'check.mjs', expectNodePrefix: false, action: 'copy', state: 'expired' },
    { command: './check.mjs', relScript: 'check.mjs', expectNodePrefix: false, action: 'demote', state: 'paused' },
    { command: './check.mjs', relScript: 'check.mjs', expectNodePrefix: false, action: 'demote', state: 'expired' },
  ] as const;

  it.each(matrix)(
    'preserves stabilized hook command, status, timeout, and timing for $action of $state schedule with "$command"',
    async ({ command, relScript, expectNodePrefix, action, state }) => {
      const t0 = Date.parse('2026-12-31T02:00:00.000Z');
      const workDir = createHookWorkspaceFixture(tempDirs);
      const h = createRealSchedulerHarness(t0, tempDirs);
      const ops = createRealSaveOperationDeps(h);
      const source = makeForeignProjectSchedule(t0, {
        workingDir: workDir,
        status: state,
        expireAt: state === 'expired' ? t0 - 1_000 : undefined,
        intervalMs: 60_000,
        cronExpr: '*/5 * * * *',
        timezone: 'UTC',
        recurring: true,
        manual: false,
        preRunHook: { command, timeoutMs: 12_000 },
      });

      const events: string[] = [];
      let createdId = '';
      const trackedDeps = {
        createSchedule: async (input: CreateScheduleInput) => {
          const created = await ops.createSchedule(input);
          createdId = created.id;
          events.push('create:done');
          return created;
        },
        pauseSchedule: async (id: string) => {
          const paused = await ops.pauseSchedule(id);
          events.push('pause:done');
          return paused;
        },
        updateSchedule: async (id: string, patch: UpdateScheduleInput) => {
          const updated = await ops.updateSchedule(id, patch);
          events.push('update:done');
          return updated;
        },
        deleteSchedule: (id: string) => ops.deleteSchedule(id),
      };

      const removeProjectAutomation = vi.fn(async () => {
        const persistedBeforeRemove = await h.storage.get(createdId);
        expect(persistedBeforeRemove?.status).toBe(state);
        expect(persistedBeforeRemove?.preRunHook?.command?.trim()).toBeTruthy();
        events.push('remove:done');
      });

      const saved = action === 'copy'
        ? await copyProjectScheduleToUser(source, trackedDeps)
        : await demoteProjectScheduleToUser(source, { ...trackedDeps, removeProjectAutomation });

      expect(saved.status).toBe(state);
      expect(saved.status).not.toBe('active');
      expect(saved.preRunHook?.command).toBeTruthy();
      const savedScriptPath = extractSavedHookScriptPath(saved.preRunHook!.command, expectNodePrefix);
      if (expectNodePrefix || process.platform !== 'win32') {
        expect(path.isAbsolute(savedScriptPath)).toBe(true);
      }
      expect(path.resolve(workDir, savedScriptPath)).toBe(path.resolve(workDir, relScript));
      expect(saved.preRunHook?.timeoutMs).toBe(12_000);
      expect(saved.manual).toBe(false);
      expect(saved.intervalMs).toBe(60_000);
      expect(saved.cronExpr).toBe('*/5 * * * *');
      expect(saved.timezone).toBe('UTC');
      expect(saved.recurring).toBe(true);

      const stored = await h.storage.get(saved.id);
      expect(stored?.status).toBe(state);
      expect(stored?.preRunHook).toEqual(saved.preRunHook);

      if (action === 'demote') {
        expect(removeProjectAutomation).toHaveBeenCalledTimes(1);
        expect(removeProjectAutomation).toHaveBeenCalledWith({ workingDir: workDir, id: source.projectConfigId });
        expect(events.indexOf('update:done')).toBeGreaterThan(-1);
        expect(events.indexOf('remove:done')).toBeGreaterThan(events.indexOf('update:done'));
      }
      expect(h.hookCalls).toHaveLength(0);
      expect(h.bodyCalls).toHaveLength(0);
    },
  );

  it('preserves stabilized relative hook command when timeoutMs is omitted', async () => {
    const t0 = Date.parse('2026-12-31T02:00:00.000Z');
    const workDir = createHookWorkspaceFixture(tempDirs);
    const h = createRealSchedulerHarness(t0, tempDirs);
    const ops = createRealSaveOperationDeps(h);
    const source = makeForeignProjectSchedule(t0, {
      workingDir: workDir,
      status: 'paused',
      intervalMs: 60_000,
      cronExpr: '*/10 * * * *',
      timezone: 'UTC',
      recurring: true,
      manual: false,
      preRunHook: { command: 'node scripts/check.mjs' },
    });

    const saved = await copyProjectScheduleToUser(source, ops);
    expect(saved.status).toBe('paused');
    expect(saved.preRunHook?.command).toBeTruthy();
    const savedScriptPath = extractSavedHookScriptPath(saved.preRunHook!.command, true);
    expect(path.isAbsolute(savedScriptPath)).toBe(true);
    expect(path.resolve(workDir, savedScriptPath)).toBe(path.resolve(workDir, 'scripts', 'check.mjs'));
    expect(saved.preRunHook?.timeoutMs).toBeUndefined();
    expect(saved.manual).toBe(false);
    expect(saved.intervalMs).toBe(60_000);
    expect(saved.cronExpr).toBe('*/10 * * * *');
    expect(saved.recurring).toBe(true);
    expect(h.hookCalls).toHaveLength(0);
    expect(h.bodyCalls).toHaveLength(0);
  });

  it.each([
    { action: 'copy', label: 'empty', returnedCommand: '' },
    { action: 'copy', label: 'whitespace', returnedCommand: '   \t\n  ' },
    { action: 'demote', label: 'empty', returnedCommand: '' },
    { action: 'demote', label: 'whitespace', returnedCommand: '   \t\n  ' },
  ] as const)(
    'rolls back the copy and keeps the original when $action save returns $label hook command',
    async ({ action, returnedCommand }) => {
      const t0 = Date.parse('2026-12-31T02:00:00.000Z');
      const workDir = createHookWorkspaceFixture(tempDirs);
      const h = createRealSchedulerHarness(t0, tempDirs);
      const ops = createRealSaveOperationDeps(h);
      const source = makeForeignProjectSchedule(t0, {
        workingDir: workDir,
        status: 'paused',
        intervalMs: 60_000,
        preRunHook: { command: 'node scripts/check.mjs', timeoutMs: 12_000 },
      });

      let createdId = '';
      const removeProjectAutomation = vi.fn(async () => undefined);
      const deps = {
        createSchedule: async (input: CreateScheduleInput) => {
          const created = await ops.createSchedule(input);
          createdId = created.id;
          return created;
        },
        pauseSchedule: (id: string) => ops.pauseSchedule(id),
        updateSchedule: async (id: string, patch: UpdateScheduleInput) => {
          const saved = await ops.updateSchedule(id, patch);
          return {
            ...saved,
            preRunHook: { command: returnedCommand, timeoutMs: saved.preRunHook?.timeoutMs },
          };
        },
        deleteSchedule: (id: string) => ops.deleteSchedule(id),
      };

      const call = action === 'copy'
        ? copyProjectScheduleToUser(source, deps)
        : demoteProjectScheduleToUser(source, { ...deps, removeProjectAutomation });

      await expect(call).rejects.toThrow();
      expect(createdId).not.toBe('');
      expect(await h.storage.get(createdId)).toBeNull();
      if (action === 'demote') {
        expect(removeProjectAutomation).not.toHaveBeenCalled();
      }
      expect(h.hookCalls).toHaveLength(0);
      expect(h.bodyCalls).toHaveLength(0);
    },
  );
});
