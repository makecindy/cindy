// Unit: 云端设置批量写的一次读、全部应用、一次写；任一 edit 不适用时什么也不落库。
// 依据：逐引擎写入会互相覆盖，批量通道必须保持"所有引擎落在同一份 config"。
// 覆盖缺口：此前只有 channel 委派测试，没有 commitModelEdits 本身的原子性用例。
// 最小失败输入：第二条 edit 指向不存在的模型 → 不调用 update。
// tier: unit。
import { describe, expect, it, vi } from 'vitest';
import type { CustomProviderConfig } from '@cindy/model-providers';
import type { CustomModelEdit } from '../../../shared/customModelEdit';
import type { ManagementExecution } from '../../host-settings/management';
import { createModelEditCommitter } from '../providerSettingsModelEdits';

const config = (): CustomProviderConfig =>
  ({
    id: 'web-1',
    name: 'Gateway',
    auth: { method: 'apiKey' },
    runtimes: {
      pi: {
        baseUrl: 'https://gateway.example.invalid/v1',
        wireProtocol: 'openai-chat',
        models: [{ id: 'm', name: 'M', api: 'openai-completions', piApi: 'openai-completions' }],
      },
      codex: {
        baseUrl: 'https://gateway.example.invalid/v1',
        models: [{ id: 'm', name: 'M', api: 'openai-responses' }],
      },
    },
  }) as unknown as CustomProviderConfig;

const reasoningEdit = (): CustomModelEdit => ({
  kind: 'reasoning-efforts',
  efforts: ['low', 'high'],
  defaultEffort: 'high',
});
const execution = { assertCurrent: vi.fn() } as unknown as ManagementExecution;

describe('createModelEditCommitter', () => {
  it('applies every engine edit to one snapshot and writes once', async () => {
    const value = config();
    const readConfig = vi.fn(async () => value);
    const updateConfig = vi.fn(async () => ({ ok: true }));
    const commit = createModelEditCommitter({ readConfig, updateConfig });

    await commit({
      providerId: 'web-1',
      edits: [
        { agent: 'pi', modelId: 'm', edit: reasoningEdit() },
        { agent: 'codex', modelId: 'm', edit: reasoningEdit() },
      ],
    }, execution);

    expect(readConfig).toHaveBeenCalledOnce();
    expect(updateConfig).toHaveBeenCalledOnce();
    expect(value.runtimes.pi!.models[0]).toMatchObject({ reasoning: true, reasoningEfforts: ['low', 'high'] });
    expect(value.runtimes.codex!.models[0]).toMatchObject({ reasoning: true, reasoningEfforts: ['low', 'high'] });
  });

  it('persists nothing when one edit does not apply', async () => {
    const updateConfig = vi.fn(async () => ({ ok: true }));
    const commit = createModelEditCommitter({ readConfig: async () => config(), updateConfig });

    await expect(commit({
      providerId: 'web-1',
      edits: [
        { agent: 'pi', modelId: 'm', edit: reasoningEdit() },
        { agent: 'codex', modelId: 'missing', edit: reasoningEdit() },
      ],
    }, execution)).rejects.toThrow('[INVALID_PARAMS]');
    expect(updateConfig).not.toHaveBeenCalled();
  });

  it('maps a deferred confirmation to a retriable error', async () => {
    const commit = createModelEditCommitter({
      readConfig: async () => config(),
      updateConfig: async () => ({ confirmationRequired: true }),
    });

    await expect(commit({
      providerId: 'web-1',
      edits: [{ agent: 'pi', modelId: 'm', edit: reasoningEdit() }],
    }, execution)).rejects.toThrow('[PRECONDITION_FAILED]');
  });

  it('reports a missing provider before writing', async () => {
    const updateConfig = vi.fn(async () => ({ ok: true }));
    const commit = createModelEditCommitter({ readConfig: async () => null, updateConfig });

    await expect(commit({ providerId: 'web-1', edits: [] }, execution)).rejects.toThrow('[NOT_FOUND]');
    expect(updateConfig).not.toHaveBeenCalled();
  });
});
