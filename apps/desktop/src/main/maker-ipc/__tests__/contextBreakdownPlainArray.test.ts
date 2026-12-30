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

describe('contextBreakdownCore data-prefixed strings', () => {
  const breakdown = (content: string) => {
    const result = computeContextBreakdown({
      sessionId: 'session-data-prefixed',
      reportedContextTokens: 0,
      reportedContextWindow: 200_000,
      messages: [
        { id: 'tr-data', clientId: 'client-data', role: 'tool_result', content, createdAt: 100 },
      ],
    });
    return {
      result,
      toolsTokens: result.categories.find((c) => c.key === 'tools')!.estimatedTokens,
      mediaTokens: result.categories.find((c) => c.key === 'media')!.estimatedTokens,
    };
  };

  it('counts SSE data lines in a string array as ordinary text', () => {
    const { result, toolsTokens } = breakdown(
      JSON.stringify([
        'data: {"text":"hello"}',
        'data: [DONE]',
        'data: this sentence starts with a data prefix ' + 'z'.repeat(120),
      ]),
    );
    expect(toolsTokens).toBeGreaterThan(40);
    expect(result.topItems[0]?.preview).toContain('data: {"text":"hello"}');
    expect(result.topItems[0]?.preview).toContain('[DONE]');
  });

  it('counts a bare image data URL in a string array as one image like a bare string', () => {
    const dataUrl = 'data:image/png;base64,' + 'A'.repeat(4000);
    const inArray = breakdown(JSON.stringify([dataUrl]));
    const bare = breakdown(dataUrl);
    expect(inArray.mediaTokens).toBe(TOKENS_PER_IMAGE);
    expect(inArray.mediaTokens).toBe(bare.mediaTokens);
    expect(inArray.toolsTokens).toBe(bare.toolsTokens);
    expect(inArray.toolsTokens).toBeLessThan(10);
    expect(inArray.result.topItems[0]?.mediaCount).toBe(1);
    expect(inArray.result.topItems[0]?.preview).toBe(bare.result.topItems[0]?.preview);
    expect(inArray.result.topItems[0]?.preview).not.toContain('AAAA');
  });

  it('counts SSE data text in object fields', () => {
    const { result, toolsTokens } = breakdown(
      JSON.stringify([
        {
          event: 'message',
          payload: 'data: {"text":"hello"} ' + 'x'.repeat(120),
        },
      ]),
    );
    expect(toolsTokens).toBeGreaterThan(30);
    expect(result.topItems[0]?.preview).toContain('data:');
    expect(result.topItems[0]?.preview).toContain('hello');
  });

  it('counts a percent-encoded SVG URL as text, like a standalone tool result', () => {
    const dataUrl = 'data:image/svg+xml,%3Csvg%3E%3C%2Fsvg%3E';
    const inArray = breakdown(JSON.stringify([dataUrl]));
    const standalone = breakdown(dataUrl);

    expect(inArray.toolsTokens).toBeGreaterThan(0);
    expect(inArray.toolsTokens).toBe(standalone.toolsTokens);
    expect(inArray.mediaTokens).toBe(0);
  });

  it.each(['image/png', 'image/png;charset=utf-8'])(
    'counts the %s image in an ordinary object field without including the payload',
    type => {
      const url = `data:${type};base64,` + 'A'.repeat(4000);
      const { result, toolsTokens, mediaTokens } = breakdown(JSON.stringify([{ value: { screenshot: url } }]));

      expect(mediaTokens).toBe(TOKENS_PER_IMAGE);
      expect(toolsTokens).toBeLessThan(20);
      expect(result.topItems[0]?.preview).toContain('[Image]');
      expect(result.topItems[0]?.preview).not.toContain('AAAA');
    },
  );

  it('counts a parameterized image URL in a string array as an image', () => {
    const url = 'data:image/png;charset=utf-8;base64,' + 'A'.repeat(4000);
    const { result, toolsTokens, mediaTokens } = breakdown(JSON.stringify([url]));

    expect(mediaTokens).toBe(TOKENS_PER_IMAGE);
    expect(toolsTokens).toBeLessThan(10);
    expect(result.topItems[0]?.preview).toBe('[Image]');
  });

  it.each(['image/png', 'image/png;charset=utf-8'])('keeps the text before and after an inline %s URL', type => {
    const text = `data: screenshot data:${type};base64,${'A'.repeat(4000)} after image`;
    const { result, toolsTokens, mediaTokens } = breakdown(JSON.stringify([text]));

    expect(mediaTokens).toBe(TOKENS_PER_IMAGE);
    expect(toolsTokens).toBeGreaterThan(3);
    expect(toolsTokens).toBeLessThan(20);
    expect(result.topItems[0]?.preview).toBe('data: screenshot [Image] after image');
  });

  it('still excludes parameterized and non-image media base64 data URLs', () => {
    const { result, toolsTokens, mediaTokens } = breakdown(
      JSON.stringify([
        'visible note',
        'data:audio/wav;codecs=1;base64,' + 'B'.repeat(4000),
        { note: 'data:application/pdf;base64,' + 'C'.repeat(4000) },
      ]),
    );
    expect(toolsTokens).toBeLessThan(100);
    expect(mediaTokens).toBe(0);
    expect(result.topItems[0]?.preview).toContain('visible note');
    expect(result.topItems[0]?.preview).not.toContain('BBBB');
    expect(result.topItems[0]?.preview).not.toContain('CCCC');
  });

  it('does not double count an image block already counted in a media object', () => {
    const { mediaTokens } = breakdown(
      JSON.stringify([
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc' } },
      ]),
    );
    expect(mediaTokens).toBe(TOKENS_PER_IMAGE);
  });

  it('keeps ignoring a percent-encoded data URL inside a media block', () => {
    const block = (url: string) => JSON.stringify([{ type: 'image', url }]);
    const { toolsTokens, mediaTokens } = breakdown(block('data:image/svg+xml,' + '%3Cg%3E'.repeat(400)));
    expect(mediaTokens).toBe(TOKENS_PER_IMAGE);
    expect(toolsTokens).toBe(breakdown(block('')).toolsTokens);
  });

  const payload = 'A'.repeat(4000);
  const base64Forms = [
    ['omitted media type', `data:;base64,${payload}`, 0],
    ['quoted parameter', `data:image/png;name="a, b";base64,${payload}`, 1],
    ['space before a parameter', `data:image/png; charset=utf-8;base64,${payload}`, 1],
    ['line-wrapped payload', `data:image/png;base64,AAAA\r\n${payload}`, 1],
    ['URL-safe payload', `data:image/png;base64,AAAA_${payload}`, 1],
  ] as const;

  it.each(base64Forms)('does not count the payload of a data URL with %s as text', (_, url, images) => {
    const inArray = breakdown(JSON.stringify([url]));
    expect(inArray.mediaTokens).toBe(images * TOKENS_PER_IMAGE);
    expect(inArray.toolsTokens).toBe(images);
    expect(inArray.result.topItems[0]?.preview ?? '').not.toContain('AAAA');

    const inObject = breakdown(JSON.stringify([{ nested: { payload: url } }]));
    expect(inObject.mediaTokens).toBe(images * TOKENS_PER_IMAGE);
    expect(inObject.toolsTokens).toBeLessThan(10);
    expect(inObject.result.topItems[0]?.preview ?? '').not.toContain('AAAA');
  });

  it('keeps text around an inline URL-safe image', () => {
    const { result, mediaTokens } = breakdown(
      JSON.stringify([`before data:image/png;base64,AAAA-_${payload}== after`]),
    );
    expect(mediaTokens).toBe(TOKENS_PER_IMAGE);
    expect(result.topItems[0]?.preview).toBe('before [Image] after');
  });

  it.each([
    ['application/pdf', 0],
    ['application/pdf;name=a.pdf', 0],
    ['image/png', 1],
  ])('estimates SSE text with an embedded %s data URL independently of its length', (type, images) => {
    const line = (length: number) => `data: {"file":"data:${type};base64,${'A'.repeat(length)}"}`;
    const wrap = [
      (text: string) => JSON.stringify([text]),
      (text: string) => JSON.stringify([{ payload: text }]),
    ];
    for (const content of wrap) {
      const short = breakdown(content(line(4)));
      const long = breakdown(content(line(40_000)));
      expect(long.toolsTokens).toBe(short.toolsTokens);
      expect(long.toolsTokens).toBeGreaterThan(0);
      expect(long.mediaTokens).toBe(images * TOKENS_PER_IMAGE);
      expect(long.result.topItems[0]?.preview).toContain('data: {');
      expect(long.result.topItems[0]?.preview).not.toContain('AAAA');
    }
  });

  it.each([
    'report metadata:status;base64,pending changes',
    'field data:status;base64,pending review',
    'data:status;base64,pending review',
    'metadata:text/plain;base64,pending changes',
  ])('keeps ordinary text that resembles a data URL: %s', text => {
    const bare = breakdown(text);
    const inArray = breakdown(JSON.stringify([text]));
    expect(inArray.toolsTokens).toBe(bare.toolsTokens);
    expect(inArray.result.topItems[0]?.preview).toBe(text);
    expect(breakdown(JSON.stringify([{ note: text }])).result.topItems[0]?.preview).toContain(text);
  });

  it('retains prose after a leading non-image or image base64 data URL in array strings and object fields', () => {
    const prose = 'Report: ' + 'word '.repeat(800);
    const nonImageStr = breakdown(JSON.stringify([`data:application/pdf;base64,AA==\n${prose}`]));
    expect(nonImageStr.mediaTokens).toBe(0);
    expect(nonImageStr.toolsTokens).toBeGreaterThan(950);
    expect(nonImageStr.result.topItems[0]?.preview).toContain('Report: word');
    expect(nonImageStr.result.topItems[0]?.preview).not.toContain('AA==');

    const nonImageObj = breakdown(JSON.stringify([{ body: `data:application/pdf;base64,AA==\n${prose}` }]));
    expect(nonImageObj.mediaTokens).toBe(0);
    expect(nonImageObj.toolsTokens).toBeGreaterThan(950);
    expect(nonImageObj.result.topItems[0]?.preview).toContain('Report: word');

    const imageStr = breakdown(JSON.stringify([`data:image/png;base64,AA==\n${prose}`]));
    expect(imageStr.mediaTokens).toBe(TOKENS_PER_IMAGE);
    expect(imageStr.toolsTokens).toBeGreaterThan(950);
    expect(imageStr.result.topItems[0]?.preview).toContain('[Image]');
    expect(imageStr.result.topItems[0]?.preview).toContain('Report: word');

    const withSecondInline = breakdown(
      JSON.stringify([`data:application/pdf;base64,AA==\n${prose} data:application/octet-stream;base64,${'Z'.repeat(4000)} tail`]),
    );
    expect(withSecondInline.mediaTokens).toBe(0);
    expect(withSecondInline.toolsTokens).toBeGreaterThan(950);
    expect(withSecondInline.toolsTokens).toBeLessThan(1100);
    expect(withSecondInline.result.topItems[0]?.preview).not.toContain('ZZZZ');
  });

  it('retains prose immediately after padded base64 without a newline or space', () => {
    const prose = 'Report: 正文 ' + 'word '.repeat(800);
    const paddedNonImage = breakdown(JSON.stringify([`data:application/pdf;base64,AA==${prose}`]));
    expect(paddedNonImage.mediaTokens).toBe(0);
    expect(paddedNonImage.toolsTokens).toBeGreaterThan(950);
    expect(paddedNonImage.result.topItems[0]?.preview).toContain('Report: 正文');

    const paddedImage = breakdown(JSON.stringify([`data:image/png;base64,AA==${prose}`]));
    expect(paddedImage.mediaTokens).toBe(TOKENS_PER_IMAGE);
    expect(paddedImage.toolsTokens).toBeGreaterThan(950);
    expect(paddedImage.result.topItems[0]?.preview).toContain('[Image] Report: 正文');

    const sha256AfterPadding = 'a'.repeat(64);
    const hashLine = breakdown(JSON.stringify([`data:application/pdf;base64,AA==\n${sha256AfterPadding}`]));
    expect(hashLine.toolsTokens).toBeGreaterThanOrEqual(16);
    expect(hashLine.result.topItems[0]?.preview).toContain(sha256AfterPadding);
  });

  it('folds pure wrapped base64 including alphanumeric line DONE while keeping prose after wrapped base64', () => {
    const pureAlnumWrap = breakdown(JSON.stringify(['data:image/png;base64,AAAA\nDONE']));
    expect(pureAlnumWrap.mediaTokens).toBe(TOKENS_PER_IMAGE);
    expect(pureAlnumWrap.toolsTokens).toBe(1);
    expect(pureAlnumWrap.result.topItems[0]?.preview).toBe('[Image]');

    const shortProse = 'Report: short';
    const longProse = 'Report: ' + 'word '.repeat(800);
    const shortWrapped = breakdown(
      JSON.stringify([`data:image/png;base64,AAAA\r\n${'A'.repeat(4000)}\n${shortProse}`]),
    );
    const longWrapped = breakdown(
      JSON.stringify([`data:image/png;base64,AAAA\r\n${'A'.repeat(4000)}\n${longProse}`]),
    );
    expect(longWrapped.mediaTokens).toBe(TOKENS_PER_IMAGE);
    expect(longWrapped.toolsTokens - shortWrapped.toolsTokens).toBeGreaterThan(950);
    expect(longWrapped.result.topItems[0]?.preview).toContain('[Image]');
  });

  it('uses unified header parsing for quoted parameters, escapes, 1024-char cap, and multiple inline images', () => {
    const quotedPdf = breakdown(
      JSON.stringify(['data:application/pdf; name="Q 1, v2.pdf";base64,AA==\nReport: 正文']),
    );
    expect(quotedPdf.mediaTokens).toBe(0);
    expect(quotedPdf.toolsTokens).toBeGreaterThan(0);
    expect(quotedPdf.result.topItems[0]?.preview).toBe('Report: 正文');

    const escapedParam = breakdown(
      JSON.stringify([
        `Intro data:application/pdf; name="Q \\"1\\", v2;a.pdf";base64,${'C'.repeat(4000)}\nReport: ok`,
      ]),
    );
    expect(escapedParam.mediaTokens).toBe(0);
    expect(escapedParam.toolsTokens).toBeLessThan(20);
    expect(escapedParam.result.topItems[0]?.preview).toBe('Intro Report: ok');

    const twoImages = breakdown(
      JSON.stringify([
        `data:image/png;base64,AA==Report: 正文 data:image/png; name="Q 1, v2.png";base64,${'B'.repeat(4000)} tail`,
      ]),
    );
    expect(twoImages.mediaTokens).toBe(2 * TOKENS_PER_IMAGE);
    expect(twoImages.toolsTokens).toBeGreaterThan(3);
    expect(twoImages.toolsTokens).toBeLessThan(30);
    expect(twoImages.result.topItems[0]?.preview).toBe('[Image] Report: 正文 [Image] tail');

    const overCapHeader = `data:application/pdf;${'k=v;'.repeat(300)}base64,AA==\nReport: ok`;
    const overCap = breakdown(JSON.stringify([overCapHeader]));
    expect(overCap.toolsTokens).toBeGreaterThan(300);
  });

  it.each([
    ['omitted type with charset', `data:;charset=utf-8;base64,${payload}`, 0],
    ['uppercase image/svg+xml', `DATA:IMAGE/SVG+XML;BASE64,${payload}`, 1],
    ['mixed-case pdf with charset and name', `Data:Application/PDF;Charset=UTF-8;Name="doc, 1.pdf";Base64,${payload}`, 0],
    ['image/svg+xml with charset', `data:image/svg+xml;charset=utf-8;base64,${payload}`, 1],
    ['empty parameter between semicolons', `data:image/png;;base64,${payload}`, 1],
    ['token punctuation in subtype', `data:application/vnd.test_1!#$%&'*+-.^_\`|~;base64,${payload}`, 0],
  ])('still strips tightened real base64 data URL header form: %s', (_, url, images) => {
    const inArray = breakdown(JSON.stringify([url]));
    expect(inArray.mediaTokens).toBe(images * TOKENS_PER_IMAGE);
    expect(inArray.toolsTokens).toBe(images);
    expect(inArray.result.topItems[0]?.preview ?? '').not.toContain('AAAA');
  });

  it.each(['application/clue_info+xml', 'audio/tetra_acelp'])(
    'strips underscored IANA media type %s in arrays, objects, and before trailing prose',
    mediaType => {
      const pureUrl = `data:${mediaType};base64,${payload}`;
      const shortUrl = `data:${mediaType};base64,AAAA`;

      const inArray = breakdown(JSON.stringify([pureUrl]));
      expect(inArray.toolsTokens).toBe(0);
      expect(inArray.mediaTokens).toBe(0);
      expect(inArray.result.topItems).toHaveLength(0);

      const inObject = breakdown(JSON.stringify([{ note: pureUrl }]));
      const inObjectShort = breakdown(JSON.stringify([{ note: shortUrl }]));
      expect(inObject.toolsTokens).toBe(inObjectShort.toolsTokens);
      expect(inObject.mediaTokens).toBe(0);
      expect(inObject.result.topItems[0]?.preview ?? '').not.toContain('AAAA');

      const withProse = breakdown(JSON.stringify([`${pureUrl}\nReport: ok`]));
      expect(withProse.mediaTokens).toBe(0);
      expect(withProse.toolsTokens).toBe(3);
      expect(withProse.result.topItems[0]?.preview).toBe('Report: ok');
    },
  );

  it('preserves explicit text document sources starting with data: while stripping nested media blocks', () => {
    const sseBody = 'data: ' + 'word '.repeat(800);
    const textDoc = breakdown(
      JSON.stringify([{ type: 'document', source: { type: 'text', data: sseBody } }]),
    );
    expect(textDoc.mediaTokens).toBe(0);
    expect(textDoc.toolsTokens).toBeGreaterThan(950);
    expect(textDoc.result.topItems[0]?.preview).toContain('data: word');

    const dataStatusText = 'data:status;base64,pending review';
    const dataStatusTextDoc = breakdown(
      JSON.stringify([{ type: 'document', source: { type: 'text', data: dataStatusText } }]),
    );
    const sameLenPlainTextDoc = breakdown(
      JSON.stringify([{ type: 'document', source: { type: 'text', data: 'x'.repeat(dataStatusText.length) } }]),
    );
    expect(dataStatusTextDoc.mediaTokens).toBe(0);
    expect(dataStatusTextDoc.toolsTokens).toBe(sameLenPlainTextDoc.toolsTokens);
    expect(dataStatusTextDoc.result.topItems[0]?.preview).toContain('data:status;base64,pe');

    const textDocWithNestedImageBlock = breakdown(
      JSON.stringify([
        {
          type: 'document',
          source: {
            type: 'text',
            data: dataStatusText,
            nested: { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(4000) } },
          },
        },
      ]),
    );
    expect(textDocWithNestedImageBlock.toolsTokens).toBeLessThan(80);
    expect(textDocWithNestedImageBlock.result.topItems[0]?.preview).toContain('data:status;base64,pe');
    expect(textDocWithNestedImageBlock.result.topItems[0]?.preview).not.toContain('AAAA');

    const base64Doc = breakdown(
      JSON.stringify([{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'A'.repeat(4000) } }]),
    );
    expect(base64Doc.mediaTokens).toBe(0);
    expect(base64Doc.toolsTokens).toBeLessThan(30);
    expect(base64Doc.result.topItems[0]?.preview).not.toContain('AAAA');

    const textDocWithRealDataUrl = breakdown(
      JSON.stringify([
        {
          type: 'document',
          source: { type: 'text', data: `data:application/pdf;base64,${'B'.repeat(4000)}\nSummary: ok` },
        },
      ]),
    );
    expect(textDocWithRealDataUrl.mediaTokens).toBe(0);
    expect(textDocWithRealDataUrl.toolsTokens).toBeLessThan(50);
    expect(textDocWithRealDataUrl.result.topItems[0]?.preview).toContain('Summary: ok');
    expect(textDocWithRealDataUrl.result.topItems[0]?.preview).not.toContain('BBBB');
  });

  it('scales linearly on large prose and adversarial non-matching data headers without catastrophic backtracking', () => {
    const buildInput = (repeats: number) =>
      JSON.stringify([
        `data:application/pdf;base64,AA==\n${'data:status;base64,pending '.repeat(repeats)}${'\n'.repeat(repeats)}!`,
      ]);
    const small = buildInput(1_000);
    const large = buildInput(8_000);

    breakdown(small);
    const t0 = performance.now();
    const smallRes = breakdown(small);
    const smallMs = performance.now() - t0;

    const t1 = performance.now();
    const largeRes = breakdown(large);
    const largeMs = performance.now() - t1;

    expect(largeRes.toolsTokens).toBeGreaterThan(smallRes.toolsTokens * 6);
    expect(largeMs).toBeLessThan(Math.max(smallMs * 30, 500));
  });
});
