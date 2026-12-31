import { win32 } from 'node:path';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { controlRequestSize, countRequestImageBlocks, countInlineRequestImages, hasRequestMediaMarkers, mergeRequestSizeBudgets, readInlineImageBase64Hint, requestSizeBudgetAfterRejection, summarizeInlineRequestImages, type InlineImagePreprocessor } from './request-size-control.js';
import { classifyRequestSizeError } from './request-size-errors.js';

const imageData = (value: number, bytes = 400) => Buffer.alloc(bytes, value).toString('base64');
const preserve = async (_bytes: Buffer, _mime: string, index: number) => `/tmp/recovered-${index}.png`;

it.each(['responses', 'anthropic'] as const)('keeps PDFs outside image limits and preprocessing in %s', async format => {
  const pdf = Buffer.from('%PDF-' + 'x'.repeat(1100)).toString('base64');
  const png = imageData(1, 100);
  const blocks = [
    ...Array.from({ length: 51 }, () => format === 'responses'
      ? { type: 'input_file', file_data: `data:application/pdf;base64,${pdf}` }
      : { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf } }),
    format === 'responses' ? { type: 'input_image', image_url: `data:image/png;base64,${png}` }
      : { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } },
  ];
  const raw = Buffer.from(JSON.stringify({ [format === 'responses' ? 'input' : 'messages']: [{ role: 'user', content: blocks }] }));
  const prepared: string[] = [];
  const tightened: string[] = [];
  const omitted: string[] = [];
  const preprocessor: InlineImagePreprocessor = {
    prepare: async input => { prepared.push(input.mimeType); return null; },
    tighten: async input => { tightened.push(input.mimeType); return null; },
  };
  for (const singleImageMaxBytes of [undefined, 1000]) {
    const result = await controlRequestSize(raw, format, { modelFamily: 'gpt', singleImageMaxBytes, preprocessor }, async (_bytes, mime) => {
      omitted.push(mime); return '/tmp/file.pdf';
    });
    expect((result?.body ?? raw).equals(raw)).toBe(true);
  }
  expect(prepared).toEqual(['image/png', 'image/png']);
  expect(tightened).toEqual([]);
  expect(omitted).toEqual([]);
  const crowded = Buffer.from(JSON.stringify({ [format === 'responses' ? 'input' : 'messages']: [{ role: 'user',
    content: [...blocks, ...Array.from({ length: 50 }, () => blocks.at(-1)!)],
  }] }));
  const result = await controlRequestSize(crowded, format, { modelFamily: 'gpt', preprocessor }, async (_bytes, mime) => {
    omitted.push(mime); return '/tmp/image.png';
  });
  expect(result).toMatchObject({ imageCount: 51, removedImages: 29 });
  expect(omitted).toEqual(Array.from({ length: 29 }, () => 'image/png'));
  const firstImage = crowded.indexOf(Buffer.from(JSON.stringify(blocks.at(-1))));
  expect(firstImage).toBeGreaterThan(0);
  expect(result!.body.subarray(0, firstImage).equals(crowded.subarray(0, firstImage))).toBe(true);
});

