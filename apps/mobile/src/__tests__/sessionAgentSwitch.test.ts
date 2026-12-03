import { describe, expect, it } from 'vitest';

import {
  effectiveAgentDeviceId,
  intentChangesAgentLocation,
  mobileAgentLabel,
  mobileAgentLabelFromUnknown,
  mobileAgentVendor,
  normalizeSessionAgentSwitchIntent,
  readAgentSwitchLocationTarget,
  resolveAgentLocationPick,
  resolveComposerModelPillCopy,
  sessionAgentKind,
  sessionAgentRunsOnOtherComputer,
  supportsMobileSessionAgentSwitch,
} from '@/session/sessionAgentSwitch';
import type { MobileAgentCapabilities } from '@/session/agentCapabilities';

describe('mobile session Agent switch contract', () => {
  it('normalizes only the public pending intent fields', () => {
    expect(normalizeSessionAgentSwitchIntent({
      targetAgentKind: 'codex',
      model: 'gpt-5.5',
      providerId: null,
      effort: 'high',
      fastMode: true,
      preparation: 'failed',
      preparationError: 'target unavailable',
      resumeFallbackRecovery: { handoff: 'must stay on desktop main' },
    })).toEqual({
      targetAgentKind: 'codex',
      model: 'gpt-5.5',
      providerId: null,
      effort: 'high',
      fastMode: true,
      preparation: 'failed',
      preparationError: 'target unavailable',
    });
    expect(normalizeSessionAgentSwitchIntent(null)).toBeNull();
    expect(normalizeSessionAgentSwitchIntent({ targetAgentKind: 'codex', model: '' })).toBeNull();
    expect(normalizeSessionAgentSwitchIntent({
      targetAgentKind: 'gemini', model: 'x', providerId: null,
    })).toBeNull();
    // providerId 缺失(undefined)按 null 处理,不丢弃合法 intent(对齐桌面 `providerId ?? null`)。
    expect(normalizeSessionAgentSwitchIntent({
      targetAgentKind: 'codex', model: 'gpt-5.5',
    })).toEqual({ targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null });
    // 只有非 string / 非 null / 非 undefined 的脏值才判非法。
    expect(normalizeSessionAgentSwitchIntent({
      targetAgentKind: 'codex', model: 'gpt-5.5', providerId: 123,
    })).toBeNull();
  });

  it('maps DB Agent kinds and labels consistently', () => {
    expect(sessionAgentKind({ agentKind: 'cc' })).toBe('claude-code');
    expect(sessionAgentKind({ agentKind: 'codex' })).toBe('codex');
    expect(sessionAgentKind({ agentKind: 'pi' })).toBe('pi');
    expect(mobileAgentLabel('claude-code')).toBe('Claude Code');
    expect(mobileAgentLabel('codex')).toBe('Codex');
    expect(mobileAgentLabel('pi')).toBe('Pi');
    expect(mobileAgentLabelFromUnknown('pi')).toBe('Pi');
    expect(mobileAgentVendor('claude-code')).toBe('cc');
    expect(mobileAgentVendor('codex')).toBe('codex');
    expect(mobileAgentVendor('pi')).toBe('pi');
    expect(normalizeSessionAgentSwitchIntent({
      targetAgentKind: 'pi', model: 'gpt-5.5', providerId: 'openai',
    })).toEqual({ targetAgentKind: 'pi', model: 'gpt-5.5', providerId: 'openai' });
  });

  it('requires host capability, allows Orca, and excludes SSH sessions', () => {
    const supported: MobileAgentCapabilities = {
      availableModels: [],
      effortLevels: [],
      permissionModes: [],
      hasFastMode: false,
      planModeSupported: false,
      supportsSessionAgentSwitch: true,
    };
    expect(supportsMobileSessionAgentSwitch({ remoteHostId: null, orcaRole: null }, supported)).toBe(true);
    expect(supportsMobileSessionAgentSwitch({ remoteHostId: 'ssh-1', orcaRole: null }, supported)).toBe(false);
    expect(supportsMobileSessionAgentSwitch({ remoteHostId: null, orcaRole: 'lead' }, supported)).toBe(true);
    expect(supportsMobileSessionAgentSwitch({ remoteHostId: null, orcaRole: 'worker' }, supported)).toBe(true);
    expect(supportsMobileSessionAgentSwitch(
      { remoteHostId: null, orcaRole: null },
      { ...supported, supportsSessionAgentSwitch: false },
    )).toBe(false);
    expect(supportsMobileSessionAgentSwitch({ remoteHostId: null, orcaRole: null }, null)).toBe(false);
  });
});

