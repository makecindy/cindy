/**
 * scheduleFormLogic — Schedule 表单纯函数层测试。
 *
 * Cover 的关键设计点:
 *   1. buildScheduleInput heartbeat 分支 model/effort **恒带 key**(空值为
 *      undefined):update patch 走 schedulePatchToRow 的 hasKey 判定,
 *      key 在 + undefined → 写 NULL,是"跟随会话"清掉显式模型的唯一通道。
 *   2. heartbeat 分支既有约定回归:不带 workingDir、useWorktree=false、
 *      targetSessionId 透传。
 *   3. 非 heartbeat 分支不变:空 model **不带** key(锁住"不动 create 路径"
 *      的决策);codex 恒带 fastMode。
 *   4. RunMode 三态:deriveRunMode 映射、applyRunMode 转换与幂等、
 *      hasRealBinding 边界('' / '__pending__' / 空白串)。
 *   5. agentKind 映射('cc'→'claude-code')。
 *
 * @vitest-environment node
 */

import { describe, expect, it, vi } from 'vitest';
import type { Schedule, ScheduleTemplate } from '@cindy/maker-scheduler';
import type { ProviderView } from '@cindy/model-providers';

import {
  PENDING_SESSION_ID,
  scheduleToUserCreateInput,
  buildHookCommandForScriptFile,
  applyRunMode,
  buildResidentConfig,
  buildScheduleInput,
  scheduleEngineFormFields,
  webhookSourceFormFields,
  canSubmitSessionBinding,
  captureBinding,
  deriveRunMode,
  hasRealBinding,
  isExplicitScheduleModelUnavailable,
  missingRequiredTemplateParamLabel,
  isFollowingSessionSelection,
  needsBoundSessionGenerationRouteResolution,
  buildPreRunHook,
  resolveScheduleGenerationProviderId,
  resolveScheduleModelEfforts,
  resolveTemplateAgentFields,
  sessionAgentKindToScheduleAgentKind,
  shouldFollowBoundSessionGenerationRoute,
  usesBoundSessionGenerationModel,
  usesBoundSessionModel,
} from '../scheduleFormLogic';
import { pluginCheckState, pluginEventChecked, setPluginEventSelected, setPluginSelected } from '../pluginEventSelection';
import type { ScheduleFormState } from '../scheduleFormLogic';
import { formToProjectConfig } from '../projectAutomationConfig';
import {
  cronExprToIntervalMs,
  intervalMsToCronExpr,
  resolveScheduleTimingPresentation,
  resolveIntervalMinutesPresetValue,
  switchScheduleTimingMode,
  SUPPORTED_INTERVAL_MINUTES,
} from '../cronCodexPreset';

const tapsvcProvider: ProviderView = {
  id: 'tapsvc',
  name: 'Tap Service',
  source: 'user',
  connected: true,
  agents: ['codex'],
  auth: { method: 'apiKey' },
  routing: { codex: { upstream: 'https://custom.example/v1', authStrategy: 'api-key-header' } },
  models: {
    codex: [{
      id: 'gpt-5.5',
      name: 'GPT-5.5',
      contextWindow: 200_000,
      efforts: ['high'],
      defaultEffort: 'high',
    }],
  },
};

// An automation with both a script and a plugin (set by an Agent) opens on the
// plugin; saving an unrelated edit must keep the script, while choosing the plugin instead of a
// script must still drop it. Existing cases do not cover the plugin source.
// Issue 8886 / unit: both desktop save paths must retain, edit and clear the cutoff.
it('serializes deadline edits through normal and project automation forms', () => {
  const expireAt = new Date(2027, 3, 5, 10, 30, 15).getTime();
  const form = makeForm({ deadline: '2027-04-05T10:30', sourceExpireAt: expireAt });
  expect(buildScheduleInput(form).expireAt).toBe(expireAt);
  expect(formToProjectConfig(form, 'expiry').expireAt).toBe(expireAt);
  expect(buildScheduleInput({ ...form, deadline: '' }).expireAt).toBeNull();
  expect(formToProjectConfig({ ...form, deadline: '' }, 'expiry').expireAt).toBeUndefined();
  expect(buildScheduleInput({ ...form, deadline: '2027-04-06T11:45' }).expireAt)
    .toBe(new Date(2027, 3, 6, 11, 45).getTime());
});

describe('buildPreRunHook with a plugin source', () => {
  const form = { preRunHookEnabled: true, preRunHookCommand: 'sh check.sh', preRunHookTimeoutSec: '' };
  it('keeps the saved script only when the task opened with both', () => {
    expect(buildPreRunHook({ ...form, preRunSource: 'plugin', preRunKeepScript: true })?.command).toBe('sh check.sh');
    expect(buildPreRunHook({ ...form, preRunSource: 'plugin' })).toBeUndefined();
    expect(buildPreRunHook({ ...form, preRunSource: 'script' })?.command).toBe('sh check.sh');
  });
});

describe('resolveScheduleGenerationProviderId', () => {
  it('materializes the effective custom provider when the stored provider id is empty', () => {
    expect(resolveScheduleGenerationProviderId({
      providers: [tapsvcProvider],
      providerId: '',
      model: 'gpt-5.5',
      agentKind: 'codex',
    })).toBe('tapsvc');
  });

  it('returns null when the current agent cannot use the configured provider', () => {
    expect(resolveScheduleGenerationProviderId({
      providers: [tapsvcProvider],
      providerId: '',
      model: 'claude-sonnet-4-6',
      agentKind: 'claude-code',
    })).toBeNull();
  });

  it('preserves an explicit provider id while that provider is disconnected', () => {
    expect(resolveScheduleGenerationProviderId({
      providers: [{ ...tapsvcProvider, connected: false }],
      providerId: 'tapsvc',
      model: 'gpt-5.5',
      agentKind: 'codex',
    })).toBe('tapsvc');
  });
});

describe('resolveScheduleModelEfforts', () => {
  const fallbackProvider: ProviderView = {
    ...tapsvcProvider,
    id: 'openai',
    name: 'OpenAI',
    source: 'builtin',
    models: {
      codex: [{
        ...tapsvcProvider.models.codex![0],
        efforts: ['medium'],
        defaultEffort: 'medium',
      }],
    },
  };

  it('preserves effort when a pinned provider is disconnected instead of validating against a fallback', () => {
    expect(resolveScheduleModelEfforts({
      providers: [{ ...tapsvcProvider, connected: false }, fallbackProvider],
      providerId: 'tapsvc',
      model: 'gpt-5.5',
      agentKind: 'codex',
      fallbackEfforts: ['low'],
    })).toBeUndefined();
  });

  it('uses the effective fallback source only when providerId is empty', () => {
    expect(resolveScheduleModelEfforts({
      providers: [{ ...tapsvcProvider, connected: false }, fallbackProvider],
      providerId: '',
      model: 'gpt-5.5',
      agentKind: 'codex',
      fallbackEfforts: ['low'],
    })).toEqual(['medium']);
  });

  it('validates effort against a connected pinned provider', () => {
    expect(resolveScheduleModelEfforts({
      providers: [tapsvcProvider, fallbackProvider],
      providerId: 'tapsvc',
      model: 'gpt-5.5',
      agentKind: 'codex',
    })).toEqual(['high']);
  });
});

describe('shouldFollowBoundSessionGenerationRoute', () => {
  it('only follows a true bound session with empty provider and model', () => {
    expect(shouldFollowBoundSessionGenerationRoute({
      persistentSession: false,
      targetSessionId: 'session-1',
      providerId: '',
      model: '',
      effort: '',
    })).toBe(true);
  });

  it('keeps the task route for persistent schedules after a session id is written back', () => {
    expect(shouldFollowBoundSessionGenerationRoute({
      persistentSession: true,
      targetSessionId: 'session-1',
      providerId: 'tapsvc',
      model: 'gpt-5.5',
      effort: '',
    })).toBe(false);

    expect(shouldFollowBoundSessionGenerationRoute({
      persistentSession: false,
      targetSessionId: 'session-1',
      providerId: '',
      model: '',
      effort: 'high',
    })).toBe(true);
  });
});