describe('request size control', () => {
  it.each([
    '请求中的图片数量超过上限（最多 50 张，当前 51 张）',
    '图片数量超限，当前 51 张，上限为 50 张',
    'Too many images: got 51, maximum 50',
    'At most 50 images per request are allowed',
  ])('reads the request limit from %s', message => {
    expect(classifyRequestSizeError(JSON.stringify({ error: { message } })))
      .toEqual({ kind: 'image-count', limitCount: 50 });
  });

  it('does not infer a limit from usage, status or unrelated errors', () => {
    expect(classifyRequestSizeError('too many images: got 51')).toEqual({ kind: 'image-count' });
    expect(classifyRequestSizeError('图片数量超过限制，当前 51 张')).toEqual({ kind: 'image-count' });
    for (const text of ['图片大小超过上限（最多 50 MB）', '每分钟最多 50 张图片', '图片格式不支持', 'maximum 50 images per minute']) {
      expect(classifyRequestSizeError(text)).toEqual({ kind: 'other' });
    }
  });
  it('counts references and repeated blocks without projecting image-shaped tool arguments', async () => {
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageData(8) } };
    const tool = { type: 'tool_use', id: 'fixture', name: 'send', input: { content: [image, image] } };
    const raw = Buffer.from(JSON.stringify({ messages: [
      { role: 'assistant', content: [tool] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'fixture', content: [image, image] }] },
    ] }));
    expect(countRequestImageBlocks(raw)).toBe(2);
    const result = await controlRequestSize(raw, 'anthropic', { route: { imageLimit: 1 } }, preserve);
    expect(countRequestImageBlocks(result!.body)).toBe(1);
    expect(JSON.parse(result!.body.toString()).messages[0].content[0]).toEqual(tool);
    expect(countRequestImageBlocks(Buffer.from(JSON.stringify({ input: [{ type: 'function_call_output', output: [
      { type: 'input_image', file_id: 'img' }, { type: 'input_image', image_url: 'https://example.invalid/p' },
      { type: 'input_text', text: 'https://example.invalid/p' }, { type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } },
    ] }] })))).toBe(2);
  });

  it('classifies nested provider size errors after decoding', () => {
    expect(classifyRequestSizeError('{"error":{"message":"Exceeded maximum number of images (50) allowed"}}')).toMatchObject({ kind: 'image-count', limitCount: 50 });
    expect(classifyRequestSizeError('image exceeds 5 MB maximum: 7473812 bytes')).toMatchObject({ kind: 'single-image-too-large', limitBytes: 5 * 1024 * 1024 });
    expect(classifyRequestSizeError('Request size is too large. Max size is 100 MB')).toMatchObject({ kind: 'request-too-large', limitBytes: 100 * 1024 * 1024 });
    expect(classifyRequestSizeError('Input is too long.')).toMatchObject({ kind: 'context-too-long' });
    const nested = (message: string, code: string) => JSON.stringify({ error: {
      message: `litellm.BadRequestError: NovaException - ${JSON.stringify({ error: { message, type: 'invalid_request_error', param: null, code: 'provider_invalid_request' } })}`,
      type: null, param: null, code,
    } });
    expect(classifyRequestSizeError(nested('Exceeded maximum number of images (50) allowed in the request.', '400')))
      .toEqual({ kind: 'image-count', limitCount: 50 });
    expect(classifyRequestSizeError(nested('Image count 7 exceeds limit 4 per request.', '400')))
      .toEqual({ kind: 'image-count', limitCount: 4 });
    expect(classifyRequestSizeError('Image count 7 exceeds limit 4 per minute.')).toEqual({ kind: 'other' });
    expect(classifyRequestSizeError(nested('The request exceeds the maximum allowed size.', '413')))
      .toEqual({ kind: 'request-too-large' });
    expect(classifyRequestSizeError('{"error":"Request size is too large. Max size is 100 MB"}'))
      .toEqual({ kind: 'request-too-large', limitBytes: 100 * 1024 * 1024 });
    expect(classifyRequestSizeError('invalid_request_error: messages.8.content.0.tool_result.content.0.image.source.base64: image exceeds 5 MB maximum: 7473812 bytes > 5242880 bytes'))
      .toEqual({ kind: 'single-image-too-large', limitBytes: 5 * 1024 * 1024 });
    expect(classifyRequestSizeError('The request exceeds the maximum allowed size of 1.5 MB'))
      .toEqual({ kind: 'request-too-large', limitBytes: 1.5 * 1024 * 1024 });
    expect(classifyRequestSizeError('Max size is 1,024 KB')).toEqual({ kind: 'request-too-large', limitBytes: 1024 * 1024 });
    expect(classifyRequestSizeError('Exceeded maximum number of images (50). Max size is 32000 bytes'))
      .toEqual({ kind: 'image-count', limitCount: 50, limitBytes: 32000 });
    expect(classifyRequestSizeError('prompt is too long: 1,008,214 tokens > 1,000,000 maximum')).toEqual({ kind: 'context-too-long' });
    expect(classifyRequestSizeError('unsupported image')).toEqual({ kind: 'other' });
    expect(classifyRequestSizeError('unsupported image format')).toEqual({ kind: 'unsupported-image-format' });
    expect(classifyRequestSizeError('only supports text modality')).toEqual({ kind: 'unsupported-image' });
  });
  it('classifies only a bounded prefix of an upstream error', () => {
    expect(classifyRequestSizeError('x'.repeat(4096) + 'Too many images (50)')).toEqual({ kind: 'other' });
  });
  it('returns other for a 100 KiB adversarial error without digits', () => {
    const text = 'image maximum request exceeds '.repeat(4000).slice(0, 100 * 1024);
    expect(classifyRequestSizeError(text)).toEqual({ kind: 'other' });
  });
  it('keeps a small request byte-for-byte on the quick path', async () => {
    const raw = Buffer.from(JSON.stringify({ input: [{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] }] }));
    expect(await controlRequestSize(raw, 'responses', { triggerBytes: 100, targetBytes: 50 }, preserve)).toBeNull();
  });

  it('replays Responses history oldest-first and traverses tool output without rewriting the prefix', async () => {
    const body = {
      prefix: 'keep-this-prefix',
      input: [
        { role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${imageData(1)}` }] },
        { type: 'reasoning', summary: [] },
        { type: 'function_call_output', output: [{ type: 'input_image', image_url: `data:image/png;base64,${imageData(2)}` }] },
        { role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${imageData(3)}` }] },
      ],
    };
    const raw = Buffer.from(JSON.stringify(body));
    const result = await controlRequestSize(raw, 'responses', { triggerBytes: raw.length - 1, targetBytes: raw.length - 250 }, preserve);
    expect(result?.removedImages).toBeGreaterThan(0);
    const prefixBytes = Buffer.byteLength('{"prefix":"keep-this-prefix","input":[');
    expect(result?.body.subarray(0, prefixBytes)).toEqual(raw.subarray(0, prefixBytes));
    const parsed = JSON.parse(result!.body.toString()) as { input: Array<{ content: Array<{ type: string; text?: string }> }> };
    expect(parsed.input[0].content[0].type).toBe('input_text');
    expect(parsed.input[0].content[0].text).toContain('/tmp/recovered-0.png');
  });

  it.each(['function_call_output', 'custom_tool_call_output'])('preserves only the oldest audio needed from %s', async type => {
    const audio = (value: number) => ({ audio_url: `data:audio/wav;base64,${imageData(value, 1800)}`, type: 'input_audio' });
    const conclusion = { type: 'input_text', text: 'The second take is clearer.' };
    const original = { input: [
      { type: type.replace('_output', ''), call_id: 'listen' },
      { output: [audio(1), conclusion, audio(2)], call_id: 'listen', type },
      { role: 'user', content: 'Continue.' },
    ] };
    const raw = Buffer.from(JSON.stringify(original));
    const saved: [Buffer, string][] = [];
    const save = async (bytes: Buffer, mime: string) => { saved.push([bytes, mime]); return 'take.wav'; };
    const policy = { parsedBody: original, triggerBytes: raw.length - 1, targetBytes: raw.length - 1500 };
    expect(await controlRequestSize(raw, 'responses', { triggerBytes: raw.length }, save)).toBeNull();
    expect(await controlRequestSize(raw, 'responses', { ...policy, allowRemoval: false }, save)).toBeNull();
    const result = await controlRequestSize(raw, 'responses', policy, save);
    expect(saved).toEqual([[Buffer.alloc(1800, 1), 'audio/wav']]);
    expect(result).toMatchObject({ removedImages: 0, imageCount: 0, reason: 'budget' });
    expect(result!.bytes).toBeLessThanOrEqual(policy.targetBytes);
    expect(result!.parsedBody).toEqual(JSON.parse(result!.body.toString()));
    expect(result!.parsedBody).toEqual({ input: [
      original.input[0],
      { type, call_id: 'listen', output: [
        { type: 'input_text', text: expect.stringContaining('Preserved local file: "take.wav"') }, conclusion, audio(2),
      ] },
      original.input[2],
    ] });
    expect(JSON.stringify(original)).toBe(raw.toString());
    await expect(controlRequestSize(raw, 'responses', policy, async () => { throw new Error('disk full'); })).rejects.toThrow('disk full');
  });

  it('replaces audio from earlier user messages before touching the latest upload', async () => {
    const audio = (value: number, size = 1800) => ({ type: 'input_audio', audio_url: `data:audio/wav;base64,${imageData(value, size)}` });
    const turn = (value: number, size?: number) => ({ type: 'message', role: 'user', content: [
      { type: 'input_text', text: `question ${value}` }, audio(value, size),
    ] });
    const answer = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] };
    const run = async (input: unknown[], budget: { triggerBytes: number; targetBytes: number }) => {
      const saved: number[] = [];
      const result = await controlRequestSize(Buffer.from(JSON.stringify({ input })), 'responses', budget,
        async bytes => { saved.push(bytes[0]); return `/tmp/${bytes[0]}.wav`; });
      return { saved, input: (result!.parsedBody as { input: Array<{ content: Array<{ type: string; text?: string }> }> }).input };
    };

    const textOnly = await run([turn(1), answer, turn(2), answer, { role: 'user', content: 'continue' }],
      { triggerBytes: 4000, targetBytes: 1500 });
    expect(textOnly.saved).toEqual([1, 2]);
    expect(textOnly.input[0].content).toEqual([
      { type: 'input_text', text: 'question 1' },
      { type: 'input_text', text: expect.stringContaining('/tmp/1.wav') },
    ]);

    const withUpload = await run([turn(1), answer, turn(2), answer, turn(3, 2400)], { triggerBytes: 5000, targetBytes: 1500 });
    expect(withUpload.saved).toEqual([1, 2]);
    expect(withUpload.input.at(-1)!.content).toEqual(turn(3, 2400).content);

    const oversizedUpload = await run([turn(1), answer, turn(2, 6000)], { triggerBytes: 5000, targetBytes: 1500 });
    expect(oversizedUpload.saved).toEqual([1, 2]);
    expect(oversizedUpload.input.at(-1)!.content[1].text).toContain('/tmp/2.wav');
  });

  it('does not use audio for image count, conversion or single-image limits', async () => {
    const audio = { type: 'input_audio', audio_url: `data:audio/mpeg;base64,${imageData(1, 900)}` };
    const image = { type: 'input_image', image_url: `data:image/png;base64,${imageData(2)}` };
    const raw = Buffer.from(JSON.stringify({ input: [{ type: 'function_call_output', output: [audio, image] }] }));
    const prepared: string[] = [];
    expect(countInlineRequestImages(raw, 'responses')).toBe(1);
    const result = await controlRequestSize(raw, 'responses', {
      triggerImages: 0, targetImages: 0, singleImageMaxBytes: 500,
      preprocessor: { async prepare(input) { prepared.push(input.mimeType); return null; } },
    }, preserve);
    expect(prepared).toEqual(['image/png']);
    expect(result).toMatchObject({ imageCount: 1, removedImages: 1 });
    expect(JSON.parse(result!.body.toString()).input[0].output[0]).toEqual(audio);
  });

  it('ignores assistant, remote, malformed and non-audio URLs when looking for recoverable audio', async () => {
    const part = (audio_url: unknown) => ({ type: 'input_audio', audio_url });
    const valid = part(`data:audio/wav;base64,${imageData(1, 1200)}`);
    const raw = Buffer.from(JSON.stringify({ input: [
      { role: 'assistant', content: [valid] },
      { role: 'user', output: [valid] },
      { type: 'message', output: [valid] },
      { type: 'function_call_output', output: [
        part('https://example.invalid/a.wav'), part('data:image/png;base64,AQID'), part('AQID'),
        part('data:audio/wav;base64,'), part('data:audio/wav;base64,AAA'), part('data:audio/wav;base64,!@#$'),
        part({ url: valid.audio_url }),
      ] },
    ] }));
    expect(countInlineRequestImages(raw, 'responses')).toBe(0);
    await expect(controlRequestSize(raw, 'responses', { triggerBytes: 256, targetBytes: 128 },
      async () => { throw new Error('unexpected preserve'); })).rejects.toThrow('REQUEST_TEXT_TOO_LARGE');
  });

  it('supports Anthropic tool_result and Chat Completions image shapes', async () => {
    const anthropic = Buffer.from(JSON.stringify({ messages: [
      { role: 'user', content: [{ type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageData(1) } }] }] },
    ] }));
    const chat = Buffer.from(JSON.stringify({ messages: [
      { role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${imageData(2)}` } }] },
    ] }));
    expect((await controlRequestSize(anthropic, 'anthropic', { triggerBytes: anthropic.length - 1, targetBytes: anthropic.length - 100 }, preserve))?.body.toString()).toContain('recovered-0');
    expect((await controlRequestSize(chat, 'chat', { triggerBytes: chat.length - 1, targetBytes: chat.length - 100 }, preserve))?.body.toString()).toContain('recovered-0');
  });

  it('enforces GPT and Claude image count caps and keeps the newest images', async () => {
    const input = Array.from({ length: 51 }, (_, i) => ({ role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${imageData(i, 1)}` }] }));
    const raw = Buffer.from(JSON.stringify({ input }));
    const result = await controlRequestSize(raw, 'responses', { modelFamily: 'gpt', triggerBytes: 32 * 1024 * 1024, targetBytes: 14 * 1024 * 1024 }, preserve);
    const parsed = JSON.parse(result!.body.toString()) as { input: Array<{ content: Array<{ type: string }> }> };
    expect(parsed.input.filter(item => item.content[0].type === 'input_image')).toHaveLength(22);
    expect(parsed.input.at(-1)?.content[0].type).toBe('input_image');
    expect(parsed.input[0]?.content[0].type).toBe('input_text');
  });

  it.each([
    ['gpt', 50, 50],
    ['claude', 100, 100],
  ] as const)('does not trim at the family boundary: %s', async (modelFamily, count, expected) => {
    const input = Array.from({ length: count }, (_, i) => ({ role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${imageData(i, 1)}` }] }));
    const raw = Buffer.from(JSON.stringify({ input }));
    const result = await controlRequestSize(raw, 'responses', { modelFamily, triggerBytes: 32 * 1024 * 1024, targetBytes: 14 * 1024 * 1024 }, preserve);
    expect(result).toBeNull();
    expect(input).toHaveLength(expected);
  });

  it('uses the reply order before the removal point in the placeholder', async () => {
    const body = { input: [
      { role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${imageData(1)}` }] },
      { role: 'assistant', content: [{ type: 'output_text', text: 'seen' }] },
      { role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${imageData(2)}` }] },
    ] };
    const raw = Buffer.from(JSON.stringify(body));
    const result = await controlRequestSize(raw, 'responses', { triggerBytes: raw.length - 1, targetBytes: raw.length - 150 }, preserve);
    expect(result?.body.toString()).toContain('An assistant response occurred before this media was removed.');
  });

  it('uses compressed bytes for the budget through the injected preprocessor', async () => {
    let calls = 0;
    const preprocessor: InlineImagePreprocessor = {
      async prepare({ bytes }) {
        calls++;
        return calls === 1 ? { bytes: bytes.subarray(0, 2), mimeType: 'image/webp', width: 1, height: 1, changed: true, cacheKey: 'fake' } : null;
      },
    };
    const raw = Buffer.from(JSON.stringify({ input: [{ role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${imageData(8, 31)}` }] }] }));
    const result = await controlRequestSize(raw, 'responses', { triggerBytes: raw.length + 1, targetBytes: raw.length + 1, preprocessor, route: { modelId: 'cache-test' } }, preserve);
    expect(result?.removedImages).toBe(0);
    expect(result?.body.toString()).toContain('image/webp');
    expect(result?.parsedBody).toEqual(JSON.parse(result!.body.toString()));
    const repeated = await controlRequestSize(raw, 'responses', { triggerBytes: raw.length + 1, targetBytes: raw.length + 1, preprocessor, route: { modelId: 'cache-test' } }, preserve);
    expect(repeated).toBeNull();
    expect(calls).toBe(2);
  });

  it.each([
    { deniedMimeTypes: [], mimeType: 'image/png', accepted: false },
    { deniedMimeTypes: ['image/webp'], mimeType: 'image/png', accepted: true },
    { deniedMimeTypes: ['image/webp'], mimeType: 'image/webp', accepted: false },
    { deniedMimeTypes: ['image/webp', 'image/png'], mimeType: 'image/png', accepted: false },
  ])('accepts larger prepared bytes only to repair a rejected format: %j', async ({ deniedMimeTypes, mimeType, accepted }) => {
    const raw = Buffer.from(JSON.stringify({ input: [{ role: 'user', content: [
      { type: 'input_image', image_url: `data:image/webp;base64,${imageData(1, 10)}` },
    ] }] }));
    const output = Buffer.alloc(20, 2);
    const result = await controlRequestSize(raw, 'responses', {
      allowRemoval: false,
      route: { deniedMimeTypes },
      preprocessor: { async prepare() {
        return { bytes: output, mimeType, width: 1, height: 1, changed: true, cacheKey: 'format-retry' };
      } },
    }, preserve);
    if (accepted) {
      expect(result?.body.toString()).toContain(`data:image/png;base64,${output.toString('base64')}`);
      expect(result?.removedImages).toBe(0);
      expect(result!.body.length).toBeGreaterThan(raw.length);
    } else {
      expect(result).toBeNull();
    }
  });

  it('passes original bytes to tighten even after prepare returns an intermediate image', async () => {
    const original = Buffer.alloc(400, 9);
    let tightenedInput: Buffer | undefined;
    const preprocessor: InlineImagePreprocessor = {
      async prepare({ bytes }) { return { bytes: bytes.subarray(0, 100), mimeType: 'image/jpeg', width: 1, height: 1, changed: true, cacheKey: 'prepare' }; },
      async tighten({ bytes }) { tightenedInput = bytes; return { bytes: bytes.subarray(0, 20), mimeType: 'image/jpeg', width: 1, height: 1, changed: true, cacheKey: 'tighten' }; },
    };
    const raw = Buffer.from(JSON.stringify({ input: [{ role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${original.toString('base64')}` }] }] }));
    await controlRequestSize(raw, 'responses', { triggerBytes: raw.length + 1, targetBytes: raw.length + 1, singleImageMaxBytes: 10, preprocessor }, preserve);
    expect(tightenedInput).toEqual(original);
  });

  it('preserves the exact existing prefix when the same history gets a new suffix', async () => {
    const history = { input: [{ role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${imageData(5)}` }] }] };
    const first = Buffer.from(JSON.stringify(history));
    const extended = Buffer.from(JSON.stringify({ ...history, input: [...history.input, { role: 'user', content: [{ type: 'input_text', text: 'new' }] }] }));
    const firstResult = await controlRequestSize(first, 'responses', { triggerBytes: first.length - 1, targetBytes: first.length - 100 }, preserve);
    const extendedResult = await controlRequestSize(extended, 'responses', { triggerBytes: first.length - 1, targetBytes: first.length - 100 }, preserve);
    const stablePrefixLength = firstResult!.body.indexOf(Buffer.from('}]}')) + 3;
    expect(stablePrefixLength).toBeGreaterThan(0);
    expect(extendedResult?.body.subarray(0, stablePrefixLength)).toEqual(firstResult!.body.subarray(0, stablePrefixLength));
  });

  it('fails locally when text alone cannot fit after all images are removed', async () => {
    const raw = Buffer.from(JSON.stringify({ instructions: 'x'.repeat(200), input: [{ role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${imageData(1, 30)}` }] }] }));
    await expect(controlRequestSize(raw, 'responses', { triggerBytes: 100, targetBytes: 10 }, preserve)).rejects.toThrow('REQUEST_TEXT_TOO_LARGE');
  });

  it('rejects a text-only request that crosses the trigger locally', async () => {
    const raw = Buffer.from(JSON.stringify({ input: [{ role: 'user', content: [{ type: 'input_text', text: 'x'.repeat(200) }] }] }));
    await expect(controlRequestSize(raw, 'responses', { triggerBytes: 100, targetBytes: 50 }, preserve)).rejects.toThrow('REQUEST_TEXT_TOO_LARGE');
  });
});

it('allows replayed history to grow above the target without crossing the trigger again', async () => {
  const raw = Buffer.from(JSON.stringify({ input: Array.from({ length: 100 }, (_, i) => ({ role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${imageData(i, 7680)}` }] })) }));
  const result = await controlRequestSize(raw, 'responses', { triggerBytes: 320_000, targetBytes: 140_000 }, preserve);
  expect(result?.body.length).toBeLessThanOrEqual(320_000);
  expect(result?.body.length).toBeGreaterThan(140_000);
  expect(result?.parsedBody).toEqual(JSON.parse(result!.body.toString()));
});

