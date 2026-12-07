/**
 * Opening a task on a plugin engine (docs/plans/acp-plugin-bridge.md).
 *
 * 测试价值
 * - 生产入口与可观察结果：Desktop 的任务开启准入(register.ts 的 setSessionOpeningModelAdmission)对
 *   `agent_kind = 'acp'` 调用的 admitPluginEngineSession；看准入后写进任务行的字段与拒绝原因。
 * - 规则依据：设计「任务记录」「第一期明确不支持」与「第三期：自己的其他电脑使用」：引擎是本机此刻提供的，
 *   或自己账号另一台电脑上的；SSH 与别人分享的供应商不行；不回落到内置引擎。
 * - 现有覆盖缺口：2026-11-18 实机新建插件引擎任务被内置模型目录拒绝(「Agent acp 当前不可用」)，
 *   此前没有任何测试走到这一步。
 * - 最小失败输入：可用引擎 + model 'default' 被拒；不可用 / 已卸载 / 指向另一台电脑的引擎被放行。
 * - 2026-11-22 补(插件引擎进入「设置 → 模型供应商」)：用户在那里停用的引擎、关掉的模型不能再开新任务或换过去，
 *   其余模型与「默认模型」照常；规则依据 configuration-and-overrides.md「停用是准入，隐藏不是」。
 *   最小失败输入：停用后仍放行；关掉的模型仍放行；只关一个模型却把整个引擎拒掉。
 * - tier：unit(纯函数，引擎列表由调用方传入)。
 */
import { describe, expect, it } from 'vitest';
import { providerShareGuestPeer, sharedTaskGuestPeer } from '@cindy/device-link';
import type { PluginHarness } from '../../cindy-brain/pluginHarnesses.js';
import type { SessionOpenBody } from '../../localDb/sessionOpening.js';
import {
  admitDispatchedPluginEngineTarget,
  admitPluginEngineSession as admitWith,
  admitPluginEngineSwitchTarget,
  admitRemotePluginEngineSwitchTarget,
} from '../pluginEngineSessionAdmission.js';
import { createDeviceUnresponsiveError } from '../../device-link/responsivenessTracker.js';
import type { PluginEngineModel, PluginEngineView } from '../../../shared/pluginEngines.js';

// DSH 的 reasoning_effort 是 off / low / high / max(2026-11-19 实测)；Cindy 只认 low / high / max。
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
  // 与 createUserSession 一样：渲染端的 'acp' 经类型断言进入只列内置引擎的存储 body。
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
    expect(admitPluginEngineSession(body({ effort: 'high', fastMode: true }), [harness(availability)])).toMatchObject({
      agentKind: 'acp',
      providerId: 'acp-plugin:_ns__local__dsh-acp:dsh',
      model: 'default',
      effort: '',
      fastMode: false,
      workspaceKind: 'dialogue',
    });
    expect(admitPluginEngineSession(body({ model: ' ' }), [harness(availability)]).model).toBe('default');
    expect(admitPluginEngineSession(body({ model: 'deepseek-v4' }), [harness(availability)]).model).toBe('deepseek-v4');
    expect(admitPluginEngineSession(body({ model: ' deepseek-v4 ' }), [harness(availability)]).model).toBe(' deepseek-v4 ');
  });

  // Unit: the actual task admission must use the saved default and keep explicit task choices.
  it('uses the saved offered level when a task does not choose a level', () => {
    const available = [harness({ state: 'available' })];
    const config = () => ({ modelEfforts: { 'deepseek-v4': 'low' as const, 'no-levels': 'max' as const } });
    const admit = (model: string, effort: string) => admitWith(body({ model, effort }), available, () => models, config).effort;
    expect(admit('deepseek-v4', '')).toBe('low');
    expect(admit('deepseek-v4', 'max')).toBe('max');
    expect(admit('no-levels', '')).toBe('');
  });

  // 2026-11-19 用户要求插件引擎可选思考深度：只保留该模型列出的档位，其余交给引擎自己的默认。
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

  // 引擎可以是自己账号另一台电脑上的，也可以是朋友分享过来的(`share:<id>`)；使用端免装插件，不按本机引擎列表拒绝
  // (执行电脑是否开放 remoteWorkspace / guestWorkspace 由执行电脑在任务启动时核对)。
  // 最小失败输入：本机没有任何插件引擎、agentDeviceId 指向另一台电脑或 `share:6f1c`。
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
    // Nothing set: the same result as before these settings existed.
    expect(admitWith(body({ model: 'deepseek-v4', effort: 'max' }), available, () => models, () => ({})))
      .toEqual(admitPluginEngineSession(body({ model: 'deepseek-v4', effort: 'max' }), available));
  });

  // A provider taken out of an engine is a provider of its own (review of #12242). Minimal input: it
  // is turned off, or one of its models is, while the engine itself is on.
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
      fastMode: false,
    });
    expect(admitPluginEngineSession(body({ agentDeviceId, effort: 'turbo' }), []).effort).toBe('');
  });

  // 测试价值(2026-11-27)：本机在设置页停用自己另一台电脑的插件引擎后，新建任务准入必须拒绝该远端来源，但不影响
  // 跨账号收到的分享(share:*)。生产入口：admitPluginEngineSession。最小失败输入：同账号设备停用回调返回 true。tier: unit。
  // Review G: remote input targets the original host; remote execution still must not
  // move the BYOK credential. Minimal input is the same approved route plus a device.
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
    const xaiInput = { ...input, providerId: `acp-plugin:${local.key}@xai` };
    expect(admitPluginEngineSession(xaiInput, [union])).toMatchObject({ providerId: xaiInput.providerId });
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

  // 测试价值(2026-12-04)：宿主路由插件 Harness (`acp-plugin:<key>@<hostProviderId>`) 依赖引擎显式声明
  // hostModelRouting 且指定具体模型；缺失声明或模型为 default 时必须 fail-closed 拒绝。tier: unit。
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

