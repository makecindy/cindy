import { describe, expect, it } from 'vitest';

import { createThreadStripController } from './thread-strip-controller.js';
import {
  compactOversizedImageHistory,
  createActiveStripTransform,
  createDuplicateToolUseIdRecoveryRule,
  createEmptyAssistantMessageRecoveryRule,
  createEmptyResponsesAssistantMessageRecoveryRule,
  createEmptyResponsesAssistantOpaque500RecoveryRule,
  createEmptyTextRecoveryRule,
  createEmptyThinkingRecoveryRule,
  createAnthropicContextManagementRecoveryRule,
  createEncryptedContentRecoveryRule,
  createResponsesReasoningContentRecoveryRule,
  createResponsesToolAudioRecoveryRule,
  createResponsesCumulativeAudioRecoveryRule,
  stripResponsesToolAudioFromBody,
  createImageGenerationIdRecoveryRule,
  createToolExchangeAdjacencyRecoveryRule,
  createToolUseProviderSpecificFieldsRecoveryRule,
  createToolReferenceRecoveryRule,
  lowerToolReferencesFromBody,
  dedupeDuplicateToolUseIds,
  dedupeDuplicateToolUseIdsFromBody,
  repairToolExchangeAdjacency,
  repairToolExchangeAdjacencyFromBody,
  repairToolExchangeStructureFromBody,
  stripEmptyAssistantMessagesFromBody,
  stripEmptyResponsesAssistantMessagesFromBody,
  stripEmptyTextFromBody,
  stripEmptyThinkingFromBody,
  stripEncryptedContentFromBody,
  stripResponsesReasoningContentFromBody,
  stripImageGenerationItemsWithoutIdFromBody,
  stripNonAnthropicFields,
  stripNonCanonicalResponsesItemIdsFromBody,
  createResponsesItemIdPrefixRecoveryRule,
  createResponsesItemIdLengthRecoveryRule,
  shortenOversizedResponsesItemIdsFromBody,
  shortenResponsesItemId,
  stripToolUseProviderSpecificFields,
  stripToolUseProviderSpecificFieldsFromBody,
  stripUnparsedToolInput,
  stripUnparsedToolInputFromBody,
} from './transform.js';
import type { RequestTransformCtx } from './types.js';

function buf(obj: unknown): Buffer {
  return Buffer.from(JSON.stringify(obj), 'utf8');
}

const ctx: RequestTransformCtx = {
  reqId: 1,
  method: 'POST',
  url: '/v1/responses',
  headers: { 'thread-id': 'thread-a' },
};

describe('tool reference protocol lowering (#8593)', () => {
  it('only lowers tool-result content, preserving opaque inputs and other content', () => {
    const reference = { type: 'tool_reference', tool_name: 'lookup' };
    const image = { type: 'image', source: { type: 'base64', data: 'opaque' } };
    const tool = { type: 'tool_use', id: 'call-1', name: 'lookup', input: { content: [reference] } };
    const schema = { name: 'lookup', input_schema: { example: reference } };
    const body = { model: 'glm-5.3-flash', tools: [schema], messages: [
      { role: 'assistant', content: [tool] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', is_error: false,
        content: [reference, image] }] },
    ] };
    const lowered = JSON.parse(lowerToolReferencesFromBody(buf(body))!.toString());
    expect(lowered.messages[0].content).toEqual([tool]);
    expect(lowered.tools).toEqual([schema]);
    expect(lowered.messages[1].content[0]).toEqual({ type: 'tool_result', tool_use_id: 'call-1', is_error: false,
      content: [{ type: 'text', text: 'Available tool: lookup' }, image] });
    expect(lowerToolReferencesFromBody(buf(lowered))).toBeNull();
    expect(body.messages[1]!.content[0]).toMatchObject({ content: [reference, image] });
  });
  it('does not rewrite clean or invalid requests or match unrelated failures', () => {
    for (const raw of [Buffer.from('invalid'), buf({ input: [{ type: 'tool_reference', tool_name: 'lookup' }] }),
      buf({ messages: [{ content: 'hello' }] })]) expect(lowerToolReferencesFromBody(raw)).toBeNull();
    const rule = createToolReferenceRecoveryRule();
    expect(rule.matches('invalid API key')).toBe(false);
    expect(rule.matches('Unknown field tool_reference')).toBe(false);
  });
});

describe('compactOversizedImageHistory', () => {
  it('drops older history images before the newest tool-result and newest user image', () => {
    const body = {
      model: 'claude-test',
      messages: [
        {
          role: 'assistant',
          content: [{ type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', data: 'a'.repeat(4000) } }] }],
        },
        {
          role: 'assistant',
          content: [{ type: 'image', source: { type: 'base64', data: 'b'.repeat(3000) } }],
        },
        {
          role: 'user',
          content: [{ type: 'text', text: 'inspect this' }, { type: 'image', source: { type: 'base64', data: 'c'.repeat(3000) } }],
        },
      ],
    } as Record<string, unknown>;
    const originalBytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
    const compacted = compactOversizedImageHistory(body, originalBytes - 2500);
    expect(compacted).toBe(body);
    const messages = body.messages as Array<Record<string, unknown>>;
    const oldToolContent = (messages[0].content as Array<Record<string, unknown>>)[0];
    expect((oldToolContent.content as Array<Record<string, unknown>>)[0].type).toBe('image');
    expect((messages[1].content as Array<Record<string, unknown>>)[0].type).toBe('text');
    expect((messages[2].content as Array<Record<string, unknown>>)[1].type).toBe('image');
  });

  it('preserves the current prompt image when a trailing tool_result also has role user', () => {
    const body = {
      model: 'claude-test',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'continue inspecting the image' },
            { type: 'image', source: { type: 'base64', data: 'prompt-image'.repeat(500) } },
          ],
        },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tool-1', name: 'inspect', input: {} }],
        },
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'tool-1',
            content: [{ type: 'image', source: { type: 'base64', data: 'tool-image'.repeat(500) } }],
          }],
        },
      ],
    } as Record<string, unknown>;
    const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
    compactOversizedImageHistory(body, bytes - 2_500);
    const messages = body.messages as Array<Record<string, unknown>>;
    const promptContent = messages[0].content as Array<Record<string, unknown>>;
    const toolResult = (messages[2].content as Array<Record<string, unknown>>)[0];
    expect(promptContent[1].type).toBe('image');
    expect((toolResult.content as Array<Record<string, unknown>>)[0].type).toBe('text');
  });

  it('preserves the newest image across multiple tool_result blocks in one message', () => {
    const body = {
      model: 'claude-test',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tool-1', content: [{ type: 'image', source: { type: 'base64', data: 'older'.repeat(1000) } }] },
            { type: 'tool_result', tool_use_id: 'tool-2', content: [{ type: 'image', source: { type: 'base64', data: 'newest'.repeat(1000) } }] },
          ],
        },
      ],
    } as Record<string, unknown>;
    const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
    compactOversizedImageHistory(body, bytes - 2_500);
    const content = (body.messages as Array<Record<string, unknown>>)[0].content as Array<Record<string, unknown>>;
    expect((content[0].content as Array<Record<string, unknown>>)[0]).toMatchObject({ type: 'text' });
    expect((content[1].content as Array<Record<string, unknown>>)[0]).toMatchObject({ type: 'image' });
  });

  it('fails closed when the only image is in the current user message', () => {
    const body = {
      model: 'claude-test',
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', data: 'x'.repeat(5000) } }] }],
    } as Record<string, unknown>;
    const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
    expect(compactOversizedImageHistory(body, bytes - 1)).toBeNull();
  });

  it('handles Responses input_image history and keeps the newest user item', () => {
    const body = {
      model: 'gpt-5.5',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${'a'.repeat(4000)}` }] },
        { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${'b'.repeat(4000)}` }] },
      ],
    } as Record<string, unknown>;
    const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
    compactOversizedImageHistory(body, bytes - 2500);
    const input = body.input as Array<Record<string, unknown>>;
    expect((input[0].content as Array<Record<string, unknown>>)[0].type).toBe('input_text');
    expect((input[1].content as Array<Record<string, unknown>>)[0].type).toBe('input_image');
  });

  it('recognizes a type-less Responses user item as the current prompt', () => {
    const body = {
      model: 'gpt-5.5',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${'a'.repeat(4000)}` }] },
        { role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${'b'.repeat(4000)}` }] },
      ],
    } as Record<string, unknown>;
    const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
    compactOversizedImageHistory(body, bytes - 2500);
    const input = body.input as Array<Record<string, unknown>>;
    expect((input[0].content as Array<Record<string, unknown>>)[0].type).toBe('input_text');
    expect((input[1].content as Array<Record<string, unknown>>)[0].type).toBe('input_image');
  });

  it('compacts older OpenAI Chat image_url blocks while keeping the newest user images', () => {
    const body = {
      model: 'grok-4',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'old image' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${'a'.repeat(4000)}` } },
          ],
        },
        { role: 'assistant', content: 'not the current prompt' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'inspect the latest image' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${'b'.repeat(4000)}` } },
          ],
        },
      ],
    } as Record<string, unknown>;
    const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
    compactOversizedImageHistory(body, bytes - 2500);
    const messages = body.messages as Array<Record<string, unknown>>;
    const oldContent = messages[0].content as Array<Record<string, unknown>>;
    const currentContent = messages[2].content as Array<Record<string, unknown>>;
    expect(oldContent[1].type).toBe('text');
    expect(currentContent[1].type).toBe('image_url');
  });
});