const replayHistory = (count: number, encodedBytes: number | ((index: number) => number) = 4096) => Buffer.from(JSON.stringify({
  input: Array.from({ length: count }, (_, index) => ({ id: index, role: 'user', content: [
    { type: 'input_image', image_url: `data:image/png;base64,${imageData(index, (typeof encodedBytes === 'function' ? encodedBytes(index) : encodedBytes) * 3 / 4)}` },
  ] })),
}));
const shrinkForReplay: InlineImagePreprocessor = {
  async prepare({ bytes }) {
    return { bytes: bytes.subarray(0, Math.floor(bytes.length * 0.34)), mimeType: 'image/webp',
      width: 10, height: 10, changed: true, cacheKey: 'replay-fixture' };
  },
};
const inlineCount = (body: Buffer) => (body.toString().match(/"type":"(?:input_image|image|image_url)"/g) ?? []).length;

it.each([['responses', 40], ['responses', 80], ['anthropic', 40], ['anthropic', 80], ['chat', 40], ['chat', 80]] as const)(
  'replays the same compressed bytes regardless of preprocessing order (%s, %i images)', async (format, count) => {
  let raw = replayHistory(count, count === 40 ? 4096 : index => index < 51 ? 4 : 16384);
  if (format !== 'responses') {
    const input = JSON.parse(raw.toString()).input as Array<{ id: number; role: string; content: Array<{ image_url: string }> }>;
    raw = Buffer.from(JSON.stringify({ messages: input.map(item => ({ ...item, content: item.content.map(image => format === 'chat'
      ? { type: 'image_url', image_url: { url: image.image_url } }
      : { type: 'image', source: { type: 'base64', media_type: 'image/png', data: image.image_url.split(',')[1] } }) })) }));
  }
  const compressed = await controlRequestSize(raw, format, { preprocessor: shrinkForReplay, allowRemoval: false }, preserve);
  const policy = { triggerBytes: 32 * 4096, targetBytes: 14 * 4096, modelFamily: 'gpt' as const };
  const removedInline: number[] = [];
  const removedBefore: number[] = [];
  const withPreprocessor = await controlRequestSize(raw, format, { ...policy, preprocessor: shrinkForReplay }, async (bytes, mime, index) => {
    removedInline.push(index); return preserve(bytes, mime, index);
  });
  const precompressed = await controlRequestSize(compressed!.body, format, policy, async (bytes, mime, index) => {
    removedBefore.push(index); return preserve(bytes, mime, index);
  });
  expect(removedInline).toEqual(removedBefore);
  expect(withPreprocessor!.body).toEqual(precompressed?.body ?? compressed!.body);
  expect(withPreprocessor!.body.length).toBeLessThanOrEqual(policy.triggerBytes);
  if (count === 40) {
    expect(removedInline).toEqual([]);
    expect(inlineCount(withPreprocessor!.body)).toBe(40);
  } else {
    expect(removedInline.length).toBeGreaterThan(29);
    expect(withPreprocessor!.body).not.toEqual(compressed!.body);
  }
});

