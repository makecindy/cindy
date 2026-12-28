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

  it('does not stall removing local file links from an oversized reply with an unclosed bracket', () => {
    const line = '2026-12-18 10:34:08,541 | INFO | func=createPlan | https://example.com/a_b | ok';
    const prefix = '[' + Array.from({ length: 2_600 }, (_, index) => `${line}_${index}`).join('\n');
    const text = `${prefix}\n[doc](./notes.txt)`;
    const started = process.threadCpuUsage();
    const result = projectOutboundImText(text, { final: true });
    const cpu = process.threadCpuUsage(started);
    expect((cpu.user + cpu.system) / 1_000).toBeLessThan(1_500);
    expect(result).toBe(`${prefix}\ndoc`);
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