describe('stripEncryptedContentFromBody', () => {
  it('drops ciphertext from intermediate agent messages while preserving readable progress and completion', () => {
    const body = buf({
      model: 'gpt-5.6-sol',
      input: [
        {
          type: 'agent_message',
          author: '/root/progress_test',
          recipient: '/root',
          content: [
            { type: 'input_text', text: 'progress' },
            { type: 'encrypted_content', encrypted_content: 'gAAAAA-progress' },
          ],
          internal_chat_message_metadata_passthrough: { source: 'send_message' },
        },
        {
          type: 'agent_message',
          author: '/root/progress_test',
          recipient: '/root',
          content: [{ type: 'input_text', text: 'complete' }],
        },
        {
          type: 'agent_message',
          author: '/root/opaque',
          content: [{ type: 'encrypted_content', encrypted_content: 'gAAAAA-only' }],
        },
      ],
    });

    const out = stripEncryptedContentFromBody(body);

    expect(out).not.toBeNull();
    expect(JSON.parse(out!.toString('utf8')).input).toEqual([
      {
        type: 'agent_message',
        author: '/root/progress_test',
        recipient: '/root',
        content: [{ type: 'input_text', text: 'progress' }],
        internal_chat_message_metadata_passthrough: { source: 'send_message' },
      },
      {
        type: 'agent_message',
        author: '/root/progress_test',
        recipient: '/root',
        content: [{ type: 'input_text', text: 'complete' }],
      },
    ]);
  });

  it('removes encrypted_content nested in Responses-style input items', () => {
    const body = buf({
      model: 'gpt-5.5',
      input: [
        { type: 'message', role: 'user', content: 'hi' },
        { type: 'reasoning', encrypted_content: 'gAAAAABxyz...', summary: [] },
        { type: 'function_call', name: 'exec', arguments: '{}', call_id: 'call_1' },
      ],
    });
    const out = stripEncryptedContentFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(JSON.stringify(parsed)).not.toContain('encrypted_content');
    expect(JSON.stringify(parsed)).not.toContain('gAAAAAB');
    expect(parsed.input).toEqual([
      { type: 'message', role: 'user', content: 'hi' },
      { type: 'function_call', name: 'exec', arguments: '{}', call_id: 'call_1' },
    ]);
  });

  it('removes every occurrence across deep nesting', () => {
    const body = buf({
      input: [
        { encrypted_content: 'a', nested: { encrypted_content: 'b' } },
        { items: [{ encrypted_content: 'c' }] },
      ],
    });
    const out = stripEncryptedContentFromBody(body);
    expect(out).not.toBeNull();
    expect(out!.toString('utf8')).not.toContain('encrypted_content');
  });

  it('returns null when there is no encrypted_content', () => {
    expect(stripEncryptedContentFromBody(buf({ model: 'gpt-5.5', input: [{ role: 'user' }] }))).toBeNull();
  });

  it('returns null for non-JSON body', () => {
    expect(stripEncryptedContentFromBody(Buffer.from('not json', 'utf8'))).toBeNull();
  });

  it('keeps the compaction blob intact while stripping reasoning blobs', () => {
    const body = buf({
      model: 'grok-4.5',
      input: [
        { type: 'compaction', id: 'cmp_abc', encrypted_content: 'BLOB' },
        { type: 'reasoning', encrypted_content: 'gAAAAABxyz...', summary: [] },
        { type: 'message', role: 'user', content: 'hi' },
      ],
    });
    const out = stripEncryptedContentFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.input).toEqual([
      { type: 'compaction', id: 'cmp_abc', encrypted_content: 'BLOB' },
      { type: 'message', role: 'user', content: 'hi' },
    ]);
  });

  it('keeps context_compaction blobs intact too', () => {
    const body = buf({
      model: 'grok-4.5',
      input: [
        { type: 'context_compaction', id: 'cc_1', encrypted_content: 'BLOB' },
        { type: 'reasoning', encrypted_content: 'ENC' },
      ],
    });
    const out = stripEncryptedContentFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.input).toEqual([{ type: 'context_compaction', id: 'cc_1', encrypted_content: 'BLOB' }]);
  });

  it('returns null when the only encrypted_content belongs to a compaction item', () => {
    const body = buf({
      model: 'grok-4.5',
      input: [
        { type: 'compaction', id: 'cmp_abc', encrypted_content: 'BLOB' },
        { type: 'message', role: 'user', content: 'hi' },
      ],
    });
    expect(stripEncryptedContentFromBody(body)).toBeNull();
  });

  it('keeps summary-only reasoning items when nothing was stripped this round', () => {
    const body = buf({
      model: 'grok-4.5',
      input: [
        { type: 'compaction', id: 'cmp_abc' },
        { type: 'reasoning', summary: [{ type: 'summary_text', text: 's' }] },
      ],
    });
    const out = stripEncryptedContentFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.input).toEqual([{ type: 'reasoning', summary: [{ type: 'summary_text', text: 's' }] }]);
  });

  it('drops a compaction shell that already arrived without its blob', () => {
    const body = buf({
      model: 'grok-4.5',
      input: [
        { type: 'compaction', id: 'cmp_abc' },
        { type: 'message', role: 'user', content: 'hi' },
      ],
    });
    const out = stripEncryptedContentFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.input).toEqual([{ type: 'message', role: 'user', content: 'hi' }]);
  });

  it('preserves a blob-less context_compaction (legitimate readable variant)', () => {
    const body = buf({
      model: 'grok-4.5',
      input: [
        { type: 'context_compaction', id: 'cc_1', summary: 'earlier turns' },
        { type: 'reasoning', encrypted_content: 'ENC' },
      ],
    });
    const out = stripEncryptedContentFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.input).toEqual([{ type: 'context_compaction', id: 'cc_1', summary: 'earlier turns' }]);
  });

  it('does not touch nested input arrays that are not protocol history', () => {
    const body = buf({
      model: 'grok-4.5',
      input: [
        { type: 'reasoning', encrypted_content: 'ENC' },
        {
          type: 'message',
          role: 'user',
          content: 'hi',
          payload: { input: [{ type: 'compaction' }, { type: 'reasoning' }] },
        },
      ],
    });
    const out = stripEncryptedContentFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.input).toEqual([
      {
        type: 'message',
        role: 'user',
        content: 'hi',
        payload: { input: [{ type: 'compaction' }, { type: 'reasoning' }] },
      },
    ]);
  });
});

describe('stripToolUseProviderSpecificFieldsFromBody', () => {
  it('removes provider_specific_fields from tool_use blocks in message history', () => {
    const body = buf({
      model: 'claude-fable-5',
      messages: [
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_1',
              name: 'Bash',
              input: {
                provider_specific_fields: 'keep-as-tool-input',
                serializedBlock: {
                  type: 'tool_use',
                  provider_specific_fields: 'keep-nested-business-value',
                },
              },
              provider_specific_fields: null,
            },
          ],
        },
      ],
    });

    const out = stripToolUseProviderSpecificFieldsFromBody(body);

    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages[0].content[0]).toEqual({
      type: 'tool_use',
      id: 'toolu_1',
      name: 'Bash',
      input: {
        provider_specific_fields: 'keep-as-tool-input',
        serializedBlock: {
          type: 'tool_use',
          provider_specific_fields: 'keep-nested-business-value',
        },
      },
    });
  });

  it('returns null when no tool_use provider field is present', () => {
    expect(stripToolUseProviderSpecificFieldsFromBody(buf({ messages: [{ role: 'assistant', content: [{ type: 'text', text: 'ok' }] }] }))).toBeNull();
  });

  it('mutates parsed request bodies for the active transform path', () => {
    const body = {
      messages: [{ role: 'assistant', content: [{ type: 'tool_use', provider_specific_fields: null }] }],
    };
    expect(stripToolUseProviderSpecificFields(body, ctx)).toBe(body);
    expect(body.messages[0].content[0]).toEqual({ type: 'tool_use' });
  });

  it('handles malformed JSON without throwing', () => {
    expect(stripToolUseProviderSpecificFieldsFromBody(Buffer.from('not json', 'utf8'))).toBeNull();
  });
});

describe('stripImageGenerationItemsWithoutIdFromBody', () => {
  it('removes image generation history items without id and keeps valid siblings', () => {
    const body = buf({
      model: 'gpt-5.5',
      tools: [{ type: 'image_generation' }],
      input: [
        { type: 'message', role: 'user', content: 'hi' },
        { type: 'image_generation_end', call_id: 'ig_1', result: 'data:image/png;base64,xxx' },
        { type: 'image_generation_call', id: 'ig_1', result: 'data:image/png;base64,xxx' },
      ],
    });

    const out = stripImageGenerationItemsWithoutIdFromBody(body);

    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.tools).toEqual([{ type: 'image_generation' }]);
    expect(parsed.input).toEqual([
      { type: 'message', role: 'user', content: 'hi' },
      { type: 'image_generation_call', id: 'ig_1', result: 'data:image/png;base64,xxx' },
    ]);
  });

  it('does not remove user input images, tool declarations, or valid image generation items', () => {
    const body = buf({
      tools: [{ type: 'image_generation' }],
      input: [
        { type: 'input_image', image_url: 'data:image/png;base64,xxx' },
        { type: 'image_generation_call', id: 'ig_1', result: 'data:image/png;base64,yyy' },
      ],
    });

    expect(stripImageGenerationItemsWithoutIdFromBody(body)).toBeNull();
  });

  it('returns null for non-JSON body', () => {
    expect(stripImageGenerationItemsWithoutIdFromBody(Buffer.from('not json', 'utf8'))).toBeNull();
  });
});

describe('stripNonCanonicalResponsesItemIdsFromBody (issue #4738)', () => {
  it('drops chat-completions style message ids and bare reasoning ids from input history, keeping canonical ids and tool pairing', () => {
    const body = buf({
      model: 'gpt-6-astra',
      input: [
        { type: 'message', role: 'user', content: 'hi' },
        { type: 'message', id: 'chatcmpl-abc123_msg_0', role: 'assistant', content: [{ type: 'output_text', text: 'gemini said' }] },
        { type: 'reasoning', id: '0d5f1c2e-bare-uuid', summary: [] },
        { type: 'message', id: 'msg_ok_1', role: 'assistant', content: [{ type: 'output_text', text: 'fine' }] },
        { type: 'reasoning', id: 'rs_ok_1', summary: [] },
        { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'tool', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
      ],
    });
    const out = stripNonCanonicalResponsesItemIdsFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.input).toEqual([
      { type: 'message', role: 'user', content: 'hi' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'gemini said' }] },
      { type: 'reasoning', summary: [] },
      { type: 'message', id: 'msg_ok_1', role: 'assistant', content: [{ type: 'output_text', text: 'fine' }] },
      { type: 'reasoning', id: 'rs_ok_1', summary: [] },
      { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'tool', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
    ]);
  });

  it('strips unknown tool item IDs from mixed history in one pass', () => {
    const kept = [
      { type: 'custom_tool_call', id: 'fc_convertible', call_id: 'call_a', input: '{}' },
      { type: 'custom_tool_call_output', id: 'ctco_native', call_id: 'call_a', output: 'ok' },
      { type: 'function_call', id: 'call_legacy', call_id: 'call_b', arguments: '{}' },
      { type: 'function_call_output', id: 'msg_legacy', call_id: 'call_b', output: 'ok' },
      { type: 'item_reference', id: 'provider_fc_0' },
      { type: 'compaction', id: 'provider_compaction' },
    ];
    const stripped = [
      { type: 'message', role: 'assistant', content: [] },
      { type: 'reasoning', summary: [] },
      { type: 'custom_tool_call', call_id: 'call_c', input: 'raw' },
      { type: 'custom_tool_call_output', call_id: 'call_c', output: '{"id":"provider_fc_0"}' },
      { type: 'function_call', call_id: 'call_d', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_d', output: 'ok' },
    ];
    const body = {
      input: [
        ...stripped.map((item, index) => ({ ...item, id: `provider_${index}_fc_0` })),
        ...kept,
      ],
      metadata: { id: 'provider_fc_0' },
      tools: [{ id: 'provider_fc_0' }],
    };
    expect(stripNonCanonicalResponsesItemIdsFromBody(buf(body))).toEqual(
      buf({ ...body, input: [...stripped, ...kept] }),
    );
  });

  it('returns null when every history id is already canonical or absent, and for non-JSON', () => {
    expect(stripNonCanonicalResponsesItemIdsFromBody(buf({
      input: [
        { type: 'message', role: 'user', content: 'hi' },
        { type: 'message', id: 'msg_1', role: 'assistant', content: [] },
        { type: 'function_call', id: 'ctc_1', call_id: 'call_1', name: 't', arguments: '{}' },
      ],
    }))).toBeNull();
    expect(stripNonCanonicalResponsesItemIdsFromBody(Buffer.from('not json', 'utf8'))).toBeNull();
  });

  it('does not touch ids outside the top-level Responses input array (tools / metadata / nested input payloads)', () => {
    expect(stripNonCanonicalResponsesItemIdsFromBody(buf({
      tools: [{ type: 'function', name: 'x', id: 'chatcmpl-not-input' }],
      metadata: { type: 'message', id: 'chatcmpl-meta' },
      input: [{ type: 'message', role: 'user', content: 'hi' }],
    }))).toBeNull();
    const nested = {
      input: [
        { type: 'message', role: 'user', content: 'hi' },
        {
          type: 'function_call_output',
          call_id: 'call_1',
          output: JSON.stringify({ input: [{ type: 'message', id: 'business-id' }] }),
        },
        { type: 'message', id: 'msg_ok', role: 'assistant', content: [] },
      ],
      metadata: { input: [{ type: 'message', id: 'business-id-2' }] },
    };
    expect(stripNonCanonicalResponsesItemIdsFromBody(buf(nested))).toBeNull();
    const out = stripNonCanonicalResponsesItemIdsFromBody(buf({
      ...nested,
      input: [...nested.input, { type: 'message', id: 'chatcmpl-x_msg_0', role: 'assistant', content: [] }],
    }));
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.metadata).toEqual({ input: [{ type: 'message', id: 'business-id-2' }] });
    expect(parsed.input[1].output).toContain('business-id');
    expect(parsed.input[3]).toEqual({ type: 'message', role: 'assistant', content: [] });
  });
});