it.each([
  ['gpt', [[51, 22], [52, 23], [53, 24], [79, 50], [80, 22]]],
  ['claude', [[101, 44], [102, 45]]],
] as const)('replays %s count crossings without rewriting the prefix on every append', async (modelFamily, sequence) => {
  let previous: Buffer | undefined;
  let removedPrefix: Buffer | undefined;
  for (const [count, expected] of sequence) {
    const raw = replayHistory(count, 4);
    const result = await controlRequestSize(raw, 'responses', { modelFamily }, preserve);
    const body = result?.body ?? raw;
    expect(inlineCount(body), `history with ${count} images`).toBe(expected);
    if (previous && count !== 80) {
      expect(body.subarray(0, previous.length - 2)).toEqual(previous.subarray(0, -2));
    }
    if (!removedPrefix) {
      const boundary = body.indexOf(Buffer.from(`{"id":${count - expected},`));
      expect(boundary).toBeGreaterThan(0);
      removedPrefix = body.subarray(0, boundary);
    }
    expect(body.subarray(0, removedPrefix.length)).toEqual(removedPrefix);
    previous = body;
  }
});

it('leaves a small image request byte-identical under its learned trigger', async () => {
  const raw = replayHistory(1, 4096);
  const result = await controlRequestSize(raw, 'responses', {
    triggerBytes: 10_000, targetBytes: 4400, reason: 'learned',
  }, preserve);
  expect(result?.body ?? raw).toEqual(raw);
  expect(result?.removedImages ?? 0).toBe(0);
});

