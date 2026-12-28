import { describe, expect, it } from 'vitest';
import { providerShareGuestPeer, sharedTaskGuestPeer } from '@cindy/device-link';
import type { PluginHarness } from '../../cindy-brain/pluginHarnesses.js';
import type { SessionOpenBody } from '../../localDb/sessionOpening.js';
import {
  admitDispatchedPluginEngineTarget,
  admitPluginEngineSession as admitWith,
  assertStandardSpeedHonored,
  pluginEngineSelectionSpeed,
  admitPluginEngineSwitchTarget,
  admitRemotePluginEngineSwitchTarget,
} from '../pluginEngineSessionAdmission.js';
import { createDeviceUnresponsiveError } from '../../device-link/responsivenessTracker.js';
import type { PluginEngineModel, PluginEngineView } from '../../../shared/pluginEngines.js';

const models: PluginEngineModel[] = [
  { id: 'deepseek-v4', displayName: 'DeepSeek-V4-Pro', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  { id: 'no-levels', displayName: 'No levels' },
];
const admitPluginEngineSession = (input: SessionOpenBody, harnesses: readonly PluginHarness[]) =>
  admitWith(input, harnesses, () => models);

const harness = (availability: PluginHarness['availability']): PluginHarness => ({
  key: '_ns__local__dsh-acp:dsh',
  ghostId: '_ns__local__dsh-acp',
  harnessId: 'dsh',
  name: 'DeepSeek Harness',
  protocol: 'acp',
  availability,
});
const body = (extra: Partial<SessionOpenBody> = {}): SessionOpenBody => ({
  agentKind: 'acp' as unknown as SessionOpenBody['agentKind'],
  providerId: 'acp-plugin:_ns__local__dsh-acp:dsh',
  model: 'default',
  effort: '',
  permissionMode: 'ask',
  fastMode: false,
  workspaceKind: 'dialogue',
  ...extra,
});

describe('opening a task on a plugin engine', () => {
  it.each([
    ['available', { state: 'available', version: '0.2.2-rc.1' }],
    ['never reported', { state: 'unknown' }],
  ] as const)('admits an engine this computer offers (%s) and keeps the engine’s own model', (_label, availability) => {
    expect(admitPluginEngineSession(body({ effort: 'high' }), [harness(availability)])).toMatchObject({
      agentKind: 'acp',
      providerId: 'acp-plugin:_ns__local__dsh-acp:dsh',
      model: 'default',
      effort: '',
      fastMode: false,
      workspaceKind: 'dialogue',
    });
    expect(() => admitPluginEngineSession(body({ fastMode: true }), [harness(availability)])).toThrow('[ACP_SPEED_UNAVAILABLE]');
    expect(admitPluginEngineSession(body({ model: ' ' }), [harness(availability)]).model).toBe('default');
    expect(admitPluginEngineSession(body({ model: 'deepseek-v4' }), [harness(availability)]).model).toBe('deepseek-v4');
    expect(admitPluginEngineSession(body({ model: ' deepseek-v4 ' }), [harness(availability)]).model).toBe(' deepseek-v4 ');
  });

  it('uses the saved offered level when a task does not choose a level', () => {
    const available = [harness({ state: 'available' })];
    const config = () => ({ modelEfforts: { 'deepseek-v4': 'low' as const, 'no-levels': 'max' as const } });
    const admit = (model: string, effort: string) => admitWith(body({ model, effort }), available, () => models, config).effort;
    expect(admit('deepseek-v4', '')).toBe('low');
    expect(admit('deepseek-v4', 'max')).toBe('max');
    expect(admit('no-levels', '')).toBe('');
  });

  it('keeps a reasoning level only when the engine lists it for the chosen model', () => {
    const available = [harness({ state: 'available' })];
    expect(admitPluginEngineSession(body({ model: 'deepseek-v4', effort: 'max' }), available).effort).toBe('max');
    expect(admitPluginEngineSession(body({ model: 'deepseek-v4', effort: 'medium' }), available).effort).toBe('');
    expect(admitPluginEngineSession(body({ model: 'no-levels', effort: 'high' }), available).effort).toBe('');
    expect(admitPluginEngineSession(body({ model: 'default', effort: 'high' }), available).effort).toBe('');
  });

  it.each([
    ['the plugin reports it unavailable', body(), [harness({ state: 'unavailable', message: 'Run npm i -g @deepseek-ai/dsh' })],
      'DeepSeek Harness 当前不可用：Run npm i -g @deepseek-ai/dsh'],
    ['the plugin was turned off or removed', body(), [], '提供这个引擎的插件已停用或卸载'],
    ['no engine id', body({ providerId: 'anthropic' }), [harness({ state: 'available' })], '缺少引擎标识'],
    ['a raw provider-share wire peer', body({ agentDeviceId: providerShareGuestPeer('s1', 'm1', 'd1') }), [harness({ state: 'available' })], '无效的插件引擎运行位置'],
    ['a shared-task peer', body({ agentDeviceId: sharedTaskGuestPeer('t1', 'm1', 'd1') }), [harness({ state: 'available' })], '无效的插件引擎运行位置'],
    ['an SSH host', body({ remoteHostId: 'host-1' }), [harness({ state: 'available' })], '不能在 SSH 工作区里运行'],
  ] as const)('refuses with a reason when %s', (_label, input, harnesses, message) => {
    expect(() => admitPluginEngineSession(input, harnesses)).toThrow(message);
  });

  it('refuses an engine the user turned off and a model they turned off, and nothing else', () => {
    const available = [harness({ state: 'available' })];
    expect(() => admitWith(body(), available, () => models, () => ({ suspended: true })))
      .toThrow('DeepSeek Harness 已在「设置 → 模型供应商」中停用');
    const oneModelOff = () => ({ disabledModels: ['deepseek-v4'] });
    expect(() => admitWith(body({ model: 'deepseek-v4' }), available, () => models, oneModelOff))
      .toThrow('DeepSeek Harness 的这个模型已在「设置 → 模型供应商」中关闭');
    expect(() => admitWith(body({ model: 'default' }), available, () => models, oneModelOff)).toThrow('关闭');
    expect(admitWith(body({ model: 'no-levels' }), available, () => models, oneModelOff).model).toBe('no-levels');
    expect(() => admitWith(body(), available, () => models, oneModelOff)).toThrow('关闭');
    expect(admitWith(body({ model: 'deepseek-v4', effort: 'max' }), available, () => models, () => ({})))
      .toEqual(admitPluginEngineSession(body({ model: 'deepseek-v4', effort: 'max' }), available));
  });

  it('checks a provider taken out of an engine against its own settings', () => {
    const available = [harness({ state: 'available' })];
    const taken = 'acp-plugin:_ns__local__dsh-acp:dsh~ab12cd34';
    const own = (patch: { suspended?: boolean; disabledModels?: string[] }) =>
      (provider: { key: string }) => provider.key.endsWith('~ab12cd34') ? patch : {};
    expect(() => admitWith(body({ providerId: taken }), available, () => models, own({ suspended: true }))).toThrow('停用');
    expect(admitWith(body(), available, () => models, own({ suspended: true })).providerId).toBe('acp-plugin:_ns__local__dsh-acp:dsh');
    const modelOff = own({ disabledModels: ['deepseek-v4'] });
    expect(() => admitWith(body({ providerId: taken, model: 'deepseek-v4' }), available, () => models, modelOff)).toThrow('关闭');
    expect(admitWith(body({ model: 'deepseek-v4' }), available, () => models, modelOff).model).toBe('deepseek-v4');
  });

  it.each(['mac-mini', 'share:6f1c'])('admits an engine of %s without needing the plugin installed here', (agentDeviceId) => {
    expect(admitPluginEngineSession(body({ agentDeviceId, model: '', effort: 'high', fastMode: true }), [])).toMatchObject({
      agentKind: 'acp',
      providerId: 'acp-plugin:_ns__local__dsh-acp:dsh',
      agentDeviceId,
      model: 'default',
      effort: 'high',
      fastMode: true,
    });
    expect(admitPluginEngineSession(body({ agentDeviceId, effort: 'turbo' }), []).effort).toBe('');
  });

  it('admits a local BYOK relay engine and refuses execution on another computer', () => {
    const approved = { ...harness({ state: 'available' }), byokModelRelay: true as const };
    const routing = { protocols: ['anthropic-messages' as const] };
    const local = { ...approved, hostModelRouting: routing };
    const providerId = 'byok-00000000-0000-4000-8000-000000000001';
    const input = body({ providerId: `acp-plugin:${local.key}@${providerId}`, model: `${providerId}/sonnet` });
    expect(() => admitPluginEngineSession(input, [approved])).toThrow('不支持绑定');
    expect(() => admitPluginEngineSession(input, [{ ...harness({ state: 'available' }), hostModelRouting: routing }]))
      .toThrow('不支持绑定');
    expect(() => admitPluginEngineSession(input, [{ ...approved, hostModelRouting: { protocols: ['openai-responses'] } }]))
      .toThrow('不支持绑定');
    expect(() => admitPluginEngineSession(input, [{ ...local, hostModelRouting: { ...routing, providers: ['xai'] } }]))
      .toThrow('不支持绑定');
    const byokOnly = { ...local, hostModelRouting: { ...routing, providers: ['byok'] } };
    expect(admitPluginEngineSession(input, [byokOnly])).toMatchObject({ providerId: input.providerId });
    for (const other of ['personal-messages', 'xai']) {
      expect(() => admitPluginEngineSession({ ...input, providerId: `acp-plugin:${local.key}@${other}` }, [byokOnly]))
        .toThrow('不支持绑定');
    }
    const union = { ...local, hostModelRouting: { ...routing, providers: ['byok', 'xai'] } };
    const xaiInput = { ...input, providerId: `acp-plugin:${local.key}@xai`, model: 'grok-4' };
    expect(() => admitPluginEngineSession(xaiInput, [union])).toThrow('不支持绑定');
    const dualProtocol = {
      ...union,
      hostModelRouting: { ...union.hostModelRouting, protocols: ['anthropic-messages' as const, 'openai-responses' as const] },
    };
    expect(admitPluginEngineSession(xaiInput, [dualProtocol])).toMatchObject({ providerId: xaiInput.providerId });
    expect(admitPluginEngineSession(input, [dualProtocol])).toMatchObject({ providerId: input.providerId });
    expect(admitPluginEngineSession(input, [local])).toMatchObject({
      providerId: input.providerId, model: input.model,
    });
    expect(() => admitPluginEngineSession({ ...input, agentDeviceId: 'other-computer' }, [local]))
      .toThrow('仅能在本机使用');
  });

  it('refuses a same-account remote plugin engine disabled locally while leaving received shares untouched', () => {
    const disabled = (deviceId: string, providerId: string) =>
      deviceId === 'mac-mini' && providerId === 'acp-plugin:_ns__local__dsh-acp:dsh';
    expect(() => admitWith(body({ agentDeviceId: 'mac-mini' }), [], () => models, undefined, disabled)).toThrow('停用');
    expect(admitWith(body({ agentDeviceId: 'share:6f1c' }), [], () => models, undefined, () => true).agentDeviceId).toBe('share:6f1c');
  });

  it('admits host-routed plugin harnesses with concrete models and rejects undeclared or default-model requests', () => {
    const routedHarness: PluginHarness = {
      key: '_root__grok-acp:grok',
      ghostId: '_root__grok-acp',
      harnessId: 'grok',
      name: 'Grok',
      protocol: 'acp',
      availability: { state: 'available' },
      hostModelRouting: { protocols: ['openai-responses'] },
    };
    const standaloneHarness: PluginHarness = {
      key: '_root__grok-acp:grok',
      ghostId: '_root__grok-acp',
      harnessId: 'grok',
      name: 'Grok',
      protocol: 'acp',
      availability: { state: 'available' },
    };
    const admitted = admitPluginEngineSession(
      body({ providerId: 'acp-plugin:_root__grok-acp:grok@xai', model: 'grok-4.6', effort: 'high' }),
      [routedHarness],
    );
    expect(admitted).toMatchObject({
      providerId: 'acp-plugin:_root__grok-acp:grok@xai',
      model: 'grok-4.6',
      effort: 'high',
      fastMode: false,
    });
    expect(() => admitPluginEngineSession(
      body({ providerId: 'acp-plugin:_root__grok-acp:grok@xai', model: 'default' }),
      [routedHarness],
    )).toThrow('需要指定具体模型');
    expect(() => admitPluginEngineSession(
      body({ providerId: 'acp-plugin:_root__grok-acp:grok@xai', model: 'grok-4.6' }),
      [standaloneHarness],
    )).toThrow('不支持绑定 Cindy 模型供应商');
  });
});

describe('switching an existing task onto a plugin engine', () => {
  const view = (availability: PluginEngineView['availability']): PluginEngineView => ({
    key: '_ns__local__dsh-acp:dsh', providerId: 'acp-plugin:_ns__local__dsh-acp:dsh',
    ghostId: '_ns__local__dsh-acp', harnessId: 'dsh', name: 'DeepSeek Harness', availability, models,
    permissionModes: [{ id: 'default', displayName: 'Default' }, { id: 'plan', displayName: 'Plan' },
      { id: 'bypassPermissions', displayName: 'Allow all' }],
    defaultPermissionMode: 'default',
  });
  const target = (extra: Partial<Parameters<typeof admitPluginEngineSwitchTarget>[0]> = {}) => ({
    providerId: 'acp-plugin:_ns__local__dsh-acp:dsh', model: 'deepseek-v4', ...extra,
  });

  it('keeps an offered mode, else the mode a new task on the engine starts in', () => {
    const engines = [view({ state: 'available' })];
    expect(admitPluginEngineSwitchTarget(target({ permissionMode: 'bypassPermissions' }), engines).permissionMode)
      .toBe('bypassPermissions');
    expect(admitPluginEngineSwitchTarget(target({ permissionMode: 'plan' }), engines).permissionMode).toBe('plan');
    expect(admitPluginEngineSwitchTarget(target({ permissionMode: 'acceptEdits' }), engines).permissionMode).toBe('default');
    expect(admitPluginEngineSwitchTarget(target({ permissionMode: 'ask' }), engines).permissionMode).toBe('default');
  });

  it('keeps only a listed reasoning level and names the engine', () => {
    const engines = [view({ state: 'available' })];
    expect(admitPluginEngineSwitchTarget(target({ effort: 'max' }), engines)).toMatchObject({
      model: 'deepseek-v4', effort: 'max', engineName: 'DeepSeek Harness',
    });
    expect(admitPluginEngineSwitchTarget(target({ effort: 'xhigh' }), engines).effort).toBe('');
    expect(admitPluginEngineSwitchTarget(target({ model: ' ' }), engines).model).toBe('default');
    expect(admitPluginEngineSwitchTarget(target({ model: ' deepseek-v4 ' }), engines).model).toBe(' deepseek-v4 ');
  });

  it.each([
    ['turned off or removed', [], '提供这个引擎的插件已停用或卸载'],
    ['reported unavailable', [view({ state: 'unavailable', message: 'Run npm i -g @deepseek-ai/dsh' })],
      'DeepSeek Harness 当前不可用：Run npm i -g @deepseek-ai/dsh'],
  ] as const)('refuses an engine that is %s', (_label, engines, message) => {
    expect(() => admitPluginEngineSwitchTarget(target(), engines)).toThrow(message);
  });

  it('refuses an engine the user turned off and a model they turned off, and nothing else', () => {
    const suspended: PluginEngineView = {
      ...view({ state: 'unavailable', reason: 'suspended' }), suspended: true,
    };
    expect(() => admitPluginEngineSwitchTarget(target(), [suspended]))
      .toThrow('DeepSeek Harness 已在「设置 → 模型供应商」中停用');
    const oneModelOff: PluginEngineView = {
      ...view({ state: 'available' }), models: [models[1]!], disabledModels: [models[0]!],
    };
    expect(() => admitPluginEngineSwitchTarget(target(), [oneModelOff]))
      .toThrow('DeepSeek Harness 的这个模型已在「设置 → 模型供应商」中关闭');
    expect(admitPluginEngineSwitchTarget(target({ model: 'no-levels' }), [oneModelOff]).model).toBe('no-levels');
    expect(admitPluginEngineSwitchTarget(target({ model: 'default' }), [oneModelOff]).model).toBe('default');
  });

  it('only treats an unlisted local bound model as unconfirmed without any catalog evidence', () => {
    const key = '_ns__local__dsh-acp:dsh~ab12cd34';
    const empty = {
      ...view({ state: 'available' }), key, providerId: `acp-plugin:${key}`, models: [], defaultModelAllowed: false,
    };
    const selected = target({ providerId: empty.providerId });
    const admit = (engine: PluginEngineView, model = selected.model) => admitPluginEngineSwitchTarget(
      { ...selected, model }, [engine], undefined, provider => ({
        disabledModels: provider.key === key ? ['no-levels'] : ['deepseek-v4'],
      }),
    );
    expect(() => admit(empty)).toThrow('[MODEL_CATALOG_UNCONFIRMED]');
    expect(() => admit(empty)).not.toThrow('重新选择模型');
    expect(admit({ ...empty, models: [models[0]!], disabledModels: [models[1]!] })).toMatchObject({ model: 'deepseek-v4' });
    expect(() => admit(empty, 'no-levels')).toThrow('已在「设置 → 模型供应商」中关闭');
    expect(() => admit(empty, 'default')).toThrow('没有开放');
    expect(() => admit({ ...empty, models: [{ id: 'different', displayName: 'Different' }] })).toThrow('没有开放');
    expect(() => admit({ ...empty, disabledModels: [models[1]!] })).toThrow('没有开放');
    expect(() => admit({ ...empty, disabledModels: models })).toThrow('已在「设置 → 模型供应商」中关闭');
    expect(() => admitPluginEngineSwitchTarget(selected, [empty])).toThrow('没有开放');
    expect(() => admitPluginEngineSwitchTarget(selected, [empty], undefined, () => ({}))).toThrow('没有开放');
  });

  it('does not interpret a restricted remote offer as a missing local catalog', async () => {
    const remote = { ...offered, models: [], defaultModelAllowed: false };
    await expect(admitRemotePluginEngineSwitchTarget({
      listEngines: async () => ({ ok: true, result: [remote] }), unreachableCode: 'PRECONDITION_FAILED',
    }, 'remote-device', target())).rejects.toThrow('没有开放');
    await expect(admitRemotePluginEngineSwitchTarget({
      listEngines: async () => ({ ok: true, result: [{ ...remote, remoteUse: { supported: true, enabled: false } }] }),
      unreachableCode: 'PRECONDITION_FAILED',
    }, 'remote-device', target())).rejects.toThrow('插件已停用或卸载');
  });

  it('admits only the speeds the chosen model offers and settles a remembered one', () => {
    const offered: PluginEngineView = {
      ...view({ state: 'available' }),
      models: [
        { id: 'quick', displayName: 'Quick', speeds: ['standard', 'ultrafast'] },
        { id: 'plain', displayName: 'Plain' },
        { id: 'always', displayName: 'Always', speeds: ['fast', 'ultrafast'] },
      ],
    };
    const admit = (model: string, speed: { fastMode?: unknown; carriedFastMode?: unknown }) =>
      admitPluginEngineSwitchTarget({ providerId: offered.providerId, model, ...speed }, [offered]).fastMode;
    expect(admit('quick', { fastMode: 'ultrafast' })).toBe('ultrafast');
    expect(admit('quick', { fastMode: false, carriedFastMode: 'ultrafast' })).toBe(false);
    expect(() => admit('quick', { fastMode: true })).toThrow('[ACP_SPEED_UNAVAILABLE]');
    expect(() => admit('plain', { fastMode: 'ultrafast' })).toThrow('[ACP_SPEED_UNAVAILABLE]');
    expect(admit('quick', { carriedFastMode: 'ultrafast' })).toBe('ultrafast');
    expect(admit('quick', { carriedFastMode: true })).toBe(false);
    expect(admit('plain', { carriedFastMode: true })).toBe(false);
    expect(admit('always', { fastMode: false })).toBe(true);
    expect(admit('always', { carriedFastMode: false })).toBe(true);
  });

  it('opens a task with an inherited speed at one the model offers', () => {
    const open = (speed: Partial<SessionOpenBody>) =>
      admitPluginEngineSession(body({ model: 'deepseek-v4', ...speed }), [harness({ state: 'available' })]);
    expect(open({ carriedFastMode: true }).fastMode).toBe(false);
    expect(() => open({ fastMode: true })).toThrow('[ACP_SPEED_UNAVAILABLE]');
  });

  it('rejects a deliberate Standard choice the model cannot honor', () => {
    expect(() => assertStandardSpeedHonored(false, true)).toThrow('[ACP_SPEED_UNAVAILABLE]');
    expect(() => assertStandardSpeedHonored(false, false)).not.toThrow();
    expect(() => assertStandardSpeedHonored(undefined, true)).not.toThrow();
  });

  it.each([
    ['an effort-only change', { fastMode: false, taskChoice: true as const }, true, undefined, { explicit: false, fastMode: 'ultrafast' }],
    ['a model change', { fastMode: false, taskChoice: true as const }, false, undefined, { explicit: false, fastMode: false }],
    ['a chosen speed', { fastMode: true }, true, undefined, { explicit: true, fastMode: true }],
    ['a deliberate Standard', { fastMode: false, taskChoice: true as const }, true, true, { explicit: true, fastMode: false }],
    ['an unchanged saved speed', { fastMode: 'ultrafast' as const }, true, undefined, { explicit: false, fastMode: 'ultrafast' }],
    ['no selection', undefined, true, undefined, { explicit: false, fastMode: 'ultrafast' }],
  ])('reads the speed intent of %s', (_name, selection, sameModel, explicit, expected) => {
    expect(pluginEngineSelectionSpeed({ selection, stored: 'ultrafast', sameModel, explicit })).toEqual(expected);
  });

  it('admits Cindy AI host-routed plugin engines only when the provider is allowlisted', () => {
    const routedEngine: PluginEngineView = {
      ...view({ state: 'available' }),
      key: '_root__grok-acp:grok',
      providerId: 'acp-plugin:_root__grok-acp:grok',
      ghostId: '_root__grok-acp',
      harnessId: 'grok',
      name: 'Grok',
      models: [],
      hostModelRouting: { protocols: ['openai-responses', 'anthropic-messages'], providers: ['xd'] },
    };
    const target = {
      providerId: 'acp-plugin:_root__grok-acp:grok@xd',
      model: 'gpt-5.4',
    };
    expect(admitPluginEngineSwitchTarget(target, [routedEngine])).toMatchObject({
      model: 'gpt-5.4',
      engineName: 'Grok',
    });
    expect(admitDispatchedPluginEngineTarget(target, [routedEngine])).toMatchObject({
      model: 'gpt-5.4',
      engineName: 'Grok',
    });
    const xdModelOff = { disabledModels: { 'xd:gpt-5.4': true } };
    for (const model of ['gpt-5.4', 'xd/gpt-5.4']) {
      expect(() => admitPluginEngineSwitchTarget({ ...target, model }, [routedEngine], xdModelOff))
        .toThrow('所选模型已在「设置 → 模型供应商」中关闭');
      expect(() => admitDispatchedPluginEngineTarget({ ...target, model }, [routedEngine], xdModelOff))
        .toThrow('所选模型已在「设置 → 模型供应商」中关闭');
    }
    expect(admitPluginEngineSwitchTarget({ ...target, model: 'gpt-5.5' }, [routedEngine], xdModelOff).model)
      .toBe('gpt-5.5');
    expect(() => admitPluginEngineSwitchTarget({ ...target, model: 'default' }, [routedEngine]))
      .toThrow('必须指定具体模型');
    expect(() => admitPluginEngineSwitchTarget(target, [{
      ...routedEngine,
      hostModelRouting: { protocols: ['openai-responses', 'anthropic-messages'], providers: ['xai'] },
    }])).toThrow(/does not support|不支持/);
    expect(() => admitPluginEngineSwitchTarget(target, [routedEngine], { disabledProviders: { xd: true } }))
      .toThrow('所选模型供应商已在「设置 → 模型供应商」中停用');
  });

  it('checks XD model aliases against disabled model overrides when opening a task', () => {
    const routedHarness: PluginHarness = {
      ...harness({ state: 'available' }),
      hostModelRouting: { protocols: ['openai-responses'], providers: ['xd'] },
    };
    const input = (model: string) => body({
      providerId: 'acp-plugin:_ns__local__dsh-acp:dsh@xd',
      model,
    });
    const access = { disabledModels: { 'xd:gpt-5.4': true } };
    for (const model of ['gpt-5.4', 'xd/gpt-5.4']) {
      expect(() => admitWith(input(model), [routedHarness], () => [], undefined, undefined, access))
        .toThrow('所选模型已在「设置 → 模型供应商」中关闭');
    }
    expect(admitWith(input('gpt-5.5'), [routedHarness], () => [], undefined, undefined, access).model)
      .toBe('gpt-5.5');
    expect(() => admitWith(input('gpt-5.4'), [routedHarness], () => [], undefined, undefined, {
      disabledModels: { 'xd:xd/gpt-5.4': true },
    })).toThrow('所选模型已在「设置 → 模型供应商」中关闭');
  });

  it('admits host-routed plugin harness switch and dispatch targets only with concrete models', () => {
    const routedEngine: PluginEngineView = {
      ...view({ state: 'available' }),
      key: '_root__grok-acp:grok',
      providerId: 'acp-plugin:_root__grok-acp:grok',
      ghostId: '_root__grok-acp',
      harnessId: 'grok',
      name: 'Grok',
      models: [],
      hostModelRouting: { protocols: ['openai-responses'] },
    };
    const standaloneEngine = view({ state: 'available' });

    expect(admitPluginEngineSwitchTarget(
      { providerId: 'acp-plugin:_root__grok-acp:grok@xai', model: 'grok-4.6', effort: 'high', permissionMode: 'plan' },
      [routedEngine],
    )).toEqual({
      model: 'grok-4.6',
      effort: 'high',
      fastMode: false,
      permissionMode: 'plan',
      engineName: 'Grok',
    });
    expect(admitDispatchedPluginEngineTarget(
      { providerId: 'acp-plugin:_root__grok-acp:grok@xai', model: 'grok-4.6', permissionMode: 'default' },
      [routedEngine],
    )).toMatchObject({ model: 'grok-4.6', engineName: 'Grok' });

    expect(() => admitPluginEngineSwitchTarget(
      { providerId: 'acp-plugin:_root__grok-acp:grok@xai', model: 'default' },
      [routedEngine],
    )).toThrow('必须指定具体模型');
    expect(() => admitDispatchedPluginEngineTarget(
      { providerId: 'acp-plugin:_ns__local__dsh-acp:dsh@xai', model: 'grok-4.6' },
      [standaloneEngine],
    )).toThrow('does not support host model routing');

    const routedHarness: PluginHarness = {
      ...harness({ state: 'available' }),
      key: '_root__grok-acp:grok',
      ghostId: '_root__grok-acp',
      harnessId: 'grok',
      name: 'Grok',
      hostModelRouting: { protocols: ['openai-responses'] },
    };
    expect(() => admitWith(
      body({ providerId: 'acp-plugin:_root__grok-acp:grok@xai', model: 'grok-4.6' }),
      [routedHarness],
      () => [],
      undefined,
      undefined,
      { disabledProviders: { xai: true } },
    )).toThrow('所选模型供应商已在「设置 → 模型供应商」中停用');
    expect(() => admitWith(
      body({ providerId: 'acp-plugin:_root__grok-acp:grok@xai', model: 'grok-4.6' }),
      [routedHarness],
      () => [],
      undefined,
      undefined,
      { disabledModels: { 'xai:xai/grok-4.6': true } },
    )).toThrow('所选模型已在「设置 → 模型供应商」中关闭');
    expect(() => admitPluginEngineSwitchTarget(
      { providerId: 'acp-plugin:_root__grok-acp:grok@my-relay', model: 'grok-4' },
      [routedEngine],
      { disabledProviders: { 'my-relay': true } },
    )).toThrow('所选模型供应商已在「设置 → 模型供应商」中停用');
    expect(() => admitPluginEngineSwitchTarget(
      { providerId: 'acp-plugin:_root__grok-acp:grok@custom:xai', model: 'grok-4' },
      [routedEngine],
      { disabledProviders: { 'custom:xai': true } },
    )).toThrow('所选模型供应商已在「设置 → 模型供应商」中停用');
    expect(admitPluginEngineSwitchTarget(
      { providerId: 'acp-plugin:_root__grok-acp:grok@custom:xai', model: 'grok-4' },
      [routedEngine],
      { disabledProviders: { xai: true } },
    ).model).toBe('grok-4');
    expect(() => admitDispatchedPluginEngineTarget(
      { providerId: 'acp-plugin:_root__grok-acp:grok@xai', model: 'xai/grok-4.6' },
      [routedEngine],
      { disabledModels: { 'xai:grok-4.6': true } },
    )).toThrow('所选模型已在「设置 → 模型供应商」中关闭');
  });

  const offered = { ...view({ state: 'available' }), remoteUse: { supported: true, enabled: true } };
  it.each([
    ['the circuit to that computer is open', () => Promise.reject(createDeviceUnresponsiveError('remote-device'))],
    ['that computer does not answer', () => Promise.resolve({ ok: false })],
  ])('treats %s as unreachable, not as an unavailable model', async (_label, listEngines) => {
    for (const unreachableCode of ['REMOTE_AGENT_DEVICE_UNREACHABLE', 'PRECONDITION_FAILED'] as const) {
      await expect(admitRemotePluginEngineSwitchTarget({ listEngines, unreachableCode }, 'remote-device', target()))
        .rejects.toMatchObject({ code: unreachableCode });
    }
  });
  it('admits an offered remote engine and refuses one the user turned off here', async () => {
    const listEngines = async () => ({ ok: true, result: [offered] });
    await expect(admitRemotePluginEngineSwitchTarget({ listEngines, unreachableCode: 'REMOTE_AGENT_DEVICE_UNREACHABLE' },
      'remote-device', target())).resolves.toMatchObject({ model: 'deepseek-v4' });
    await expect(admitRemotePluginEngineSwitchTarget({ listEngines, unreachableCode: 'REMOTE_AGENT_DEVICE_UNREACHABLE',
      readSuspended: () => () => true }, 'remote-device', target())).rejects.toThrow('已在「设置 → 模型供应商」中停用');
  });
  it('applies a turn-off saved while waiting for the other computer', async () => {
    let turnedOff = false;
    const listEngines = async () => { turnedOff = true; return { ok: true, result: [offered] }; };
    await expect(admitRemotePluginEngineSwitchTarget({ listEngines, unreachableCode: 'REMOTE_AGENT_DEVICE_UNREACHABLE',
      readSuspended: () => { const off = turnedOff; return () => off; } }, 'remote-device', target()))
      .rejects.toThrow('已在「设置 → 模型供应商」中停用');
  });
});
