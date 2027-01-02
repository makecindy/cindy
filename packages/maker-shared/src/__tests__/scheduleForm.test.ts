import { afterEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import {
  formatScheduleDeadline,
  parseScheduleDeadline,
  resolveSystemTimezone,
  applyMobileTemplateParams,
  applyScheduleWireCompat,
  ScheduleModelSelectionUnsupportedError,
  SchedulePreRunHookUnsupportedError,
  applyTemplateToMobileScheduleDraft,
  buildMobileScheduleInput,
  buildOnceScheduleTiming,
  createMobileScheduleDraft,
  createTemplateParamDefaults,
  deriveMobileScheduleSessionMode,
  MOBILE_SCHEDULE_PENDING_SESSION_ID,
  resolveMobileScheduleBinding,
  suggestOnceRescheduleTime,
  updateDraftAgentKind,
  updateDraftBoundSessionId,
  updateDraftCronExpr,
  updateDraftIntervalMinutes,
  updateDraftRunMode,
  updateDraftSessionMode,
  updateDraftTimezone,
  validateTemplateParamValues,
  validateMobileScheduleDraft,
} from '../scheduleForm.js';
import type { RemoteSchedule, RemoteScheduleTemplate } from '../scheduleTypes.js';

function schedule(patch: Partial<RemoteSchedule> = {}): RemoteSchedule {
  return {
    id: 'sched-1',
    name: '桌面巡检',
    prompt: '检查项目状态',
    kind: 'cron',
    cronExpr: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    manual: false,
    agentKind: 'claude-code',
    workspaceKind: 'project',
    workingDir: '/repo/xdt-maker',
    useWorktree: false,
    persistentSession: false,
    notify: { desktop: true, feishu: false },
    status: 'active',
    ...patch,
  };
}

describe('mobile schedule form model', () => {
  it('round-trips and clears the deadline without losing timestamp precision', () => {
    const expireAt = new Date(2027, 2, 4, 15, 6, 27, 123).getTime();
    expect(formatScheduleDeadline(expireAt)).toBe('2027-03-04T15:06');
    expect(parseScheduleDeadline('2027-03-04T15:06', expireAt)).toBe(expireAt);
    expect(parseScheduleDeadline('', expireAt)).toBeNull();
    expect(parseScheduleDeadline('2027-03-05 16:07', expireAt))
      .toBe(new Date(2027, 2, 5, 16, 7).getTime());
    expect(formatScheduleDeadline(new Date(expireAt).toISOString())).toBe('2027-03-04T15:06');
  });

  it.each(['2027-02-30T10:00', '2027-03-04T25:00', '2027-03-04', 'invalid'])(
    'rejects an invalid deadline before submission: %s', (deadline) => {
      expect(parseScheduleDeadline(deadline)).toBeNaN();
    },
  );
  it('preserves the shared route when a template keeps the same Harness', () => {
    const route = { agentKind: 'claude-code' as const, modelAgentKind: 'claude-code' as const,
      model: 'remote-model', providerId: 'remote-provider', modelAgentDeviceId: 'shared:owner' };
    const draft = createMobileScheduleDraft(schedule(route));
    const selected = applyTemplateToMobileScheduleDraft(draft, { id: 'same', name: 'Same Harness',
      description: '', category: 'custom', source: 'user', agentKind: route.agentKind });
    expect(JSON.parse(JSON.stringify(buildMobileScheduleInput(selected)))).toMatchObject(route);
  });

  it.each([
    { model: 'local-model' },
    { providerId: 'local-provider' },
  ])('does not inherit shared fields into a partial local template %j', (override) => {
    const draft = createMobileScheduleDraft(schedule({ modelAgentKind: 'claude-code',
      model: 'remote-model', providerId: 'remote-provider', modelAgentDeviceId: 'shared:owner' }));
    const selected = applyTemplateToMobileScheduleDraft(draft, { id: 'local', name: 'Local route',
      description: '', category: 'custom', source: 'user', ...override });
    expect(selected).toMatchObject({ ...override, modelAgentDeviceId: '' });
    expect(selected.model).not.toBe('remote-model');
    expect(selected.providerId).not.toBe('remote-provider');
  });

  it('builds a desktop-compatible create input for recurring project schedules', () => {
    const draft = createMobileScheduleDraft(null, { fallbackWorkingDir: '/repo/xdt-maker' });
    const input = buildMobileScheduleInput({
      ...draft,
      name: '移动端巡检',
      prompt: '每天检查 PR 状态',
      intervalMinutes: '15',
      effort: 'medium',
    });

    expect(input).toMatchObject({
      name: '移动端巡检',
      prompt: '每天检查 PR 状态',
      kind: 'cron',
      cronExpr: '*/15 * * * *',
      timezone: resolveSystemTimezone(),
      recurring: true,
      manual: false,
      intervalMs: 900_000,
      agentKind: 'claude-code',
      workspaceKind: 'project',
      workingDir: '/repo/xdt-maker',
      useWorktree: false,
      effort: 'medium',
      notify: { desktop: true, feishu: false },
    });
  });

  describe('system timezone resolution', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each(['Asia/Seoul', 'America/New_York'])(
      'defaults new drafts to runtime system timezone %s',
      (systemZone) => {
        vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
          locale: 'en-US',
          calendar: 'gregory',
          numberingSystem: 'latn',
          timeZone: systemZone,
        });
        expect(resolveSystemTimezone()).toBe(systemZone);
        expect(createMobileScheduleDraft(null).timezone).toBe(systemZone);
      },
    );

    it('falls back to UTC when runtime timezone is empty or throws', () => {
      vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
        locale: 'en-US',
        calendar: 'gregory',
        numberingSystem: 'latn',
        timeZone: '   ',
      });
      expect(resolveSystemTimezone()).toBe('UTC');
      expect(createMobileScheduleDraft(null).timezone).toBe('UTC');
    });

    it('preserves existing schedule timezone regardless of current system timezone', () => {
      vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
        locale: 'en-US',
        calendar: 'gregory',
        numberingSystem: 'latn',
        timeZone: 'America/New_York',
      });
      const existing = createMobileScheduleDraft(schedule({ timezone: 'Asia/Shanghai' }));
      expect(existing.timezone).toBe('Asia/Shanghai');

      const missingZone = createMobileScheduleDraft(schedule({ timezone: '' }));
      expect(missingZone.timezone).toBe('America/New_York');
    });

    it('keeps draft timezone when applying a template without timezone and honors explicit template timezone', () => {
      vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
        locale: 'en-US',
        calendar: 'gregory',
        numberingSystem: 'latn',
        timeZone: 'Asia/Seoul',
      });
      const base = createMobileScheduleDraft(null);
      const fromBuiltin = applyTemplateToMobileScheduleDraft(base, {
        id: 'nightly-test-heal',
        name: 'Nightly',
        description: '',
        category: 'dev-automation',
        source: 'builtin',
        prompt: 'run tests',
        cronExpr: '0 2 * * *',
      });
      expect(fromBuiltin.timezone).toBe('Asia/Seoul');

      const fromExplicit = applyTemplateToMobileScheduleDraft(base, {
        id: 'custom-tz',
        name: 'Custom',
        description: '',
        category: 'custom',
        source: 'user',
        prompt: 'run tests',
        cronExpr: '0 2 * * *',
        timezone: 'Europe/London',
      });
      expect(fromExplicit.timezone).toBe('Europe/London');
    });
  });

  it('preserves hidden desktop-only schedule semantics when editing', () => {
    const draft = createMobileScheduleDraft(schedule({
      targetSessionId: 'session-1',
      persistentSession: true,
      silentWhenIdle: true,
      intervalMs: 3_600_000,
      notify: { desktop: false, feishu: true },
    }));
    const input = buildMobileScheduleInput({ ...draft, name: '更新后的巡检' });

    expect(draft.intervalMinutes).toBe('60');
    expect(input).toMatchObject({
      name: '更新后的巡检',
      targetSessionId: 'session-1',
      persistentSession: true,
      silentWhenIdle: true,
      notify: { desktop: false, feishu: true },
    });
  });

  it('clears intervalMs with a serializable null that survives the JSON wire', () => {
    const edited = createMobileScheduleDraft(schedule({ intervalMs: 900_000 }));

    const cleared = buildMobileScheduleInput(updateDraftIntervalMinutes(edited, ''));
    expect(cleared.intervalMs).toBeNull();

    const manual = buildMobileScheduleInput({ ...edited, runMode: 'manual', intervalMinutes: '' });
    expect(manual.intervalMs).toBeNull();

    const wire = JSON.parse(JSON.stringify(cleared)) as Record<string, unknown>;
    expect(hasOwn(wire, 'intervalMs')).toBe(true);
    expect(wire.intervalMs).toBeNull();

    const kept = buildMobileScheduleInput({ ...edited, intervalMinutes: '15' });
    expect(kept.intervalMs).toBe(15 * 60_000);
  });

  it('downgrades the null clear to key omission for hosts without the capability', () => {
    const edited = createMobileScheduleDraft(schedule({ intervalMs: 900_000 }));
    const cleared = buildMobileScheduleInput(updateDraftIntervalMinutes(edited, ''));

    const legacy = applyScheduleWireCompat(cleared, { supportsIntervalNullClear: false });
    expect(hasOwn(legacy, 'intervalMs')).toBe(false);
    expect(legacy.cronExpr).toBe(cleared.cronExpr);

    expect(applyScheduleWireCompat(cleared, { supportsIntervalNullClear: true })).toBe(cleared);

    const kept = buildMobileScheduleInput({ ...edited, intervalMinutes: '15' });
    expect(applyScheduleWireCompat(kept, { supportsIntervalNullClear: false })).toBe(kept);
  });

  it('preserves a form-inexpressible interval unless the user explicitly touches it', () => {
    const draft = createMobileScheduleDraft(schedule({ intervalMs: 90 * 60_000 }));
    expect(draft.intervalMinutes).toBe('');
    expect(draft.sourceIntervalMs).toBe(90 * 60_000);

    const nonMinuteDraft = createMobileScheduleDraft(schedule({ intervalMs: 7.5 * 60_000 }));
    expect(nonMinuteDraft.intervalMinutes).toBe('');
    expect(nonMinuteDraft.sourceIntervalMs).toBe(7.5 * 60_000);

    const untouched = buildMobileScheduleInput({ ...draft, prompt: 'new prompt' });
    expect(untouched.intervalMs).toBe(90 * 60_000);

    const clearedDraft = updateDraftIntervalMinutes(draft, '');
    expect(clearedDraft.intervalMinutesTouched).toBe(true);
    const cleared = buildMobileScheduleInput(clearedDraft);
    expect(cleared.intervalMs).toBeNull();

    const manualRoundTrip = updateDraftRunMode(updateDraftRunMode(draft, 'manual'), 'recurring');
    expect(buildMobileScheduleInput(manualRoundTrip).intervalMs).toBeNull();

    const cronEdited = buildMobileScheduleInput(updateDraftCronExpr(draft, '30 8 * * *'));
    expect(cronEdited.intervalMs).toBeNull();
    expect(cronEdited.cronExpr).toBe('30 8 * * *');
    expect(
      buildMobileScheduleInput(updateDraftTimezone(draft, 'America/New_York')).intervalMs,
    ).toBeNull();
  });

  it.each([90_000, 84_000])('preserves a sub-minute interval when only other fields are edited: %sms', (intervalMs) => {
    const draft = createMobileScheduleDraft(schedule({ intervalMs }));
    expect(draft.intervalMinutes).toBe('');
    expect(draft.sourceIntervalMs).toBe(intervalMs);

    const untouched = buildMobileScheduleInput({ ...draft, prompt: 'new prompt' });
    expect(untouched.intervalMs).toBe(intervalMs);
  });

  it('writes an explicit false when mobile disables WeCom group notifications', () => {
    const draft = createMobileScheduleDraft(schedule({
      notify: { desktop: true, feishu: false, wecomGroup: true },
    }));
    const input = buildMobileScheduleInput({ ...draft, notifyWecomGroup: false });

    expect(input.notify).toEqual({
      desktop: true,
      feishu: false,
      wecomGroup: false,
    });
  });

  it('matches desktop heartbeat update semantics for bound sessions', () => {
    const draft = createMobileScheduleDraft(schedule({
      agentKind: 'codex',
      model: '',
      effort: '',
      fastMode: true,
      targetSessionId: 'session-1',
      persistentSession: false,
      useWorktree: true,
    }));
    const input = buildMobileScheduleInput(draft);

    expect(input.targetSessionId).toBe('session-1');
    expect(input.useWorktree).toBe(false);
    expect(hasOwn(input, 'workingDir')).toBe(false);
    expect(hasOwn(input, 'model')).toBe(true);
    expect(hasOwn(input, 'effort')).toBe(true);
    expect(input.model).toBeUndefined();
    expect(input.effort).toBeUndefined();
    expect(hasOwn(input, 'fastMode')).toBe(false);
  });

  it('derives and switches fresh / persistent / bound session modes', () => {
    const draft = {
      ...createMobileScheduleDraft(null),
      name: 'Bound',
      prompt: 'run',
      workspaceKind: 'project' as const,
      workingDir: '/repo/xdt-maker',
      useWorktree: true,
    };

    expect(deriveMobileScheduleSessionMode(draft)).toBe('fresh');

    const pending = updateDraftSessionMode(draft, 'bound');
    expect(deriveMobileScheduleSessionMode(pending)).toBe('bound');
    expect(pending).toMatchObject({
      persistentSession: false,
      targetSessionId: MOBILE_SCHEDULE_PENDING_SESSION_ID,
      useWorktree: false,
    });
    expect(validateMobileScheduleDraft(pending)).toMatchObject({ field: 'targetSessionId' });

    const selected = updateDraftBoundSessionId({ ...pending, useWorktree: true }, 'session-1');
    expect(selected).toMatchObject({
      persistentSession: false,
      targetSessionId: 'session-1',
      useWorktree: false,
    });
    expect(validateMobileScheduleDraft(selected)).toBeNull();

    const persistent = updateDraftSessionMode(selected, 'persistent');
    expect(deriveMobileScheduleSessionMode(persistent)).toBe('persistent');
    expect(persistent).toMatchObject({
      persistentSession: true,
      targetSessionId: 'session-1',
    });

    const fresh = updateDraftSessionMode(persistent, 'fresh');
    expect(deriveMobileScheduleSessionMode(fresh)).toBe('fresh');
    expect(fresh).toMatchObject({
      persistentSession: false,
      targetSessionId: '',
    });
  });

  it('keeps codex fast mode explicit and clears it when switching back to Claude', () => {
    const draft = updateDraftAgentKind(createMobileScheduleDraft(null), 'codex');
    expect(draft.model).toBe('');
    const input = buildMobileScheduleInput({ ...draft, name: 'Codex', prompt: 'run', fastMode: true });
    expect(input).toMatchObject({ agentKind: 'codex', fastMode: true });
    expect(input).not.toHaveProperty('model');

    const claude = updateDraftAgentKind({ ...draft, fastMode: true }, 'claude-code');
    expect(buildMobileScheduleInput({ ...claude, name: 'Claude', prompt: 'run' })).not.toHaveProperty('fastMode');
  });

  it('supports Pi automations: blank default model (host-resolved) and explicit fast mode', () => {
    const draft = updateDraftAgentKind(createMobileScheduleDraft(null), 'pi');
    expect(draft.model).toBe('');
    const input = buildMobileScheduleInput({ ...draft, name: 'Pi task', prompt: 'run', fastMode: true });
    expect(input).toMatchObject({ agentKind: 'pi', fastMode: true });
    expect(hasOwn(input, 'model')).toBe(false);

    const withModel = buildMobileScheduleInput({ ...draft, name: 'Pi task', prompt: 'run', model: 'my-local-model' });
    expect(withModel).toMatchObject({ agentKind: 'pi', model: 'my-local-model' });
  });

  it('keeps an explicit Pi provider route through edit, templates, and fresh-task serialization', () => {
    const existing = schedule({
      agentKind: 'pi',
      model: '',
      providerId: 'byom-local',
    });
    const edited = createMobileScheduleDraft(existing);
    expect(edited.providerId).toBe('byom-local');
    expect(buildMobileScheduleInput({ ...edited, name: 'Pi task', prompt: 'run' }))
      .toMatchObject({ agentKind: 'pi', providerId: 'byom-local' });

    const template: RemoteScheduleTemplate = {
      id: 'pi-local',
      name: 'Pi local',
      description: 'Use the connected local Pi provider',
      category: 'developer-tools',
      source: 'builtin',
      agentKind: 'pi',
      providerId: 'byom-template',
      prompt: 'run',
    };
    const fromTemplate = applyTemplateToMobileScheduleDraft(createMobileScheduleDraft(null), template);
    expect(fromTemplate.providerId).toBe('byom-template');
    expect(buildMobileScheduleInput({ ...fromTemplate, name: 'Pi template' }))
      .toMatchObject({ agentKind: 'pi', providerId: 'byom-template' });

    expect(updateDraftAgentKind({ ...edited, providerId: 'byom-local' }, 'codex').providerId).toBe('');
  });

  it('validates required fields and supported interval-style cron presets', () => {
    const draft = createMobileScheduleDraft(null);
    expect(validateMobileScheduleDraft(draft)).toMatchObject({ field: 'name' });
    expect(validateMobileScheduleDraft({
      ...draft,
      name: 'Bad',
      prompt: 'run',
      intervalMinutes: '90',
    })).toMatchObject({
      field: 'intervalMinutes',
    });
    for (const intervalMinutes of ['7', '28', '59']) {
      expect(validateMobileScheduleDraft({
        ...draft,
        name: 'Bad',
        prompt: 'run',
        intervalMinutes,
      })).toMatchObject({ field: 'intervalMinutes' });
    }
    expect(validateMobileScheduleDraft({
      ...draft,
      name: 'Manual',
      prompt: 'run',
      runMode: 'manual',
      intervalMinutes: '90',
    })).toBeNull();
  });

  it('does not block editing a script-only desktop schedule on an empty prompt (codex review 966)', () => {
    const draft = createMobileScheduleDraft(schedule({
      prompt: undefined,
      executionMode: 'script',
    }));

    expect(draft.executionMode).toBe('script');
    expect(validateMobileScheduleDraft(draft)).toBeNull();
    expect(hasOwn(buildMobileScheduleInput({ ...draft, name: '更新后的脚本任务' }), 'executionMode'))
      .toBe(false);
  });

  it('pins agent-only fields back to script-safe values when serializing a script draft (codex review 966 second pass)', () => {
    const draft = {
      ...createMobileScheduleDraft(schedule({ prompt: undefined, executionMode: 'script' })),
      workspaceKind: 'dialogue' as const,
      useWorktree: true,
      persistentSession: true,
      targetSessionId: 'sess-oops',
      silentWhenIdle: true,
    };
    const input = buildMobileScheduleInput(draft);

    expect(input).toMatchObject({
      workspaceKind: 'project',
      workingDir: '/repo/xdt-maker',
      useWorktree: false,
      persistentSession: false,
      silentWhenIdle: false,
    });
    expect(input.targetSessionId).toBe('sess-oops');
  });

  it.each([
    { modelAgentDeviceId: 'shared:owner', effort: 'xhigh', fastMode: 'ultrafast' as const },
    { modelAgentDeviceId: '', effort: 'low', fastMode: true },
    { modelAgentDeviceId: '', effort: '', fastMode: false },
  ])('preserves complete script routes across mobile edits (%j)', (choice) => {
    const remote = {
      modelAgentKind: 'codex' as const,
      modelAgentDeviceId: 'shared:owner',
      model: 'same-model',
      providerId: 'openai',
      effort: 'xhigh' as const,
      fastMode: 'ultrafast' as const,
    };
    const draft = createMobileScheduleDraft(schedule({ executionMode: 'script', ...remote }));
    const selected = { ...remote, ...choice,
      ...(!choice.modelAgentDeviceId ? { model: 'local-model', providerId: 'local-provider' } : {}) };
    const wire = JSON.parse(JSON.stringify(buildMobileScheduleInput({ ...draft, ...selected, name: 'Renamed' })));
    expect({ ...remote, ...wire }).toMatchObject(selected);
  });

  it('keeps a plugin engine speed when a phone edits another field', () => {
    const draft = createMobileScheduleDraft(schedule({
      agentKind: 'acp', modelAgentKind: 'acp', model: 'm', providerId: 'acp-plugin:example:engine', fastMode: 'ultrafast',
    }));
    expect(buildMobileScheduleInput({ ...draft, name: 'Renamed' })).toMatchObject({ fastMode: 'ultrafast' });
  });

  it('still requires a prompt for a regular agent-mode schedule', () => {
    const draft = createMobileScheduleDraft(schedule({ prompt: '' }));
    expect(validateMobileScheduleDraft(draft)).toMatchObject({ field: 'prompt' });
  });

  it('does not require a project path when editing a bound desktop schedule', () => {
    const draft = createMobileScheduleDraft(schedule({
      workingDir: '',
      targetSessionId: 'session-1',
    }));

    expect(validateMobileScheduleDraft(draft)).toBeNull();
  });

  it('applies schedule templates using the desktop parameter semantics', () => {
    const template: RemoteScheduleTemplate = {
      id: 'daily',
      name: 'Daily Report',
      description: 'Daily status',
      category: 'status-reports',
      source: 'builtin',
      prompt: 'Summarize {{project}} with {{scope}}',
      cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      recurring: true,
      agentKind: 'codex',
      model: 'gpt-5.5',
      fastMode: true,
      notify: { desktop: true, feishu: false },
      parameters: [
        { key: 'project', label: 'Project', type: 'string', required: true, default: 'XDMaker' },
        { key: 'scope', label: 'Scope', type: 'string', required: false, default: 'today' },
      ],
    };
    const defaults = createTemplateParamDefaults(template);
    const draft = applyTemplateToMobileScheduleDraft(createMobileScheduleDraft(null), template, defaults);

    expect(defaults).toEqual({ project: 'XDMaker', scope: 'today' });
    expect(draft).toMatchObject({
      name: 'Daily Report',
      prompt: 'Summarize XDMaker with today',
      agentKind: 'codex',
      model: 'gpt-5.5',
      fastMode: true,
    });
    expect(applyMobileTemplateParams(template.prompt!, { project: 'Mobile', scope: 'week' }, template.parameters))
      .toBe('Summarize Mobile with week');
    expect(validateTemplateParamValues(template, { scope: 'today' })).toBeNull();
  });

  it('switches a worktree template draft into project workspace so useWorktree survives serialization', () => {
    const template: RemoteScheduleTemplate = {
      id: 'nightly-test-heal',
      name: '夜间自愈测试',
      description: 'Nightly test healing',
      category: 'dev-automation',
      source: 'builtin',
      prompt: 'Run tests and fix failures',
      cronExpr: '0 2 * * *',
      timezone: 'Asia/Shanghai',
      recurring: true,
      agentKind: 'claude-code',
      useWorktree: true,
      notify: { desktop: true, feishu: false },
    };
    const draft = applyTemplateToMobileScheduleDraft(createMobileScheduleDraft(null), template);

    expect(draft.workspaceKind).toBe('project');
    expect(draft.useWorktree).toBe(true);
    expect(validateMobileScheduleDraft(draft)).toMatchObject({ field: 'workingDir' });
    expect(buildMobileScheduleInput({ ...draft, workingDir: '/repo' }).useWorktree).toBe(true);

    const boundDraft = updateDraftBoundSessionId(createMobileScheduleDraft(null), 'session-1');
    const fromBound = applyTemplateToMobileScheduleDraft(boundDraft, template);
    expect(fromBound.targetSessionId).toBe('');
    expect(fromBound.useWorktree).toBe(true);
    expect(buildMobileScheduleInput({ ...fromBound, workingDir: '/repo' }).useWorktree).toBe(true);
  });

  it('flags missing required template parameters without defaults', () => {
    const template: RemoteScheduleTemplate = {
      id: 'custom',
      name: 'Custom',
      description: 'Custom',
      category: 'status-reports',
      source: 'builtin',
      parameters: [
        { key: 'project', label: 'Project', type: 'string', required: true },
      ],
    };

    expect(validateTemplateParamValues(template, {})).toMatchObject({
      field: 'prompt',
      message: '请输入模板参数：Project',
      messageKey: 'devices.automations.presentation.validation.templateParameter',
      messageValues: { label: 'Project' },
      parameterKey: 'project',
    });
    expect(() => applyMobileTemplateParams('Run {{project}}', {}, template.parameters))
      .toThrow('Missing required template parameter');
  });
});

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}