it('removes only images still above their learned single-image limit', async () => {
  const raw = Buffer.from(JSON.stringify({ input: [{ role: 'user', content: [
    { type: 'input_image', image_url: `data:image/png;base64,${imageData(1, 4000)}` },
    { type: 'input_image', image_url: `data:image/png;base64,${imageData(2, 800)}` },
    { type: 'input_image', image_url: `data:image/png;base64,${imageData(3, 800)}` },
  ] }] }));
  const result = await controlRequestSize(raw, 'responses', { singleImageMaxBytes: 1000, reason: 'learned' }, preserve);
  const content = JSON.parse(result!.body.toString()).input[0].content;
  expect(result!.removedImages).toBe(1);
  expect(content[0].type).toBe('input_text');
  expect(content.slice(1)).toEqual(JSON.parse(raw.toString()).input[0].content.slice(1));
});

it('never loosens effective trigger or target when interpreting a rejection limit', () => {
  const MiB = 1024 * 1024;
  const error = { kind: 'request-too-large' as const, limitBytes: 40 * MiB };
  const actual = { bytes: 60 * MiB, images: 3 };
  expect(requestSizeBudgetAfterRejection(undefined, error, actual, 'gpt'))
    .toMatchObject({ triggerBytes: 32 * MiB, targetBytes: 14 * MiB });
  expect(requestSizeBudgetAfterRejection({ triggerBytes: 16 * MiB, targetBytes: 6 * MiB }, error, actual, 'gpt'))
    .toMatchObject({ triggerBytes: 16 * MiB, targetBytes: 6 * MiB });
  const equalLimit = requestSizeBudgetAfterRejection(undefined, { kind: 'request-too-large', limitBytes: 14 * MiB }, { bytes: 14 * MiB, images: 3 }, 'gpt');
  expect(equalLimit.triggerBytes).toBe(Math.floor(14 * MiB * 0.44));
  expect(equalLimit.targetBytes).toBe(Math.floor(equalLimit.triggerBytes! * 0.44));
  expect(requestSizeBudgetAfterRejection(undefined, { kind: 'image-count', limitCount: 100, limitBytes: 32000 }, { bytes: 100000, images: 60 }, 'other'))
    .toMatchObject({ triggerBytes: 32000, targetBytes: 14080, triggerImages: 26, targetImages: 11 });
  expect(requestSizeBudgetAfterRejection(undefined, { kind: 'image-count', limitCount: 50, limitBytes: 200000 }, { bytes: 100000, images: 60 }, 'other'))
    .toMatchObject({ triggerBytes: 44000, targetBytes: 19360, triggerImages: 50, targetImages: 22 });
});

