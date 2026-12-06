/*
 * 测试价值（客户端渲染能力边界与接管摘要 cindy-ui 降级）
 * - 生产入口与可观察结果：outboundRichAnswer（renderCapabilitiesForSurface / projectOutboundImText /
 *   stripPendingRichAnswerOpening）与 generateTakeoverSummary（/ctr 接管回显最后一条助手消息）。
 * - 依据：Cindy 原生端保留原始 cindy-ui，外部 IM 统一降级；SQLite 持久化保留原始 cindy-ui，
 *   因此接管摘要出口也必须经同一能力边界降级，不得把 JSON 原文发到 Telegram/飞书/Discord。
 * - 覆盖缺口：既有用例没有针对 outboundRichAnswer 能力边界或 sessionSummary 的 cindy-ui 回归测试。
 * - 最小失败输入：含 cindy-ui 围栏的持久化 assistant 行及流式半截围栏；tier：unit（纯内存，mock DB 查询）。
 */
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rows: [] as Array<{ content: string }>,
}));

vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../../../localDb/client/current', () => ({
  getDbClient: () => ({
    drizzle: {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: async () => mocks.rows,
            }),
          }),
        }),
      }),
    },
  }),
}));

vi.mock('../../../localDb/schema', () => ({
  messages: { sessionId: 'sessionId', role: 'role', rewindAt: 'rewindAt', createdAt: 'createdAt' },
}));

import {
  projectOutboundImText,
  renderCapabilitiesForSurface,
  stripPendingRichAnswerOpening,
} from '../outboundRichAnswer';
import { generateTakeoverSummary } from '../sessionSummary';

describe('outboundRichAnswer capability boundary', () => {
  const rich = '```cindy-ui\n'
    + JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'h', kind: 'heading', props: { text: '巡检完成' } }) + '\n'
    + JSON.stringify({ seq: 2, op: 'create', id: 'l', kind: 'button', props: { label: '详情', open: 'https://example.com/r' } }) + '\n'
    + '```';

  it('keeps cindy-ui intact for Cindy native clients and degrades it for external IMs', () => {
    expect(projectOutboundImText(rich, {
      final: true,
      capabilities: renderCapabilitiesForSurface('cindy-native'),
    })).toBe(rich);

    const external = projectOutboundImText(rich, {
      final: true,
      capabilities: renderCapabilitiesForSurface('external-im'),
    });
    expect(external).toBe('### 巡检完成\n\n[详情](https://example.com/r)');
    expect(external).not.toContain('cindy-ui');
  });

  it.each([
    ['```', ''],
    ['```cindy', ''],
    ['前文\n\n```Cindy-', '前文'],
    ['前文\n\n~~~cindy-u', '前文'],
    ['````markdown\n```cindy', '````markdown\n```cindy'],
    ['```json\n{"a":1}\n```', '```json\n{"a":1}\n```'],
    ['说明 ``cindy', '说明 ``cindy'],
  ] as const)('stripPendingRichAnswerOpening(%j) -> %j', (input, expected) => {
    expect(stripPendingRichAnswerOpening(input)).toBe(expected);
  });

  it('keeps only confirmed Cindy UI fence fragments out of finalized external replies', () => {
    const options = { final: true, incompleteText: '部分内容无法显示。' };
    const truncated = '前文\n\n```Cindy-';
    expect(projectOutboundImText(truncated, options)).toBe('前文');
    expect(projectOutboundImText('```cindy', options)).toBe(options.incompleteText);
    expect(projectOutboundImText('```c', options)).toBe('```c');
    expect(projectOutboundImText('````markdown\n```cindy', options)).toBe('````markdown\n```cindy');
    expect(projectOutboundImText(truncated, {
      ...options,
      capabilities: renderCapabilitiesForSurface('cindy-native'),
    })).toBe(truncated);
  });
});

describe('generateTakeoverSummary cindy-ui projection', () => {
  it('degrades persisted cindy-ui assistant message before sending takeover brief to external IM', async () => {
    const persisted = '```cindy-ui\n'
      + JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'h', kind: 'heading', props: { text: '修复结论' } }) + '\n'
      + JSON.stringify({ seq: 2, op: 'create', id: 'img', kind: 'image', props: { src: '/Users/alice/private.png', alt: '截图' } }) + '\n'
      + '```';
    mocks.rows = [{ content: JSON.stringify(persisted) }];

    const summary = await generateTakeoverSummary('sess-1');
    expect(summary).toContain('### 修复结论');
    expect(summary).toContain('截图');
    expect(summary).not.toContain('cindy-ui');
    expect(summary).not.toContain('/Users/alice');
  });

  it('returns null when persisted cindy-ui message has no readable content', async () => {
    mocks.rows = [{ content: JSON.stringify('```cindy-ui\ninvalid\n```') }];
    expect(await generateTakeoverSummary('sess-2')).toBeNull();
  });
});