describe('shortenOversizedResponsesItemIdsFromBody (issue #4227)', () => {
  const longWs = 'ws_0cb4cb13-dee8-9afb-aece-c5ec0b3bf2bf_call-94cd3890-d2bb-41ae-8c39-9613c70a322c-24';
  const longTco = 'tco_0cb4cb13-dee8-9afb-aece-c5ec0b3bf2bf_call-94cd3890-d2bb-41ae-8c39-9613c70a322c-24';

  it('rewrites only ids longer than 64 chars, keeping the type prefix and a stable digest', () => {
    expect(longWs).toHaveLength(84);
    expect(longTco).toHaveLength(85);
    const shortWs = shortenResponsesItemId(longWs);
    expect(shortWs).toHaveLength(64);
    expect(shortWs.startsWith('ws_')).toBe(true);
    expect(shortWs).toMatch(/^ws_[0-9a-f]{61}$/);
    expect(shortenResponsesItemId(longWs)).toBe(shortWs);
    expect(shortenResponsesItemId(longTco)).not.toBe(shortWs);
    expect(shortenResponsesItemId(longTco).startsWith('tco_')).toBe(true);
    expect(shortenResponsesItemId('fc_short')).toBe('fc_short');
    expect(shortenResponsesItemId('x'.repeat(64))).toBe('x'.repeat(64));
    expect(shortenResponsesItemId('0123456789'.repeat(7))).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rewrites oversized ids in the top-level input only and leaves call_id, bodies and short ids alone', () => {
    const body = buf({
      model: 'gpt-5.6-luna',
      input: [
        { type: 'message', role: 'user', content: 'hi' },
        { type: 'web_search_call', id: longWs, status: 'completed' },
        { type: 'function_call', id: longTco, call_id: longTco, name: 'tool', arguments: '{}' },
        { type: 'function_call_output', call_id: longTco, output: JSON.stringify({ input: [{ id: longWs }] }) },
        { type: 'message', id: 'msg_ok', role: 'assistant', content: [{ type: 'output_text', text: longWs }] },
      ],
      metadata: { id: longWs },
    });
    const out = shortenOversizedResponsesItemIdsFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.input[1].id).toBe(shortenResponsesItemId(longWs));
    expect(parsed.input[2].id).toBe(shortenResponsesItemId(longTco));
    expect(parsed.input[2].call_id).toBe(longTco);
    expect(parsed.input[3].call_id).toBe(longTco);
    expect(parsed.input[3].output).toContain(longWs);
    expect(parsed.input[4]).toEqual({ type: 'message', id: 'msg_ok', role: 'assistant', content: [{ type: 'output_text', text: longWs }] });
    expect(parsed.metadata).toEqual({ id: longWs });
    expect(shortenOversizedResponsesItemIdsFromBody(out!)).toBeNull();
  });

  it('returns null when nothing is oversized, for non-JSON, and for non-Responses bodies', () => {
    expect(shortenOversizedResponsesItemIdsFromBody(buf({ input: [{ type: 'message', id: 'msg_1', role: 'assistant', content: [] }] }))).toBeNull();
    expect(shortenOversizedResponsesItemIdsFromBody(buf({ messages: [{ role: 'user', content: longWs }] }))).toBeNull();
    expect(shortenOversizedResponsesItemIdsFromBody(Buffer.from('not json', 'utf8'))).toBeNull();
  });
});

describe('stripEmptyThinkingFromBody', () => {
  it('removes an empty-content thinking block, keeping the sibling text', () => {
    const body = buf({
      model: 'claude-sonnet-4-6',
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '', signature: '' },
            { type: 'text', text: 'ok' },
          ],
        },
      ],
    });
    const out = stripEmptyThinkingFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages[1].content).toEqual([{ type: 'text', text: 'ok' }]);
  });

  it('keeps a content-bearing thinking block (deepseek: empty signature but has text)', () => {
    const body = buf({
      model: 'claude-sonnet-4-6',
      messages: [
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'real reasoning', signature: '' }] },
      ],
    });
    expect(stripEmptyThinkingFromBody(body)).toBeNull();
  });

  it('treats missing / non-string thinking as empty', () => {
    const body = buf({
      messages: [
        { role: 'assistant', content: [{ type: 'thinking', signature: 'x' }, { type: 'text', text: 'hi' }] },
      ],
    });
    const out = stripEmptyThinkingFromBody(body);
    expect(out).not.toBeNull();
    expect(JSON.parse(out!.toString('utf8')).messages[0].content).toEqual([{ type: 'text', text: 'hi' }]);
  });

  it('drops the whole message when content becomes empty after removal', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: '' }] },
        { role: 'user', content: 'q2' },
      ],
    });
    const out = stripEmptyThinkingFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.messages.map((m: { role: string }) => m.role)).toEqual(['user', 'user']);
  });

  it('keeps a tool_use block and only drops the empty thinking (edge b: leave the turn)', () => {
    const body = buf({
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '', signature: '' },
            { type: 'tool_use', id: 't1', name: 'x', input: {} },
          ],
        },
      ],
    });
    const out = stripEmptyThinkingFromBody(body);
    expect(out).not.toBeNull();
    expect(JSON.parse(out!.toString('utf8')).messages[0].content).toEqual([
      { type: 'tool_use', id: 't1', name: 'x', input: {} },
    ]);
  });

  it('returns null for a clean body with valid thinking (cache-safe no-op)', () => {
    const body = buf({
      model: 'claude-sonnet-4-6',
      messages: [
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'deep', signature: 'sig' }, { type: 'text', text: 'a' }] },
      ],
    });
    expect(stripEmptyThinkingFromBody(body)).toBeNull();
  });

  it('returns null when messages is absent (e.g. a Responses input[] body — Codex no-op)', () => {
    expect(stripEmptyThinkingFromBody(buf({ model: 'gpt-5.5', input: [{ type: 'reasoning' }] }))).toBeNull();
  });

  it('returns null for non-JSON body', () => {
    expect(stripEmptyThinkingFromBody(Buffer.from('not json', 'utf8'))).toBeNull();
  });
});

describe('stripEmptyTextFromBody', () => {
  it('removes an empty text block, keeping siblings', () => {
    const body = buf({
      model: 'claude-fable-5',
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '' },
            { type: 'tool_use', id: 't1', name: 'Bash', input: {} },
          ],
        },
      ],
    });
    const out = stripEmptyTextFromBody(body);
    expect(out).not.toBeNull();
    expect(JSON.parse(out!.toString('utf8')).messages[1].content).toEqual([
      { type: 'tool_use', id: 't1', name: 'Bash', input: {} },
    ]);
  });

  it('drops the whole message when content becomes empty after removal (bridge-polluted turn)', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: [{ type: 'text', text: '' }] },
        { role: 'user', content: 'q2' },
      ],
    });
    const out = stripEmptyTextFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.messages.map((m: { role: string }) => m.role)).toEqual(['user', 'user']);
  });

  it('treats whitespace-only / missing / non-string text as empty', () => {
    const body = buf({
      messages: [
        { role: 'assistant', content: [{ type: 'text', text: '  \n ' }, { type: 'text' }, { type: 'text', text: 'ok' }] },
      ],
    });
    const out = stripEmptyTextFromBody(body);
    expect(out).not.toBeNull();
    expect(JSON.parse(out!.toString('utf8')).messages[0].content).toEqual([{ type: 'text', text: 'ok' }]);
  });

  it('does not descend into tool_result nested content', () => {
    const body = buf({
      messages: [
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: '' }] }],
        },
      ],
    });
    expect(stripEmptyTextFromBody(body)).toBeNull();
  });

  it('returns null for a clean body (cache-safe no-op)', () => {
    const body = buf({
      model: 'claude-fable-5',
      messages: [{ role: 'assistant', content: [{ type: 'text', text: 'hello' }] }],
    });
    expect(stripEmptyTextFromBody(body)).toBeNull();
  });

  it('returns null when messages is absent (e.g. a Responses input[] body — Codex no-op)', () => {
    expect(stripEmptyTextFromBody(buf({ model: 'gpt-5.5', input: [{ type: 'message' }] }))).toBeNull();
  });

  it('returns null for non-JSON body', () => {
    expect(stripEmptyTextFromBody(Buffer.from('not json', 'utf8'))).toBeNull();
  });
});

describe('stripEmptyAssistantMessagesFromBody', () => {
  it('drops a thinking-only empty assistant message (moonshot/kimi interrupted placeholder)', () => {
    const body = buf({
      model: 'moonshot/kimi-k3',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: '' }] },
        { role: 'user', content: 'continue' },
      ],
    });
    const out = stripEmptyAssistantMessagesFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.messages.map((m: { role: string }) => m.role)).toEqual(['user', 'user']);
  });

  it('drops a native empty content-array assistant message', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [] },
      ],
    });
    const out = stripEmptyAssistantMessagesFromBody(body);
    expect(out).not.toBeNull();
    expect(JSON.parse(out!.toString('utf8')).messages).toHaveLength(1);
  });

  it('drops a blank string-content assistant message, keeps a non-blank one', () => {
    const body = buf({
      messages: [
        { role: 'assistant', content: '   ' },
        { role: 'assistant', content: 'real answer' },
      ],
    });
    const out = stripEmptyAssistantMessagesFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0].content).toBe('real answer');
  });

  it('strips empty thinking but keeps sibling text / tool_use blocks', () => {
    const body = buf({
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '', signature: '' },
            { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '', signature: '' },
            { type: 'text', text: 'done' },
          ],
        },
      ],
    });
    const out = stripEmptyAssistantMessagesFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.messages[0].content).toEqual([
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
    ]);
    expect(parsed.messages[1].content).toEqual([{ type: 'text', text: 'done' }]);
  });

  it('keeps a content-bearing thinking block (empty signature is tolerated)', () => {
    const body = buf({
      messages: [
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'real reasoning', signature: '' }] },
      ],
    });
    expect(stripEmptyAssistantMessagesFromBody(body)).toBeNull();
  });

  it('never touches user messages, even empty ones', () => {
    const body = buf({
      messages: [
        { role: 'user', content: [] },
        { role: 'user', content: 'hi' },
      ],
    });
    expect(stripEmptyAssistantMessagesFromBody(body)).toBeNull();
  });

  it('returns null for a clean body (cache-safe no-op)', () => {
    const body = buf({
      model: 'moonshot/kimi-k3',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
      ],
    });
    expect(stripEmptyAssistantMessagesFromBody(body)).toBeNull();
  });

  it('drops a text-only empty-block assistant message (bridge cleanup path shape)', () => {
    const body = buf({
      model: 'moonshot/kimi-k3',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'text', text: '' }] },
        { role: 'user', content: 'continue' },
      ],
    });
    const out = stripEmptyAssistantMessagesFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.messages.map((m: { role: string }) => m.role)).toEqual(['user', 'user']);
  });

  it('drops a mixed empty thinking + empty text assistant message, keeps real content siblings', () => {
    const body = buf({
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '', signature: '' },
            { type: 'text', text: '' },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '' },
            { type: 'text', text: 'real' },
          ],
        },
      ],
    });
    const out = stripEmptyAssistantMessagesFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0].content).toEqual([{ type: 'text', text: 'real' }]);
  });

  it('returns null for non-JSON / missing messages', () => {
    expect(stripEmptyAssistantMessagesFromBody(Buffer.from('not json', 'utf8'))).toBeNull();
    expect(stripEmptyAssistantMessagesFromBody(buf({ model: 'x' }))).toBeNull();
  });
});