it.each([
  win32.join('C:\\Users', 'User Name', 'media', '截图.png'),
  win32.join('\\\\server\\share', 'media', 'image.png'),
  '/Users/example/My Files/media/image.png',
])('round-trips the quoted path in a media placeholder: %s', async localPath => {
  const raw = Buffer.from(JSON.stringify({ input: [{ role: 'user', content: [
    { type: 'input_image', image_url: `data:image/png;base64,${imageData(1, 4000)}` },
  ] }] }));
  const result = await controlRequestSize(raw, 'responses', { triggerBytes: 1024, targetBytes: 512 }, async () => localPath);
  const text = JSON.parse(result!.body.toString()).input[0].content[0].text as string;
  const quoted = /Preserved local file: ("(?:\\.|[^"\\])*")\./.exec(text)?.[1];
  expect(quoted).toBe(JSON.stringify(localPath));
  expect(JSON.parse(quoted!)).toBe(localPath);
});

describe('buffer-level media scanner and lazy base64 fast path', () => {
  it.each([
    { json: '{"type":"input_image"}', expected: true },
    { json: '{"type" \n\t : \r "image_url"}', expected: true },
    { json: '{"type":"document","note":"中文"}', expected: true },
    { json: '{"type":"input_file"}', expected: true },
    { json: '{"type": "input_audio"}', expected: true },
    { json: '{"type":"image"}', expected: true },
    { json: '{"type":"input_text","text":"not image"}', expected: false },
    { json: '{"other":"image"}', expected: false },
    { json: '', expected: false },
  ])('detects media markers directly on Buffer without full string decode: $json', ({ json, expected }) => {
    expect(hasRequestMediaMarkers(Buffer.from(json, 'utf8'))).toBe(expected);
  });

  it('preserves sibling block fields and leaves caller parsedBody unmutated via COW', async () => {
    const original = {
      model: 'claude-opus-4-6',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'keep-me' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: imageData(7, 400) },
              cache_control: { type: 'ephemeral' },
            },
          ],
        },
      ],
    };
    const raw = Buffer.from(JSON.stringify(original));
    const snapshot = structuredClone(original);
    const compressed = Buffer.alloc(64, 3);
    const result = await controlRequestSize(raw, 'anthropic', {
      allowRemoval: false,
      parsedBody: original,
      preprocessor: {
        async prepare() {
          return { bytes: compressed, mimeType: 'image/webp', width: 8, height: 8, changed: true, cacheKey: 'cow-test' };
        },
      },
    }, preserve);

    expect(result).not.toBeNull();
    expect(original).toEqual(snapshot);
    expect(result!.parsedBody).toEqual(JSON.parse(result!.body.toString('utf8')));
    const rewrittenBlock = (result!.parsedBody as typeof original).messages[0].content[1] as Record<string, unknown>;
    expect(rewrittenBlock.cache_control).toEqual({ type: 'ephemeral' });
    expect((rewrittenBlock.source as Record<string, unknown>).media_type).toBe('image/webp');
    expect((rewrittenBlock.source as Record<string, unknown>).data).toBe(compressed.toString('base64'));
  });

  it('tracks assistant order even when content precedes role and handles strict base64 boundaries', async () => {
    const raw = Buffer.from(JSON.stringify({
      input: [
        { content: [{ type: 'input_image', image_url: `data:image/png;base64,${imageData(1, 300)}` }], role: 'user' },
        { content: [{ type: 'output_text', text: 'seen' }], role: 'assistant' },
        { content: [{ type: 'input_image', image_url: `data:image/png;base64,${imageData(2, 300)}` }], role: 'user' },
      ],
    }));
    const result = await controlRequestSize(raw, 'responses', { triggerBytes: raw.length - 1, targetBytes: raw.length - 150 }, preserve);
    expect(result?.body.toString()).toContain('An assistant response occurred before this media was removed.');

    const invalidChars = Buffer.from(JSON.stringify({
      input: [{ role: 'user', content: [
        { type: 'input_image', image_url: 'data:image/png;base64,ab-d' },
        { type: 'input_image', image_url: 'data:image/png;base64,ab_d' },
        { type: 'input_image', image_url: 'data:image/png;base64,ab!d' },
        { type: 'input_image', image_url: 'data:image/png;base64,A===' },
      ] }],
    }));
    expect(countInlineRequestImages(invalidChars, 'responses')).toBe(0);
    expect(await controlRequestSize(invalidChars, 'responses', { allowRemoval: false }, preserve)).toBeNull();

    const badLen = Buffer.from(JSON.stringify({
      input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAA' }] }],
    }));
    await expect(controlRequestSize(badLen, 'responses', { allowRemoval: false }, preserve)).rejects.toThrow('invalid image base64');
  });

  it('exposes raw base64 hint so cache-hit preprocessors skip base64 decoding', async () => {
    const rawImage = Buffer.alloc(300, 9);
    const raw = Buffer.from(JSON.stringify({
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: rawImage.toString('base64') } },
      ] }],
    }));
    const compressed = Buffer.alloc(50, 4);
    let sawHint = false;
    const preprocessor: InlineImagePreprocessor = {
      async prepare(input) {
        const hint = readInlineImageBase64Hint(input);
        if (hint) {
          sawHint = true;
          expect(hint.base64.toString('ascii')).toBe(rawImage.toString('base64'));
          hint.markValidated();
          return { bytes: compressed, mimeType: 'image/webp', width: 4, height: 4, changed: true, cacheKey: 'hint-hit' };
        }
        return null;
      },
    };
    const result = await controlRequestSize(raw, 'anthropic', { allowRemoval: false, preprocessor }, preserve);
    expect(sawHint).toBe(true);
    expect(result?.removedImages).toBe(0);
    expect(result?.body.toString()).toContain(compressed.toString('base64'));
  });
});

