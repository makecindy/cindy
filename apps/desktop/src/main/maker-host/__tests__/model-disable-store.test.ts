import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, it, expect, vi } from 'vitest';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-disable-store-test-'));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/never-used-here' } }));
vi.mock('../logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {} }) },
}));
vi.mock('../../ownerContext.js', () => ({
  configureOwnerContext: () => {},
  ownerScopedPath: (name: string) => path.join(tmpDir, name),
  ownerGeneration: () => 0,
  hasCommittedOwner: () => true,
}));

const { __testing, migrateLegacyNamespacedModelDisableOverrides, setModelsDisabled,
  copyProviderDisableOverrides, clearProviderDisableOverrides, setProviderDisabled,
  setProviderHidden, stageProviderDisableOverridesClear, readModelDisableOverrides } =
  await import('../model-disable-store.js');

function readPrefsFile(): { disabledModels: Record<string, unknown> } {
  return JSON.parse(
    fs.readFileSync(path.join(tmpDir, 'model-disable-prefs.json'), 'utf8'),
  ) as { disabledModels: Record<string, unknown> };
}

describe('normalize(坏形态清洗)', () => {
  it('只保留 value === true 的条目;false / 非布尔 / 空 key 一律丢弃 = 启用', () => {
    expect(
      __testing.normalize({
        disabledModels: {
          'xd:claude-opus-5': true,
          'xd:claude-sonnet-5': false,
          'xd:gpt-5.5': 'yes',
          '': true,
        },
        disabledProviders: { anthropic: true, openai: 0 },
        hiddenProviders: { xd: true, anthropic: 'yes' },
      }),
    ).toEqual({
      disabledModels: { 'xd:claude-opus-5': true },
      disabledProviders: { anthropic: true },
      hiddenProviders: { xd: true },
    });
  });

  it('整体不是对象 / 段缺失 / 段不是对象 → 空表(全启用)', () => {
    const empty = { disabledModels: {}, disabledProviders: {}, hiddenProviders: {} };
    expect(__testing.normalize(null)).toEqual(empty);
    expect(__testing.normalize({})).toEqual(empty);
    expect(__testing.normalize({ disabledModels: 42, disabledProviders: 'x', hiddenProviders: [] })).toEqual(empty);
  });

  it('读入同样截断到单 section 上限:手改/灌大的文件不被完整持有与重写放大', () => {
    const raw = {
      disabledModels: Object.fromEntries(
        Array.from({ length: 5000 }, (_v, i) => [`p:m-${i}`, true]),
      ),
      disabledProviders: {},
    };
    expect(Object.keys(__testing.normalize(raw).disabledModels)).toHaveLength(4096);
  });
});

describe('旧媒体 modelId 停用项迁移', () => {
  it('只把唯一 basename 匹配迁移为完整 modelId', () => {
    setModelsDisabled('legacy-xd', ['gpt-image-2'], true);
    migrateLegacyNamespacedModelDisableOverrides('legacy-xd', ['openai/gpt-image-2']);
    expect(readPrefsFile().disabledModels).toMatchObject({
      'legacy-xd:openai/gpt-image-2': true,
    });
    expect(readPrefsFile().disabledModels['legacy-xd:gpt-image-2']).toBeUndefined();

    setModelsDisabled('ambiguous-xd', ['gpt-image-2'], true);
    migrateLegacyNamespacedModelDisableOverrides('ambiguous-xd', [
      'openai/gpt-image-2',
      'other/gpt-image-2',
    ]);
    expect(readPrefsFile().disabledModels['ambiguous-xd:gpt-image-2']).toBe(true);
    expect(readPrefsFile().disabledModels['ambiguous-xd:openai/gpt-image-2']).toBeUndefined();
  });
});

it('copies model access overrides before publishing a separate subscription provider', () => {
  const target = 'openai-sub-12345678';
  setModelsDisabled('openai', ['gpt-6', 'openai/gpt-image-2'], true);
  setProviderDisabled('openai', true);
  copyProviderDisableOverrides('openai', target, {
    source: 'openai/gpt-image-2', target: `${target}/gpt-image-2`,
  });
  expect(readPrefsFile()).toMatchObject({ disabledModels: {
    'openai:gpt-6': true, 'openai:openai/gpt-image-2': true,
    [`${target}:gpt-6`]: true, [`${target}:${target}/gpt-image-2`]: true,
  }, disabledProviders: { [target]: true } });
  expect(readPrefsFile().disabledModels[`${target}:openai/gpt-image-2`]).toBeUndefined();
  clearProviderDisableOverrides('openai');
  clearProviderDisableOverrides(target);
});

describe('供应商级隐藏与停用互不牵连', () => {
  it('隐藏不写停用;「全部启用」清停用但保留隐藏;删除供应商才一并清掉且可恢复', () => {
    setProviderHidden('xd', true);
    expect(readModelDisableOverrides()).toMatchObject({ hiddenProviders: { xd: true }, disabledProviders: {} });

    setProviderDisabled('xd', true);
    setModelsDisabled('xd', ['gpt-6'], true);
    clearProviderDisableOverrides('xd');
    expect(readModelDisableOverrides()).toMatchObject({
      hiddenProviders: { xd: true }, disabledProviders: {}, disabledModels: {},
    });

    const restore = stageProviderDisableOverridesClear('xd');
    expect(readModelDisableOverrides().hiddenProviders).toEqual({});
    expect(restore()).toBe(true);
    expect(readModelDisableOverrides().hiddenProviders).toEqual({ xd: true });

    setProviderHidden('xd', false);
    expect(readPrefsFile()).not.toHaveProperty('hiddenProviders.xd');
  });
});

describe('单 section 总量硬上限(深防线)', () => {
  it('disabledModels 超上限的新增被丢弃;删除不受上限影响、可继续腾出空间', () => {
    setModelsDisabled('legacy-xd', ['gpt-image-2', 'openai/gpt-image-2'], false);
    setModelsDisabled(
      'ambiguous-xd',
      ['gpt-image-2', 'openai/gpt-image-2', 'other/gpt-image-2'],
      false,
    );
    const ids = Array.from({ length: 5000 }, (_v, i) => `m-${i}`);
    setModelsDisabled('cap-p', ids, true);
    expect(Object.keys(readPrefsFile().disabledModels)).toHaveLength(4096);

    setModelsDisabled('cap-p', ['m-0', 'm-1'], false);
    const afterDelete = readPrefsFile().disabledModels;
    expect(Object.keys(afterDelete)).toHaveLength(4094);
    setModelsDisabled('cap-p', ['m-4998', 'm-4999'], true);
    expect(Object.keys(readPrefsFile().disabledModels)).toHaveLength(4096);
    expect(readPrefsFile().disabledModels['cap-p:m-0']).toBeUndefined();
    expect(readPrefsFile().disabledModels['cap-p:m-4999']).toBe(true);
  });
});
