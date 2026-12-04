// Unit: 云端 provider 设置的请求 schema；批量模型编辑是本次新增的写入口。
// 依据：model-edit-batch 必须拒绝空批次、超量批次、多余字段与非规范档位。
// 覆盖缺口：该 schema 此前没有测试，批量 op 的边界无人验证。
// 最小失败输入：edits: []、9 条 edits、额外字段、efforts: ['ultra']。
// tier: unit。
import { describe, expect, it } from 'vitest';
import { cloudProviderSettingsRequestSchema } from '../cloudProviderSettings';

const batch = (edits: unknown[]) => ({
  op: 'model-edit-batch',
  ownerGeneration: 1,
  providerId: 'provider-1',
  edits,
});
const modelEdit = (efforts: string[]) => ({
  agent: 'codex',
  modelId: 'model-1',
  edit: { kind: 'reasoning-efforts', efforts, defaultEffort: efforts[0] ?? null },
});

describe('cloudProviderSettingsRequestSchema model-edit-batch', () => {
  it('accepts a bounded batch of reasoning edits', () => {
    expect(cloudProviderSettingsRequestSchema.safeParse(batch([modelEdit(['low', 'high'])])).success)
      .toBe(true);
  });

  it('rejects an empty batch', () => {
    expect(cloudProviderSettingsRequestSchema.safeParse(batch([])).success).toBe(false);
  });

  it('rejects more edits than the batch allows', () => {
    const nine = Array.from({ length: 9 }, () => modelEdit(['low']));
    expect(cloudProviderSettingsRequestSchema.safeParse(batch(nine)).success).toBe(false);
  });

  it('rejects unknown fields and non-canonical tiers', () => {
    expect(cloudProviderSettingsRequestSchema.safeParse({ ...batch([modelEdit(['low'])]), extra: 1 }).success)
      .toBe(false);
    expect(cloudProviderSettingsRequestSchema.safeParse(batch([modelEdit(['ultra'])])).success)
      .toBe(false);
  });
});