describe('usesBoundSessionGenerationModel', () => {
  it('inherits the bound session model even when provider or effort is overridden', () => {
    expect(usesBoundSessionGenerationModel({
      persistentSession: false,
      targetSessionId: 'session-1',
      model: '',
    })).toBe(true);
  });

  it('does not treat persistent or explicit-model schedules as bound-model routes', () => {
    expect(usesBoundSessionGenerationModel({
      persistentSession: true,
      targetSessionId: 'session-1',
      model: '',
    })).toBe(false);
    expect(usesBoundSessionGenerationModel({
      persistentSession: false,
      targetSessionId: 'session-1',
      model: 'gpt-5.5',
    })).toBe(false);
  });
});

describe('needsBoundSessionGenerationRouteResolution', () => {
  it('asks main to fill either missing model or provider for bound schedules', () => {
    expect(needsBoundSessionGenerationRouteResolution({
      persistentSession: false,
      targetSessionId: 'session-1',
      model: '',
      providerId: 'openai',
    })).toBe(true);
    expect(needsBoundSessionGenerationRouteResolution({
      persistentSession: false,
      targetSessionId: 'session-1',
      model: 'gpt-5.5',
      providerId: '',
    })).toBe(true);
  });

  it('does not resolve a complete route or a persistent schedule through the session', () => {
    expect(needsBoundSessionGenerationRouteResolution({
      persistentSession: false,
      targetSessionId: 'session-1',
      model: 'gpt-5.5',
      providerId: 'openai',
    })).toBe(false);
    expect(needsBoundSessionGenerationRouteResolution({
      persistentSession: true,
      targetSessionId: 'session-1',
      model: '',
      providerId: '',
    })).toBe(false);
  });
});

describe('isFollowingSessionSelection', () => {
  const base = {
    followSession: true,
    model: '',
    providerId: '',
    effort: '',
  };

  it('requires model, provider and effort to all remain inherited', () => {
    expect(isFollowingSessionSelection(base)).toBe(true);
    expect(isFollowingSessionSelection({ ...base, model: 'gpt-5.5' })).toBe(false);
    expect(isFollowingSessionSelection({ ...base, providerId: 'openai' })).toBe(false);
    expect(isFollowingSessionSelection({ ...base, effort: 'high' })).toBe(false);
  });

  it('does not treat an unbound empty selection as follow-session', () => {
    expect(isFollowingSessionSelection({ ...base, followSession: false })).toBe(false);
  });
});

describe('usesBoundSessionModel', () => {
  it('keeps provider/effort-only overrides on the bound session model route', () => {
    expect(usesBoundSessionModel({ followSession: true, model: '' })).toBe(true);
    expect(usesBoundSessionModel({ followSession: true, model: 'gpt-5.5' })).toBe(false);
    expect(usesBoundSessionModel({ followSession: false, model: '' })).toBe(false);
  });
});

describe('isExplicitScheduleModelUnavailable', () => {
  it('does not reject an explicit model before capabilities are ready', () => {
    expect(isExplicitScheduleModelUnavailable('retained-model', undefined)).toBe(false);
  });

  it('rejects an explicit model missing from a completed capabilities snapshot', () => {
    expect(
      isExplicitScheduleModelUnavailable('removed-model', [{ id: 'available-model' }]),
    ).toBe(true);
  });

  it('allows blank follow-session semantics and available explicit models', () => {
    expect(isExplicitScheduleModelUnavailable('', [])).toBe(false);
    expect(isExplicitScheduleModelUnavailable('available-model', [{ id: 'available-model' }])).toBe(false);
  });
});

describe('canSubmitSessionBinding', () => {
  it('allows non-bound modes without resolving a session reference', () => {
    expect(canSubmitSessionBinding('agent', 'fresh', undefined)).toBe(true);
    expect(canSubmitSessionBinding('agent', 'persistent', undefined)).toBe(true);
  });

  it('only allows a bound session after it resolves as available and not archived', () => {
    expect(canSubmitSessionBinding('agent', 'bound', undefined)).toBe(false);
    expect(canSubmitSessionBinding('agent', 'bound', { sessionId: 'session-1', state: 'missing' })).toBe(false);
    expect(canSubmitSessionBinding('agent', 'bound', { sessionId: 'session-1', state: 'deleted' })).toBe(false);
    expect(canSubmitSessionBinding('agent', 'bound', { sessionId: 'session-1', state: 'available' })).toBe(true);
    expect(canSubmitSessionBinding('agent', 'bound', {
      sessionId: 'session-1',
      state: 'available',
      status: 'active',
    })).toBe(true);
    expect(canSubmitSessionBinding('agent', 'bound', {
      sessionId: 'session-1',
      state: 'available',
      status: 'archived',
    })).toBe(false);
  });

  it('allows script edits while the host handles unavailable lifecycle owners', () => {
    expect(canSubmitSessionBinding('script', 'bound', undefined)).toBe(true);
    expect(
      canSubmitSessionBinding('script', 'bound', { sessionId: 'session-1', state: 'deleted' }),
    ).toBe(true);
    expect(canSubmitSessionBinding('script', 'bound', {
      sessionId: 'session-1',
      state: 'available',
      status: 'archived',
    })).toBe(true);
  });
});

// Rule: docs/product-rules/schedule-webhook-trigger.md. Turning the switch off must clear the
// trigger, and a caller that never touched it must not; JSON null is the only clearing form.
describe('buildScheduleInput webhook trigger', () => {
  it.each([
    [{ webhookEnabled: true, webhookEvents: ' check_suite, pull_request.closed ,' }, { events: ['check_suite', 'pull_request.closed'] }],
    [{ webhookEnabled: true, webhookEvents: '' }, { events: [] }],
    [{ webhookEnabled: false, webhookEvents: 'issues' }, null],
  ])('%j', (fields, expected) => {
    expect(buildScheduleInput(makeForm(fields)).webhookTrigger).toEqual(expected);
  });

  it('omits the key when the form does not carry the field', () => {
    expect(Object.prototype.hasOwnProperty.call(buildScheduleInput(makeForm()), 'webhookTrigger')).toBe(false);
  });

  // A sender this build does not know came from a newer version; submitting it as GitHub
  // would switch the server's format and reject every delivery.
  it.each([
    [{ webhookPreset: 'github-app', webhookRepositories: 'Example/Project\nother/repo, example/project' }, { preset: 'github-app', repositories: ['example/project', 'other/repo'] }],
    [{ webhookPreset: 'stripe', webhookSigned: false }, { preset: 'stripe', signed: false }],
    [{ webhookPreset: 'linear', webhookSigned: true }, { preset: 'linear' }],
    [{ webhookPreset: 'from-a-newer-version' }, undefined],
    [{ webhookPreset: 'custom', webhookFormat: '{"version":1,"signature":null,"fields":{}}' }, { preset: 'custom', format: { version: 1, signature: null, fields: {} } }],
    [{ webhookPreset: 'custom', webhookFormat: '{"version":1}' }, undefined],
    // The timestamp must be signed, otherwise an old request with a fresh timestamp passes.
    [
      {
        webhookPreset: 'custom',
        webhookFormat: JSON.stringify({
          version: 1,
          signature: {
            type: 'hmac', algorithm: 'sha256', header: 'x-sig', encoding: 'hex', payload: '{body}', secret: 'text',
            timestamp: { source: { header: 'x-ts' }, unit: 's', toleranceSec: 300 },
          },
          fields: {},
        }),
      },
      undefined,
    ],
  ])('sender %j', (fields, source) => {
    const trigger = buildScheduleInput(makeForm({ webhookEnabled: true, ...fields })).webhookTrigger;
    expect(trigger).toEqual({ events: [], ...(source ? { source } : {}) });
  });

  it('round-trips a saved sender through the form fields', () => {
    const sources = [undefined, { preset: 'stripe', signed: false }, { preset: 'custom', format: { version: 1, signature: null, fields: {} } }] as const;
    for (const source of sources) {
      const form = makeForm({ webhookEnabled: true, ...webhookSourceFormFields(source) });
      expect(buildScheduleInput(form).webhookTrigger).toEqual({ events: [], source: source ?? { preset: 'github' } });
    }
  });

  // docs/product-rules/plugin-event-triggers.md: plugin sources pick events per plugin. A stale
  // top-level filter left from another sender would make the engine reject the save, and the form
  // must keep field conditions an Agent set even though it does not edit them.
  it('saves plugin sources with their filters and never a top-level event filter', () => {
    const source = { preset: 'plugin' as const, sources: [
      { plugin: 'public/chat', events: ['message.received'], filters: [{ field: 'chatId', operator: 'equals' as const, value: 'c1' }] },
    ] };
    const form = makeForm({ webhookEnabled: true, webhookEvents: 'issues', ...webhookSourceFormFields(source) });
    expect(buildScheduleInput(form).webhookTrigger).toEqual({ events: [], source });
  });

  // 2026-11-24: GitLab through the GitLab plugin is stored as that plugin's source with project / issue
  // conditions; reopening it shows GitLab again (not the generic plugin list) and saving keeps it unchanged.
  it.each([
    ['a whole project', { preset: 'plugin' as const, sources: [{ plugin: 'cindy-gitlab', events: ['merge_request.merged'], filters: [
      { field: 'host', operator: 'equals' as const, value: 'git.example.com' },
      { field: 'project', operator: 'equals' as const, value: 'group/app' },
    ] }] }],
    ['one issue', { preset: 'plugin' as const, sources: [{ plugin: 'cindy-gitlab', events: ['issue.comment'], filters: [
      { field: 'project', operator: 'equals' as const, value: 'group/app' },
      { field: 'iid', operator: 'equals' as const, value: '3' },
      { field: 'kind', operator: 'equals' as const, value: 'issue' },
    ] }] }],
    ['one MR', { preset: 'plugin' as const, sources: [{ plugin: 'cindy-gitlab', events: ['merge_request.comment', 'merge_request.approved'], filters: [
      { field: 'host', operator: 'equals' as const, value: 'git.example.com' },
      { field: 'project', operator: 'equals' as const, value: 'group/app' },
      { field: 'iid', operator: 'equals' as const, value: '12' },
      { field: 'kind', operator: 'equals' as const, value: 'mr' },
    ] }] }],
  ])('reopens and saves GitLab through the plugin for %s', (_name, source) => {
    const fields = webhookSourceFormFields(source);
    expect(fields.webhookPreset).toBe('gitlab-plugin');
    expect(buildScheduleInput(makeForm({ webhookEnabled: true, ...fields })).webhookTrigger).toEqual({ events: [], source });
  });
});