describe('mobile explicit Harness round-trip', () => {
  it.each(['cc', 'codex', 'pi'] as const)('records the selected target Harness (%s) while preserving its model override', (targetAgentKind) => {
    const draft = createMobileScheduleDraft(schedule({ agentKind: 'codex', modelAgentKind: 'pi',
      model: 'pi-model', providerId: 'pi-source', effort: 'high', fastMode: true, targetSessionId: 'old' }));
    const selected = updateDraftBoundSessionId(draft, 'new', targetAgentKind);
    const expectedAgentKind = targetAgentKind === 'cc' ? 'claude-code' : targetAgentKind;
    expect(selected.boundAgent).toEqual({ sessionId: 'new', agentKind: expectedAgentKind });
    expect(buildMobileScheduleInput(selected)).toMatchObject({ agentKind: expectedAgentKind,
      modelAgentKind: 'pi', model: 'pi-model', providerId: 'pi-source', effort: 'high', fastMode: true });
    expect(buildMobileScheduleInput({ ...selected, model: '', persistentSession: true })).toMatchObject({
      agentKind: expectedAgentKind, targetSessionId: 'new', persistentSession: true,
    });
    expect(updateDraftBoundSessionId(selected, 'new', targetAgentKind)).toBe(selected);
  });

  it('resolves a manually entered target before serializing a persistent binding', async () => {
    const draft = createMobileScheduleDraft(schedule({ agentKind: 'pi', modelAgentKind: 'pi',
      model: 'pi-model', targetSessionId: 'old' }));
    const changed = updateDraftSessionMode(updateDraftBoundSessionId(draft, 'new'), 'persistent');
    expect(changed.boundAgent).toBeUndefined();
    const getSession = vi.fn(async (id: string) => ({ id, agentKind: 'codex' as const }));
    const resolved = await resolveMobileScheduleBinding(changed, getSession);
    expect(getSession).toHaveBeenCalledExactlyOnceWith('new');
    expect(buildMobileScheduleInput(resolved)).toMatchObject({ agentKind: 'codex', modelAgentKind: 'pi',
      targetSessionId: 'new', persistentSession: true });
    await expect(resolveMobileScheduleBinding(resolved, getSession)).resolves.toBe(resolved);
    await expect(resolveMobileScheduleBinding(updateDraftSessionMode(changed, 'fresh'), getSession))
      .resolves.toMatchObject({ targetSessionId: '' });
    expect(getSession).toHaveBeenCalledTimes(1);
    await expect(resolveMobileScheduleBinding(changed, async () => { throw new Error('offline'); }))
      .rejects.toThrow('offline');
  });

  it.each(['bound', MOBILE_SCHEDULE_PENDING_SESSION_ID])('creates a Harness override when a legacy binding (%s) is explicitly switched', (targetSessionId) => {
    const draft = createMobileScheduleDraft(schedule({ agentKind: 'claude-code', model: 'claude-sonnet-4-6',
      targetSessionId, providerId: 'old-source', effort: 'high', fastMode: true }));
    const selected = updateDraftAgentKind(draft, 'codex');
    expect(selected.modelAgentKind).toBe('codex');
    expect(selected.model).toBe('');
    const input = JSON.parse(JSON.stringify(buildMobileScheduleInput({ ...selected, model: 'gpt-6-astra',
      targetSessionId: 'bound' })));
    expect(input).toMatchObject({ targetSessionId: 'bound',
      agentKind: targetSessionId === 'bound' ? 'claude-code' : 'codex', modelAgentKind: 'codex',
      model: 'gpt-6-astra', providerId: '', effort: '', fastMode: false });
    expect(draft.modelAgentKind).toBeUndefined();
    expect(updateDraftAgentKind(draft, 'claude-code')).toBe(draft);
  });

  it('retains the explicit Pi choice while the user fills its dynamic model', () => {
    const draft = createMobileScheduleDraft(schedule({ agentKind: 'codex', model: 'gpt-5.5', targetSessionId: 'bound' }));
    const selected = updateDraftAgentKind(draft, 'pi');
    expect(selected).toMatchObject({ modelAgentKind: 'pi', model: '' });
    const input = JSON.parse(JSON.stringify(buildMobileScheduleInput({ ...selected, model: 'pi-model', providerId: 'pi-source' })));
    expect(input).toMatchObject({ agentKind: 'codex', modelAgentKind: 'pi', model: 'pi-model', providerId: 'pi-source' });
  });

  it.each([false, true])('materializes a template model on a followed binding (worktree: %s)', (useWorktree) => {
    const draft = createMobileScheduleDraft(schedule({ agentKind: 'codex', model: '', targetSessionId: 'bound' }));
    const template: RemoteScheduleTemplate = { id: 'pi-template', name: 'Pi task', description: '', category: 'custom',
      source: 'user', agentKind: 'pi', model: 'pi-model', providerId: 'pi-source', effort: 'high', fastMode: true, useWorktree };
    const selected = applyTemplateToMobileScheduleDraft(draft, template);
    const input = JSON.parse(JSON.stringify(buildMobileScheduleInput(selected)));
    expect(input).toMatchObject({ agentKind: useWorktree ? 'pi' : 'codex', modelAgentKind: 'pi', model: 'pi-model',
      providerId: 'pi-source', effort: 'high', fastMode: true, useWorktree });
    if (useWorktree) expect(input).not.toHaveProperty('targetSessionId');
    else expect(input.targetSessionId).toBe('bound');
    expect(draft.modelAgentKind).toBeUndefined();
  });

  it('does not create a model override for an empty-model template or an untouched fresh Pi choice', () => {
    const draft = createMobileScheduleDraft(schedule({ agentKind: 'codex', model: '', targetSessionId: 'bound' }));
    const selected = applyTemplateToMobileScheduleDraft(draft, { id: 'follow', name: 'Follow', description: '', category: 'custom',
      source: 'user', agentKind: 'pi', model: '' });
    expect(buildMobileScheduleInput(selected)).not.toHaveProperty('modelAgentKind');
    expect(buildMobileScheduleInput(updateDraftAgentKind(createMobileScheduleDraft(), 'pi'))).not.toHaveProperty('modelAgentKind');
  });

  it('displays and preserves the Desktop override through a JSON update', () => {
    const draft = createMobileScheduleDraft(schedule({ agentKind: 'codex', modelAgentKind: 'pi',
      model: 'shared-model', providerId: 'selected', effort: 'high', fastMode: true, targetSessionId: 'bound' }));
    expect(draft.agentKind).toBe('pi');
    const input = JSON.parse(JSON.stringify(buildMobileScheduleInput({ ...draft, name: 'Renamed' })));
    expect(input).toMatchObject({ agentKind: 'codex', modelAgentKind: 'pi', model: 'shared-model',
      providerId: 'selected', effort: 'high', fastMode: true, targetSessionId: 'bound' });
    expect(input).not.toHaveProperty('boundAgent');
    const reopened = createMobileScheduleDraft(schedule(input));
    expect(buildMobileScheduleInput(reopened)).toMatchObject({ agentKind: 'codex', modelAgentKind: 'pi' });
    expect(buildMobileScheduleInput(updateDraftSessionMode(reopened, 'fresh'))).toMatchObject({
      agentKind: 'pi', modelAgentKind: 'pi', targetSessionId: undefined,
    });
    expect(buildMobileScheduleInput(updateDraftBoundSessionId(reopened, 'another-task'))).toMatchObject({
      agentKind: 'pi', targetSessionId: 'another-task',
    });
  });
  it('replaces a saved Pi marker and clears its provider when Mobile chooses Codex', () => {
    const draft = createMobileScheduleDraft(schedule({ agentKind: 'codex', modelAgentKind: 'pi',
      model: 'pi-model', providerId: 'pi-only', fastMode: true, targetSessionId: 'bound' }));
    const selected = updateDraftAgentKind(draft, 'codex');
    expect(selected).toMatchObject({ model: '', providerId: '', effort: '', fastMode: false });
    const input = JSON.parse(JSON.stringify(buildMobileScheduleInput({ ...selected, model: 'gpt-6-astra' })));
    expect(input).toMatchObject({ agentKind: 'codex', modelAgentKind: 'codex', model: 'gpt-6-astra',
      providerId: '', effort: '', fastMode: false });
  });
  it('keeps older schedules without an override in follow mode', () => {
    const draft = createMobileScheduleDraft(schedule({ targetSessionId: 'bound', model: '' }));
    expect(buildMobileScheduleInput(draft)).not.toHaveProperty('modelAgentKind');
  });
});