describe('remote Agent location (Agent runs on another computer)', () => {
  const remoteSession = { agentDeviceId: 'device-office-pc' };
  const localSession = { agentDeviceId: null };
  const intentTo = (agentDeviceId: string | null) => ({
    targetAgentKind: 'claude-code' as const, model: 'm', providerId: null, agentDeviceId,
  });

  it('keeps the optional agentDeviceId of a pending intent', () => {
    expect(normalizeSessionAgentSwitchIntent({
      targetAgentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      agentDeviceId: null,
    })).toEqual({
      targetAgentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      agentDeviceId: null,
    });
    expect(normalizeSessionAgentSwitchIntent({
      targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null, agentDeviceId: 'device-office-pc',
    })).toEqual({
      targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null, agentDeviceId: 'device-office-pc',
    });
    // 缺省 = 位置不变,不补出该键。
    expect(normalizeSessionAgentSwitchIntent({
      targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null,
    })).not.toHaveProperty('agentDeviceId');
    // 脏值与其它字段同口径判非法。
    expect(normalizeSessionAgentSwitchIntent({
      targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null, agentDeviceId: 42,
    })).toBeNull();
    expect(normalizeSessionAgentSwitchIntent({
      targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null, agentDeviceId: '',
    })).toBeNull();
  });

  it('tells where the Agent runs now and for the next message', () => {
    expect(sessionAgentRunsOnOtherComputer(remoteSession)).toBe(true);
    expect(sessionAgentRunsOnOtherComputer({ agentDeviceId: null })).toBe(false);
    expect(sessionAgentRunsOnOtherComputer({ agentDeviceId: '' })).toBe(false);
    expect(sessionAgentRunsOnOtherComputer({})).toBe(false);
    expect(sessionAgentRunsOnOtherComputer(null)).toBe(false);
    expect(intentChangesAgentLocation(intentTo(null))).toBe(true);
    expect(intentChangesAgentLocation(intentTo('device-studio-mac'))).toBe(true);
    expect(intentChangesAgentLocation({ targetAgentKind: 'codex', model: 'm', providerId: null })).toBe(false);
    expect(intentChangesAgentLocation(null)).toBe(false);
    expect(effectiveAgentDeviceId(remoteSession, null)).toBe('device-office-pc');
    expect(effectiveAgentDeviceId(localSession, null)).toBeNull();
    expect(effectiveAgentDeviceId(remoteSession, intentTo(null))).toBeNull();
    expect(effectiveAgentDeviceId(localSession, intentTo('device-studio-mac'))).toBe('device-studio-mac');
    // 不带位置的意图(只换引擎 / 模型)不改位置。
    expect(effectiveAgentDeviceId(remoteSession, {
      targetAgentKind: 'codex', model: 'm', providerId: null,
    })).toBe('device-office-pc');
  });

  it.each([
    { session: localSession, catalogDeviceId: null },
    { session: remoteSession, catalogDeviceId: 'device-office-pc' },
  ])('omits the position when selecting from the task’s current computer', (input) => {
    expect(resolveAgentLocationPick({ ...input, movable: false })).toEqual({});
  });

  it.each([
    { session: localSession, catalogDeviceId: 'device-studio-mac' },
    { session: remoteSession, catalogDeviceId: null },
    { session: remoteSession, catalogDeviceId: 'device-studio-mac' },
  ])('only emits a move when the task can change computers', (input) => {
    expect(resolveAgentLocationPick({ ...input, movable: true })).toEqual({ agentDeviceId: input.catalogDeviceId });
    expect(resolveAgentLocationPick({ ...input, movable: false })).toBeNull();
  });

  it('reads the boundary location only when the Agent changed computers', () => {
    expect(readAgentSwitchLocationTarget(undefined)).toBeNull();
    expect(readAgentSwitchLocationTarget({ fromAgentKind: 'cc', toAgentKind: 'codex' })).toBeNull();
    expect(readAgentSwitchLocationTarget({ toAgentDeviceId: null, toAgentDeviceName: 'Studio Mac' }))
      .toEqual({ kind: 'named', name: 'Studio Mac' });
    expect(readAgentSwitchLocationTarget({ toAgentDeviceId: null, toAgentDeviceName: null }))
      .toEqual({ kind: 'thisComputer' });
    expect(readAgentSwitchLocationTarget({ toAgentDeviceId: 'device-office-pc', toAgentDeviceName: ' ' }))
      .toEqual({ kind: 'otherComputer' });
  });
});

