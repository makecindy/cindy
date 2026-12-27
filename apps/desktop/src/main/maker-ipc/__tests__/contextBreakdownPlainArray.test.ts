import { describe, expect, it } from 'vitest';
import {
  computeContextBreakdown,
  TOKENS_PER_IMAGE,
  type ContextBreakdownMessageRow,
} from '../contextBreakdownCore.js';

describe('contextBreakdownCore plain array tool results', () => {
  it('counts JSON-array tool results without typed content blocks instead of estimating 0 tokens', () => {
    const payload = [
      { id: 1, name: 'alpha', description: 'A'.repeat(400) },
      { id: 2, name: 'beta', description: 'B'.repeat(400) },
    ];
    const messages: ContextBreakdownMessageRow[] = [
      {
        id: 'tu-array',
        clientId: 'client-tu-array',
        role: 'tool_use',
        toolUseId: 'call_plain_array',
        content: JSON.stringify({ toolName: 'mcp__lookup', input: { query: 'items' } }),
        createdAt: 100,
      },
      {
        id: 'tr-array',
        clientId: 'client-tr-array',
        role: 'tool_result',
        toolUseId: 'call_plain_array',
        content: JSON.stringify(payload),
        createdAt: 200,
      },
    ];

    const result = computeContextBreakdown({
      sessionId: 'session-plain-array-tool-result',
      reportedContextTokens: 0,
      reportedContextWindow: 200_000,
      messages,
    });

    expect(
      result.topItems.some((item) => item.clientId === 'client-tu-array' && item.role === 'tool_result'),
    ).toBe(true);
    const toolsCat = result.categories.find((c) => c.key === 'tools')!;
    expect(toolsCat.estimatedTokens).toBeGreaterThan(150);
  });

  it('still counts typed text/image block arrays and plain object tool results', () => {
    const messages: ContextBreakdownMessageRow[] = [
      {
        id: 'tr-blocks',
        clientId: 'client-tr-blocks',
        role: 'tool_result',
        content: JSON.stringify([
          { type: 'text', text: 'block text ' + 'x'.repeat(200) },
          { type: 'image', source: { data: 'abc' } },
        ]),
        createdAt: 100,
      },
      {
        id: 'tr-object',
        clientId: 'client-tr-object',
        role: 'tool_result',
        content: JSON.stringify({ output: 'object output ' + 'y'.repeat(200) }),
        createdAt: 200,
      },
    ];

    const result = computeContextBreakdown({
      sessionId: 'session-typed-blocks',
      reportedContextTokens: 0,
      reportedContextWindow: 200_000,
      messages,
    });

    const mediaCat = result.categories.find((c) => c.key === 'media')!;
    expect(mediaCat.estimatedTokens).toBeGreaterThanOrEqual(TOKENS_PER_IMAGE);
    expect(result.topItems.some((item) => item.clientId === 'client-tr-blocks')).toBe(true);
    expect(result.topItems.some((item) => item.clientId === 'client-tr-object')).toBe(true);
  });
});