describe('Responses raw reasoning recovery', () => {
  const error = "Invalid 'input[15].content': array too long. Expected an array with maximum length 0, but got an array with length 1 instead.";
  const rawReasoning = {
    type: 'reasoning', summary: [], encrypted_content: 'deepseek-only-blob',
    content: [{ type: 'reasoning_text', text: 'Private provider reasoning' }],
  };

  it('recognizes only the observed zero-length content rejection', () => {
    const rule = createResponsesReasoningContentRecoveryRule();
    expect(rule.enabled()).toBe(true);
    expect(rule.matches(error)).toBe(true);
    expect(rule.matches(JSON.stringify({ error: { message: error, code: 'array_above_max_length' } }))).toBe(true);
    expect(rule.matches(JSON.stringify({ message: error.replaceAll("'", '"') }))).toBe(true);
    for (const other of [
      error.replace('.content', '.summary'),
      error.replace('input[15].content', 'tools'),
      error.replace('maximum length 0', 'maximum length 10'),
      'array_above_max_length',
      'invalid_encrypted_content',
    ]) expect(rule.matches(other)).toBe(false);
    expect(rule.applyOnUnmatchedRetry).toBe(false);
    expect(rule.allowExtraRules).toBe(false);
  });

  it('preserves conversation, tool payloads, valid GPT reasoning and compaction without mutating history', () => {
    const kept = [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue verification' }, { type: 'input_image', image_url: 'fixture:image' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'The service is running.' }] },
      { type: 'reasoning', id: 'rs_native', summary: [{ type: 'summary_text', text: 'A useful summary' }], encrypted_content: 'openai-blob' },
      { type: 'reasoning', summary: [], content: [], encrypted_content: 'openai-empty-content' },
      { type: 'compaction', encrypted_content: 'compact-blob' },
      { type: 'context_compaction', encrypted_content: 'context-blob' },
      { type: 'function_call', call_id: 'call_fn', name: 'inspect', arguments: JSON.stringify(rawReasoning) },
      { type: 'function_call_output', call_id: 'call_fn', output: JSON.stringify(rawReasoning) },
      { type: 'custom_tool_call', call_id: 'call_custom', name: 'exec', input: JSON.stringify(rawReasoning) },
      { type: 'custom_tool_call_output', call_id: 'call_custom', output: JSON.stringify(rawReasoning) },
      { type: 'message', role: 'user', content: [{ ...rawReasoning }] },
    ];
    const history = { model: 'gpt-6.1-sol', instructions: 'Keep working', input: [rawReasoning, ...kept, { ...rawReasoning, encrypted_content: undefined }] };
    const original = JSON.stringify(history);
    const body = buf(history);
    const result = stripResponsesReasoningContentFromBody(body)!;
    expect(JSON.parse(result.toString())).toEqual({ ...history, input: kept });
    expect(body.toString()).toBe(original);
    expect(JSON.stringify(history)).toBe(original);
    expect(stripResponsesReasoningContentFromBody(result)).toBeNull();
  });

  it('leaves unrelated or malformed bodies unchanged', () => {
    for (const body of [
      Buffer.from('not json'), buf(null), buf({}), buf({ input: 'text' }),
      buf({ input: [{ type: 'message', content: [{ type: 'reasoning_text', text: 'ordinary content' }] }] }),
      buf({ input: [{ type: 'reasoning', content: [], encrypted_content: 'native' }] }),
    ]) expect(stripResponsesReasoningContentFromBody(body)).toBeNull();
  });

  it('pre-cleans only the recovered thread and model, and forgets the marker on a model switch', () => {
    const controller = createThreadStripController();
    const rule = createResponsesReasoningContentRecoveryRule({ onRetry: (thread, model) => controller.markActive(thread, model) });
    const transform = createActiveStripTransform({ controller, enabled: () => true, strip: rule.strip });
    const body = { model: 'gpt-6-astra', input: [rawReasoning, { role: 'user', content: 'Continue' }] };
    expect(transform(body, ctx)).toBeNull();
    rule.onRetry?.('thread-a', body.model);
    expect(transform(body, ctx)).toEqual({ ...body, input: [body.input[1]] });
    expect(transform(body, { ...ctx, headers: { 'thread-id': 'thread-b' } })).toBeNull();
    expect(transform({ ...body, model: 'deepseek/deepseek-v4.1-flash' }, ctx)).toBeNull();
    expect(transform(body, ctx)).toBeNull();
  });
});

describe('Responses tool audio recovery', () => {
  it.each(['custom_tool_call_output', 'function_call_output'])('preserves all but %s audio and is idempotent', type => {
    const audio = { type: 'input_audio', audio_url: 'data:audio/mpeg;base64,SUQz' };
    const opaque = JSON.stringify(audio);
    const input = [
      { type, id: 'output-id', call_id: 'call-a', output: [
        { type: 'input_text', text: 'Audio generated' }, audio,
        { type: 'input_image', image_url: 'https://example.invalid/image.png' },
        { type: 'input_file', file_data: 'file-data' },
      ] },
      { type, call_id: 'call-b', output: [audio] },
      { type, call_id: 'call-c', output: opaque },
      { type: 'function_call', name: 'test', call_id: 'call-d', arguments: opaque },
      { role: 'user', content: [audio, { type: 'input_text', text: 'Continue' }] },
      { type: 'reasoning', encrypted_content: 'valid-reasoning', summary: [] },
    ];
    const body = buf({ model: 'gpt-6.2-sol', input, metadata: { example: audio } });
    const original = Buffer.from(body);
    const rewritten = stripResponsesToolAudioFromBody(body)!;
    const parsed = JSON.parse(rewritten.toString());
    const notice = { type: 'input_text', text: '[Audio omitted: this model does not accept audio input.]' };
    expect(parsed.input).toEqual([
      { ...input[0], output: [input[0]!.output![0], notice, input[0]!.output![2], input[0]!.output![3]] },
      { ...input[1], output: [notice] }, ...input.slice(2),
    ]);
    expect(parsed.metadata).toEqual({ example: audio });
    expect(body).toEqual(original);
    expect(stripResponsesToolAudioFromBody(rewritten)).toBeNull();
  });

  it('matches only explicit audio-input rejections and leaves non-tool or malformed content alone', () => {
    const rule = createResponsesToolAudioRecoveryRule();
    for (const error of [
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', message: 'Audio input is not available.' } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'unsupported_parameter', message: 'Audio input is not supported for this request.' } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: 'Audio input is not supported by this model.' } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: 'This model does not support audio input.' } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: 'This channel does not accept input_audio.' } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: "This model does not support 'input_audio'." } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: 'This model does not accept input_audio content parts.' } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: 'This model does not support audio input for this request.' } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: "'input_audio' is not supported for this channel." } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: 'Unsupported input content type: "input_audio".' } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: 'input_audio content part is not supported.' } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: 'Audio input is not supported. Supported formats: text, image.' } }),
    ]) {
      expect(rule.matches(error)).toBe(true);
    }
    for (const error of [
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: 'This channel does not support the requested capability.' } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: 'Image input is not supported for this request.' } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: 'Audio output is not supported for this request.' } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: 'This model does not support audio input format mp3.' } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: 'This model does not support audio input in mp3 format.' } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: "Audio input is not supported in 'mp3' format." } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: 'Audio input is not supported for format mp3.' } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: 'This channel does not accept input_audio.format.' } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: "This channel does not accept 'input_audio.format'." } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: 'This channel does not accept "input_audio".format.' } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: 'This channel does not accept input_audio[0].format.' } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: "This channel does not accept 'input_audio' format 'mp3'." } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: 'Unsupported input content type: "input_audio.format".' } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: 'Unsupported input content type: input_audio format mp3.' } }),
      JSON.stringify({ error: { type: 'invalid_request_error', param: 'input', code: 'codex_unsupported_capability', message: 'input_audio.format is not supported.' } }),
      'Invalid audio format.',
      'Unsupported audio format.',
      'Unsupported format for input_audio.',
      'Audio output is not available.',
      'The combined audio input is too large. Please shorten the recordings or send fewer recordings together.',
      'input_audio_buffer is not supported.',
      'invalid_encrypted_content',
      'rate limit exceeded',
    ]) {
      expect(rule.matches(error)).toBe(false);
    }
    expect(rule.applyOnUnmatchedRetry).toBe(false);
    expect(rule.allowExtraRules).toBe(false);
    const structuredAudio = { type: 'input_audio', input_audio: { data: 'SUQz', format: 'mp3' } };
    const rewrittenStructured = JSON.parse(rule.strip(buf({
      input: [
        { type: 'function_call_output', call_id: 'call-structured', output: [structuredAudio] },
        { role: 'user', content: [structuredAudio] },
      ],
    }))!.toString());
    expect(rewrittenStructured.input).toEqual([
      { type: 'function_call_output', call_id: 'call-structured', output: [{ type: 'input_text', text: '[Audio omitted: this model does not accept audio input.]' }] },
      { role: 'user', content: [structuredAudio] },
    ]);
    for (const body of [Buffer.from('invalid'), buf(null), buf({ input: 'text' }),
      buf({ input: [{ type: 'message', role: 'user', content: [{ type: 'input_audio' }] }] }),
      buf({ input: [{ type: 'custom_tool_call_output', output: 'input_audio' }] })]) {
      expect(rule.strip(body)).toBeNull();
    }
  });
});

describe('Responses cumulative audio recovery', () => {
  const rule = createResponsesCumulativeAudioRecoveryRule();
  const audio = { type: 'input_audio', audio_url: 'data:audio/mpeg;base64,SUQz' };
  const file = { type: 'input_file', file_data: 'fixture-file' };
  const oldOutput = { type: 'function_call_output', call_id: 'call-old', output: [audio, file] };
  const user = { role: 'user', content: [audio, { type: 'input_text', text: 'Continue' }] };
  const currentOutput = { type: 'custom_tool_call_output', call_id: 'call-new', output: [audio, file] };
  const input = [{ role: 'user', content: [audio] }, oldOutput, user, currentOutput];

  it('only replaces historical tool audio on the outbound copy', () => {
    const body = buf({ input, metadata: { audio } });
    const original = Buffer.from(body);
    const rewritten = rule.strip(body)!;
    expect(JSON.parse(rewritten.toString())).toEqual({
      input: [input[0], { ...oldOutput, output: [
        { type: 'input_text', text: '[Historical tool audio omitted after the upstream rejected the combined audio input size. Re-read the recording if needed.]' }, file,
      ] }, user, currentOutput],
      metadata: { audio },
    });
    expect(body).toEqual(original);
    expect(rule.strip(rewritten)).toBeNull();
  });

  it('requires an explicit size rejection and a reliable user boundary', () => {
    expect(rule.matches('The combined audio input is too large. Please shorten the recordings or send fewer recordings together.')).toBe(true);
    expect(rule.matches('Audio input is not available.')).toBe(false);
    expect(rule.matches('Invalid audio format.')).toBe(false);
    expect(rule.matches('Request body too large.')).toBe(false);
    expect(rule.applyOnUnmatchedRetry).toBe(false);
    expect(rule.allowExtraRules).toBe(false);
    for (const body of [
      Buffer.from('invalid'), buf(null), buf({ input: 'text' }),
      buf({ input: [oldOutput, currentOutput] }),
      buf({ input: [user, currentOutput] }),
      buf({ input: [...input, { role: 'user', content: [] }] }),
      buf({ input: [...input, { type: 'reasoning', role: 'user', content: 'invalid' }] }),
      buf({ input, previous_response_id: 'resp_previous' }),
      buf({ input, conversation: 'conv_previous' }),
    ]) expect(rule.strip(body)).toBeNull();
  });
});

describe('createThreadStripController', () => {
  it('marks active threads and clears them when model changes', () => {
    const controller = createThreadStripController();

    expect(controller.shouldStrip('thread-a')).toBe(false);
    controller.markActive('thread-a', 'gpt-5.5');
    controller.reconcile('thread-a', 'gpt-5.5');
    expect(controller.shouldStrip('thread-a')).toBe(true);
    controller.reconcile('thread-a', 'gpt-5.4');
    expect(controller.shouldStrip('thread-a')).toBe(false);
  });
});