// Same rule: ticking a plugin means all of its events (including ones it declares later);
// unticking the last event removes the plugin; Agent-set filters survive every toggle.
describe('plugin event selection', () => {
  const chat = { plugin: 'public/chat', events: [{ type: 'message.received' }, { type: 'mention' }] };
  const filters = [{ field: 'chatId', operator: 'equals' as const, value: 'c1' }];
  it('moves between all, some and none while keeping filters', () => {
    let sources = setPluginSelected([], chat.plugin, true);
    expect(sources).toEqual([{ plugin: 'public/chat' }]);
    expect(pluginCheckState(sources, chat.plugin)).toBe('all');
    sources = [{ plugin: 'public/chat', filters }];
    sources = setPluginEventSelected(sources, chat, 'mention', false);
    expect(sources).toEqual([{ plugin: 'public/chat', events: ['message.received'], filters }]);
    expect(pluginCheckState(sources, chat.plugin)).toBe('some');
    expect(pluginEventChecked(sources, chat.plugin, 'mention')).toBe(false);
    expect(setPluginEventSelected(sources, chat, 'mention', true)).toEqual([{ plugin: 'public/chat', filters }]);
    expect(setPluginEventSelected(sources, chat, 'message.received', false)).toEqual([]);
    expect(setPluginSelected(sources, chat.plugin, false)).toEqual([]);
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
    preRunSource: 'script',
    preRunPluginId: '',
    preRunPluginOnFailure: 'block',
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
  };
}

const hasKey = (obj: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(obj, key);

it('sends an own undefined modelAgentDeviceId for a new task without a model or device', () => {
  const input = buildScheduleInput(makeForm());
  // The form deliberately carries this key with undefined for "no model or device
  // chosen". JSON drops it on the wire, so the Host create never receives null
  // (which the scheduler rejects as an incomplete remote model selection).
  expect(hasKey(input, 'modelAgentDeviceId')).toBe(true);
  expect(input.modelAgentDeviceId).toBeUndefined();
});

describe('schedule timing mode conversion', () => {
  it('preserves the authoritative interval when cronExpr is stale', () => {
    const input = buildScheduleInput(makeForm({
      cronExpr: '*/5 * * * *',
      intervalMs: 10 * 60_000,
      name: 'renamed only',
    }));

    expect(input.cronExpr).toBe('*/5 * * * *');
    expect(input.intervalMs).toBe(10 * 60_000);
  });

  it('keeps pure cron schedules in cron mode even for interval-shaped expressions', () => {
    const input = buildScheduleInput(makeForm({
      cronExpr: '*/10 * * * *',
      intervalMs: undefined,
    }));

    expect(hasKey(input, 'intervalMs')).toBe(true);
    expect(input.intervalMs).toBeUndefined();
  });

  it('converts only the minute/hour presets supported by the timing-mode switch', () => {
    expect(SUPPORTED_INTERVAL_MINUTES).toEqual([1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30]);
    expect(cronExprToIntervalMs('*/10 * * * *')).toBe(10 * 60_000);
    expect(intervalMsToCronExpr(10 * 60_000)).toBe('*/10 * * * *');
    expect(intervalMsToCronExpr(2 * 60 * 60_000)).toBe('0 */2 * * *');
    expect(cronExprToIntervalMs('*/28 * * * *')).toBeUndefined();
    expect(cronExprToIntervalMs('*/59 * * * *')).toBeUndefined();
    expect(intervalMsToCronExpr(28 * 60_000)).toBeUndefined();
    expect(intervalMsToCronExpr(59 * 60_000)).toBeUndefined();
    expect(intervalMsToCronExpr(90_000)).toBeUndefined();
  });

  it('uses an exact presentation instead of fabricating a five-minute preset', () => {
    expect(resolveScheduleTimingPresentation('*/5 * * * *', 90_000)).toEqual({
      kind: 'intervalExact',
    });
    expect(resolveScheduleTimingPresentation('*/5 * * * *', 10 * 60_000)).toEqual({
      kind: 'intervalPreset',
      displayCronExpr: '*/10 * * * *',
    });
  });

  it('switches between cron and relative interval without reusing a stale cron value', () => {
    expect(switchScheduleTimingMode('*/5 * * * *', 10 * 60_000, 'cron')).toEqual({
      cronExpr: '*/10 * * * *',
      intervalMs: undefined,
    });
    expect(switchScheduleTimingMode('*/2 * * * *', undefined, 'interval')).toEqual({
      cronExpr: '*/2 * * * *',
      intervalMs: 2 * 60_000,
    });
  });

  it('preserves legacy unsupported minute Crons when switching to interval mode', () => {
    expect(switchScheduleTimingMode('*/28 * * * *', undefined, 'interval')).toEqual({
      cronExpr: '*/28 * * * *',
      intervalMs: 28 * 60_000,
    });
    expect(switchScheduleTimingMode('*/59 * * * *', undefined, 'interval')).toEqual({
      cronExpr: '*/59 * * * *',
      intervalMs: 59 * 60_000,
    });
  });

  it('falls back to a supported minute preset after an exact legacy interval', () => {
    expect(resolveIntervalMinutesPresetValue({ mode: 'intervalMinutes', intervalMinutes: 28 })).toBe(5);
    expect(resolveIntervalMinutesPresetValue({ mode: 'intervalMinutes', intervalMinutes: 20 })).toBe(20);
    expect(resolveIntervalMinutesPresetValue({ mode: 'interval', intervalMinutes: 20 })).toBe(5);
  });

  it.each([7, 28, 59])('switches legacy %i-minute intervals using the authoritative value', (minutes) => {
    const result = switchScheduleTimingMode('*/5 * * * *', minutes * 60_000, 'cron');
    expect(result).toEqual({ cronExpr: `*/${minutes} * * * *`, intervalMs: undefined });
    expect(switchScheduleTimingMode(result.cronExpr, undefined, 'interval')).toEqual({
      cronExpr: result.cronExpr, intervalMs: minutes * 60_000,
    });
    // Conversion compatibility must not reintroduce these values into new presets.
    expect(intervalMsToCronExpr(minutes * 60_000)).toBeUndefined();
    expect(resolveScheduleTimingPresentation('*/5 * * * *', minutes * 60_000)).toEqual({
      kind: 'intervalExact',
    });
  });
});

function makeTemplate(overrides: Partial<ScheduleTemplate> = {}): ScheduleTemplate {
  return {
    id: 'template-1',
    name: 'template',
    description: 'template',
    category: 'code-quality',
    source: 'builtin',
    ...overrides,
  };
}

describe('buildScheduleInput — heartbeat 分支', () => {
  // Unit: the shared source is one selection across mode changes and persistence;
  // switching back to follow must clear the saved location together with the model.
  it('preserves the selected Agent location when changing run modes', () => {
    const form = makeForm({ targetSessionId: 'bound-task', modelAgentKind: 'pi',
      modelAgentDeviceId: 'shared:owner', model: 'remote-model', providerId: 'remote-provider' });
    const remembered = captureBinding(form);
    const fresh = applyRunMode(form, 'fresh', remembered);
    const bound = applyRunMode(fresh, 'bound', remembered);
    expect(buildScheduleInput(bound)).toMatchObject({ targetSessionId: 'bound-task',
      modelAgentDeviceId: 'shared:owner', model: 'remote-model', providerId: 'remote-provider' });
    // An incomplete explicit choice must reach validation whole, not become follow mode.
    expect(buildScheduleInput({ ...bound, model: '' })).toHaveProperty('modelAgentDeviceId', 'shared:owner');
    expect(buildScheduleInput({ ...fresh, modelAgentDeviceId: '' })).toHaveProperty('modelAgentDeviceId', '');
  });
  it('model/effort 空值时恒带 key 且值为 undefined(跟随会话 → patch 清列)', () => {
    const input = buildScheduleInput(makeForm({ targetSessionId: 'sess-1' }));
    expect(hasKey(input, 'model')).toBe(true);
    expect(input.model).toBeUndefined();
    expect(hasKey(input, 'effort')).toBe(true);
    expect(input.effort).toBeUndefined();
  });

  it('显式 model/effort 时带 trim 后的值', () => {
    const input = buildScheduleInput(
      makeForm({ targetSessionId: 'sess-1', model: ' claude-opus-4-8 ', effort: 'high' }),
    );
    expect(input.model).toBe('claude-opus-4-8');
    expect(input.effort).toBe('high');
  });

  it('providerId 空值时恒带 key 且值为 undefined(跟随会话来源 → patch 清列)', () => {
    const input = buildScheduleInput(makeForm({ targetSessionId: 'sess-1' }));
    expect(hasKey(input, 'providerId')).toBe(true);
    expect(input.providerId).toBeUndefined();
  });

  it('显式 providerId 时带 trim 后的值(钉到非原生来源)', () => {
    const input = buildScheduleInput(
      makeForm({ targetSessionId: 'sess-1', providerId: ' anthropic ' }),
    );
    expect(input.providerId).toBe('anthropic');
  });

  it('不带 workingDir、useWorktree 强制 false、targetSessionId 透传', () => {
    const input = buildScheduleInput(
      makeForm({ targetSessionId: 'sess-1', useWorktree: true, workingDir: '/repo' }),
    );
    expect(hasKey(input, 'workingDir')).toBe(false);
    expect(input.useWorktree).toBe(false);
    expect(input.targetSessionId).toBe('sess-1');
  });
});

describe('buildScheduleInput — 非 heartbeat 分支(行为锁定,不动 create 路径)', () => {
  // Unit regression: explicit choices must survive repeated remote/local saves
  // (model-selector-unified.md §3). Existing cases cover bound/script clearing,
  // but an unbound schedule kept remote effort when the local choice had none.
  // Minimal input: same Harness/model/provider, remote high -> local empty effort.
  it.each([false, true])('clears old effort across repeated source changes before binding (persistent=%s)', (persistentSession) => {
    let saved: Partial<ReturnType<typeof buildScheduleInput>> = {};
    const choices: Array<Pick<ScheduleFormState, 'modelAgentDeviceId' | 'effort' | 'fastMode'>> = [
      { modelAgentDeviceId: 'shared:owner', effort: 'xhigh', fastMode: 'ultrafast' },
      { modelAgentDeviceId: '', effort: '', fastMode: false },
      { modelAgentDeviceId: 'shared:owner', effort: 'low', fastMode: true },
      { modelAgentDeviceId: '', effort: '', fastMode: false },
    ];
    for (const choice of choices) {
      saved = { ...saved, ...buildScheduleInput(makeForm({
        agentKind: 'codex', modelAgentKind: 'codex', model: 'same-model', providerId: 'same-provider',
        persistentSession, ...choice,
      })) };
      expect(saved).toMatchObject({ ...choice, effort: choice.effort || undefined,
        model: 'same-model', providerId: 'same-provider', persistentSession });
    }
  });

  it('空 model/effort 不带 key', () => {
    const input = buildScheduleInput(makeForm());
    expect(hasKey(input, 'model')).toBe(false);
    expect(hasKey(input, 'effort')).toBe(false);
  });

  it('空 providerId 恒带 key 且值为 undefined（编辑回原生默认来源 → patch 清列）', () => {
    const unpinned = buildScheduleInput(makeForm());
    expect(hasKey(unpinned, 'providerId')).toBe(true);
    expect(unpinned.providerId).toBeUndefined();

    const pinned = buildScheduleInput(makeForm({ providerId: 'anthropic' }));
    expect(pinned.providerId).toBe('anthropic');
  });

  it('project 带 workingDir;codex 恒带 fastMode', () => {
    const input = buildScheduleInput(
      makeForm({ agentKind: 'codex', fastMode: false }),
    );
    expect(input.workingDir).toBe('/repo/project');
    expect(hasKey(input, 'fastMode')).toBe(true);
    expect(input.fastMode).toBe(false);
  });

  it('pi 也序列化 fastMode(runner 对 Codex/Pi 都生效,codex review)', () => {
    const input = buildScheduleInput(makeForm({ agentKind: 'pi', fastMode: true }));
    expect(hasKey(input, 'fastMode')).toBe(true);
    expect(input.fastMode).toBe(true);
  });

  it('claude-code 不序列化 fastMode(runner 忽略此字段)', () => {
    const input = buildScheduleInput(makeForm({ agentKind: 'claude-code', fastMode: true }));
    expect(hasKey(input, 'fastMode')).toBe(false);
  });

  it('targetSessionId 空 → undefined(落库 null,解绑通道)', () => {
    const input = buildScheduleInput(makeForm());
    expect(input.targetSessionId).toBeUndefined();
  });

  it('透传静默运行开关', () => {
    expect(buildScheduleInput(makeForm()).silentWhenIdle).toBe(false);
    expect(buildScheduleInput(makeForm({ silentWhenIdle: true })).silentWhenIdle).toBe(true);
  });
});

describe('deriveRunMode', () => {
  it.each([
    [false, '', 'fresh'],
    [true, '', 'persistent'],
    [true, 'sess-1', 'persistent'],
    [false, PENDING_SESSION_ID, 'bound'],
    [false, 'sess-1', 'bound'],
  ] as const)('persistentSession=%s targetSessionId=%j → %s', (persistent, tgt, expected) => {
    expect(deriveRunMode({ persistentSession: persistent, targetSessionId: tgt })).toBe(expected);
  });
});

describe('applyRunMode', () => {
  it('fresh:双清', () => {
    const next = applyRunMode(
      makeForm({ persistentSession: true, targetSessionId: 'sess-1' }),
      'fresh',
    );
    expect(next.persistentSession).toBe(false);
    expect(next.targetSessionId).toBe('');
  });

  it('从 fresh 切 bound:置 __pending__ 占位', () => {
    const next = applyRunMode(makeForm(), 'bound');
    expect(next.persistentSession).toBe(false);
    expect(next.targetSessionId).toBe(PENDING_SESSION_ID);
  });

  it('bound(已有真实绑定)切 bound:保留 id 且返回原引用(幂等)', () => {
    const form = makeForm({ targetSessionId: 'sess-1' });
    expect(applyRunMode(form, 'bound')).toBe(form);
  });

  it('bound(真实绑定)切 persistent:保留绑定(非破坏性),persistentSession=true', () => {
    const next = applyRunMode(makeForm({ targetSessionId: 'sess-1' }), 'persistent');
    expect(next.persistentSession).toBe(true);
    expect(next.targetSessionId).toBe('sess-1');
  });

  it('已在 persistent(含 runner 回写的绑定)再切 persistent:返回原引用', () => {
    const form = makeForm({ persistentSession: true, targetSessionId: 'sess-1' });
    expect(applyRunMode(form, 'persistent')).toBe(form);
  });

  it('fresh 清空后凭 remembered 快照切回 bound:还原上次绑定(切换不丢绑定 bug 修复)', () => {
    const bound = makeForm({ targetSessionId: 'sess-1' });
    const snapshot = captureBinding(bound);
    const cleared = applyRunMode(bound, 'fresh');
    expect(cleared.targetSessionId).toBe('');
    const restored = applyRunMode(cleared, 'bound', snapshot);
    expect(restored.targetSessionId).toBe('sess-1');
    expect(restored.persistentSession).toBe(false);
  });

  it('fresh 切回 persistent 时同样还原 remembered 快照', () => {
    const bound = makeForm({ persistentSession: true, targetSessionId: 'sess-1' });
    const snapshot = captureBinding(bound);
    const cleared = applyRunMode(bound, 'fresh');
    const restored = applyRunMode(cleared, 'persistent', snapshot);
    expect(restored.persistentSession).toBe(true);
    expect(restored.targetSessionId).toBe('sess-1');
  });

  it('还原快照时 model/effort/fastMode/agentKind 整组恢复(防"跟随会话"被回填模型污染,PR #103 review)', () => {
    // 跟随会话任务(model 空)→ 切 fresh → 空 model 回填 effect 把 model 填成显式默认值
    const bound = makeForm({ targetSessionId: 'sess-1', model: '', effort: '', agentKind: 'claude-code' });
    const snapshot = captureBinding(bound);
    const cleared = applyRunMode(bound, 'fresh');
    const backfilled = { ...cleared, model: 'claude-sonnet-4-6', effort: 'high' as const };
    // 切回 bound:model 必须还原为 ''(跟随会话),否则保存会把默认模型 patch 给任务
    const restored = applyRunMode(backfilled, 'bound', snapshot);
    expect(restored.targetSessionId).toBe('sess-1');
    expect(restored.model).toBe('');
    expect(restored.effort).toBe('');
  });

  it('显式选过模型的绑定,快照还原后模型保留显式值', () => {
    const bound = makeForm({ targetSessionId: 'sess-1', model: 'claude-opus-4-8', effort: 'max' });
    const snapshot = captureBinding(bound);
    const cleared = applyRunMode(bound, 'fresh');
    const restored = applyRunMode(cleared, 'bound', snapshot);
    expect(restored.model).toBe('claude-opus-4-8');
    expect(restored.effort).toBe('max');
  });

  it('providerId 随快照整组还原(RunMode 切换不丢显式来源)', () => {
    const bound = makeForm({ targetSessionId: 'sess-1', model: 'claude-opus-4-8', providerId: 'anthropic' });
    const snapshot = captureBinding(bound);
    expect(snapshot?.providerId).toBe('anthropic');
    const cleared = applyRunMode(bound, 'fresh');
    const restored = applyRunMode(cleared, 'bound', snapshot);
    expect(restored.providerId).toBe('anthropic');
  });

  it('无 remembered 时 bound 仍置 __pending__ 占位', () => {
    const next = applyRunMode(makeForm(), 'bound', null);
    expect(next.targetSessionId).toBe(PENDING_SESSION_ID);
  });

  it('captureBinding:无真实绑定返回 null,占位不算绑定', () => {
    expect(captureBinding(makeForm())).toBeNull();
    expect(captureBinding(makeForm({ targetSessionId: PENDING_SESSION_ID }))).toBeNull();
    expect(captureBinding(makeForm({ targetSessionId: 'sess-1' }))?.targetSessionId).toBe('sess-1');
  });
});

describe('hasRealBinding / agentKind 映射', () => {
  it.each([
    ['', false],
    ['   ', false],
    [PENDING_SESSION_ID, false],
    ['sess-1', true],
  ] as const)('hasRealBinding(%j) = %s', (tgt, expected) => {
    expect(hasRealBinding({ targetSessionId: tgt })).toBe(expected);
  });

  it('sessionAgentKindToScheduleAgentKind 映射', () => {
    expect(sessionAgentKindToScheduleAgentKind('cc')).toBe('claude-code');
    expect(sessionAgentKindToScheduleAgentKind('codex')).toBe('codex');
  });
});

describe('resolveTemplateAgentFields', () => {
  const defaults = {
    // 与真实实现同口径:默认路由限定在给定来源内并整对返回。
    getDefaultRoute: (agentKind: ScheduleFormState['agentKind'], preferred?: string | null) => ({
      model: agentKind === 'codex' ? 'gpt-5.5' : 'claude-sonnet-4-6',
      providerId: preferred ?? null,
    }),
    getAgentPrefs: (agentKind: ScheduleFormState['agentKind']) =>
      agentKind === 'codex'
        ? { providerId: 'openai', effort: 'high' as const, fastMode: true }
        : { providerId: 'anthropic', effort: 'medium' as const, fastMode: false },
  };

  it('模板跨 agent 且未显式给 model 时,重建目标 agent 的 model/provider/effort/fast 组合', () => {
    const fields = resolveTemplateAgentFields(
      makeForm({
        agentKind: 'codex',
        model: 'gpt-5.5',
        providerId: 'openai',
        effort: 'high',
        fastMode: true,
      }),
      makeTemplate({ agentKind: 'claude-code' }),
      defaults,
    );

    expect(fields).toEqual({
      agentKind: 'claude-code',
      modelAgentDeviceId: '',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
    });
  });

  it('跨 agent 用默认路由时整对应用,并限定在任务记忆 / 模板的来源内', () => {
    const getDefaultRoute = vi.fn((_agent: string, preferred?: string | null) =>
      preferred === 'xd'
        ? { model: 'claude-sonnet-5', providerId: 'xd' }
        : { model: 'claude-opus-5-5', providerId: 'anthropic' });
    const withRoute = {
      getDefaultRoute,
      getAgentPrefs: () => ({ providerId: '', effort: '' as const, fastMode: false }),
    };
    const form = makeForm({ agentKind: 'codex', model: 'gpt-5.5', providerId: 'openai' });
    expect(resolveTemplateAgentFields(form, makeTemplate({ agentKind: 'claude-code' }), withRoute))
      .toMatchObject({ model: 'claude-opus-5-5', providerId: 'anthropic' });
    // 任务只记了来源(没记模型):默认模型必须由这个来源提供。
    expect(resolveTemplateAgentFields(form, makeTemplate({ agentKind: 'claude-code' }), {
      ...withRoute,
      getAgentPrefs: () => ({ providerId: 'xd', effort: '' as const, fastMode: false }),
    })).toMatchObject({ model: 'claude-sonnet-5', providerId: 'xd' });
    expect(getDefaultRoute).toHaveBeenLastCalledWith('claude-code', 'xd');
  });

  it('模板显式给 model/provider/effort/fast 时优先使用模板值', () => {
    const fields = resolveTemplateAgentFields(
      makeForm({ agentKind: 'codex', model: 'gpt-5.5', providerId: 'openai', effort: 'high', fastMode: true }),
      makeTemplate({
        agentKind: 'claude-code',
        model: 'claude-opus-4-8',
        providerId: '',
        effort: 'xhigh',
        fastMode: false,
      }),
      defaults,
    );

    expect(fields).toEqual({
      agentKind: 'claude-code',
      modelAgentDeviceId: '',
      model: 'claude-opus-4-8',
      providerId: '',
      effort: 'xhigh',
      fastMode: false,
    });
  });

  it('模板不切 agent 且未给模型字段时保留当前表单选择', () => {
    const current = makeForm({
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'gateway',
      effort: 'medium',
      fastMode: false,
    });

    expect(resolveTemplateAgentFields(current, makeTemplate({ agentKind: 'codex' }), defaults)).toEqual({
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'gateway',
      effort: 'medium',
      fastMode: false,
    });
  });
});

describe('buildHookCommandForScriptFile(脚本文件 → 调用命令)', () => {
  it('js/mjs → node;项目内转相对路径(正斜杠)', () => {
    expect(
      buildHookCommandForScriptFile('C:\\repo\\scripts\\check.mjs', {
        workingDir: 'C:\\repo',
        platform: 'win32',
      }),
    ).toBe('node scripts/check.mjs');
    expect(
      buildHookCommandForScriptFile('/repo/scripts/check.js', {
        workingDir: '/repo',
        platform: 'darwin',
      }),
    ).toBe('node scripts/check.js');
  });

  it('py → 平台分派 python/python3', () => {
    expect(
      buildHookCommandForScriptFile('C:\\x\\check.py', { platform: 'win32' }),
    ).toBe('python "C:/x/check.py"');
    expect(
      buildHookCommandForScriptFile('/x/check.py', { platform: 'darwin' }),
    ).toBe("python3 '/x/check.py'");
  });

  it('sh → bash;ps1 → 平台分派 powershell/pwsh', () => {
    expect(buildHookCommandForScriptFile('/x/gate.sh', { platform: 'darwin' })).toBe(
      "bash '/x/gate.sh'",
    );
    expect(
      buildHookCommandForScriptFile('C:\\x\\gate.ps1', { platform: 'win32' }),
    ).toBe('powershell -ExecutionPolicy Bypass -File "C:/x/gate.ps1"');
    // macOS/Linux 没有 powershell,只有 PowerShell Core(pwsh)
    expect(
      buildHookCommandForScriptFile('/x/gate.ps1', { platform: 'darwin' }),
    ).toBe("pwsh -ExecutionPolicy Bypass -File '/x/gate.ps1'");
  });

  it('直接执行分支(bat/exe/无扩展名):Windows 回写反斜杠(cmd 命令位置正斜杠不可靠)', () => {
    expect(buildHookCommandForScriptFile('C:\\x\\gate.bat', { platform: 'win32' })).toBe(
      `"C:${'\\'}x${'\\'}gate.bat"`,
    );
    // 项目内相对路径同样回写反斜杠(它是命令本身,不是解释器参数)
    expect(
      buildHookCommandForScriptFile('C:\\repo\\tools\\gate.exe', {
        workingDir: 'C:\\repo',
        platform: 'win32',
      }),
    ).toBe(`tools${'\\'}gate.exe`);
    // POSIX 直接执行保持正斜杠
    expect(buildHookCommandForScriptFile('/x/gate', { platform: 'darwin' })).toBe("'/x/gate'");
  });

  it('相对路径含 shell 元字符(无空格)也必须加引号(shell:true 下 & ( ) 会被解释)', () => {
    expect(
      buildHookCommandForScriptFile('/repo/scripts/check(weekday).mjs', {
        workingDir: '/repo',
        platform: 'darwin',
      }),
    ).toBe("node 'scripts/check(weekday).mjs'");
    expect(
      buildHookCommandForScriptFile('C:\\repo\\scripts\\check&skip.mjs', {
        workingDir: 'C:\\repo',
        platform: 'win32',
      }),
    ).toBe('node "scripts/check&skip.mjs"');
    // 直接执行分支同理(Windows 回写反斜杠后再判引号)
    expect(
      buildHookCommandForScriptFile('C:\\repo\\tools\\gate(x).exe', {
        workingDir: 'C:\\repo',
        platform: 'win32',
      }),
    ).toBe(`"tools${'\\'}gate(x).exe"`);
  });

  it('项目外绝对路径加引号;相对路径含空格也加引号', () => {
    expect(
      buildHookCommandForScriptFile('D:\\other\\check.mjs', {
        workingDir: 'C:\\repo',
        platform: 'win32',
      }),
    ).toBe('node "D:/other/check.mjs"');
    expect(
      buildHookCommandForScriptFile('C:\\repo\\my scripts\\check.mjs', {
        workingDir: 'C:\\repo',
        platform: 'win32',
      }),
    ).toBe('node "my scripts/check.mjs"');
  });

  it('Windows 大小写不敏感匹配工作目录;POSIX 敏感', () => {
    expect(
      buildHookCommandForScriptFile('c:\\Repo\\check.mjs', {
        workingDir: 'C:\\repo',
        platform: 'win32',
      }),
    ).toBe('node check.mjs');
    expect(
      buildHookCommandForScriptFile('/Repo/check.mjs', {
        workingDir: '/repo',
        platform: 'darwin',
      }),
    ).toBe("node '/Repo/check.mjs'");
  });
});

describe('buildScheduleInput — preRunHook 超时归一化', () => {
  const hookForm = (timeoutSec: string): ScheduleFormState =>
    makeForm({
      preRunHookEnabled: true,
      preRunHookCommand: 'node scripts/check.mjs',
      preRunHookTimeoutSec: timeoutSec,
    });

  it('显式 10s 原样落 10_000(默认超时已移除,不再有"等于默认就不落库"的过滤)', () => {
    const input = buildScheduleInput(hookForm('10'));
    expect(input.preRunHook?.command).toBe('node scripts/check.mjs');
    expect(input.preRunHook?.timeoutMs).toBe(10_000);
  });

  it('其它显式超时照常落显式值', () => {
    expect(buildScheduleInput(hookForm('60')).preRunHook?.timeoutMs).toBe(60_000);
  });

  it('空 / 非法超时 → undefined(不限时)', () => {
    expect(buildScheduleInput(hookForm('')).preRunHook?.timeoutMs).toBeUndefined();
    expect(buildScheduleInput(hookForm('abc')).preRunHook?.timeoutMs).toBeUndefined();
  });

  it('未启用时 preRunHook 恒带 key 且值 undefined(关闭落库的唯一通道)', () => {
    const input = buildScheduleInput(makeForm({ preRunHookEnabled: false }));
    expect(Object.prototype.hasOwnProperty.call(input, 'preRunHook')).toBe(true);
    expect(input.preRunHook).toBeUndefined();
  });
});

describe('formToProjectConfig — preRunHook 序列化(项目自动化)', () => {
  it('保留与 cronExpr 不一致的权威 intervalMs', async () => {
    const { formToProjectConfig } = await import('../projectAutomationConfig');
    const config = formToProjectConfig(
      makeForm({ cronExpr: '*/5 * * * *', intervalMs: 10 * 60_000 }),
      'auto-interval',
    );

    expect(config.cronExpr).toBe('*/5 * * * *');
    expect(config.intervalMs).toBe(10 * 60_000);
  });

  it('启用 hook 时写进 project config;未启用省略字段', async () => {
    const { formToProjectConfig } = await import('../projectAutomationConfig');
    const on = formToProjectConfig(
      makeForm({
        preRunHookEnabled: true,
        preRunHookCommand: 'node scripts/check.mjs',
        preRunHookTimeoutSec: '60',
      }),
      'auto-x',
    );
    expect(on.preRunHook).toEqual({ command: 'node scripts/check.mjs', timeoutMs: 60_000 });
    const off = formToProjectConfig(makeForm({ preRunHookEnabled: false }), 'auto-x');
    expect(off.preRunHook).toBeUndefined();
  });

  it('scheduleToProjectConfig 带回已配置的 hook(DB → schedules.json 不丢)', async () => {
    const { scheduleToProjectConfig } = await import('../projectAutomationConfig');
    const schedule = {
      id: 's1',
      name: 'n',
      prompt: 'p',
      cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      recurring: true,
      manual: false,
      agentKind: 'claude-code',
      useWorktree: false,
      persistentSession: false,
      silentWhenIdle: false,
      preRunHook: { command: 'node scripts/check.mjs', timeoutMs: 30_000 },
      notify: { desktop: true, feishu: false },
    } as never;
    const config = scheduleToProjectConfig(schedule, 'auto-x');
    expect(config.preRunHook).toEqual({ command: 'node scripts/check.mjs', timeoutMs: 30_000 });
  });
});


describe('scheduleToUserCreateInput', () => {
  it.each([undefined, 'pi'] as const)('copies the full model choice into an unbound task (override: %s)', (modelAgentKind) => {
    const original = { id: 'project-job', name: 'Job', source: 'project', projectConfigId: 'project',
      agentKind: 'codex', modelAgentKind, model: 'shared-model', providerId: 'selected', effort: 'high',
      fastMode: true, targetSessionId: 'old-target', persistentSession: true,
    } as Schedule;
    const input = scheduleToUserCreateInput(original, { name: 'Copy' });
    expect(input).toMatchObject({ name: 'Copy', agentKind: modelAgentKind ?? 'codex', modelAgentKind,
      model: 'shared-model', providerId: 'selected', effort: 'high', fastMode: true, persistentSession: true });
    expect(input).not.toHaveProperty('targetSessionId');
    expect(input).not.toHaveProperty('projectConfigId');
    expect(original.agentKind).toBe('codex');
  });
});


describe('script lifecycle serialization', () => {
  // Review regression (unit): a script-mode patch previously cleared only the
  // location/Harness, reinterpreting a retained remote model as a local route.
  it.each([
    { modelAgentDeviceId: 'shared:owner', effort: 'xhigh' as const, fastMode: 'ultrafast' as const },
    { modelAgentDeviceId: '', effort: 'low' as const, fastMode: true },
    { modelAgentDeviceId: '', effort: '' as const, fastMode: false },
  ])('keeps the complete selected route when switching to script mode (%j)', (choice) => {
    const remote = { modelAgentKind: 'codex' as const, modelAgentDeviceId: 'shared:owner',
      model: 'same-model', providerId: 'openai', effort: 'xhigh', fastMode: 'ultrafast' as const };
    const selected = { ...remote, ...choice,
      ...(!choice.modelAgentDeviceId ? { model: 'local-model', providerId: 'local-provider' } : {}) };
    const form = makeForm({ ...selected, executionMode: 'script', scriptCommand: 'node run.mjs' });
    const merged = { ...remote, ...buildScheduleInput(form) };
    // An own undefined effort clears the previous value in a Desktop patch;
    // false must likewise clear a previously enabled Fast/Ultrafast mode.
    expect(merged).toMatchObject({ ...selected, effort: choice.effort || undefined });
    expect(merged.executionMode).toBe('script');
    expect(form).toMatchObject(selected);
  });
  it('preserves owner and installed gate while keeping script cwd', () => {
    const input = buildScheduleInput(makeForm({ executionMode: 'script',
      targetSessionId: 'owner', workingDir: '/watcher', scriptCommand: 'node run.mjs',
      preRunHookEnabled: true, preRunHookCommand: 'node /watcher/gate.mjs',
    }));
    expect(input.targetSessionId).toBe('owner');
    expect(input.workingDir).toBe('/watcher');
    expect(input.preRunHook?.command).toBe('node /watcher/gate.mjs');
    expect(buildScheduleInput(makeForm({ executionMode: 'script', targetSessionId: '__pending__' })).targetSessionId).toBeUndefined();
  });
});

describe('missingRequiredTemplateParamLabel', () => {
  const radar = {
    parameters: [
      { key: 'topic', label: '关注主题', type: 'string', required: true },
    ],
  } as ScheduleTemplate;
  const competitors = {
    parameters: [
      { key: 'competitors', label: '竞品名单', type: 'string', required: true },
    ],
  } as ScheduleTemplate;

  it('returns the visible label when a required parameter is empty', () => {
    expect(missingRequiredTemplateParamLabel(radar, {})).toBe('关注主题');
    expect(missingRequiredTemplateParamLabel(competitors, { competitors: '   ' })).toBeNull();
  });

  it('accepts a filled value or a non-empty default', () => {
    expect(missingRequiredTemplateParamLabel(radar, { topic: 'AI Agent' })).toBeNull();
    expect(missingRequiredTemplateParamLabel({
      parameters: [
        { key: 'topic', label: '关注主题', type: 'string', required: true, default: 'AI' },
      ],
    } as ScheduleTemplate, {})).toBeNull();
    expect(missingRequiredTemplateParamLabel({
      parameters: [
        { key: 'suite', label: 'Suite', type: 'string', required: true, default: 'full' },
      ],
    } as ScheduleTemplate, { suite: '' })).toBeNull();
  });
});

// Plugin engines (docs/plans/acp-plugin-bridge.md, 2026-11-19), unit: the form keeps the engine next
// to the built-in choice (like the new-task draft). Minimal failing inputs: a saved plugin-engine
// automation reopening as Claude Code with model 'deepseek-v4', saving with Fast / another computer
// still attached, or dropping the worktree choice (2026-11-25: plugin engines use worktrees like built-ins).
describe('plugin engine selection', () => {
  const ENGINE = 'acp-plugin:_ns__local__dsh-acp:dsh';
  it('saves the engine as a local new-task-each-run route and reopens it as the engine', () => {
    const input = buildScheduleInput(makeForm({
      agentKind: 'codex', model: 'gpt-5.5', providerId: 'openai', fastMode: true,
      workspaceKind: 'project', workingDir: '/repo', useWorktree: true, agentDeviceId: 'studio',
      pluginEngine: { providerId: ENGINE, modelId: 'deepseek-v4', effort: 'max' },
    }));
    expect(input).toMatchObject({ agentKind: 'acp', modelAgentKind: 'acp', providerId: ENGINE, model: 'deepseek-v4',
      effort: 'max', fastMode: false, useWorktree: true, agentDeviceId: undefined, modelAgentDeviceId: undefined });
    const fields = scheduleEngineFormFields({ ...input, id: 's', status: 'active', createdAt: 1, updatedAt: 1,
      notify: { desktop: true, feishu: false } } as Schedule);
    expect(fields).toMatchObject({ pluginEngine: { providerId: ENGINE, modelId: 'deepseek-v4', effort: 'max' },
      model: '', providerId: '', modelAgentKind: undefined });
    expect(fields.agentKind).not.toBe('acp');
  });

  it('saves and reopens a bound plugin-engine override while keeping follow-task acp bindings as follow', () => {
    const input = buildScheduleInput(makeForm({
      targetSessionId: 'task-1',
      boundAgent: { sessionId: 'task-1', agentKind: 'codex' },
      agentKind: 'codex',
      model: '',
      providerId: '',
      fastMode: true,
      pluginEngine: { providerId: ENGINE, modelId: 'deepseek-v4', effort: 'high' },
    }));
    expect(input).toMatchObject({
      targetSessionId: 'task-1',
      agentKind: 'acp',
      modelAgentKind: 'acp',
      providerId: ENGINE,
      model: 'deepseek-v4',
      effort: 'high',
      fastMode: false,
      useWorktree: false,
      agentDeviceId: undefined,
      modelAgentDeviceId: '',
    });
    const reopened = scheduleEngineFormFields({
      ...input,
      id: 's-bound',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      notify: { desktop: true, feishu: false },
    } as Schedule);
    expect(reopened).toMatchObject({
      boundAgent: { sessionId: 'task-1', agentKind: 'claude-code' },
      pluginEngine: { providerId: ENGINE, modelId: 'deepseek-v4', effort: 'high' },
      model: '',
      providerId: '',
      modelAgentKind: undefined,
    });
    expect(reopened.pluginEngine?.deviceId).toBeUndefined();
    const followAcp = scheduleEngineFormFields({
      ...input,
      id: 's-follow-acp',
      agentKind: 'acp',
      modelAgentKind: undefined,
      model: undefined,
      providerId: undefined,
      effort: undefined,
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      notify: { desktop: true, feishu: false },
    } as Schedule);
    expect(followAcp.pluginEngine).toBeNull();
    expect(followAcp.boundAgent).toEqual({ sessionId: 'task-1', agentKind: 'claude-code' });
  });

  // 2026-11-26: remote plugin engines keep their deviceId across fresh and bound schedule round-trips.
  // Minimal failing input: a remote plugin engine saved with deviceId='studio' dropping its location.
  it('saves and reopens remote plugin-engine selections for fresh and bound schedules', () => {
    const freshInput = buildScheduleInput(makeForm({
      agentKind: 'codex',
      model: 'gpt-5.5',
      providerId: 'openai',
      fastMode: true,
      workspaceKind: 'project',
      workingDir: '/repo',
      useWorktree: true,
      pluginEngine: { providerId: ENGINE, modelId: 'deepseek-v4', effort: 'high', deviceId: 'studio' },
    }));
    expect(freshInput).toMatchObject({
      agentKind: 'acp',
      modelAgentKind: 'acp',
      providerId: ENGINE,
      model: 'deepseek-v4',
      effort: 'high',
      fastMode: false,
      useWorktree: true,
      agentDeviceId: 'studio',
      modelAgentDeviceId: 'studio',
    });
    const reopenedFresh = scheduleEngineFormFields({
      ...freshInput,
      id: 's-remote-fresh',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      notify: { desktop: true, feishu: false },
    } as Schedule);
    expect(reopenedFresh.pluginEngine).toEqual({
      providerId: ENGINE,
      modelId: 'deepseek-v4',
      effort: 'high',
      deviceId: 'studio',
    });

    const boundInput = buildScheduleInput(makeForm({
      targetSessionId: 'task-1',
      boundAgent: { sessionId: 'task-1', agentKind: 'codex' },
      agentKind: 'codex',
      model: '',
      providerId: '',
      pluginEngine: { providerId: ENGINE, modelId: 'deepseek-v4', deviceId: 'studio' },
    }));
    expect(boundInput).toMatchObject({
      targetSessionId: 'task-1',
      agentKind: 'acp',
      modelAgentKind: 'acp',
      providerId: ENGINE,
      model: 'deepseek-v4',
      fastMode: false,
      agentDeviceId: undefined,
      modelAgentDeviceId: 'studio',
    });
    const reopenedBound = scheduleEngineFormFields({
      ...boundInput,
      id: 's-remote-bound',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      notify: { desktop: true, feishu: false },
    } as Schedule);
    expect(reopenedBound.pluginEngine).toEqual({
      providerId: ENGINE,
      modelId: 'deepseek-v4',
      deviceId: 'studio',
    });
  });

  // 2026-11-27: persistent plugin-engine schedules preserve agentKind='acp', providerId, model,
  // effort, and deviceId both before and after binding targetSessionId.
  it('saves and reopens persistent plugin-engine schedules before and after binding', () => {
    const unboundPersistent = buildScheduleInput(makeForm({
      persistentSession: true,
      workspaceKind: 'project',
      workingDir: '/repo',
      pluginEngine: { providerId: ENGINE, modelId: 'deepseek-v4', effort: 'high', deviceId: 'studio' },
    }));
    expect(unboundPersistent).toMatchObject({
      persistentSession: true,
      agentKind: 'acp',
      modelAgentKind: 'acp',
      providerId: ENGINE,
      model: 'deepseek-v4',
      effort: 'high',
      fastMode: false,
      agentDeviceId: 'studio',
      modelAgentDeviceId: 'studio',
    });
    const boundPersistent = buildScheduleInput(makeForm({
      persistentSession: true,
      targetSessionId: 'persist-acp-1',
      boundAgent: { sessionId: 'persist-acp-1', agentKind: 'claude-code' },
      pluginEngine: { providerId: ENGINE, modelId: 'deepseek-v4', effort: 'high', deviceId: 'studio' },
    }));
    expect(boundPersistent).toMatchObject({
      persistentSession: true,
      targetSessionId: 'persist-acp-1',
      agentKind: 'acp',
      modelAgentKind: 'acp',
      providerId: ENGINE,
      model: 'deepseek-v4',
      effort: 'high',
      fastMode: false,
      agentDeviceId: 'studio',
      modelAgentDeviceId: 'studio',
    });
    const reopened = scheduleEngineFormFields({
      ...boundPersistent,
      id: 's-persist-acp',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      notify: { desktop: true, feishu: false },
    } as Schedule);
    expect(reopened.pluginEngine).toEqual({
      providerId: ENGINE,
      modelId: 'deepseek-v4',
      effort: 'high',
      deviceId: 'studio',
    });
  });

  it('keeps built-in automations unchanged', () => {
    const input = buildScheduleInput(makeForm({ agentKind: 'codex', model: 'gpt-5.5', pluginEngine: null }));
    expect(input.agentKind).toBe('codex');
    expect(scheduleEngineFormFields({ ...input, id: 's', status: 'active', createdAt: 1, updatedAt: 1,
      notify: { desktop: true, feishu: false } } as Schedule).pluginEngine).toBeNull();
  });

  // 测试价值：验证桌面端编辑启用了 sessions.dispatch 的脚本自动化时保留其 modelGroup，
  // 避免隐藏的模型区把经 MCP 配好的智能路由静默清空；依据 model-groups.md §6.3；
  // 生产入口 buildScheduleInput；最小失败输入为 executionMode='script' + sessions.dispatch + modelGroup；tier: unit。
  it('preserves modelGroup when editing script automations with sessions.dispatch capability', () => {
    const withDispatch = buildScheduleInput(makeForm({
      executionMode: 'script',
      scriptCommand: 'python3 watch.py',
      scriptCapabilities: ['github.read', 'sessions.dispatch'],
      modelGroup: 'group-worker',
    }));
    expect(withDispatch.modelGroup).toBe('group-worker');

    const withoutDispatch = buildScheduleInput(makeForm({
      executionMode: 'script',
      scriptCommand: 'python3 poll.py',
      scriptCapabilities: ['github.read'],
      modelGroup: 'group-worker',
    }));
    expect(withoutDispatch.modelGroup).toBeUndefined();
  });
});

// 运行方式的阈值只有心跳两项可编辑，其余高级项由 API 维护。清空输入必须
// 真的把这两项从保存载荷里摘掉，否则界面显示「恢复默认」但库里仍是旧值。
describe('buildResidentConfig', () => {
  it('drops editable heartbeat fields when their inputs are cleared', () => {
    expect(buildResidentConfig({
      lifecycle: 'resident',
      residentHeartbeatSec: '',
      residentHeartbeatTimeoutSec: '',
      residentConfigBase: {
        heartbeatIntervalMs: 5_000,
        heartbeatTimeoutMs: 30_000,
        startTimeoutMs: 45_000,
      },
    })).toEqual({ startTimeoutMs: 45_000 });
  });

  it('writes only the fields the user actually filled', () => {
    expect(buildResidentConfig({
      lifecycle: 'resident',
      residentHeartbeatSec: '15',
      residentHeartbeatTimeoutSec: '',
      residentConfigBase: { heartbeatIntervalMs: 5_000, heartbeatTimeoutMs: 30_000, stopGraceMs: 8_000 },
    })).toEqual({ heartbeatIntervalMs: 15_000, stopGraceMs: 8_000 });
  });
});
