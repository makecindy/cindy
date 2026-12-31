import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  resolveNewMakerDraftEffort,
  savedPluginEngineIssue,
  savedPluginEngineSelection,
} from '../newMakerDraftModelPrefs';

describe('resolveNewMakerDraftEffort', () => {
  it('uses the model recommendation for an untouched draft and keeps a saved model effort', () => {
    const untouched = {
      currentEffort: 'medium',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
      preferModelDefault: true,
    } as const;
    expect(resolveNewMakerDraftEffort(untouched)).toBe('high');
    expect(resolveNewMakerDraftEffort({ ...untouched, presetEffort: 'low' })).toBe('low');
  });

  it('首页当前显示模型也采用其它对话写入的全局预设', () => {
    expect(
      resolveNewMakerDraftEffort({
        currentEffort: 'medium',
        presetEffort: 'high',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      }),
    ).toBe('high');
  });

  it('预设不被当前来源支持时回落模型默认', () => {
    expect(
      resolveNewMakerDraftEffort({
        currentEffort: 'low',
        presetEffort: 'xhigh',
        efforts: ['low', 'high'],
        defaultEffort: 'high',
      }),
    ).toBe('high');
  });

  it('没有全局预设或目录尚未就绪时保留草稿原值', () => {
    expect(
      resolveNewMakerDraftEffort({
        currentEffort: 'medium',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'high',
      }),
    ).toBe('medium');
    expect(
      resolveNewMakerDraftEffort({
        currentEffort: 'medium',
        presetEffort: 'high',
        efforts: [],
        defaultEffort: null,
        effortsUnknown: true,
      }),
    ).toBe('medium');
  });

  it('已知无推理档位的模型清掉旧草稿档位', () => {
    expect(
      resolveNewMakerDraftEffort({
        currentEffort: 'medium',
        efforts: [],
        defaultEffort: null,
        effortsUnknown: false,
      }),
    ).toBeNull();
  });

  it('新用户种子档不在模型档位表里时校准到目录默认(DeepSeek V4 Pro:high/max-only)', () => {
    expect(
      resolveNewMakerDraftEffort({
        currentEffort: 'medium',
        efforts: ['high', 'max'],
        defaultEffort: 'high',
      }),
    ).toBe('high');
  });

  it('种子档失配且模型没给 defaultEffort 时取表内最接近档', () => {
    expect(
      resolveNewMakerDraftEffort({
        currentEffort: 'medium',
        efforts: ['high', 'max'],
        defaultEffort: null,
      }),
    ).toBe('high');
  });

  it('老用户 lastByVendor 记忆档落到换了档位表的模型上时同样被校准', () => {
    expect(
      resolveNewMakerDraftEffort({
        currentEffort: 'medium',
        efforts: ['low', 'xhigh'],
        defaultEffort: null,
      }),
    ).toBe('low');
  });

  it('最接近档距离相同时取更低的一档(降级可逆,升级会静默多花钱)', () => {
    expect(
      resolveNewMakerDraftEffort({
        currentEffort: 'medium',
        efforts: ['low', 'high'],
        defaultEffort: null,
      }),
    ).toBe('low');
  });

  it('草稿当前档本就受支持时一动不动(不因为引入校准就乱改用户的档)', () => {
    expect(
      resolveNewMakerDraftEffort({
        currentEffort: 'high',
        efforts: ['high', 'max'],
        defaultEffort: 'max',
      }),
    ).toBe('high');
  });

  it('全局预设仍然优先于草稿当前档(校准不改变优先级)', () => {
    expect(
      resolveNewMakerDraftEffort({
        currentEffort: 'high',
        presetEffort: 'max',
        efforts: ['high', 'max'],
        defaultEffort: 'high',
      }),
    ).toBe('max');
  });
});

describe('NewMakerDraftRoute 的档位校准接线', () => {
  const routeSource = readFileSync(resolve(__dirname, '..', 'NewMakerDraftRoute.tsx'), 'utf8');

  it('档位表取自校准后的模型,不是草稿里那个种子模型', () => {
    expect(routeSource).toContain(
      'getModel(provider, calibratedDraftModel, capabilityAgentKind)',
    );
    expect(routeSource).toContain('efforts: model?.efforts ?? [],');
    expect(routeSource).toContain('defaultEffort: model?.defaultEffort ?? null,');
    expect(routeSource).toContain('effortsUnknown: model ? model.effortsUnknown === true : true,');
    expect(routeSource).toContain('currentEffort: chatPrefs.effort,');
  });

  it('校准后的档同时喂 composer 显示与 createSession 提交', () => {
    expect(routeSource).toContain(
      'const draftInitialModel = draftSeedSelection?.model ?? calibratedDraftModel;',
    );
    expect(routeSource).toContain('initialModel={draftInitialModel}');
    expect(routeSource).toContain('initialEffort={draftInitialEffort}');
    expect(routeSource).toContain("effort: draftInitialEffort ?? '',");
    const goalCreateStart = routeSource.lastIndexOf('const newSession = await createSession({');
    const goalCreateEnd = routeSource.indexOf('if (!newSession)', goalCreateStart);
    expect(goalCreateStart).toBeGreaterThan(-1);
    expect(goalCreateEnd).toBeGreaterThan(goalCreateStart);
    expect(routeSource.slice(goalCreateStart, goalCreateEnd)).toContain(
      "effort: draftInitialEffort ?? '',",
    );
    expect(routeSource.slice(goalCreateStart, goalCreateEnd)).not.toContain(
      'draftInitialEffort !== null',
    );
  });
});

describe('savedPluginEngineIssue', () => {
  const remoteAcp = {
    providerId: 'acp-plugin:antigravity:gemini',
    modelId: 'gemini-4-neon',
    deviceId: 'computer-b',
  };

  it('keeps an available remote ACP default active', () => {
    expect(savedPluginEngineIssue({ selection: remoteAcp, active: true, pending: false })).toBeNull();
  });

  it('keeps the local default path when no ACP default is saved', () => {
    expect(savedPluginEngineIssue({ selection: null, active: false, pending: false })).toBeNull();
  });

  it('reports a saved ACP source after its catalogue is unavailable', () => {
    expect(savedPluginEngineIssue({ selection: remoteAcp, active: false, pending: false })).toBe('source');
  });

  it('waits while the catalogue is loading and clears after a manual switch', () => {
    expect(savedPluginEngineIssue({ selection: remoteAcp, active: false, pending: true })).toBe('loading');
    expect(savedPluginEngineIssue({ selection: null, active: false, pending: false })).toBeNull();
  });

  it('keeps the saved ACP selection visible until the catalogue resolves', () => {
    expect(savedPluginEngineSelection({ selection: remoteAcp, active: null })).toEqual(remoteAcp);
    expect(savedPluginEngineSelection({ selection: remoteAcp, active: { ...remoteAcp, modelId: 'resolved-model' } }))
      .toEqual({ ...remoteAcp, modelId: 'resolved-model' });
    expect(savedPluginEngineSelection({ selection: null, active: null })).toBeNull();
  });
});