describe('mixed-version scheduled model selections', () => {
  it.each(['', 'shared:owner'])('preserves location %j and requires peer support', (modelAgentDeviceId) => {
    const draft = createMobileScheduleDraft(schedule({ modelAgentKind: 'pi', agentKind: 'pi',
      model: 'remote-model', providerId: 'remote-provider', modelAgentDeviceId }));
    const input = buildMobileScheduleInput(draft);
    expect(JSON.parse(JSON.stringify(input)).modelAgentDeviceId).toBe(modelAgentDeviceId);
    const compat = { supportsIntervalNullClear: true, supportsModelSelection: true };
    expect(() => applyScheduleWireCompat(input, compat)).toThrow(ScheduleModelSelectionUnsupportedError);
    expect(applyScheduleWireCompat(input, { ...compat, supportsAgentDeviceSelection: true })).toBe(input);
    expect(buildMobileScheduleInput({ ...draft, model: '' }).modelAgentDeviceId).toBe('');
  });
  it.each([null, 600_000])('rejects an explicit bound selection on old/unknown hosts with interval %s', (intervalMs) => {
    const input = { ...buildMobileScheduleInput(createMobileScheduleDraft(schedule())),
      targetSessionId: 'bound', modelAgentKind: 'pi' as const, agentKind: 'pi' as const,
      model: 'pi-model', providerId: 'pi-source', fastMode: true, intervalMs };
    const saved = structuredClone(input);
    expect(() => applyScheduleWireCompat(input, { supportsIntervalNullClear: true }))
      .toThrow(ScheduleModelSelectionUnsupportedError);
    expect(applyScheduleWireCompat(input, { supportsIntervalNullClear: true, supportsModelSelection: true })).toBe(input);
    expect(input).toEqual(saved);
  });

  it('materializes fresh selections into legacy fields without losing model settings', () => {
    const input = { ...buildMobileScheduleInput(createMobileScheduleDraft(schedule())),
      targetSessionId: undefined, modelAgentKind: 'pi' as const, agentKind: 'codex' as const,
      model: 'pi-model', providerId: 'pi-source', effort: 'high', fastMode: true, intervalMs: null };
    const wire = JSON.parse(JSON.stringify(applyScheduleWireCompat(input, { supportsIntervalNullClear: false })));
    expect(wire).toMatchObject({ agentKind: 'pi', model: 'pi-model', providerId: 'pi-source', effort: 'high', fastMode: true });
    expect(wire).not.toHaveProperty('modelAgentKind');
    expect(wire).not.toHaveProperty('intervalMs');
  });

  it('keeps legacy follow bindings editable on an old host', () => {
    const input = { ...buildMobileScheduleInput(createMobileScheduleDraft(schedule())), targetSessionId: 'bound' };
    expect(applyScheduleWireCompat(input, { supportsIntervalNullClear: true })).toBe(input);
  });
});


