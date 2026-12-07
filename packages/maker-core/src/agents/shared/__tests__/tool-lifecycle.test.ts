import { describe, expect, it } from 'vitest';

import {
  compactModelRequestForPlugin,
  lifecyclePayloadForPlugin,
  MODEL_REQUEST_PAYLOAD_LIMIT,
  MODEL_REQUEST_RETAINED_PREFIX,
  rehydrateModelRequestPayload,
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

describe('compactModelRequestForPlugin & rehydrateModelRequestPayload', () => {
  let seq = 0;
  const nextToken = () => (++seq).toString(16).padStart(16, '0');

  it('passes requests inside budget through untouched', () => {
    const req = { model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }] };
    const compacted = compactModelRequestForPlugin(req, nextToken, 1_048_576);
    expect(compacted.request).toBe(req);
    expect(compacted.retained).toBeUndefined();
    expect(compacted.keptTexts.size).toBe(0);
  });

  it('externalizes oversized message strings and rehydrates only kept placeholders byte-for-byte', () => {
    const oldOutput = 'A'.repeat(700_000);
    const recentOutput = 'B'.repeat(700_000);
    const req = {
      model: 'claude-sonnet',
      messages: [
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'old', content: oldOutput }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'recent', content: recentOutput }] },
      ],
    };
    const compacted = compactModelRequestForPlugin(req, nextToken, 1_048_576);
    expect(compacted.retained).toHaveLength(2);
    expect(JSON.stringify(compacted.request).length).toBeLessThan(1_048_576);

    const msgs = compacted.request.messages as Array<{ role: string; content: Array<{ tool_use_id: string; content: string }> }>;
    expect(msgs[0].content[0].content).toBe(`${MODEL_REQUEST_RETAINED_PREFIX}${compacted.retained![0].token}`);
    expect(msgs[1].content[0].content).toBe(`${MODEL_REQUEST_RETAINED_PREFIX}${compacted.retained![1].token}`);

    // Simulate a folding plugin: fold old message, keep recent message untouched, inject a foreign token.
    const folded = {
      ...compacted.request,
      messages: [
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'old', content: '[folded] 1 round-trip' }] },
        msgs[1],
        { role: 'user', content: `${MODEL_REQUEST_RETAINED_PREFIX}ffffffffffffffff` },
      ],
    };
    const rehydrated = rehydrateModelRequestPayload(folded, (t) => compacted.keptTexts.get(t)) as {
      messages: Array<{ content: unknown }>;
    };
    expect((rehydrated.messages[0].content as Array<{ content: string }>)[0].content).toBe('[folded] 1 round-trip');
    expect((rehydrated.messages[1].content as Array<{ content: string }>)[0].content).toBe(recentOutput);
    // Foreign token is never resolved and stays literal.
    expect(rehydrated.messages[2].content).toBe(`${MODEL_REQUEST_RETAINED_PREFIX}ffffffffffffffff`);
  });

  // Unit, pure compaction contract: pass 3 (zero-preview > 256 chars) + 4 MiB ceiling
  // admits long histories composed of many medium/short messages instead of failing over 1 MiB.
  it('uses pass 3 zero-preview compaction and 4 MiB ceiling for dense histories', () => {
    // 1) Many 400-char strings (> 1 MiB total): pass 1 (>4000) and pass 2 (>512) cannot shrink them,
    //    so pass 3 (>256, zero preview) externalizes them cleanly and rehydrates byte-for-byte.
    const mediumMessages = Array.from({ length: 3_000 }, (_, i) => ({
      role: 'user',
      content: `msg-${i}-${'m'.repeat(400)}`,
    }));
    const mediumCompacted = compactModelRequestForPlugin(
      { model: 'claude-sonnet', messages: mediumMessages },
      nextToken,
      MODEL_REQUEST_PAYLOAD_LIMIT,
    );
    expect(mediumCompacted.retained).toHaveLength(3_000);
    expect(mediumCompacted.retained![0].preview).toBe('');
    expect(JSON.stringify(mediumCompacted.request).length).toBeLessThan(1_048_576);
    const mediumRestored = rehydrateModelRequestPayload(
      mediumCompacted.request,
      (t) => mediumCompacted.keptTexts.get(t),
    ) as { messages: Array<{ content: string }> };
    expect(mediumRestored.messages[0].content).toBe(mediumMessages[0].content);
    expect(mediumRestored.messages[2_999].content).toBe(mediumMessages[2_999].content);

    // 2) Many tiny 180-char messages (~1.2 MiB skeleton): no string exceeds 256 chars,
    //    still fits inside the 4 MiB ceiling instead of throwing.
    const tinyMessages = Array.from({ length: 5_500 }, (_, i) => ({
      role: 'user',
      content: `tiny-${i}-${'t'.repeat(180)}`,
    }));
    const tinyCompacted = compactModelRequestForPlugin(
      { model: 'claude-sonnet', messages: tinyMessages },
      nextToken,
      MODEL_REQUEST_PAYLOAD_LIMIT,
    );
    expect(tinyCompacted.retained).toBeUndefined();
    expect(JSON.stringify(tinyCompacted.request).length).toBeGreaterThan(1_048_576);
    expect(JSON.stringify(tinyCompacted.request).length).toBeLessThan(MODEL_REQUEST_PAYLOAD_LIMIT);
  });

  // Unit, deterministic token deduplication & collision guard:
  // identical strings share one retained entry; colliding hashes for distinct strings disambiguate cleanly.
  it('deduplicates identical oversized strings and disambiguates hash collisions without data loss', () => {
    const repeated = 'R'.repeat(600_000);
    const distinct = 'D'.repeat(600_000);
    const collidingMaker = (text: string, disambiguator = 0): string =>
      disambiguator === 0
        ? 'aaaaaaaaaaaaaaaa'
        : `${disambiguator.toString(16).padStart(16, '0')}`;
    const compacted = compactModelRequestForPlugin(
      {
        model: 'claude-sonnet',
        messages: [
          { role: 'user', content: repeated },
          { role: 'user', content: repeated },
          { role: 'user', content: distinct },
        ],
      },
      collidingMaker,
      MODEL_REQUEST_PAYLOAD_LIMIT,
    );
    // Repeated string shares one token; distinct string disambiguates instead of overwriting.
    expect(compacted.retained).toHaveLength(2);
    const msgs = compacted.request.messages as Array<{ content: string }>;
    expect(msgs[0].content).toBe(msgs[1].content);
    expect(msgs[2].content).not.toBe(msgs[0].content);
    const restored = rehydrateModelRequestPayload(
      compacted.request,
      (t) => compacted.keptTexts.get(t),
    ) as { messages: Array<{ content: string }> };
    expect(restored.messages[0].content).toBe(repeated);
    expect(restored.messages[1].content).toBe(repeated);
    expect(restored.messages[2].content).toBe(distinct);
  });
});
