import { describe, expect, it, beforeEach, vi } from 'vitest';

vi.mock('../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import {
  recordMediaToolResult,
  takeMediaToolResult,
  __resetMediaToolResultPoolForTesting,
} from '../mcp-integrations/mediaToolResultFallback.js';

const MIVO_RESULT = '{"ok":true,"jobId":"6a47bf88","xdt_image_urls":["xdt-image://lizi-art-media-images/a.png"]}';
const ART_RESULT = '{"ok":true,"xdt_image_urls":["xdt-image://lizi-art-media-images/b.png"]}';

beforeEach(() => {
  __resetMediaToolResultPoolForTesting();
});

describe('mediaToolResultFallback', () => {
  it('mivo call_tool 形态:tool_use input.args.jobId 命中认领', () => {
    recordMediaToolResult({ args: { jobId: '6a47bf88' }, resultText: MIVO_RESULT });
    const got = takeMediaToolResult({
      name: 'poll_result',
      args: { jobId: '6a47bf88', timeout: 30 },
    });
    expect(got).toBe(MIVO_RESULT);
  });

  it('art 直接参数形态:request 全键匹配 input', () => {
    const request = { model: 'gpt-image-2', prompt: '画一只猫', size: '1536x1024', quality: 'high', n: 1 };
    recordMediaToolResult({ args: request, resultText: ART_RESULT });
    expect(takeMediaToolResult({ name: 'image_generate', args: { ...request } })).toBe(ART_RESULT);
  });

  it('mivo_button_action 形态:按 {messageId, customId} 认领(prompt 等额外键允许)', () => {
    const CUSTOM_ID = 'NANOBANANA::image::imgPrompt::0::6a47ef05b43f1554f668c562';
    recordMediaToolResult({
      args: { messageId: '6a47eeec1e560c75c5ba3f91', customId: CUSTOM_ID },
      resultText: MIVO_RESULT,
    });
    recordMediaToolResult({ args: { jobId: '6a47ef241f2ee905cdba417e' }, resultText: 'wrong' });
    const got = takeMediaToolResult({
      name: 'mivo_button_action',
      args: {
        messageId: '6a47eeec1e560c75c5ba3f91',
        customId: CUSTOM_ID,
        prompt: '变成男生',
      },
    });
    expect(got).toBe(MIVO_RESULT);
  });

  it('同键重复登记(同按钮 TTL 内二次触发)→ 认领最近一次的结果', () => {
    const KEY = { messageId: 'msg-1', customId: 'MJ::image::reroll::0::abc' };
    recordMediaToolResult({ args: { ...KEY }, resultText: 'stale-first' });
    recordMediaToolResult({ args: { ...KEY }, resultText: MIVO_RESULT });
    expect(takeMediaToolResult({ name: 'mivo_button_action', args: { ...KEY } })).toBe(MIVO_RESULT);
  });

  it('imgPrompt 换提示词重复触发:登记键含 prompt 时按 prompt 区分,不认领旧条目', () => {
    const BASE = { messageId: 'msg-2', customId: 'NANOBANANA::image::imgPrompt::0::def' };
    recordMediaToolResult({ args: { ...BASE, prompt: '变成男生' }, resultText: 'stale-first' });
    recordMediaToolResult({ args: { ...BASE, prompt: '变成女生' }, resultText: MIVO_RESULT });
    expect(
      takeMediaToolResult({ name: 'mivo_button_action', args: { ...BASE, prompt: '变成女生' } }),
    ).toBe(MIVO_RESULT);
    expect(
      takeMediaToolResult({ name: 'mivo_button_action', args: { ...BASE, prompt: '变成男生' } }),
    ).toBe('stale-first');
  });

  it('args 值不一致 → 不认领(不同 jobId 不串)', () => {
    recordMediaToolResult({ args: { jobId: 'job-A' }, resultText: MIVO_RESULT });
    expect(takeMediaToolResult({ name: 'poll_result', args: { jobId: 'job-B' } })).toBeNull();
  });

  it('一次性消费:同一条目不会被认领两次', () => {
    recordMediaToolResult({ args: { jobId: 'job-1' }, resultText: MIVO_RESULT });
    expect(takeMediaToolResult({ args: { jobId: 'job-1' } })).toBe(MIVO_RESULT);
    expect(takeMediaToolResult({ args: { jobId: 'job-1' } })).toBeNull();
  });

  it('无 args 交集 / 非对象 input → null,不 throw', () => {
    recordMediaToolResult({ args: { jobId: 'job-2' }, resultText: MIVO_RESULT });
    expect(takeMediaToolResult({ args: { other: 'x' } })).toBeNull();
    expect(takeMediaToolResult(null)).toBeNull();
    expect(takeMediaToolResult('str')).toBeNull();
  });
});