it('round trips advanced check configuration without changing legacy quiet choices', () => {
  expect(createMobileScheduleDraft(null).silentWhenIdle).toBe(false);
  expect(createMobileScheduleDraft(schedule()).silentWhenIdle).toBe(false);
  const hook = { command: 'node check.mjs', timeoutMs: 7000 };
  const draft = createMobileScheduleDraft(schedule({ silentWhenIdle: false, preRunHook: hook }));
  expect(buildMobileScheduleInput(draft)).toMatchObject({ silentWhenIdle: false, preRunHook: hook });
  expect(buildMobileScheduleInput({ ...draft, preRunHook: null })).toHaveProperty('preRunHook', null);
});

it('requires a positive safe-integer timeout before saving a mobile pre-run check', () => {
  const draft = createMobileScheduleDraft(schedule());
  for (const timeoutMs of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(validateMobileScheduleDraft({ ...draft, preRunHook: { command: 'node check.mjs', timeoutMs } }))
      .toMatchObject({ field: 'preRunHook', messageKey: 'devices.automations.presentation.validation.preRunHookTimeout' });
  }
  for (const timeoutMs of [undefined, 1, 7000]) {
    expect(validateMobileScheduleDraft({ ...draft, preRunHook: { command: 'node check.mjs', timeoutMs } })).toBeNull();
  }
  expect(validateMobileScheduleDraft({ ...draft, preRunHook: null })).toBeNull();
});