// 依据：docs/product-rules/model-selector-unified.md §1.1（2026-11-30 裁决，PR #13993 桌面已落地）。
// 覆盖缺口：移动端此前在待生效切换时给药丸加「下条消息」和引擎名前缀，且缺少药丸文案纯函数单测。
// 最小失败输入 / tier：unit，传入无 preparation 的跨引擎或插件引擎待切换意图，断言药丸不含待生效或引擎名前缀、仅 preparing/failed 与默认模型保留对应前缀。
describe('composer model pill copy (aligned with desktop §1.1)', () => {
  const labels = {
    preparation: (state: 'preparing' | 'failed') => (state === 'preparing' ? '准备中…' : '切换失败'),
    nextAgentSwitch: (agent: string, model: string) => `下条切到 ${agent} · ${model}`,
    nextModelSelection: (model: string) => `下条 · ${model}`,
  };

  it.each([
    {
      name: 'pending built-in cross-engine switch omits pending and engine prefixes on the pill',
      input: {
        builtinModelSummary: 'GPT-6 Astra · 高',
        builtinSwitch: { targetAgentKind: 'codex' as const, switchesAgent: true },
        nextAgentDeviceName: 'Mac Studio',
      },
      expected: {
        label: 'GPT-6 Astra · 高',
        accessibilityDetails: '下条切到 Codex · GPT-6 Astra · 高, Mac Studio',
      },
    },
    {
      name: 'pending built-in same-engine switch keeps next-message context only in accessibility',
      input: {
        builtinModelSummary: 'Opus 4.8 · 中',
        builtinSwitch: { targetAgentKind: 'claude-code' as const, switchesAgent: false },
      },
      expected: {
        label: 'Opus 4.8 · 中',
        accessibilityDetails: '下条 · Opus 4.8 · 中',
      },
    },
    {
      name: 'pending plugin engine with concrete model omits both pending and engine/device prefixes',
      input: {
        pluginEngine: {
          engineName: 'Antigravity',
          sourceName: 'Antigravity · Mac Studio',
          modelSummary: 'Gemini 4 Neon · 超高',
          isDefaultModel: false,
          pending: true,
        },
        builtinModelSummary: 'Opus 4.8',
      },
      expected: {
        label: 'Gemini 4 Neon · 超高',
        accessibilityDetails: '下条切到 Antigravity · Mac Studio · Gemini 4 Neon · 超高',
      },
    },
    {
      name: 'plugin engine with default model keeps engine name prefix in pending and steady states',
      input: {
        pluginEngine: {
          engineName: 'Antigravity',
          sourceName: 'Antigravity',
          modelSummary: '默认模型',
          isDefaultModel: true,
          pending: true,
        },
        builtinModelSummary: 'Opus 4.8',
      },
      expected: {
        label: 'Antigravity · 默认模型',
        accessibilityDetails: '下条切到 Antigravity · 默认模型',
      },
    },
    {
      name: 'steady-state plugin engine with default model keeps engine name without next-switch wording',
      input: {
        pluginEngine: {
          engineName: 'Antigravity',
          sourceName: 'Antigravity',
          modelSummary: '默认模型 · 高',
          isDefaultModel: true,
          pending: false,
        },
        builtinModelSummary: 'Opus 4.8',
        nextAgentDeviceName: 'Mac Studio',
      },
      expected: {
        label: 'Antigravity · 默认模型 · 高',
        accessibilityDetails: 'Antigravity · 默认模型 · 高, Mac Studio',
      },
    },
    {
      name: 'preparing state still surfaces on both pill and accessibility',
      input: {
        preparation: 'preparing' as const,
        pluginEngine: {
          engineName: 'Antigravity',
          sourceName: 'Antigravity',
          modelSummary: 'Gemini 4 Neon',
          isDefaultModel: false,
          pending: true,
        },
        builtinModelSummary: 'Opus 4.8',
      },
      expected: {
        label: '准备中… · Gemini 4 Neon',
        accessibilityDetails: '准备中… · 下条切到 Antigravity · Gemini 4 Neon',
      },
    },
    {
      name: 'failed state still surfaces on both pill and accessibility',
      input: {
        preparation: 'failed' as const,
        builtinModelSummary: 'GPT-6 Astra · 高',
        builtinSwitch: { targetAgentKind: 'codex' as const, switchesAgent: true },
      },
      expected: {
        label: '切换失败 · GPT-6 Astra · 高',
        accessibilityDetails: '切换失败 · 下条切到 Codex · GPT-6 Astra · 高',
      },
    },
    {
      name: 'steady-state built-in task renders plain model summary',
      input: {
        builtinModelSummary: 'Opus 4.8 · 高',
        builtinSwitch: null,
      },
      expected: {
        label: 'Opus 4.8 · 高',
        accessibilityDetails: 'Opus 4.8 · 高',
      },
    },
  ])('$name', ({ input, expected }) => {
    expect(resolveComposerModelPillCopy({ ...input, labels })).toEqual(expected);
  });
});