describe('properties from fix history (request size rules)', () => {
  const MiB = 1024 * 1024;
  const KEYS = ['triggerBytes', 'targetBytes', 'triggerImages', 'targetImages', 'singleImageMaxBytes'] as const;
  const budgetArb = fc.record(
    {
      triggerBytes: fc.integer({ min: 1, max: 64 * MiB }),
      targetBytes: fc.integer({ min: 1, max: 32 * MiB }),
      triggerImages: fc.integer({ min: 0, max: 200 }),
      targetImages: fc.integer({ min: 0, max: 100 }),
      singleImageMaxBytes: fc.integer({ min: 1, max: 20 * MiB }),
    },
    { requiredKeys: [] },
  );
  const errorArb = fc.record(
    {
      kind: fc.constantFrom('request-too-large', 'image-count', 'single-image-too-large', 'other') as fc.Arbitrary<
        'request-too-large' | 'image-count' | 'single-image-too-large' | 'other'
      >,
      limitBytes: fc.integer({ min: 1, max: 200 * MiB }),
      limitCount: fc.integer({ min: 0, max: 300 }),
    },
    { requiredKeys: ['kind'] },
  );
  const actualArb = fc.record({ bytes: fc.integer({ min: 2, max: 120 * MiB }), images: fc.integer({ min: 1, max: 300 }) });

  it('a learned rule never loosens and always excludes the rejected request', () => {
    fc.assert(
      fc.property(fc.option(budgetArb, { nil: undefined }), errorArb, actualArb, fc.constantFrom('gpt', 'claude', 'other') as fc.Arbitrary<'gpt' | 'claude' | 'other'>, (previous, error, actual, family) => {
        const next = requestSizeBudgetAfterRejection(previous, error, actual, family);
        for (const key of KEYS) {
          if (previous?.[key] !== undefined) expect(next[key]).toBeLessThanOrEqual(previous[key]!);
        }
        if (error.kind === 'request-too-large' || (error.kind !== 'single-image-too-large' && error.limitBytes !== undefined)) {
          expect(next.triggerBytes).toBeLessThan(actual.bytes);
          expect(next.targetBytes).toBeLessThanOrEqual(next.triggerBytes!);
        }
        if (error.kind === 'image-count' || (error.kind !== 'single-image-too-large' && error.limitCount !== undefined)) {
          expect(next.triggerImages).toBeLessThan(actual.images);
          expect(next.targetImages).toBeLessThanOrEqual(next.triggerImages!);
        }
      }),
      { seed: 0x16d2, numRuns: 1000 },
    );
  });

  it('merging rules is a pointwise minimum: idempotent, commutative, never looser than either side', () => {
    fc.assert(
      fc.property(budgetArb, budgetArb, budgetArb, (a, b, c) => {
        const ab = mergeRequestSizeBudgets(a, b);
        expect(mergeRequestSizeBudgets(a, a)).toEqual(a);
        expect(ab).toEqual(mergeRequestSizeBudgets(b, a));
        expect(mergeRequestSizeBudgets(ab, c)).toEqual(mergeRequestSizeBudgets(a, mergeRequestSizeBudgets(b, c)));
        for (const key of KEYS) {
          if (a[key] !== undefined) expect(ab[key]).toBeLessThanOrEqual(a[key]!);
          if (b[key] !== undefined) expect(ab[key]).toBeLessThanOrEqual(b[key]!);
        }
      }),
      { seed: 0xb7d3, numRuns: 500 },
    );
  });

  type Part = { kind: 'image' | 'pdf' | 'bad-image' | 'remote' | 'text'; size: number };
  const partArb: fc.Arbitrary<Part> = fc.record({
    kind: fc.constantFrom('image', 'pdf', 'bad-image', 'remote', 'text'),
    size: fc.oneof({ weight: 20, arbitrary: fc.integer({ min: 1, max: 300 }) }, { weight: 1, arbitrary: fc.integer({ min: 3 * MiB, max: 7 * MiB }) }),
  });
  const b64 = (size: number) => Buffer.alloc(size, 7).toString('base64');
  function block(format: 'responses' | 'anthropic' | 'chat', part: Part): Record<string, unknown> {
    const data = part.kind === 'bad-image' ? `${b64(part.size).slice(0, -1)}!` : b64(part.size);
    const mime = part.kind === 'pdf' ? 'application/pdf' : 'image/png';
    if (part.kind === 'text') return format === 'responses' ? { type: 'input_text', text: 'hello "image"' } : { type: 'text', text: 'type: image' };
    if (part.kind === 'remote') {
      const url = 'https://example.invalid/a.png';
      return format === 'responses' ? { type: 'input_image', image_url: url } : format === 'chat' ? { type: 'image_url', image_url: { url } } : { type: 'image', source: { type: 'url', url } };
    }
    if (format === 'responses') return part.kind === 'pdf' ? { type: 'input_file', file_data: `data:${mime};base64,${data}` } : { type: 'input_image', image_url: `data:${mime};base64,${data}` };
    if (format === 'chat') return { type: 'image_url', image_url: { url: `data:${mime};base64,${data}` } };
    return { type: part.kind === 'pdf' ? 'document' : 'image', source: { type: 'base64', media_type: mime, data } };
  }

  it('summarizeInlineRequestImages splits tool-result and other images with encoded bytes', () => {
    const userImage = imageData(1, 300);
    const toolImage = imageData(2, 600);
    const responses = Buffer.from(JSON.stringify({ input: [
      { role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${userImage}` }] },
      { type: 'custom_tool_call_output', call_id: 'shot', output: [{ type: 'input_image', image_url: `data:image/png;base64,${toolImage}` }] },
    ] }));
    expect(summarizeInlineRequestImages(responses, 'responses')).toEqual({
      imageCount: 2, toolResultImageCount: 1, toolResultEncodedBytes: toolImage.length,
      otherImageCount: 1, otherEncodedBytes: userImage.length, totalEncodedBytes: userImage.length + toolImage.length,
    });
    expect(countInlineRequestImages(responses, 'responses')).toBe(2);

    const anthropic = Buffer.from(JSON.stringify({ messages: [
      { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: userImage } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'shot', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: toolImage } }] }] },
    ] }));
    expect(summarizeInlineRequestImages(anthropic, 'anthropic')).toEqual({
      imageCount: 2, toolResultImageCount: 1, toolResultEncodedBytes: toolImage.length,
      otherImageCount: 1, otherEncodedBytes: userImage.length, totalEncodedBytes: userImage.length + toolImage.length,
    });

    const chat = Buffer.from(JSON.stringify({ messages: [
      { role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${userImage}` } }] },
      { role: 'tool', tool_call_id: 'shot', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${toolImage}` } }] },
    ] }));
    expect(summarizeInlineRequestImages(chat, 'chat')).toEqual({
      imageCount: 2, toolResultImageCount: 1, toolResultEncodedBytes: toolImage.length,
      otherImageCount: 1, otherEncodedBytes: userImage.length, totalEncodedBytes: userImage.length + toolImage.length,
    });
  });

  it('summarizeInlineRequestImages returns zeros for bad, remote and non-image input', () => {
    const zero = {
      imageCount: 0, toolResultImageCount: 0, toolResultEncodedBytes: 0,
      otherImageCount: 0, otherEncodedBytes: 0, totalEncodedBytes: 0,
    };
    expect(summarizeInlineRequestImages(Buffer.alloc(0), 'responses')).toEqual(zero);
    expect(summarizeInlineRequestImages(Buffer.from('{"input":[{"role":"user"'), 'responses')).toEqual(zero);
    const mixed = Buffer.from(JSON.stringify({ input: [{ role: 'user', content: [
      { type: 'input_image', image_url: 'https://example.invalid/a.png' },
      { type: 'input_image', image_url: 'data:image/png;base64,ab!d' },
      { type: 'input_file', file_data: `data:application/pdf;base64,${imageData(3, 300)}` },
      { type: 'input_audio', audio_url: `data:audio/wav;base64,${imageData(4, 300)}` },
    ] }] }));
    expect(summarizeInlineRequestImages(mixed, 'responses')).toEqual(zero);
  });

  it('countInlineRequestImages counts exactly the valid inline images of the wire format', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('responses', 'anthropic', 'chat') as fc.Arbitrary<'responses' | 'anthropic' | 'chat'>,
        fc.array(fc.array(partArb, { minLength: 1, maxLength: 5 }), { minLength: 1, maxLength: 4 }),
        fc.boolean(),
        (format, turns, pretty) => {
          const messages = turns.map((parts) => ({ role: 'user', content: parts.map((p) => block(format, p)) }));
          const body = format === 'responses' ? { model: 'm', input: messages } : { model: 'm', messages };
          const raw = Buffer.from(pretty ? JSON.stringify(body, null, 2) : JSON.stringify(body));
          const expected = turns.flat().filter((p) => p.kind === 'image').length;
          expect(countInlineRequestImages(raw, format)).toBe(expected);
        },
      ),
      { seed: 0x864e, numRuns: 120 },
    );
  });
});