it('rejects pre-run install and removal when an older host cannot persist either', () => {
  const draft = createMobileScheduleDraft(schedule());
  const base = buildMobileScheduleInput(draft);
  const options = { supportsIntervalNullClear: true, supportsModelSelection: true };
  expect(applyScheduleWireCompat(base, options)).toBe(base);
  for (const preRunHook of [{ command: 'node check.mjs' }, null]) {
    const input = { ...base, preRunHook };
    expect(() => applyScheduleWireCompat(input, options)).toThrow(SchedulePreRunHookUnsupportedError);
    expect(applyScheduleWireCompat(input, { ...options, supportsPreRunHook: true })).toBe(input);
  }
});

describe('mobile schedule form properties from fix history', () => {
  const agentKinds = ['claude-code', 'codex', 'pi'] as const;
  const efforts = [undefined, '', 'low', 'high', 'max', 'turbo'];
  const scheduleArb = fc.record({
    name: fc.constantFrom('巡检', ' Daily report ', 'x'),
    prompt: fc.constantFrom('检查项目状态', '  keep spaces  '),
    cronExpr: fc.constantFrom('0 9 * * *', '30 8 * * 1-5', '*/15 * * * *', '0 0 1 * *'),
    timezone: fc.constantFrom('Asia/Shanghai', 'America/New_York', 'Europe/London', 'Australia/Lord_Howe'),
    manual: fc.boolean(),
    intervalMs: fc.oneof(
      fc.constant(undefined),
      fc.constantFrom(1, 2, 5, 7, 15, 30, 45, 60, 90, 120, 360, 1440).map((minutes) => minutes * 60_000),
      fc.integer({ min: 1_000, max: 6 * 3_600_000 }),
    ),
    agentKind: fc.constantFrom(...agentKinds),
    model: fc.constantFrom(undefined, '', 'gpt-5.5', ' claude-opus-5 '),
    providerId: fc.constantFrom(undefined, '', 'provider-a'),
    effort: fc.constantFrom(...efforts),
    fastMode: fc.constantFrom(undefined, true, false, 'ultrafast' as const),
    modelGroup: fc.constantFrom(undefined, null, 'route-1'),
    workspaceKind: fc.constantFrom('project' as const, 'dialogue' as const),
    useWorktree: fc.boolean(),
    notify: fc.record({ desktop: fc.boolean(), feishu: fc.boolean(), wecomGroup: fc.boolean() }),
    persistentSession: fc.boolean(),
    silentWhenIdle: fc.boolean(),
    preRunHook: fc.constantFrom(undefined, null, { command: 'git fetch', timeoutMs: 30_000 }),
  });

  it('opening a schedule and saving it unchanged writes back what the schedule stated', () => {
    fc.assert(fc.property(scheduleArb, (spec) => {
      const source = schedule({ ...spec, recurring: !spec.manual, workingDir: '/repo/project' });
      const draft = createMobileScheduleDraft(source);
      const input = buildMobileScheduleInput(draft);
      const recurring = !spec.manual;
      expect(input.recurring).toBe(recurring);
      expect(input.manual).toBe(!recurring);
      expect(input.intervalMs).toBe(recurring ? spec.intervalMs ?? null : null);
      if (spec.intervalMs === undefined || !recurring) expect(input.cronExpr).toBe(spec.cronExpr);
      expect(input.timezone).toBe(spec.timezone);
      expect(input.agentKind).toBe(spec.agentKind);
      expect(input.model).toBe(spec.model?.trim() || undefined);
      expect(input.providerId).toBe(spec.providerId?.trim() || undefined);
      expect(input.effort).toBe(['low', 'high', 'max'].includes(spec.effort ?? '') ? spec.effort : undefined);
      expect(input.fastMode).toBe(spec.agentKind === 'claude-code' ? undefined : spec.fastMode ?? false);
      expect(input.modelGroup).toBe(spec.modelGroup ? spec.modelGroup : undefined);
      expect(input.workspaceKind).toBe(spec.workspaceKind);
      expect(input.workingDir).toBe(spec.workspaceKind === 'project' ? '/repo/project' : undefined);
      expect(input.useWorktree).toBe(spec.workspaceKind === 'project' && spec.useWorktree);
      expect(input.notify).toEqual(spec.notify);
      expect(input.persistentSession).toBe(spec.persistentSession);
      expect(input.silentWhenIdle).toBe(spec.silentWhenIdle);
      expect(input.preRunHook).toEqual(spec.preRunHook);
      expect(input.name).toBe(spec.name.trim());
      expect(input.prompt).toBe(spec.prompt);
    }), { seed: 0x6b01, numRuns: 400 });
  });

  it('every minute interval the form accepts maps to a cron with the same even cadence across the hour', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 59 }), (minutes) => {
      const draft = updateDraftIntervalMinutes(createMobileScheduleDraft(schedule()), String(minutes));
      if (validateMobileScheduleDraft(draft) !== null) return;
      const input = buildMobileScheduleInput(draft);
      expect(input.intervalMs).toBe(minutes * 60_000);
      const field = input.cronExpr.split(' ')[0];
      const step = field === '*' ? 1 : Number(/^\*\/(\d+)$/.exec(field)?.[1]);
      const fires = Array.from({ length: 60 }, (_, minute) => minute).filter((minute) => minute % step === 0);
      const gaps = fires.map((minute, index) => (fires[index + 1] ?? fires[0] + 60) - minute);
      expect(new Set(gaps)).toEqual(new Set([minutes]));
    }), { seed: 0x6b02, numRuns: 120 });
  });
});

describe('a new time for a missed one-time run', () => {
  it('suggests the same time of day at its next occurrence', () => {
    const planned = new Date(2026, 11, 29, 15, 5).getTime();
    expect(suggestOnceRescheduleTime(planned, new Date(2027, 0, 2, 12, 0).getTime())).toEqual(new Date(2027, 0, 2, 15, 5));
    expect(suggestOnceRescheduleTime(planned, new Date(2027, 0, 2, 15, 5).getTime())).toEqual(new Date(2027, 0, 3, 15, 5));
    expect(suggestOnceRescheduleTime(planned, new Date(2026, 11, 31, 20, 0).getTime())).toEqual(new Date(2027, 0, 1, 15, 5));
  });
  it('turns the picked time into a one-time date and clears a countdown', () => {
    expect(buildOnceScheduleTiming(new Date(2027, 0, 9, 10, 30), 'Asia/Shanghai')).toEqual({
      cronExpr: '30 10 9 1 *', timezone: 'Asia/Shanghai', recurring: false, manual: false, intervalMs: null,
    });
  });
});
