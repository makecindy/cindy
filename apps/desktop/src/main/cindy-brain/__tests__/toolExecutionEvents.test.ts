import { describe, expect, it } from 'vitest';
import { projectToolExecutionEvent } from '../toolExecutionEvents';

describe('projectToolExecutionEvent', () => {
  it('keeps short strings unchanged and does not mark truncated', () => {
    const projected = projectToolExecutionEvent('s1', {
      type: 'tool_result_full',
      source: 'acp',
      data: {
        ascii: 'ok',
        zh: '正常返回',
        emoji: '✅😀',
      },
    });
    expect(projected).toEqual({
      sessionId: 's1',
      eventType: 'tool_result_full',
      source: 'acp',
      payload: {
        ascii: 'ok',
        zh: '正常返回',
        emoji: '✅😀',
      },
    });
  });

  it('preserves exact UTF-16 prefix when clipping oversized ASCII, Chinese, emoji, and lone surrogates', () => {
    const ascii = 'a'.repeat(20_000);
    const zh = '中文结果'.repeat(5_000);
    const mixed = `${'日志😀\u0000\ud800终'.repeat(2_000)}${'x'.repeat(20_000)}`;
    const splitEmoji = `${'a'.repeat(9_999)}😀${'z'.repeat(10_000)}`;

    for (const fullText of [ascii, zh, mixed, splitEmoji]) {
      const projected = projectToolExecutionEvent('s1', {
        type: 'tool_result_full',
        source: 'acp',
        data: { fullText },
      });
      const payload = projected.payload as { fullText: string };
      expect(projected.truncated).toBe(true);
      expect(payload.fullText.length).toBeLessThanOrEqual(10_000);
      expect(payload.fullText).toBe(fullText.slice(0, payload.fullText.length));
    }
  });
});
