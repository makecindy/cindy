import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';

const h = vi.hoisted(() => ({
  engines: [] as PluginEngineView[],
  settings: new Map<string, { disabledModels?: readonly string[] }>(),
}));

vi.mock('../pluginEnginesIpc.js', () => ({
  listPluginEngineViewsForAdmission: vi.fn(async () => h.engines),
  pluginEngineSettingsOf: vi.fn((provider: { key: string }) => h.settings.get(provider.key) ?? {}),
}));
vi.mock('../../maker-host/model-disable-store.js', () => ({
  readModelDisableOverrides: () => ({}),
}));

import { admitLocalPluginEngineSwitchTarget } from '../pluginEngineLocalAdmission.js';

const KEY = '_ns__local__dsh-acp:dsh';
const PROVIDER = `acp-plugin:${KEY}`;
const emptyCatalog: PluginEngineView = {
  key: KEY,
  providerId: PROVIDER,
  ghostId: '_ns__local__dsh-acp',
  harnessId: 'dsh',
  name: 'DeepSeek Harness',
  availability: { state: 'available' },
  models: [],
  defaultModelAllowed: false,
  permissionModes: [{ id: 'default', displayName: 'Default' }],
  defaultPermissionMode: 'default',
};

describe('local plugin engine target admission with a missing catalog', () => {
  beforeEach(() => {
    h.settings.clear();
    h.engines = [emptyCatalog];
  });

  it('keeps a saved model when the catalog is missing and another model is disabled', async () => {
    h.settings.set(KEY, { disabledModels: ['no-levels'] });
    const failure = await admitLocalPluginEngineSwitchTarget({
      providerId: PROVIDER, model: 'deepseek-v4', effort: 'high',
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('模型列表暂无法确认');
    expect((failure as Error).message).toContain('稍后刷新重试');
    expect((failure as Error).message).not.toContain('重新选择模型');
  });

  it('still reports a saved model that was turned off in Settings', async () => {
    h.settings.set(KEY, { disabledModels: ['deepseek-v4'] });
    await expect(admitLocalPluginEngineSwitchTarget({ providerId: PROVIDER, model: 'deepseek-v4' }))
      .rejects.toThrow('已在「设置 → 模型供应商」中关闭');
  });

  it('still refuses an unlisted model when the catalog is confirmed', async () => {
    h.engines = [{
      ...emptyCatalog,
      models: [{ id: 'deepseek-v4', displayName: 'DeepSeek-V4' }],
      disabledModels: [{ id: 'no-levels', displayName: 'No levels' }],
    }];
    h.settings.set(KEY, { disabledModels: ['no-levels'] });
    await expect(admitLocalPluginEngineSwitchTarget({ providerId: PROVIDER, model: 'typo' }))
      .rejects.toThrow('当前没有开放这个模型');
  });
});