// Phase 2 (2026-11-19): an existing task switching onto the engine follows the same rules, and its
// permission mode is narrowed to what the engine offers (Full access only if the task had it).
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

  // The engine list main builds reports a turned-off engine as unavailable and keeps the models
  // the user turned off apart from `models` (pluginEnginesIpc); admission says which of the two it was.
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

  // Host-routed plugin harness switching and dispatch require declared hostModelRouting + concrete model.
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

    // Underlying host provider or target model disable overrides block new opens, switches, and dispatches.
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
    // Disabling built-in `xai` must not block the distinct legacy `custom:xai` provider.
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

  // 测试价值
  // - 生产入口与可观察结果：admitRemotePluginEngineSwitchTarget（任务换到 / 恢复到另一台电脑的插件引擎都经它）；
  //   读不到对方是网络失败，抛 REMOTE_AGENT_DEVICE_UNREACHABLE（Device Link 控制端为 PRECONDITION_FAILED），
  //   不是会被当成「模型没了」的 MODEL_SELECTION_UNAVAILABLE。
  // - Bug／规则依据：#15218（Device Link 熔断时抛出的链路错误被包成 MODEL_SELECTION_UNAVAILABLE，发送被挡住）。
  // - 现有覆盖缺口：远程准入此前内联在 register.ts，没有用例；本地准入用例不涉及链路失败。
  // - 最小失败输入：对方电脑熔断（listEngines 抛出 DEVICE_UNRESPONSIVE）。
  // - tier：unit。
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
  // 测试价值
  // - 生产入口与可观察结果：admitRemotePluginEngineSwitchTarget；等对方回复期间用户刚停用的引擎，这次准入也要拒绝。
  // - Bug／规则依据：PR #15224 审阅（停用设置在等远程回复之前读取，等待期间保存的停用被旧快照放行）。
  // - 现有覆盖缺口：上一条只覆盖回复前就已停用的情况，不区分读取时机。
  // - 最小失败输入：listEngines 等待期间把停用开关从关改为开。
  // - tier：unit。
  it('applies a turn-off saved while waiting for the other computer', async () => {
    let turnedOff = false;
    const listEngines = async () => { turnedOff = true; return { ok: true, result: [offered] }; };
    await expect(admitRemotePluginEngineSwitchTarget({ listEngines, unreachableCode: 'REMOTE_AGENT_DEVICE_UNREACHABLE',
      readSuspended: () => { const off = turnedOff; return () => off; } }, 'remote-device', target()))
      .rejects.toThrow('已在「设置 → 模型供应商」中停用');
  });
});