describe('createActiveStripTransform', () => {
  it('strips active thread encrypted_content', () => {
    const controller = createThreadStripController();
    controller.markActive('thread-a', 'gpt-5.5');
    const transform = createActiveStripTransform({ controller, enabled: () => true, strip: stripEncryptedContentFromBody });

    const out = transform({ model: 'gpt-5.5', input: [{ encrypted_content: 'gAAA' }] }, ctx);

    expect(out).toEqual({ model: 'gpt-5.5', input: [{}] });
  });

  it('leaves the compaction blob for the downstream cross-provider transform', () => {
    const controller = createThreadStripController();
    controller.markActive('thread-a', 'grok-4.5');
    const transform = createActiveStripTransform({ controller, enabled: () => true, strip: stripEncryptedContentFromBody });

    const out = transform(
      {
        model: 'grok-4.5',
        input: [
          { type: 'compaction', id: 'cmp_abc', encrypted_content: 'BLOB' },
          { type: 'reasoning', encrypted_content: 'gAAA' },
        ],
      },
      ctx,
    );

    expect(out).toEqual({
      model: 'grok-4.5',
      input: [{ type: 'compaction', id: 'cmp_abc', encrypted_content: 'BLOB' }],
    });
  });

  it('strips active thread empty thinking blocks', () => {
    const controller = createThreadStripController();
    controller.markActive('thread-a', 'claude-sonnet-4-6');
    const transform = createActiveStripTransform({ controller, enabled: () => true, strip: stripEmptyThinkingFromBody });

    const out = transform(
      {
        model: 'claude-sonnet-4-6',
        messages: [
          { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: '' }, { type: 'text', text: 'ok' }] },
        ],
      },
      ctx,
    );

    expect(out).toEqual({
      model: 'claude-sonnet-4-6',
      messages: [{ role: 'assistant', content: [{ type: 'text', text: 'ok' }] }],
    });
  });

  it('strips active thread image generation history items without id', () => {
    const controller = createThreadStripController();
    controller.markActive('thread-a', 'gpt-5.5');
    const transform = createActiveStripTransform({
      controller,
      enabled: () => true,
      strip: stripImageGenerationItemsWithoutIdFromBody,
    });

    const out = transform(
      {
        model: 'gpt-5.5',
        input: [
          { type: 'image_generation_end', call_id: 'ig_1', result: 'data:image/png;base64,xxx' },
          { type: 'image_generation_call', id: 'ig_1', result: 'data:image/png;base64,xxx' },
        ],
      },
      ctx,
    );

    expect(out).toEqual({
      model: 'gpt-5.5',
      input: [{ type: 'image_generation_call', id: 'ig_1', result: 'data:image/png;base64,xxx' }],
    });
  });

  it('does not strip without thread id', () => {
    const controller = createThreadStripController();
    controller.markActive('thread-a', 'gpt-5.5');
    const transform = createActiveStripTransform({ controller, enabled: () => true, strip: stripEncryptedContentFromBody });

    const out = transform(
      { model: 'gpt-5.5', input: [{ encrypted_content: 'gAAA' }] },
      { ...ctx, headers: {} },
    );

    expect(out).toBeNull();
  });

  it('does not strip when disabled', () => {
    const controller = createThreadStripController();
    controller.markActive('thread-a', 'gpt-5.5');
    const transform = createActiveStripTransform({ controller, enabled: () => false, strip: stripEncryptedContentFromBody });

    const out = transform({ model: 'gpt-5.5', input: [{ encrypted_content: 'gAAA' }] }, ctx);

    expect(out).toBeNull();
  });

  it('keys on the stable x-claude-code-session-id so the mark carries across requests (Layer 2)', () => {
    const controller = createThreadStripController();
    controller.markActive('sess-1', 'claude-sonnet-4-6');
    const transform = createActiveStripTransform({ controller, enabled: () => true, strip: stripEmptyThinkingFromBody });
    const body = {
      model: 'claude-sonnet-4-6',
      messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: '' }, { type: 'text', text: 'ok' }] }],
    };
    const expected = { model: 'claude-sonnet-4-6', messages: [{ role: 'assistant', content: [{ type: 'text', text: 'ok' }] }] };
    const out1 = transform(body, { ...ctx, headers: { 'x-claude-code-session-id': 'sess-1', 'x-client-request-id': 'req-A' } });
    const out2 = transform(body, { ...ctx, headers: { 'x-claude-code-session-id': 'sess-1', 'x-client-request-id': 'req-B' } });
    expect(out1).toEqual(expected);
    expect(out2).toEqual(expected);
  });

  it('two controllers are isolated: a thinking mark does not trigger encrypted strip', () => {
    const encrypted = createThreadStripController();
    const thinking = createThreadStripController();
    thinking.markActive('thread-a', 'claude-sonnet-4-6');

    const encTransform = createActiveStripTransform({ controller: encrypted, enabled: () => true, strip: stripEncryptedContentFromBody });
    const out = encTransform({ model: 'gpt-5.5', input: [{ encrypted_content: 'gAAA' }] }, ctx);

    expect(out).toBeNull();
  });

  it('evicts least-recently-used threads once the cap is exceeded', () => {
    const controller = createThreadStripController(2);
    controller.markActive('t1', 'm');
    controller.markActive('t2', 'm');
    expect(controller.shouldStrip('t1')).toBe(true);
    controller.markActive('t3', 'm');
    expect(controller.shouldStrip('t1')).toBe(true);
    expect(controller.shouldStrip('t2')).toBe(false);
    expect(controller.shouldStrip('t3')).toBe(true);
  });
});

describe('recovery rule factories', () => {
  it('encrypted rule matches only its error text and strips encrypted_content', () => {
    const rule = createEncryptedContentRecoveryRule({ enabled: () => true });
    expect(rule.id).toBe('encrypted_content');
    expect(rule.matches('... code invalid_encrypted_content ...')).toBe(true);
    expect(rule.matches('Could not decrypt the provided encrypted_content. Ensure the value is the unmodified encrypted_content from a previous response.')).toBe(true);
    expect(rule.matches(JSON.stringify({ code: 'invalid-argument', error: 'Could not decrypt the provided encrypted_content.' }))).toBe(true);
    expect(rule.matches(JSON.stringify({ code: 'invalid-argument', field: 'encrypted_content' }, null, 2))).toBe(true);
    expect(rule.matches('each thinking block must contain thinking')).toBe(false);
    expect(rule.strip(buf({ input: [{ encrypted_content: 'x' }] }))).not.toBeNull();
  });

  it('responses item id prefix rule matches OpenAI msg/rs prefix errors and strips non-canonical ids (issue #4738)', () => {
    const rule = createResponsesItemIdPrefixRecoveryRule();
    expect(rule.id).toBe('responses_item_id_prefix');
    expect(rule.enabled()).toBe(true);
    expect(rule.matches("Invalid 'input[290].id': 'chatcmpl-8f2a1c_msg_0'. Expected an ID that begins with 'msg'.")).toBe(true);
    expect(rule.matches(JSON.stringify({ error: { message: "Invalid 'input[3].id': 'b1c2d3-uuid'. Expected an ID that begins with 'rs'.", type: 'invalid_request_error', code: 'invalid_value' } }))).toBe(true);
    expect(rule.matches("Invalid 'input[5].id': 'fc_123'. Expected an ID that begins with 'ctc'.")).toBe(false);
    expect(rule.matches("Invalid 'input[2].id': 'fc_old'. Expected an ID that begins with 'msg'.")).toBe(false);
    expect(rule.matches('invalid_encrypted_content')).toBe(false);
    expect(rule.strip(buf({ input: [{ type: 'message', id: 'chatcmpl-x_msg_0', role: 'assistant', content: [] }] }))).not.toBeNull();
    expect(rule.strip(buf({ input: [{ type: 'message', id: 'msg_x', role: 'assistant', content: [] }] }))).toBeNull();
  });

  it.each(['ctc', 'ctco', 'fc', 'fco'])('matches unknown Responses tool IDs when %s is expected', (prefix) => {
    const rule = createResponsesItemIdPrefixRecoveryRule();
    expect(rule.matches(`Invalid 'input[6].id': 'provider_fc_0'. Expected an ID that begins with '${prefix}'.`)).toBe(true);
    expect(rule.matches(JSON.stringify({ error: { message:
      `Invalid "input[6].id": "provider_fc_0". Expected an ID that begins with "${prefix}_".`,
    } }))).toBe(true);
    for (const existing of ['fc_', 'fco_', 'ctc_', 'ctco_', 'call_', 'msg_']) {
      expect(rule.matches(`Invalid 'input[6].id': '${existing}old'. Expected an ID that begins with '${prefix}'.`)).toBe(false);
    }
  });

  it('responses item id length rule matches the OpenAI 64-char id error and shortens oversized ids (issue #4227)', () => {
    const rule = createResponsesItemIdLengthRecoveryRule();
    expect(rule.id).toBe('responses_item_id_length');
    expect(rule.enabled()).toBe(true);
    expect(rule.matches("Invalid 'input[74].id': string too long. Expected a string with maximum length 64, but got a string with length 84 instead.")).toBe(true);
    expect(rule.matches('[ApiIdParam] [input[59].id] [string_above_max_length] Invalid input[59].id: string too long. Expected a string with maximum length 64, but got a string with length 84 instead')).toBe(true);
    expect(rule.matches(JSON.stringify({ error: { message: "Invalid 'input[35].id': string too long. Expected a string with maximum length 64, but got a string with length 83 instead.", type: 'invalid_request_error', code: 'string_above_max_length', param: 'input[35].id' } }))).toBe(true);
    expect(rule.matches("Invalid 'input[2].call_id': string too long. Expected a string with maximum length 64")).toBe(false);
    expect(rule.matches("Invalid 'input[290].id': 'chatcmpl-8f2a1c_msg_0'. Expected an ID that begins with 'msg'.")).toBe(false);
    expect(rule.matches('invalid_encrypted_content')).toBe(false);
    const longId = `ws_${'a'.repeat(80)}`;
    expect(rule.strip(buf({ input: [{ type: 'web_search_call', id: longId }] }))).not.toBeNull();
    expect(rule.strip(buf({ input: [{ type: 'web_search_call', id: 'ws_short' }] }))).toBeNull();
  });

  it('empty-thinking rule matches only its error text, is always-on by default, and strips empty thinking', () => {
    const rule = createEmptyThinkingRecoveryRule();
    expect(rule.id).toBe('empty_thinking');
    expect(rule.enabled()).toBe(true);
    expect(rule.matches('messages.7.content.0.thinking: each thinking block must contain thinking')).toBe(true);
    expect(rule.matches('messages.167.content.0.thinking: each thinking block must contain non-whitespace thinking')).toBe(true);
    expect(rule.matches('each thinking block must contain non-whitespace thinking_signature')).toBe(false);
    expect(rule.matches('messages.7.content.0.thinking.signature: Invalid signature in thinking block')).toBe(false);
    expect(rule.matches('messages.7.content.0: text content blocks must contain non-whitespace text')).toBe(false);
    expect(rule.matches('invalid_encrypted_content')).toBe(false);
    expect(
      rule.strip(buf({ messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: '' }] }] })),
    ).not.toBeNull();
  });

  it('empty-text rule matches only its error text, is always-on by default, and strips empty text blocks', () => {
    const rule = createEmptyTextRecoveryRule();
    expect(rule.id).toBe('empty_text');
    expect(rule.enabled()).toBe(true);
    expect(rule.matches('messages: text content blocks must be non-empty')).toBe(true);
    expect(rule.matches('messages.5.content.0: text content blocks must contain non-whitespace text')).toBe(true);
    expect(rule.matches('each thinking block must contain thinking')).toBe(false);
    expect(
      rule.strip(buf({ messages: [{ role: 'assistant', content: [{ type: 'text', text: '' }] }] })),
    ).not.toBeNull();
  });

  it('empty-assistant-message rule matches the moonshot error text, is always-on by default, and strips empty assistant messages', () => {
    const rule = createEmptyAssistantMessageRecoveryRule();
    expect(rule.id).toBe('empty_assistant_message');
    expect(rule.enabled()).toBe(true);
    expect(
      rule.matches(
        'Invalid request: the message at position 693 with role \'assistant\' must not be empty',
      ),
    ).toBe(true);
    expect(
      rule.matches(
        JSON.stringify({
          error: {
            type: 'invalid_request_error',
            message: "Invalid request: the message at position 275 with role 'assistant' must not be empty",
          },
        }),
      ),
    ).toBe(true);
    expect(rule.matches('each thinking block must contain thinking')).toBe(false);
    expect(rule.matches('invalid_encrypted_content')).toBe(false);
    expect(
      rule.strip(
        buf({ messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: '' }] }] }),
      ),
    ).not.toBeNull();
  });

  it('stripEmptyResponsesAssistantMessagesFromBody strips blank assistant turns and orphaned reasoning while keeping tool calls and fail-closed items', () => {
    const poisoned = buf({
      model: 'gpt-6.2-sol',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'start team' }] },
        { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'waiting' }] },
        { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '\n' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<subagent_notification>done</subagent_notification>' }] },
      ],
    });
    const cleaned = stripEmptyResponsesAssistantMessagesFromBody(poisoned);
    expect(cleaned).not.toBeNull();
    expect(JSON.parse(cleaned!.toString('utf8')).input).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'start team' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<subagent_notification>done</subagent_notification>' }] },
    ]);

    const withToolCall = buf({
      model: 'gpt-6.2-sol',
      input: [
        { type: 'message', role: 'user', content: 'run tool' },
        { type: 'reasoning', id: 'rs_2', summary: [{ type: 'summary_text', text: 'plan' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '   ' }] },
        { type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
      ],
    });
    const cleanedTool = stripEmptyResponsesAssistantMessagesFromBody(withToolCall);
    expect(cleanedTool).not.toBeNull();
    expect(JSON.parse(cleanedTool!.toString('utf8')).input).toEqual([
      { type: 'message', role: 'user', content: 'run tool' },
      { type: 'reasoning', id: 'rs_2', summary: [{ type: 'summary_text', text: 'plan' }] },
      { type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
    ]);

    const withMixedParts = buf({
      model: 'gpt-6.2-sol',
      input: [
        {
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'output_text', text: '\n' },
            { type: 'output_text', text: 'kept' },
          ],
        },
      ],
    });
    const cleanedMixed = stripEmptyResponsesAssistantMessagesFromBody(withMixedParts);
    expect(cleanedMixed).not.toBeNull();
    expect(JSON.parse(cleanedMixed!.toString('utf8')).input).toEqual([
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'kept' }],
      },
    ]);

    const unknownField = buf({
      model: 'gpt-6.2-sol',
      input: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '\n' }], tool_calls: [{ id: 'c1' }] },
      ],
    });
    expect(stripEmptyResponsesAssistantMessagesFromBody(unknownField)).toBeNull();

    const withMcpCall = buf({
      model: 'gpt-6.2-sol',
      input: [
        { type: 'message', role: 'user', content: 'call mcp' },
        { type: 'reasoning', id: 'rs_mcp', summary: [{ type: 'summary_text', text: 'plan mcp' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '\n' }] },
        { type: 'mcp_call', id: 'mcp_1', server_label: 'docs', name: 'search', arguments: '{}' },
      ],
    });
    const cleanedMcp = stripEmptyResponsesAssistantMessagesFromBody(withMcpCall);
    expect(cleanedMcp).not.toBeNull();
    expect(JSON.parse(cleanedMcp!.toString('utf8')).input).toEqual([
      { type: 'message', role: 'user', content: 'call mcp' },
      { type: 'reasoning', id: 'rs_mcp', summary: [{ type: 'summary_text', text: 'plan mcp' }] },
      { type: 'mcp_call', id: 'mcp_1', server_label: 'docs', name: 'search', arguments: '{}' },
    ]);

    const clean = buf({
      model: 'gpt-6.2-sol',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] },
      ],
    });
    expect(stripEmptyResponsesAssistantMessagesFromBody(clean)).toBeNull();
    expect(stripEmptyResponsesAssistantMessagesFromBody(buf({ messages: [{ role: 'assistant', content: '\n' }] }))).toBeNull();
  });

  it('empty-responses-assistant recovery rules enforce status, bounded buffering, and opaque 500 exclusions', () => {
    const explicitRule = createEmptyResponsesAssistantMessageRecoveryRule();
    expect(explicitRule.id).toBe('empty_responses_assistant_message');
    expect(explicitRule.statusCodes).toEqual([400, 422, 500]);
    expect(explicitRule.boundedErrorBody).toBe(true);
    expect(explicitRule.applyOnUnmatchedRetry).toBe(false);
    expect(explicitRule.allowExtraRules).toBe(false);
    expect(explicitRule.matches('messages.3.content.0: text content blocks must contain non-whitespace text')).toBe(true);
    expect(explicitRule.matches("Invalid request: the message at position 2 with role 'assistant' must not be empty")).toBe(true);
    expect(explicitRule.matches('input[3].content[0].text cannot be empty')).toBe(true);
    expect(explicitRule.matches('Internal server error')).toBe(false);

    const opaque500Rule = createEmptyResponsesAssistantOpaque500RecoveryRule();
    expect(opaque500Rule.id).toBe('empty_responses_assistant_opaque_500');
    expect(opaque500Rule.statusCodes).toEqual([500]);
    expect(opaque500Rule.boundedErrorBody).toBe(true);
    expect(opaque500Rule.applyOnUnmatchedRetry).toBe(false);
    expect(opaque500Rule.allowExtraRules).toBe(false);
    expect(opaque500Rule.matches('Internal server error')).toBe(true);
    expect(opaque500Rule.matches('rate limit exceeded')).toBe(false);
    expect(opaque500Rule.matches('server overloaded')).toBe(false);
    expect(opaque500Rule.matches('invalid_api_key')).toBe(false);
    expect(opaque500Rule.matches('maximum context length exceeded')).toBe(false);
    expect(opaque500Rule.matches('{"error":{"type":"rate_limit_error","code":"rate_limit_exceeded"}}')).toBe(false);
    expect(opaque500Rule.matches('{"error":{"type":"overloaded_error"}}')).toBe(false);
    expect(opaque500Rule.matches('{"error":{"type":"authentication_error"}}')).toBe(false);
    expect(opaque500Rule.matches('{"error":{"code":"insufficient_quota"}}')).toBe(false);
    expect(opaque500Rule.matches('{"error":{"code":"context_length_exceeded"}}')).toBe(false);
    expect(opaque500Rule.matches('{"error":{"code":"usage_limit_exceeded"}}')).toBe(false);
    expect(opaque500Rule.matches('{"error":{"code":"billing_error"}}')).toBe(false);
    expect(opaque500Rule.matches('{"error":{"code":"budget_exceeded"}}')).toBe(false);
  });

  it('image-generation-id rule matches only its error text, is always-on by default, and strips malformed items', () => {
    const rule = createImageGenerationIdRecoveryRule();
    expect(rule.id).toBe('image_generation_id');
    expect(rule.enabled()).toBe(true);
    expect(rule.matches('Image generation items without `id` are not supported for this request.')).toBe(true);
    expect(rule.matches('invalid_encrypted_content')).toBe(false);
    expect(
      rule.strip(buf({ input: [{ type: 'image_generation_end', call_id: 'ig_1' }] })),
    ).not.toBeNull();
  });

  it('tool-use provider field rule matches the LiteLLM schema error and strips the field', () => {
    const rule = createToolUseProviderSpecificFieldsRecoveryRule();
    expect(rule.id).toBe('tool_use_provider_specific_fields');
    expect(rule.enabled()).toBe(true);
    expect(rule.matches('messages.2.content.0.tool_use.provider_specific_fields: Extra inputs are not permitted')).toBe(true);
    expect(rule.matches('messages.2.content.0.tool_use.name: Extra inputs are not permitted')).toBe(false);
    expect(rule.matches(JSON.stringify([
      { message: 'messages.2.content.0.tool_use.provider_specific_fields: unexpected value' },
      { message: 'messages.2.content.1.name: Extra inputs are not permitted' },
    ]))).toBe(false);
    expect(
      rule.strip(buf({ messages: [{ role: 'assistant', content: [{ type: 'tool_use', provider_specific_fields: null }] }] })),
    ).not.toBeNull();
  });
});