describe('contextBreakdownCore per-element array fallback', () => {
  const breakdown = (content: string) => {
    const result = computeContextBreakdown({
      sessionId: 'session-array-elements',
      reportedContextTokens: 0,
      reportedContextWindow: 200_000,
      messages: [
        {
          id: 'tr-elements',
          clientId: 'client-elements',
          role: 'tool_result',
          content,
          createdAt: 100,
        },
      ],
    });
    return {
      result,
      toolsTokens: result.categories.find((c) => c.key === 'tools')!.estimatedTokens,
      mediaTokens: result.categories.find((c) => c.key === 'media')!.estimatedTokens,
    };
  };

  it('counts plain objects mixed with a text block', () => {
    const { result, toolsTokens } = breakdown(
      JSON.stringify([
        { type: 'text', text: 'short summary' },
        { id: 1, name: 'alpha', description: 'A'.repeat(400) },
      ]),
    );
    expect(toolsTokens).toBeGreaterThan(100);
    expect(result.topItems.some((item) => item.role === 'tool_result')).toBe(true);
  });

  it('counts plain objects mixed with an image block', () => {
    const { result, toolsTokens, mediaTokens } = breakdown(
      JSON.stringify([
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc' } },
        { id: 1, name: 'alpha', description: 'B'.repeat(400) },
      ]),
    );
    expect(toolsTokens).toBeGreaterThan(100);
    expect(mediaTokens).toBeGreaterThanOrEqual(TOKENS_PER_IMAGE);
    expect(result.topItems.some((item) => item.role === 'tool_result')).toBe(true);
  });

  it('counts a string array', () => {
    const { toolsTokens } = breakdown(
      JSON.stringify(['first entry ' + 'x'.repeat(40), 'second entry ' + 'y'.repeat(40)]),
    );
    expect(toolsTokens).toBeGreaterThan(10);
  });

  it('counts numbers and booleans while ignoring null', () => {
    const { toolsTokens } = breakdown(JSON.stringify([12345, true, false, null]));
    expect(toolsTokens).toBeGreaterThan(0);
  });

  it('excludes an image_url data URL from text tokens', () => {
    const dataUrl = 'data:image/png;base64,' + 'A'.repeat(4000);
    const { result, toolsTokens } = breakdown(
      JSON.stringify(['visible note', { type: 'image_url', image_url: { url: dataUrl } }]),
    );
    expect(toolsTokens).toBeLessThan(100);
    expect(result.topItems[0]?.preview).toContain('visible note');
    expect(result.topItems[0]?.preview).not.toContain('AAAA');
  });

  it('excludes document base64 data from text tokens', () => {
    const { result, toolsTokens } = breakdown(
      JSON.stringify([
        'visible note',
        {
          type: 'document',
          source: { type: 'base64', media_type: 'application/pdf', data: 'B'.repeat(4000) },
        },
      ]),
    );
    expect(toolsTokens).toBeLessThan(100);
    expect(result.topItems[0]?.preview).toContain('visible note');
    expect(result.topItems[0]?.preview).not.toContain('BBBB');
  });

  it('counts text data inside a document block', () => {
    const { result, toolsTokens } = breakdown(
      JSON.stringify([
        { type: 'document', source: { type: 'text', data: '文档正文' + '内容'.repeat(60) } },
      ]),
    );
    expect(toolsTokens).toBeGreaterThan(30);
    expect(result.topItems[0]?.preview).toContain('文档正文');
  });

  it('counts object and numeric data fields on file records', () => {
    const { result, toolsTokens } = breakdown(
      JSON.stringify([
        { type: 'file', name: 'count.bin', data: 987654321 },
        {
          type: 'file',
          name: 'notes.txt',
          data: { size: 12345, description: 'D'.repeat(400) },
        },
      ]),
    );
    expect(toolsTokens).toBeGreaterThan(100);
    expect(result.topItems[0]?.preview).toContain('987654321');
  });

  it('estimates nothing for an empty array', () => {
    const { result, toolsTokens } = breakdown('[]');
    expect(toolsTokens).toBe(0);
    expect(result.topItems.some((item) => item.role === 'tool_result')).toBe(false);
  });
});

