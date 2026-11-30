import { describe, expect, it } from 'vitest';

import {
  lifecyclePayloadForPlugin,
  retainedToolResultText,
  TOOL_LIFECYCLE_FRAME_LIMIT,
  TOOL_LIFECYCLE_PAYLOAD_LIMIT,
  TOOL_LIFECYCLE_PREVIEW_CHARS,
} from '../tool-lifecycle.js';

/**
 * 测试价值
 * - 生产入口与可观察结果：`lifecyclePayloadForPlugin` 是 Pi 原生工具钩子进入插件的
 *   唯一传输层。插件看到的是预览 + `retained` 标记，而不是钩子直接抛错；原文按
 *   token 留在宿主侧供分页读回。
 * - Bug／规则依据：插件规则「工具结果大载荷」与 §3「原生工具控制节点」。超过 1 MiB 的
 *   结果过去在序列化前抛错，插件拿不到任何信息（恰好是大结果折叠最该生效的一档）。
 * - 现有覆盖缺口：`assertToolLifecycleBudget` 没有任何单测，也没有覆盖超预算放行的路径。
 * - 最小失败输入：`{result:{content:[{type:'text',text:'x'.repeat(2_000_000)}]}}`。
 * - tier：unit（纯函数，无 I/O）。
 */

const resultEvent = (content: unknown[], details: unknown = { exitCode: 0 }) => ({
  phase: 'result' as const,
  toolName: 'bash',
  toolCallId: 'call-1',
  input: { command: 'cat big.log' },
  result: { content, details, isError: false },
  isError: false,
});

describe('lifecyclePayloadForPlugin', () => {
  it('passes a result inside the budget through untouched', () => {
    const data = resultEvent([{ type: 'text', text: 'small output' }]);
    expect(lifecyclePayloadForPlugin(data, TOOL_LIFECYCLE_PAYLOAD_LIMIT, 'session-1', undefined)).toEqual({ data });
  });

  it('keeps the first chars of every text block and marks the original as retained', () => {
    const big = 'x'.repeat(TOOL_LIFECYCLE_PAYLOAD_LIMIT + 10);
    const data = resultEvent([{ type: 'text', text: big }, { type: 'image', data: 'img' }]);
    const payload = lifecyclePayloadForPlugin(data, TOOL_LIFECYCLE_PAYLOAD_LIMIT, 'session-1', undefined);

    expect(payload.retained?.token).toMatch(/^[0-9a-f]{16}$/);
    expect(payload.retained?.chars).toBeGreaterThan(TOOL_LIFECYCLE_PAYLOAD_LIMIT);
    const preview = payload.data as typeof data;
    const blocks = preview.result.content as Array<Record<string, unknown>>;
    expect(blocks.map(block => block.type)).toEqual(['text', 'image']);
    expect(blocks[0].text).toHaveLength(TOOL_LIFECYCLE_PREVIEW_CHARS);
    // Non-text blocks, isError and details are handed over verbatim.
    expect(blocks[1]).toEqual({ type: 'image', data: 'img' });
    expect(preview.result.details).toBe(data.result.details);
    expect(preview.isError).toBe(false);
    expect(preview.input).toBe(data.input);
    // The preview is what plugins get, so nothing of the original content leaks in.
    expect(JSON.stringify(preview)).not.toContain('x'.repeat(TOOL_LIFECYCLE_PREVIEW_CHARS + 1));
  });

  it('previews the exact prefix of the retained text so page reads line up', () => {
    const data = resultEvent([
      { type: 'text', text: 'a'.repeat(700_000) },
      { type: 'text', text: 'b'.repeat(700_000) },
    ]);
    const first = lifecyclePayloadForPlugin(data, TOOL_LIFECYCLE_PAYLOAD_LIMIT, 'session-1', undefined);
    const again = lifecyclePayloadForPlugin(data, TOOL_LIFECYCLE_PAYLOAD_LIMIT, 'session-1', undefined);
    const otherSession = lifecyclePayloadForPlugin(data, TOOL_LIFECYCLE_PAYLOAD_LIMIT, 'session-2', undefined);

    // The preview stays a block array (existing subscribers read blocks), and the text it
    // carries is a verbatim prefix of the retained original so page offsets line up.
    const preview = (first.data as typeof data).result.content as Array<{ text: string }>;
    expect(first.keptText?.slice(0, TOOL_LIFECYCLE_PREVIEW_CHARS)).toBe(preview[0].text);
    expect(preview[0].text).toHaveLength(TOOL_LIFECYCLE_PREVIEW_CHARS);
    expect(again.retained?.token).toBe(first.retained?.token);
    expect(otherSession.retained?.token).not.toBe(first.retained?.token);
  });

  it('bounds the frame for an original far above the transport frame limit', () => {
    // The budget applies to what is actually sent, not to the original: a result several
    // times the frame limit still reaches the plugin as a small preview plus a handle.
    const data = resultEvent([{ type: 'text', text: 'x'.repeat(TOOL_LIFECYCLE_FRAME_LIMIT * 3) }]);
    const payload = lifecyclePayloadForPlugin(data, TOOL_LIFECYCLE_PAYLOAD_LIMIT, 'session-1', undefined);
    expect(payload.retained?.token).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(payload.data).length).toBeLessThan(TOOL_LIFECYCLE_PAYLOAD_LIMIT);
    expect(payload.keptText).toHaveLength(TOOL_LIFECYCLE_FRAME_LIMIT * 3);
  });
});

describe('retainedToolResultText', () => {
  it('reads the original text blocks in order so offsets match the preview', () => {
    expect(retainedToolResultText({ content: [{ type: 'text', text: 'first' }, { type: 'image' }, { type: 'text', text: 'second' }] }))
      .toBe('first\nsecond');
    expect(retainedToolResultText({ content: 'plain' })).toBe('plain');
  });
});