describe('stripNonAnthropicFields · gpt-5.4 output_config', () => {
  it.each(['gpt-5.4', 'codex/gpt-5.4', 'openai-codex/gpt-5.4'])(
    '%s 去掉 Azure 不接受的 output_config',
    (model) => {
      const out = stripNonAnthropicFields(
        { model, output_config: { effort: 'high' }, messages: [] },
        ctx,
      ) as Record<string, unknown> | null;
      expect(out).not.toBeNull();
      expect(out).not.toHaveProperty('output_config');
      expect(out?.model).toBe(model);
    },
  );

  it('openai-codex/gpt-5.5 不剥 output_config，与 gpt-5.5 一致', () => {
    expect(
      stripNonAnthropicFields(
        { model: 'openai-codex/gpt-5.5', output_config: { effort: 'high' } },
        ctx,
      ),
    ).toBeNull();
  });
});

describe('stripNonAnthropicFields · glm-5.2 tool_result 图像降级 (#794)', () => {
  const imageBlock = {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'AAAABBBB' },
  };
  const makeBody = (model: string): Record<string, unknown> => ({
    model,
    messages: [
      { role: 'user', content: 'read the scan' },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 't1',
            content: [{ type: 'text', text: 'scan follows' }, imageBlock],
          },
        ],
      },
    ],
  });

  it.each(['glm-5.2', 'z-ai/glm-5.2', 'glm-5.2[1m]', 'z-ai/glm-5.2[1m]'])(
    '%s:tool_result 图像替换为说明性占位文本,图像字节不外泄',
    (model) => {
      const out = stripNonAnthropicFields(makeBody(model), ctx) as Record<string, unknown> | null;
      expect(out).not.toBeNull();
      const json = JSON.stringify(out);
      expect(json).not.toContain('AAAABBBB');
      expect(json).toContain('[image omitted:');
      expect(json).toContain('Do NOT guess');
      expect(json).toContain('scan follows');
      expect(json).toContain('tool_result');
    },
  );

  it('glm-5.2 无图像时返回 null(cache 安全契约,字节透传)', () => {
    const body = {
      model: 'glm-5.2',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'ok' }] },
          ],
        },
      ],
    };
    expect(stripNonAnthropicFields(body, ctx)).toBeNull();
  });

  it('未登记的 model 不受影响(字节透传)', () => {
    expect(
      stripNonAnthropicFields(makeBody('claude-opus-5'), ctx),
    ).toBeNull();
  });

  it('user 消息里的图像不动,只处理 tool_result 内嵌图像', () => {
    const body = {
      model: 'glm-5.2',
      messages: [{ role: 'user', content: [imageBlock] }],
    };
    expect(stripNonAnthropicFields(body, ctx)).toBeNull();
  });
});

describe('dedupeDuplicateToolUseIdsFromBody', () => {
  it('rewrites the 2nd occurrence of a duplicated id and its paired result', () => {
    const body = buf({
      model: 'moonshot/kimi-k3',
      messages: [
        { role: 'user', content: 'fix it' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Edit_306', name: 'Edit', input: { a: 1 } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'Edit_306', content: 'ok' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Edit_306', name: 'Edit', input: { a: 2 } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'Edit_306', content: 'not found' }] },
      ],
    });
    const out = dedupeDuplicateToolUseIdsFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages[1].content[0].id).toBe('Edit_306');
    expect(parsed.messages[2].content[0].tool_use_id).toBe('Edit_306');
    expect(parsed.messages[3].content[0].id).toBe('Edit_306_2');
    expect(parsed.messages[4].content[0].tool_use_id).toBe('Edit_306_2');
    expect(parsed.messages[3].content[0].input).toEqual({ a: 2 });
    expect(parsed.messages[4].content[0].content).toBe('not found');
  });

  it('numbers the 3rd+ occurrences sequentially', () => {
    const mk = (input: unknown) => ({
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'Bash_256', name: 'Bash', input }],
    });
    const mkRes = (content: string) => ({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'Bash_256', content }],
    });
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        mk({ c: 1 }), mkRes('r1'), mk({ c: 2 }), mkRes('r2'), mk({ c: 3 }), mkRes('r3'),
      ],
    });
    const out = dedupeDuplicateToolUseIdsFromBody(body);
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages[1].content[0].id).toBe('Bash_256');
    expect(parsed.messages[3].content[0].id).toBe('Bash_256_2');
    expect(parsed.messages[5].content[0].id).toBe('Bash_256_3');
    expect(parsed.messages[6].content[0].tool_use_id).toBe('Bash_256_3');
  });

  it('skips a suffix candidate that collides with a pre-existing distinct id', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Edit_306', name: 'Edit', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'Edit_306', content: 'r1' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Edit_306_2', name: 'Edit', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'Edit_306_2', content: 'r2' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Edit_306', name: 'Edit', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'Edit_306', content: 'r3' }] },
      ],
    });
    const out = dedupeDuplicateToolUseIdsFromBody(body);
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages[3].content[0].id).toBe('Edit_306_2');
    expect(parsed.messages[5].content[0].id).toBe('Edit_306_3');
    expect(parsed.messages[6].content[0].tool_use_id).toBe('Edit_306_3');
  });

  it('dedupes parallel duplicate calls inside a single assistant message', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'Read_305', name: 'Read', input: { f: 'a' } },
            { type: 'tool_use', id: 'Read_305', name: 'Read', input: { f: 'b' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'Read_305', content: 'a-content' },
            { type: 'tool_result', tool_use_id: 'Read_305', content: 'b-content' },
          ],
        },
      ],
    });
    const out = dedupeDuplicateToolUseIdsFromBody(body);
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages[1].content.map((b: { id: string }) => b.id)).toEqual(['Read_305', 'Read_305_2']);
    expect(parsed.messages[2].content.map((b: { tool_use_id: string }) => b.tool_use_id)).toEqual(['Read_305', 'Read_305_2']);
    expect(parsed.messages[2].content[1].content).toBe('b-content');
  });

  it('leaves a result without a matching Nth call untouched', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'X_1', name: 'X', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'X_1', content: 'r1' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'X_1', name: 'X', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'X_1', content: 'r2' }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'X_1', content: 'r3-stray' }] },
      ],
    });
    const out = dedupeDuplicateToolUseIdsFromBody(body);
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages[3].content[0].id).toBe('X_1_2');
    expect(parsed.messages[4].content[0].tool_use_id).toBe('X_1_2');
    expect(parsed.messages[5].content[0].tool_use_id).toBe('X_1');
  });

  it('returns null when every id is unique (cache-safe no-op)', () => {
    const body = buf({
      model: 'moonshot/kimi-k3',
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Edit_1', name: 'Edit', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'Edit_1', content: 'ok' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Edit_2', name: 'Edit', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'Edit_2', content: 'ok' }] },
      ],
    });
    expect(dedupeDuplicateToolUseIdsFromBody(body)).toBeNull();
  });

  it('returns null for non-JSON body / missing messages', () => {
    expect(dedupeDuplicateToolUseIdsFromBody(Buffer.from('not json', 'utf8'))).toBeNull();
    expect(dedupeDuplicateToolUseIdsFromBody(buf({ model: 'x' }))).toBeNull();
  });

  it('tolerates string content and id-less blocks without crashing', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'plain string' },
        { role: 'assistant', content: 'plain assistant string' },
        { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', content: 'no id' }] },
      ],
    });
    expect(dedupeDuplicateToolUseIdsFromBody(body)).toBeNull();
  });
});

