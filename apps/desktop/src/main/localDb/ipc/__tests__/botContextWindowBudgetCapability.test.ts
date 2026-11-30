import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  normalizeBotContextWindowBudgetCapability,
  normalizeBotModelCapabilitiesOrThrow,
} from '../botProfileWriterCore';

describe('buddy context window budget write boundary', () => {
  // 合法的用户请求值原样保留（夹紧与生效窗口在运行期各自负责）。
  it('keeps a plausible budget', () => {
    expect(normalizeBotContextWindowBudgetCapability({ contextWindowBudget: 262_144 }))
      .toEqual({ contextWindowBudget: 262_144 });
    // 与 session-context-budget-store 同一口径：量级荒谬的上界夹到 100M。
    expect(normalizeBotContextWindowBudgetCapability({ contextWindowBudget: 900_000_000 }))
      .toEqual({ contextWindowBudget: 100_000_000 });
  });

  // 非法值一律丢弃 = 未设置（跟随模型默认），不抛错打断整份设置保存。
  it('drops unusable values instead of failing the whole save', () => {
    for (const invalid of [0, -1, -250_000, Number.NaN, Number.POSITIVE_INFINITY, 999, 'big', null, {}, []]) {
      expect(normalizeBotContextWindowBudgetCapability({ contextWindowBudget: invalid, memory: true }))
        .toEqual({ memory: true });
    }
  });

  it('leaves an absent field absent and keeps every other capability untouched', () => {
    expect(normalizeBotContextWindowBudgetCapability({ memory: false })).toEqual({ memory: false });
    expect(normalizeBotContextWindowBudgetCapability({ contextWindowBudget: 300_000, memory: false }))
      .toEqual({ contextWindowBudget: 300_000, memory: false });
  });

  // 设置页读投影必须原样带回这个字段：缺了会显示成「跟随模型默认」，
  // 下一次保存再按「未设置」写回，把仍在生效的上限静默清掉。
  it('projects the saved budget back to the settings form', () => {
    const source = readFileSync(new URL('../bots.ts', import.meta.url), 'utf8');
    const projection = source.slice(source.indexOf('capabilities: {'));
    expect(projection.slice(0, projection.indexOf('sessions:'))).toContain('contextWindowBudget');
  });

  it('runs inside the main-owned capabilities normalization', () => {
    const next = normalizeBotModelCapabilitiesOrThrow({ contextWindowBudget: 1_048_576, memory: true });
    expect(next.contextWindowBudget).toBe(1_048_576);
    expect(normalizeBotModelCapabilitiesOrThrow({ contextWindowBudget: -5 }).contextWindowBudget)
      .toBeUndefined();
  });
});