describe('contextBreakdownCore typed inline binary media fields', () => {
  const breakdown = (content: string) => {
    const result = computeContextBreakdown({
      sessionId: 'session-typed-inline-media',
      reportedContextTokens: 0,
      reportedContextWindow: 200_000,
      messages: [
        {
          id: 'tr-typed-inline-media',
          clientId: 'client-typed-inline-media',
          role: 'tool_result',
          content,
          createdAt: 100,
        },
      ],
    });
    return {
      result,
      toolsTokens: result.categories.find((c) => c.key === 'tools')!.estimatedTokens,
    };
  };

  it('excludes an MCP resource blob from text tokens', () => {
    const { result, toolsTokens } = breakdown(
      JSON.stringify([
        { type: 'text', text: 'visible note' },
        {
          type: 'resource',
          resource: {
            uri: 'file:///a.pdf',
            mimeType: 'application/pdf',
            blob: 'Q'.repeat(4000),
          },
        },
      ]),
    );
    expect(toolsTokens).toBeLessThan(100);
    expect(result.topItems[0]?.preview).toContain('visible note');
    expect(result.topItems[0]?.preview).not.toContain('QQQQ');
  });

  it('excludes an input_file file_data payload from text tokens', () => {
    const { result, toolsTokens } = breakdown(
      JSON.stringify([
        { type: 'text', text: 'visible note' },
        { type: 'input_file', filename: 'a.pdf', file_data: 'R'.repeat(4000) },
      ]),
    );
    expect(toolsTokens).toBeLessThan(100);
    expect(result.topItems[0]?.preview).toContain('visible note');
    expect(result.topItems[0]?.preview).not.toContain('RRRR');
  });

  it.each([
    ['file', true],
    ['input_file', true],
    ['file', false],
  ] as const)('keeps file metadata without counting or previewing %s file_data (nested=%s)', (type, nested) => {
    const content = (file_data: string) => {
      const file = { file_data, filename: 'a.pdf', file_url: 'https://example.test/a.pdf' };
      return JSON.stringify([nested ? { type, file } : { type, ...file }]);
    };
    const { result, toolsTokens } = breakdown(content('V'.repeat(4000)));
    expect.soft(toolsTokens).toBe(breakdown(content('')).toolsTokens);
    expect.soft(result.topItems[0]?.preview).not.toContain('VVVV');
    expect(result.topItems[0]?.preview).toContain('a.pdf');
  });

  it.each(['image_url', 'input_image', 'input_audio'])('already excludes nested %s payloads', (type) => {
    const content = (data: string) => JSON.stringify([
      type === 'input_audio'
        ? { type, input_audio: { data, format: 'wav' } }
        : { type, image_url: { url: data && 'data:image/png;base64,' + data, detail: 'high' } },
    ]);
    const { result, toolsTokens } = breakdown(content('W'.repeat(4000)));
    expect(toolsTokens).toBe(breakdown(content('')).toolsTokens);
    expect(result.topItems[0]?.preview).not.toContain('WWWW');
    expect(result.topItems[0]?.preview).toContain(type === 'input_audio' ? 'wav' : 'high');
  });

  it.each([
    { file: { file_data: 'ordinary' } },
    { type: 'file', metadata: { file_data: 'ordinary' } },
    { type: 'file', file: { file_data: { label: 'ordinary' } } },
  ])('keeps ordinary fields outside string file payloads (%#)', (record) => {
    const { result } = breakdown(JSON.stringify([record]));
    expect(result.topItems[0]?.preview).toContain('ordinary');
  });

  it('excludes an image_generation_call result payload from text tokens', () => {
    const { result, toolsTokens } = breakdown(
      JSON.stringify([
        { type: 'text', text: 'visible note' },
        { type: 'image_generation_call', id: 'ig_1', result: 'S'.repeat(4000) },
      ]),
    );
    expect(toolsTokens).toBeLessThan(100);
    expect(result.topItems[0]?.preview).toContain('visible note');
    expect(result.topItems[0]?.preview).not.toContain('SSSS');
  });

  it('keeps resource text and ordinary data and result text in the estimate', () => {
    const resourceText = breakdown(
      JSON.stringify([
        { type: 'resource', resource: { uri: 'x', text: '资源正文' + '内容'.repeat(60) } },
      ]),
    );
    expect(resourceText.toolsTokens).toBeGreaterThan(30);
    expect(resourceText.result.topItems[0]?.preview).toContain('资源正文');

    const resourceData = breakdown(
      JSON.stringify([{ type: 'resource', data: '普通文字'.repeat(40) }]),
    );
    expect(resourceData.toolsTokens).toBeGreaterThan(20);
    expect(resourceData.result.topItems[0]?.preview).toContain('普通文字');

    const fileResult = breakdown(JSON.stringify([{ type: 'file', result: '普通文字'.repeat(40) }]));
    expect(fileResult.toolsTokens).toBeGreaterThan(20);
    expect(fileResult.result.topItems[0]?.preview).toContain('普通文字');
  });
});

describe('contextBreakdownCore deeply nested tool results', () => {
  const breakdown = (content: string) => {
    const result = computeContextBreakdown({
      sessionId: 'session-deep-nesting',
      reportedContextTokens: 0,
      reportedContextWindow: 200_000,
      messages: [{ id: 'tr-deep', clientId: 'client-deep', role: 'tool_result', content, createdAt: 100 }],
    });
    return {
      result,
      toolsTokens: result.categories.find((c) => c.key === 'tools')!.estimatedTokens,
    };
  };

  it.each([4000, 50000])('handles a deeply nested array tool result (%i levels) without throwing', (depth) => {
    const content = '['.repeat(depth) + '0' + ']'.repeat(depth);
    const { result, toolsTokens } = breakdown(content);
    expect(toolsTokens).toBeGreaterThan(0);
    expect(result.topItems[0]?.preview).not.toBe('');
  });

  it('handles deeply nested alternating arrays and objects without throwing', () => {
    let content = '0';
    for (let i = 0; i < 2000; i += 1) content = '[{"a":' + content + '}]';
    const { result, toolsTokens } = breakdown(content);
    expect(toolsTokens).toBeGreaterThan(0);
    expect(result.topItems[0]?.preview).not.toBe('');
  });

  it.each([[63, 38], [64, 39]])('does not count nested raw image data at depth %i', (depth, expectedTokens) => {
    const asImage = (data: string) =>
      '['.repeat(depth + 1) + JSON.stringify({ type: 'image', data }) + ']'.repeat(depth + 1);
    const empty = breakdown(asImage(''));
    const large = breakdown(asImage('A'.repeat(1_048_576)));
    expect(empty.toolsTokens).toBe(expectedTokens);
    expect(large.toolsTokens).toBe(expectedTokens);
    expect(large.result.topItems[0]?.preview).not.toContain('AAAA');
  });

  it('keeps ordinary list and shallow nested token estimates unchanged', () => {
    expect(breakdown(JSON.stringify([12345, true, false, null])).toolsTokens).toBe(4);
    expect(breakdown(JSON.stringify([[1, 2], [3, [4, 5]], { a: [6, 7] }])).toolsTokens).toBe(7);
    expect(breakdown('['.repeat(64) + '0' + ']'.repeat(64)).toolsTokens).toBe(32);
  });
});