describe('dedupeDuplicateToolUseIds (RequestTransform)', () => {
  it('rewrites via the object form and does not mutate the input', () => {
    const original: { model: string; messages: Array<{ role: string; content: Array<Record<string, unknown>> }> } = {
      model: 'moonshot/kimi-k3',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'E_1', name: 'E', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'E_1', content: 'r1' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'E_1', name: 'E', input: {} }] },
      ],
    };
    const out = dedupeDuplicateToolUseIds(original, ctx) as typeof original | null;
    expect(out).not.toBeNull();
    expect(out!.messages[2].content[0].id).toBe('E_1_2');
    expect(original.messages[2].content[0].id).toBe('E_1');
  });

  it('returns null for a clean body', () => {
    expect(
      dedupeDuplicateToolUseIds(
        { messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'E_1', name: 'E', input: {} }] }] },
        ctx,
      ),
    ).toBeNull();
  });
});

describe('repairToolExchangeAdjacencyFromBody', () => {
  it('returns null for a well-formed paired history (cache-safe no-op)', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      ],
    });
    expect(repairToolExchangeAdjacencyFromBody(body)).toBeNull();
  });

  it('drops an orphan result block but keeps the sibling text', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
            { type: 'tool_result', tool_use_id: 'orphan_999', content: 'stray' },
            { type: 'text', text: 'note' },
          ],
        },
      ],
    });
    const out = repairToolExchangeAdjacencyFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages).toHaveLength(3);
    expect(parsed.messages[2].content).toEqual([
      { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
      { type: 'text', text: 'note' },
    ]);
  });

  it('drops a user message left empty by orphan removal and closes the stranded call', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'orphan_9', content: 'stray' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      ],
    });
    const out = repairToolExchangeAdjacencyFromBody(body);
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages.map((m: { role: string }) => m.role)).toEqual([
      'user', 'assistant', 'user', 'assistant',
    ]);
    expect(parsed.messages[2].content).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 't1',
        content: 'Tool result is not available in the current context. Do not assume the tool completed successfully.',
      },
    ]);
  });

  it('prepends a synthetic result into the immediately following user message', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
        { role: 'user', content: [{ type: 'text', text: '还有问题' }] },
      ],
    });
    const out = repairToolExchangeAdjacencyFromBody(body);
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages).toHaveLength(3);
    expect(parsed.messages[2].content.map((b: { type: string }) => b.type)).toEqual(['tool_result', 'text']);
    expect(parsed.messages[2].content[0].tool_use_id).toBe('t1');
  });

  it('converts a string-content user message to an array when prepending', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
        { role: 'user', content: 'next question' },
      ],
    });
    const out = repairToolExchangeAdjacencyFromBody(body);
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages).toHaveLength(3);
    expect(parsed.messages[2].content).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 't1',
        content: 'Tool result is not available in the current context. Do not assume the tool completed successfully.',
      },
      { type: 'text', text: 'next question' },
    ]);
  });

  it('closes multiple missing calls of one assistant message in order', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 't1', name: 'Bash', input: {} },
            { type: 'tool_use', id: 't2', name: 'Read', input: {} },
          ],
        },
        { role: 'user', content: [{ type: 'text', text: 'next' }] },
      ],
    });
    const out = repairToolExchangeAdjacencyFromBody(body);
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages[2].content.map((b: { tool_use_id?: string }) => b.tool_use_id)).toEqual(['t1', 't2', undefined]);
  });

  it('leaves a trailing open exchange untouched (call may still be in flight)', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
      ],
    });
    expect(repairToolExchangeAdjacencyFromBody(body)).toBeNull();
  });

  it('treats a pure tool_result tail as part of the trailing exchange', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 't1', name: 'Bash', input: {} },
            { type: 'tool_use', id: 't2', name: 'Read', input: {} },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
      ],
    });
    expect(repairToolExchangeAdjacencyFromBody(body)).toBeNull();
  });

  it('closes a mid-history stranded call even when a later assistant exists', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'X', name: 'Bash', input: {} }] },
        { role: 'assistant', content: [{ type: 'text', text: '我以为发出去了' }] },
      ],
    });
    const out = repairToolExchangeAdjacencyFromBody(body);
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(parsed.messages[2].content[0].tool_use_id).toBe('X');
  });

  it('moves a displaced result back next to its call (kimi consumed-scan)', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
        { role: 'user', content: [{ type: 'text', text: 'intervening' }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'late result' }] },
      ],
    });
    const out = repairToolExchangeAdjacencyFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages).toHaveLength(3);
    expect(parsed.messages[2].content).toEqual([
      { type: 'tool_result', tool_use_id: 't1', content: 'late result' },
      { type: 'text', text: 'intervening' },
    ]);
  });

  it('reorders a result that sits after a text block in the adjacent user message', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'note first' },
            { type: 'tool_result', tool_use_id: 't1', content: 'r1' },
          ],
        },
      ],
    });
    const out = repairToolExchangeAdjacencyFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages[2].content).toEqual([
      { type: 'tool_result', tool_use_id: 't1', content: 'r1' },
      { type: 'text', text: 'note first' },
    ]);
  });

  it('keeps leading results in place and reorders only the trailing one (parallel calls)', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 't1', name: 'Bash', input: {} },
            { type: 'tool_use', id: 't2', name: 'Read', input: {} },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: 'r1' },
            { type: 'text', text: 'middle' },
            { type: 'tool_result', tool_use_id: 't2', content: 'r2' },
          ],
        },
      ],
    });
    const out = repairToolExchangeAdjacencyFromBody(body);
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages[2].content).toEqual([
      { type: 'tool_result', tool_use_id: 't1', content: 'r1' },
      { type: 'tool_result', tool_use_id: 't2', content: 'r2' },
      { type: 'text', text: 'middle' },
    ]);
  });

  it('drops a surplus result for the same call id (one call, one answer)', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: 'first' },
            { type: 'tool_result', tool_use_id: 't1', content: 'surplus' },
          ],
        },
        { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      ],
    });
    const out = repairToolExchangeAdjacencyFromBody(body);
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages[2].content).toEqual([
      { type: 'tool_result', tool_use_id: 't1', content: 'first' },
    ]);
  });

  it('drops a result that precedes its call and closes the call with a placeholder', () => {
    const body = buf({
      messages: [
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'too early' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
        { role: 'user', content: 'next' },
      ],
    });
    const out = repairToolExchangeAdjacencyFromBody(body);
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages.map((m: { role: string }) => m.role)).toEqual(['assistant', 'user']);
    expect(parsed.messages[1].content[0]).toEqual({
      type: 'tool_result',
      tool_use_id: 't1',
      content: 'Tool result is not available in the current context. Do not assume the tool completed successfully.',
    });
  });

  it('keeps trailing-exchange results: fully paired trailing calls stay byte-clean', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 't1', name: 'Bash', input: {} },
            { type: 'tool_use', id: 't2', name: 'Read', input: {} },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: 'r1' },
            { type: 'tool_result', tool_use_id: 't2', content: 'r2' },
          ],
        },
      ],
    });
    expect(repairToolExchangeAdjacencyFromBody(body)).toBeNull();
  });

  it('does not append a text block when prepending into a whitespace-only string user', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
        { role: 'user', content: '   ' },
        { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      ],
    });
    const out = repairToolExchangeAdjacencyFromBody(body);
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages[2].content).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 't1',
        content: 'Tool result is not available in the current context. Do not assume the tool completed successfully.',
      },
    ]);
  });

  it('does not steal a later call\'s real result for an earlier same-id gap (Greptile P1)', () => {
    const body = buf({
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'X', name: 'Edit', input: { a: 1 } }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'X', name: 'Edit', input: { a: 2 } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'X', content: 'r2-real' }] },
        { role: 'user', content: '继续' },
      ],
    });
    const out = repairToolExchangeAdjacencyFromBody(body);
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages.map((m: { role: string }) => m.role)).toEqual([
      'assistant', 'user', 'assistant', 'user', 'user',
    ]);
    expect(parsed.messages[1].content[0]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'X',
      content: 'Tool result is not available in the current context. Do not assume the tool completed successfully.',
    });
    expect(parsed.messages[3].content[0]).toMatchObject({ tool_use_id: 'X', content: 'r2-real' });
  });

  it('positional pairing wins over relay even when the later call is trailing', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'X', name: 'Edit', input: { a: 1 } }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'X', name: 'Edit', input: { a: 2 } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'X', content: 'r2-real' }] },
      ],
    });
    const out = repairToolExchangeAdjacencyFromBody(body);
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages.map((m: { role: string }) => m.role)).toEqual([
      'user', 'assistant', 'user', 'assistant', 'user',
    ]);
    expect(parsed.messages[2].content[0].content).toContain('Tool result is not available');
    expect(parsed.messages[4].content[0]).toMatchObject({ tool_use_id: 'X', content: 'r2-real' });
  });

  it('relay stays inside the owning interval: a later call\'s displaced result is not stolen', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'X', name: 'Edit', input: { a: 1 } }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'X', name: 'Edit', input: { a: 2 } }] },
        { role: 'user', content: [{ type: 'text', text: '之间' }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'X', content: 'r2-real' }] },
        { role: 'user', content: '继续' },
      ],
    });
    const out = repairToolExchangeAdjacencyFromBody(body);
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages.map((m: { role: string }) => m.role)).toEqual([
      'user', 'assistant', 'user', 'assistant', 'user', 'user',
    ]);
    expect(parsed.messages[2].content[0].content).toContain('Tool result is not available');
    expect(parsed.messages[4].content).toEqual([
      { type: 'tool_result', tool_use_id: 'X', content: 'r2-real' },
      { type: 'text', text: '之间' },
    ]);
  });

  it('keeps trailing parallel results arriving in separate messages (no kill)', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 't1', name: 'Bash', input: {} },
            { type: 'tool_use', id: 't2', name: 'Read', input: {} },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'r1' }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'r2' }] },
      ],
    });
    expect(repairToolExchangeAdjacencyFromBody(body)).toBeNull();
  });

  it('same-message parallel same-id calls pair a stray result in call order', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'X', name: 'Edit', input: { a: 1 } },
            { type: 'tool_use', id: 'X', name: 'Edit', input: { a: 2 } },
          ],
        },
        { role: 'user', content: [{ type: 'text', text: '之间' }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'X', content: 'stray' }] },
        { role: 'user', content: '继续' },
      ],
    });
    const out = repairToolExchangeAdjacencyFromBody(body);
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages.map((m: { role: string }) => m.role)).toEqual([
      'user', 'assistant', 'user', 'user',
    ]);
    expect(parsed.messages[2].content).toEqual([
      { type: 'tool_result', tool_use_id: 'X', content: 'stray' },
      {
        type: 'tool_result',
        tool_use_id: 'X',
        content: 'Tool result is not available in the current context. Do not assume the tool completed successfully.',
      },
      { type: 'text', text: '之间' },
    ]);
  });

  it('two displaced same-id results keep pool order onto call order (stable serializer contract)', () => {
    const body = buf({
      messages: [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'X', name: 'Edit', input: { a: 1 } },
            { type: 'tool_use', id: 'X', name: 'Edit', input: { a: 2 } },
          ],
        },
        { role: 'user', content: [{ type: 'text', text: '之间' }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'X', content: 'r1' }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'X', content: 'r2' }] },
        { role: 'user', content: '继续' },
      ],
    });
    const out = repairToolExchangeAdjacencyFromBody(body);
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages.map((m: { role: string }) => m.role)).toEqual([
      'user', 'assistant', 'user', 'user',
    ]);
    expect(parsed.messages[2].content).toEqual([
      { type: 'tool_result', tool_use_id: 'X', content: 'r1' },
      { type: 'tool_result', tool_use_id: 'X', content: 'r2' },
      { type: 'text', text: '之间' },
    ]);
  });

  it('returns null for non-JSON body / missing messages', () => {
    expect(repairToolExchangeAdjacencyFromBody(Buffer.from('not json', 'utf8'))).toBeNull();
    expect(repairToolExchangeAdjacencyFromBody(buf({ model: 'x' }))).toBeNull();
  });
});

