import { readFileSync, readdirSync } from 'node:fs';

import { describe, it, expect, vi } from 'vitest';

import {
  ScheduleConversionError,
  demoteProjectScheduleToUser,
  formToProjectConfig,
  getPromoteUnsupportedFeatures,
  projectAutomationConfigPath,
  promoteScheduleToProject,
  scheduleToProjectConfig,
} from '../projectAutomationConfig';
import type { Schedule } from '@cindy/maker-scheduler';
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
    await demoteProjectScheduleToUser(expiredProject, {
      createSchedule: vi.fn(async () => makeSchedule({ id: 'user-revived', status: 'active' })),
      pauseSchedule: pauseRevivedDemote,
      deleteSchedule: vi.fn(),
      removeProjectAutomation: vi.fn(async () => undefined),
    });
    expect(pauseRevivedDemote).toHaveBeenCalledWith('user-revived');

    const pauseAlreadyExpiredDemote = vi.fn(async () => undefined);
    await demoteProjectScheduleToUser(expiredProject, {
      createSchedule: vi.fn(async () => makeSchedule({ id: 'user-still-expired', status: 'expired' })),
      pauseSchedule: pauseAlreadyExpiredDemote,
      deleteSchedule: vi.fn(),
      removeProjectAutomation: vi.fn(async () => undefined),
    });
    expect(pauseAlreadyExpiredDemote).not.toHaveBeenCalled();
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
    await expect(
      demoteProjectScheduleToUser(makeSchedule({ source: 'project', projectConfigId: 'auto-1' }), {
        createSchedule: vi.fn(async () => makeSchedule({ id: 'user-keep' })),
        pauseSchedule,
        deleteSchedule: deleteNewUser,
        removeProjectAutomation: vi.fn().mockRejectedValue(new Error('REMOVE_TIMEOUT')),
      }),
    ).rejects.toMatchObject({ code: 'INCOMPLETE_CONVERSION', causeMessage: 'REMOVE_TIMEOUT' });
    expect(deleteNewUser).not.toHaveBeenCalled();
    expect(pauseSchedule).not.toHaveBeenCalled();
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
    const removeProjectAutomation = vi.fn(async () => undefined);

    await demoteProjectScheduleToUser(project, {
      createSchedule,
      pauseSchedule,
      deleteSchedule: vi.fn(),
      removeProjectAutomation,
    });

    expect(createSchedule).toHaveBeenCalledWith(expect.objectContaining({
      silentWhenIdle: true,
      preRunHook: { command: 'node check.mjs', timeoutMs: 20_000 },
      persistentSession: true,
      targetSessionId: 'sess-persist',
      notify: { desktop: true, feishu: true, wecomGroup: true },
    }));
    expect(pauseSchedule).toHaveBeenCalledWith('user-new');
    expect(removeProjectAutomation).toHaveBeenCalledWith({ workingDir: '/repo', id: 'auto-1' });
    expect(pauseSchedule.mock.invocationCallOrder[0]).toBeLessThan(
      removeProjectAutomation.mock.invocationCallOrder[0],
    );
  });
});