describe('repairToolExchangeAdjacency (RequestTransform)', () => {
  it('repairs via the object form and does not mutate the input', () => {
    const original = {
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
        { role: 'user', content: [{ type: 'text', text: 'next' }] },
      ],
    };
    const out = repairToolExchangeAdjacency(original, ctx) as typeof original | null;
    expect(out).not.toBeNull();
    expect((out!.messages[2].content as unknown[]).length).toBe(2);
    expect((original.messages[2].content as unknown[]).length).toBe(1);
  });
});

describe('duplicate tool_use id / tool exchange adjacency recovery rules', () => {
  it('duplicate id rule: matches the anthropic error, strips dupes, ignores others', () => {
    const rule = createDuplicateToolUseIdRecoveryRule();
    expect(rule.id).toBe('duplicate_tool_use_id');
    expect(rule.enabled()).toBe(true);
    expect(rule.matches('messages: `tool_use` ids must be unique')).toBe(true);
    expect(rule.matches('{"error":{"message":"messages.5: `tool_use` ids must be unique"}}')).toBe(true);
    expect(rule.matches('some other 400')).toBe(false);
    expect(rule.strip(buf({ messages: [{ role: 'user', content: 'hi' }] }))).toBeNull();
  });

  it('adjacency rule: matches moonshot / anthropic phrasings, not a plain 404', () => {
    const rule = createToolExchangeAdjacencyRecoveryRule();
    expect(rule.id).toBe('tool_exchange_adjacency');
    expect(rule.enabled()).toBe(true);
    expect(rule.matches('Invalid request: tool_call_id  is not found')).toBe(true);
    expect(rule.matches("messages.0.content.0: unexpected `tool_use_id` found in `tool_result` blocks")).toBe(true);
    expect(rule.matches('messages.3: `tool_use` ids were found without `tool_result` blocks immediately after: toolu_01ABC')).toBe(true);
    expect(rule.matches("messages with role 'tool' must be a response to a preceding message with 'tool_calls'")).toBe(true);
    expect(rule.matches('the following tool_call_ids did not have response messages: call_1')).toBe(true);
    expect(rule.matches('unexpected `tool_result` block')).toBe(true);
    expect(rule.matches('404 model not found')).toBe(false);
  });
});

describe('repair → dedupe 链式顺序(host 主动链同序)', () => {
  it('同消息 parallel 同 id + 一个错位 result:真实 R→X、合成→X_2(端到端契约)', () => {
    const body = {
      model: 'moonshot/kimi-k3',
      messages: [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'X', name: 'Edit', input: { a: 1 } },
            { type: 'tool_use', id: 'X', name: 'Edit', input: { a: 2 } },
          ],
        },
        { role: 'user', content: [{ type: 'text', text: '之间' }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'X', content: 'stray' }] },
        { role: 'user', content: '继续' },
      ],
    };
    const afterRepair = repairToolExchangeAdjacency(body, ctx) as typeof body | null;
    expect(afterRepair).not.toBeNull();
    const afterBoth = dedupeDuplicateToolUseIds(afterRepair!, ctx) as typeof body | null;
    expect(afterBoth).not.toBeNull();
    const messages = afterBoth!.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'user']);
    const calls = messages[1].content;
    expect(calls[0].id).toBe('X');
    expect(calls[1].id).toBe('X_2');
    expect(messages[2].content[0]).toMatchObject({ tool_use_id: 'X', content: 'stray' });
    expect(messages[2].content[1]).toMatchObject({ tool_use_id: 'X_2' });
    expect(String(messages[2].content[1].content)).toContain('Tool result is not available');
  });

  it('前置 same-id result 不污染 dedupe 的配对序号(复审反例)', () => {
    const body = {
      model: 'moonshot/kimi-k3',
      messages: [
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'X', content: 'early' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'X', name: 'Edit', input: { a: 1 } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'X', content: 'r1' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'X', name: 'Edit', input: { a: 2 } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'X', content: 'r2' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      ],
    };
    const afterRepair = repairToolExchangeAdjacency(body, ctx) as typeof body | null;
    expect(afterRepair).not.toBeNull();
    const afterBoth = dedupeDuplicateToolUseIds(afterRepair!, ctx) as typeof body | null;
    expect(afterBoth).not.toBeNull();
    const messages = afterBoth!.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(messages.map((m) => m.role)).toEqual(['assistant', 'user', 'assistant', 'user', 'assistant']);
    expect(messages[0].content[0].id).toBe('X');
    expect(messages[1].content[0]).toMatchObject({ tool_use_id: 'X', content: 'r1' });
    expect(messages[2].content[0].id).toBe('X_2');
    expect(messages[3].content[0]).toMatchObject({ tool_use_id: 'X_2', content: 'r2' });
  });

  it('组合 strip(recovery 共用)同序修复且不改写干净 body', () => {
    const polluted = buf({
      messages: [
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'X', content: 'early' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'X', name: 'Edit', input: { a: 1 } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'X', content: 'r1' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'X', name: 'Edit', input: { a: 2 } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'X', content: 'r2' }] },
      ],
    });
    const out = repairToolExchangeStructureFromBody(polluted);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.messages.map((m: { role: string }) => m.role)).toEqual(['assistant', 'user', 'assistant', 'user']);
    expect(parsed.messages[1].content[0]).toMatchObject({ tool_use_id: 'X', content: 'r1' });
    expect(parsed.messages[3].content[0]).toMatchObject({ tool_use_id: 'X_2', content: 'r2' });
    const clean = buf({
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
      ],
    });
    expect(repairToolExchangeStructureFromBody(clean)).toBeNull();
  });
});

describe('Anthropic context management recovery (#7041)', () => {
  it('only removes the top-level rejected field and preserves the original request', () => {
    const rule = createAnthropicContextManagementRecoveryRule();
    const request = { messages: [{ role: 'user', content: 'hello' }], context_management: {},
      metadata: { context_management: 'user data' } };
    const body = Buffer.from(JSON.stringify(request));
    const stripped = rule.strip(body);
    expect(stripped).not.toBeNull();
    expect(JSON.parse(stripped!.toString())).toEqual({ messages: request.messages, metadata: request.metadata });
    expect(JSON.parse(body.toString())).toEqual(request);
    expect(rule.strip(stripped!)).toBeNull();
    expect(rule.strip(Buffer.from('{invalid'))).toBeNull();
    expect(rule.strip(Buffer.from(JSON.stringify({ input: [], context_management: {} })))).toBeNull();
  });

  it('does not trigger on unrelated fields or participate in other recovery rules', () => {
    const rule = createAnthropicContextManagementRecoveryRule();
    expect(rule.matches('ValidationException: context_management: Extra inputs are not permitted')).toBe(true);
    for (const message of ['context_management: authentication required',
      'other_context_management: Extra inputs are not permitted',
      'messages.0.context_management: Extra inputs are not permitted',
      'context_management is supported; other_field: Extra inputs are not permitted']) {
      expect(rule.matches(message)).toBe(false);
    }
    expect(rule.applyOnUnmatchedRetry).toBe(false);
    expect(rule.allowExtraRules).toBe(false);
  });
});

describe('stripUnparsedToolInputFromBody', () => {
  const parseFailure = '<tool_use_error>InputValidationError: Bash was called with input that could not be parsed as JSON.\n'
    + 'You sent (first 19 of 19 bytes): {"command":"echo hi\nRetry with valid JSON.</tool_use_error>';
  const schemaFailure = '<tool_use_error>InputValidationError: Bash failed due to the following issue:\n'
    + 'The parameter `command` type is expected as `string` but provided as `number`</tool_use_error>';

  it('requires the validation marker before the parse failure across tool result text parts', () => {
    const call = { role: 'assistant', content: [
      { type: 'tool_use', id: 'a', name: 'Read', input: { __unparsedToolInput: { raw: '{', len: 1 } } },
    ] };
    const result = (...parts: string[]) => ({ role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'a', is_error: true, content: parts.map(text => ({ type: 'text', text })) },
    ] });
    const marker = 'InputValidationError:';
    const failure = 'could not be parsed as JSON';
    const reversed = result(failure, marker);
    const incomplete = result(marker, 'Missing required field');
    const messages = [call, result(marker, failure), call, reversed, call, incomplete];
    const expected = { messages: [reversed, incomplete] };
    expect(stripUnparsedToolInput({ messages }, ctx)).toEqual(expected);
    expect(JSON.parse(stripUnparsedToolInputFromBody(buf({ messages }))!.toString())).toEqual(expected);
  });

  it('keeps earlier and later results when a tool ID is reused', () => {
    const read = { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'Read', input: { file_path: 'log' } }] };
    const result = (is_error: boolean) => ({
      role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', is_error, content: parseFailure }],
    });
    const broken = { role: 'assistant', content: [
      { type: 'tool_use', id: 'a', name: 'Bash', input: { __unparsedToolInput: { raw: '{', len: 1 } } },
    ] };
    const messages = [read, result(false), broken, result(true), read, result(true)];
    const cleaned = stripUnparsedToolInputFromBody(buf({ messages }));
    expect(JSON.parse(cleaned!.toString()).messages).toEqual([read, result(false), read, result(true)]);
  });

  it('removes the unparsed tool_use and its paired parse-failure result while keeping valid calls and schema errors', () => {
    const body = buf({
      model: 'claude-test',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'run it' }] },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'checking' },
            { type: 'tool_use', id: 'toolu_bad', name: 'Bash', input: { __unparsedToolInput: { raw: '{"command":"echo hi', len: 19 } } },
            { type: 'tool_use', id: 'toolu_schema', name: 'Bash', input: { command: 123 } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_bad', is_error: true, content: parseFailure },
            { type: 'tool_result', tool_use_id: 'toolu_schema', is_error: true, content: schemaFailure },
          ],
        },
      ],
    });
    const out = stripUnparsedToolInputFromBody(body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString()) as { messages: Array<{ role: string; content: unknown[] }> };
    expect(parsed.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'run it' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'checking' },
          { type: 'tool_use', id: 'toolu_schema', name: 'Bash', input: { command: 123 } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_schema', is_error: true, content: schemaFailure }],
      },
    ]);
    expect(stripUnparsedToolInputFromBody(out!)).toBeNull();
  });

  it('drops messages that become empty and leaves clean or unrelated requests untouched', () => {
    const target = buf({
      model: 'claude-test',
      messages: [
        { role: 'user', content: 'run it' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_bad', name: 'Bash', input: { __unparsedToolInput: { raw: '{', len: 1 } } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_bad', is_error: true, content: parseFailure }] },
      ],
    });
    const parsed = JSON.parse(stripUnparsedToolInputFromBody(target)!.toString()) as { messages: unknown[] };
    expect(parsed.messages).toEqual([{ role: 'user', content: 'run it' }]);

    const clean = buf({
      model: 'claude-test',
      messages: [
        { role: 'user', content: 'run it' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_ok', name: 'Bash', input: { command: 'echo hi' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_ok', is_error: false, content: 'hi' }] },
      ],
    });
    expect(stripUnparsedToolInputFromBody(clean)).toBeNull();
    expect(stripUnparsedToolInputFromBody(buf({ messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'x', input: { command: 123 } }] }] }))).toBeNull();
    expect(stripUnparsedToolInputFromBody(Buffer.from('invalid'))).toBeNull();
    expect(stripUnparsedToolInputFromBody(buf({ input: [] }))).toBeNull();
  });

  it('keeps a parse-failure result whose tool_use is not unparsed and supports the parsed-object transform', () => {
    const body = {
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_schema', name: 'Bash', input: { command: 123 } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_schema', is_error: true, content: parseFailure }] },
      ],
    };
    expect(stripUnparsedToolInputFromBody(buf(body))).toBeNull();
    expect(stripUnparsedToolInput(body, ctx)).toBeNull();

    const unparsed = {
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_bad', name: 'Bash', input: { __unparsedToolInput: { raw: '{', len: 1 } } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_bad', is_error: true, content: parseFailure }] },
      ],
    };
    expect(stripUnparsedToolInput(unparsed, ctx)).toEqual({ messages: [] });
  });
});
