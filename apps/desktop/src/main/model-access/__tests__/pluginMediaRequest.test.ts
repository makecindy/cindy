import fsp, { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { MediaAsyncPollGuide, MediaMultipartFileGuide, ResolvedMediaInvocationGuide } from '../../../shared/mediaInvocation.js';
import { fileSymlinkFixture } from '../../cindy-media/__tests__/fileSymlinkFixture.js';
import { createPluginMediaRequester } from '../pluginMediaRequest.js';
import type { VideoSettlementObserver } from '../../usage/gatewayVideoSettlementObservation.js';
import type { prepareGatewayMediaBilling } from '../../usage/gatewayMediaBilling.js';
import type { DbClient } from '../../localDb/client/DbClient.js';

const model = 'vendor/media-model';
const key = 'test-only-gateway-key';
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const WEBP_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x0c, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20, 0x00, 0x00, 0x00, 0x00,
]);
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary');
const poll: MediaAsyncPollGuide = {
  method: 'GET', path: '/video/tasks/{taskId}', contentPath: '/video/tasks/{taskId}/content',
  statusPath: ['status'], successValues: ['complete'], failureValues: ['failed'],
  recommendedIntervalMs: 1000, timeoutMs: 1000, maxResponseBytes: 4096, media: [],
};

function setup(settlementObserver?: VideoSettlementObserver) {
  const operation = {
    request: {
      method: 'POST' as const, path: '/media/{model}', bodyModelPath: ['model'],
      timeoutMs: 1000, maxRequestBytes: 4096, maxResponseBytes: 4096,
    },
    inputSchema: {}, instructions: '', exampleBody: {},
  };
  const getGuide = vi.fn(async (): Promise<ResolvedMediaInvocationGuide> => ({
    modelId: model,
    guide: {
      schemaVersion: 1, guideId: 'test-guide', revision: '1',
      operations: [
        { ...operation, capability: 'image.generate', response: { mode: 'sync', media: [] } },
        { ...operation, capability: 'video.generate', response: { mode: 'async', taskIdPath: ['task', 'id'], poll } },
        { ...operation, capability: 'image.edit', request: { ...operation.request, path: '/media/{model}/edit' }, response: { mode: 'sync', media: [] } },
      ],
    },
  }));
  const send = vi.fn<(url: string, init: RequestInit, beforeDispatch?: () => void) => Promise<Response>>();
  const allowsModel = vi.fn(() => true);
  const onUnauthorized = vi.fn();
  const recordBilling = vi.fn<(response: Response) => Promise<void>>(async () => {});
  const finishBilling = vi.fn();
  const prepareBilling = vi.fn<(input: Parameters<typeof prepareGatewayMediaBilling>[0]) => Promise<typeof recordBilling & { finish: typeof finishBilling }>>(async () => Object.assign(recordBilling, { finish: finishBilling }));
  const dispatch = createPluginMediaRequester({
    getConnection: () => ({ baseUrl: 'https://gateway.test', apiKey: key, onUnauthorized }),
    getGuide, allowsModel, send, prepareBilling, settlementObserver,
  });
  const context = {
    owner: 'owner', instance: 'plugin',
    isCurrent: vi.fn(() => true),
    resolveMedia: vi.fn<(hash: string) => Promise<string | undefined>>(async () => undefined),
  };
  return { context, dispatch, getGuide, send, allowsModel, onUnauthorized, prepareBilling, recordBilling, finishBilling };
}

describe('plugin media gateway dispatch', () => {
  it('uses the trusted route and returns HTTP failure without disclosing the gateway key', async () => {
    const { context, dispatch, send, onUnauthorized } = setup();
    send.mockResolvedValue(Response.json({ error: key }, { status: 401 }));
    expect(await dispatch({
      operation: 'image.generate', model, url: 'https://ignored.test', body: { prompt: 'square' },
    }, context)).toEqual({
      ok: true, status: 401, contentType: 'application/json', encoding: 'utf8',
      body: '{"error":"[redacted]"}',
    });
    expect(send).toHaveBeenCalledExactlyOnceWith('https://gateway.test/media/vendor%2Fmedia-model', expect.objectContaining({
      method: 'POST', redirect: 'error',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'square', model }),
    }));
    expect(onUnauthorized).toHaveBeenCalledOnce();
  });

  it.each(['budget_exceeded', 'rate_limit_error'] as const)('preserves plugin video POST 429 with %s', async type => {
    const { context, dispatch, send } = setup();
    const payload = { error: { message: 'provider supplied reason', type, param: null, code: '429' } };
    send.mockResolvedValueOnce(Response.json(payload, { status: 429 }));

    await expect(dispatch({ operation: 'video.generate', model, body: {} }, context)).resolves.toEqual({
      ok: true, status: 429, contentType: 'application/json', encoding: 'utf8',
      body: JSON.stringify(payload),
    });
    expect(send).toHaveBeenCalledOnce();
  });

  it('rejects a wrong model, conflicting request model, or revoked caller before dispatch', async () => {
    const { context, dispatch, send, allowsModel, getGuide } = setup();
    allowsModel.mockReturnValueOnce(false);
    expect(await dispatch({ operation: 'image.generate', model, body: {} }, context)).toMatchObject({
      ok: false, errorCode: 'PERMISSION_DENIED',
    });
    expect(getGuide).not.toHaveBeenCalled();
    expect(await dispatch({ operation: 'image.generate', model, body: { model: 'different' } }, context)).toMatchObject({
      ok: false, errorCode: 'INVALID_INPUT',
    });
    getGuide.mockImplementationOnce(async () => {
      context.isCurrent.mockReturnValue(false);
      throw new Error('guide failed during a switch');
    });
    expect(await dispatch({ operation: 'image.generate', model, body: {} }, context)).toMatchObject({
      ok: false, errorCode: 'PERMISSION_DENIED',
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('drops the plugin model field when the Guide does not place a model in the body', async () => {
    const { context, dispatch, getGuide, send } = setup();
    const resolved = await getGuide();
    const [image, video] = resolved.guide.operations;
    const request = { ...video!.request, bodyModelPath: undefined };
    getGuide.mockResolvedValue({ ...resolved, guide: { ...resolved.guide, operations: [image!, { ...video!, request }] } });
    send.mockImplementation(async () => Response.json({ task: { id: 'task-42' } }));
    const body = { prompt: 'wave', settings: { model: 'nested-value' } };
    for (const candidate of [{ ...body, model }, body]) {
      expect(await dispatch({ operation: 'video.generate', model, body: candidate }, context)).toMatchObject({ ok: true, jobRef: expect.any(String) });
    }
    expect(send.mock.calls.map(([, init]) => JSON.parse(String(init.body)))).toEqual([body, body]);
    expect(await dispatch({ operation: 'video.generate', model, body: { ...body, model: 'different' } }, context))
      .toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('polls a video on the original trusted route only for the submitting account and plugin', async () => {
    const { context, dispatch, getGuide, send, prepareBilling, recordBilling } = setup();
    send.mockResolvedValueOnce(Response.json({ task: { id: 'task-42' } }, { status: 202 }));
    const created = await dispatch({ operation: 'video.generate', model, body: {} }, context);
    expect(created).toMatchObject({ ok: true, status: 202, jobRef: expect.any(String) });
    if (!created.ok) throw new Error('expected a video receipt');
    const query = { operation: 'video.poll', model, jobRef: created.jobRef };
    for (const otherContext of [{ ...context, instance: 'other' }, { ...context, owner: 'other' }]) {
      expect(await dispatch(query, otherContext)).toMatchObject({ ok: false, errorCode: 'JOB_UNAVAILABLE' });
    }
    expect(send).toHaveBeenCalledTimes(1);
    send.mockResolvedValueOnce(Response.json({ status: 'complete' }));
    expect(await dispatch(query, context)).toMatchObject({ ok: true, status: 200, body: '{"status":"complete"}' });
    expect(send.mock.calls[1]).toEqual([
      'https://gateway.test/video/tasks/task-42', expect.objectContaining({ method: 'GET' }),
    ]);
    send.mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'video/mp4' } }));
    expect(await dispatch({ ...query, operation: 'video.content' }, context)).toMatchObject({
      ok: true, encoding: 'base64', body: 'AQID',
    });
    expect(send.mock.calls[2]).toEqual([
      'https://gateway.test/video/tasks/task-42/content', expect.objectContaining({ method: 'GET' }),
    ]);
    expect(getGuide).toHaveBeenCalledOnce();
    expect(prepareBilling).toHaveBeenCalledOnce();
    expect(recordBilling).toHaveBeenCalledOnce();
  });

  it.each([true, false])('observes only registered video billing without leaking it to the plugin (registered=%s)', async registered => {
    const observer = { register: vi.fn(async () => registered), observe: vi.fn(async () => undefined) };
    const { context, dispatch, prepareBilling, send } = setup(observer);
    const pending = { mode: 'final', settlement: { ref: 'test-ref', state: 'pending', currency: 'USD' } } as const;
    prepareBilling.mockImplementationOnce(async input => {
      const recorder = vi.fn<(response: Response) => Promise<void>>(async () => {
        await input.onVideoFinal?.(pending, { db: {} as DbClient, dbOwnerId: 'stable-owner', model, createdAt: 123 });
      });
      return Object.assign(recorder, { finish: vi.fn() });
    });
    send.mockResolvedValueOnce(Response.json({ task: { id: 'task-42' } }, { status: 202 }));
    const created = await dispatch({ operation: 'video.generate', model, body: {} }, context);
    if (!created.ok) throw new Error('expected video receipt');
    const task = { owner: 'stable-owner', taskId: 'task-42', gatewayOrigin: 'https://gateway.test', pollPath: '/video/tasks/task-42' };
    expect(observer.register).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...task, model, createdAt: 123 }), pending);
    const query = { operation: 'video.content', model, jobRef: created.jobRef };
    await dispatch(query, { ...context, owner: 'another' });
    expect(observer.observe).not.toHaveBeenCalled();
    send.mockResolvedValueOnce(Response.json({ error: 'expired' }, { status: 410, headers: {
      'X-Xindong-Billing-Mode': 'final', 'X-Xindong-Settlement-Ref': 'test-ref', 'X-Xindong-Settlement-State': 'complete',
      'X-Xindong-Currency': 'USD', 'X-Xindong-Charged-Amount': '0.00000000001', 'X-Xindong-Settlement-Id': 'test-id',
      'X-Xindong-Settlement-Outcome': 'succeeded',
    } }));
    const content = await dispatch(query, context);
    expect(content).toMatchObject({ ok: true, status: 410, body: '{"error":"expired"}' });
    expect(JSON.stringify(content)).not.toContain('test-ref');
    if (registered) {
      expect(observer.observe).toHaveBeenCalledExactlyOnceWith(task, { mode: 'final', settlement: {
        ref: 'test-ref', currency: 'USD', state: 'complete', chargedAmount: '0.00000000001', settlementId: 'test-id', outcome: 'succeeded',
      } });
    } else {
      expect(observer.observe).not.toHaveBeenCalled();
    }
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('transcribes only a resolved audio file and returns synthesis bytes intact', async ({ onTestFinished }) => {
    const { context, dispatch, send, getGuide } = setup();
    const audioHash = 'a'.repeat(64);
    const request = { operation: 'audio.transcribe', model, audioHash, body: { language: 'en' } };
    expect(await dispatch(request, context)).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(send).not.toHaveBeenCalled();

    const folder = await mkdtemp(join(tmpdir(), 'plugin-media-test-'));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    const audio = join(folder, 'audio.mp3');
    await writeFile(audio, Buffer.from([0xff, 0xfb, 0x90, 0x64]));
    const audioSymlinkPath = join(folder, 'audio-link.mp3');
    const audioSymlink = fileSymlinkFixture(audio, audioSymlinkPath);
    onTestFinished(() => audioSymlink.restore());
    context.resolveMedia.mockResolvedValueOnce(audioSymlinkPath);
    expect(await dispatch(request, context)).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(send).not.toHaveBeenCalled();

    const nearLimitAudioBody = { language: 'a'.repeat(32 * 1024 * 1024 - 128) };
    expect(await dispatch({ operation: 'audio.transcribe', model, audioHash, body: nearLimitAudioBody }, context))
      .toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(send).not.toHaveBeenCalled();

    context.resolveMedia.mockResolvedValueOnce(audio);
    send.mockResolvedValueOnce(Response.json({ text: 'hello' }));
    expect(await dispatch(request, context)).toMatchObject({ ok: true, status: 200 });
    expect(context.resolveMedia).toHaveBeenCalledWith(audioHash);
    expect(send.mock.calls[0][0]).toBe('https://gateway.test/v1/audio/transcriptions');
    const form = send.mock.calls[0][1].body as FormData;
    expect(form.get('model')).toBe(model);
    expect(form.get('language')).toBe('en');
    expect(form.get('file')).toEqual(expect.objectContaining({ name: 'audio.mp3', type: 'audio/mpeg' }));

    send.mockResolvedValueOnce(new Response(new Uint8Array([0xff, 0xd8, 1]), { headers: { 'content-type': 'audio/mpeg' } }));
    expect(await dispatch({ operation: 'audio.speech', model, body: { input: 'hello' } }, context)).toMatchObject({
      ok: true, encoding: 'base64', body: '/9gB',
    });
    expect(getGuide).not.toHaveBeenCalled();
  });

  it('uploads audio-only WebM as audio/webm and rejects WebM with a video track', async ({ onTestFinished }) => {
    const { context, dispatch, send } = setup();
    const folder = await mkdtemp(join(tmpdir(), 'plugin-media-test-'));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    const audio = join(folder, 'recording.webm');
    const audioTrack = 'ae8b8381028686415f4f505553';
    const header = '1a45dfa3874282847765626d18538067ff1654ae6b';
    await writeFile(audio, Buffer.from(header + '8d' + audioTrack, 'hex'));
    context.resolveMedia.mockResolvedValue(audio);
    const request = { operation: 'audio.transcribe', model, audioHash: 'a'.repeat(64), body: {} };
    send.mockResolvedValue(Response.json({ text: 'hello' }));
    expect(await dispatch(request, context)).toMatchObject({ ok: true, status: 200 });
    expect((send.mock.calls[0][1].body as FormData).get('file')).toEqual(
      expect.objectContaining({ name: 'audio.webm', type: 'audio/webm' }),
    );

    await writeFile(audio, Buffer.from(header + '92' + audioTrack + 'ae83838101', 'hex'));
    expect(await dispatch(request, context)).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(send).toHaveBeenCalledOnce();
  });

  it('edits an image through its own sync JSON guide route, with the same model gate and billing as generation', async () => {
    const { context, dispatch, send, allowsModel, prepareBilling, recordBilling } = setup();
    send.mockResolvedValue(Response.json({ data: [{ b64_json: 'AQID' }] }));
    const body = { prompt: 'make it blue', images: ['data:image/png;base64,AQID'] };
    expect(await dispatch({ operation: 'image.edit', model, body }, context)).toMatchObject({ ok: true, status: 200 });
    expect(allowsModel).toHaveBeenCalledWith(model, 'image.edit');
    expect(send).toHaveBeenCalledExactlyOnceWith('https://gateway.test/media/vendor%2Fmedia-model/edit', expect.objectContaining({
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, model }),
    }));
    expect(prepareBilling).toHaveBeenCalledOnce();
    expect(recordBilling).toHaveBeenCalledOnce();

    expect(await dispatch({
      operation: 'image.edit', model, body: { prompt: 'make it blue' }, files: { image: 'a'.repeat(64) },
    }, context)).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    allowsModel.mockReturnValueOnce(false);
    expect(await dispatch({ operation: 'image.edit', model, body }, context)).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(prepareBilling).toHaveBeenCalledTimes(1);
  });

  it('edits an image through a sync multipart guide with single, ordered multiple, and mask files', async ({ onTestFinished }) => {
    const { context, dispatch, getGuide, send, prepareBilling, recordBilling } = setup();
    const baseGuide = await getGuide();
    const multipartGuide = (multipartFiles: MediaMultipartFileGuide[], maxRequestBytes = 4096): ResolvedMediaInvocationGuide => ({
      ...baseGuide,
      guide: {
        ...baseGuide.guide,
        operations: baseGuide.guide.operations.map(item => item.capability !== 'image.edit' ? item : {
          ...item,
          request: {
            ...item.request,
            path: '/v1/images/edits',
            bodyEncoding: 'multipart' as const,
            multipartFiles,
            maxRequestBytes,
          },
        }),
      },
    });
    const fileGuides: MediaMultipartFileGuide[] = [
      { bodyField: 'image', formField: 'image[]', kind: 'image', maxItems: 3 },
      { bodyField: 'mask', formField: 'mask', kind: 'image', maxItems: 1 },
    ];
    getGuide.mockImplementation(async () => multipartGuide(fileGuides));

    const folder = await mkdtemp(join(tmpdir(), 'plugin-media-edit-'));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    const pngPath = join(folder, 'first.png');
    const jpgPath = join(folder, 'second.jpg');
    const webpPath = join(folder, 'third.webp');
    const gifPath = join(folder, 'mask.gif');
    await writeFile(pngPath, PNG_BYTES);
    await writeFile(jpgPath, JPEG_BYTES);
    await writeFile(webpPath, WEBP_BYTES);
    await writeFile(gifPath, GIF_BYTES);
    const hashPng = '1'.repeat(64);
    const hashJpg = '2'.repeat(64);
    const hashWebp = '3'.repeat(64);
    const hashGif = '4'.repeat(64);
    const byHash = new Map([[hashPng, pngPath], [hashJpg, jpgPath], [hashWebp, webpPath], [hashGif, gifPath]]);
    context.resolveMedia.mockImplementation(async hash => byHash.get(hash));
    send.mockResolvedValue(Response.json({ data: [{ b64_json: 'AQID' }] }));

    expect(await dispatch({
      operation: 'image.edit',
      model,
      body: { prompt: 'single edit', n: 2, watermark: false, skipped: null },
      files: { image: hashPng, mask: undefined },
    }, context)).toMatchObject({ ok: true, status: 200 });
    expect(send.mock.calls[0]![0]).toBe('https://gateway.test/v1/images/edits');
    expect(send.mock.calls[0]![1].headers).toEqual({ Authorization: `Bearer ${key}` });
    const singleForm = send.mock.calls[0]![1].body as FormData;
    expect(singleForm.get('model')).toBe(model);
    expect(singleForm.get('prompt')).toBe('single edit');
    expect(singleForm.get('n')).toBe('2');
    expect(singleForm.get('watermark')).toBe('false');
    expect(singleForm.get('skipped')).toBeNull();
    expect(singleForm.get('mask')).toBeNull();
    const singleImages = singleForm.getAll('image[]') as File[];
    expect(singleImages.map(file => [file.name, file.type])).toEqual([['image-1.png', 'image/png']]);
    expect(Buffer.from(await singleImages[0]!.arrayBuffer())).toEqual(PNG_BYTES);

    expect(await dispatch({
      operation: 'image.edit',
      model,
      body: { prompt: 'multi with mask' },
      files: { image: [hashWebp, hashJpg, hashPng], mask: hashGif },
    }, context)).toMatchObject({ ok: true, status: 200 });
    const multiForm = send.mock.calls[1]![1].body as FormData;
    const orderedImages = multiForm.getAll('image[]') as File[];
    expect(orderedImages.map(file => [file.name, file.type])).toEqual([
      ['image-1.webp', 'image/webp'],
      ['image-2.jpg', 'image/jpeg'],
      ['image-3.png', 'image/png'],
    ]);
    expect(await Promise.all(orderedImages.map(async file => Buffer.from(await file.arrayBuffer()))))
      .toEqual([WEBP_BYTES, JPEG_BYTES, PNG_BYTES]);
    const maskFile = multiForm.get('mask') as File;
    expect([maskFile.name, maskFile.type]).toEqual(['mask-1.gif', 'image/gif']);
    expect(Buffer.from(await maskFile.arrayBuffer())).toEqual(GIF_BYTES);
    expect(prepareBilling).toHaveBeenCalledTimes(2);
    expect(recordBilling).toHaveBeenCalledTimes(2);
  });

  it('refuses invalid multipart image.edit inputs, unsafe files, oversize payloads, and unavailable guides before billing or dispatch', async ({ onTestFinished }) => {
    const { context, dispatch, getGuide, send, prepareBilling } = setup();
    const baseGuide = await getGuide();
    const multipartOp = (
      multipartFiles: MediaMultipartFileGuide[],
      maxRequestBytes = 4096,
      response?: ResolvedMediaInvocationGuide['guide']['operations'][number]['response'],
    ): ResolvedMediaInvocationGuide => ({
      ...baseGuide,
      guide: {
        ...baseGuide.guide,
        operations: baseGuide.guide.operations.map(item => item.capability !== 'image.edit' ? item : {
          ...item,
          request: {
            ...item.request,
            path: '/v1/images/edits',
            bodyEncoding: 'multipart' as const,
            multipartFiles,
            maxRequestBytes,
          },
          ...(response ? { response } : {}),
        }),
      },
    });
    const fileGuides: MediaMultipartFileGuide[] = [
      { bodyField: 'image', formField: 'image[]', kind: 'image', maxItems: 2 },
      { bodyField: 'mask', formField: 'mask', kind: 'image', maxItems: 1 },
    ];
    getGuide.mockImplementation(async () => multipartOp(fileGuides, 1024));

    const folder = await mkdtemp(join(tmpdir(), 'plugin-media-edit-reject-'));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    const validPng = join(folder, 'ok.png');
    const mediumPng = join(folder, 'medium.png');
    const nearLimitPng = join(folder, 'near-limit.png');
    const mp3Path = join(folder, 'not-image.mp3');
    const symlinkPath = join(folder, 'link.png');
    await writeFile(validPng, PNG_BYTES);
    await writeFile(mediumPng, Buffer.concat([PNG_BYTES, Buffer.alloc(600, 1)]));
    await writeFile(nearLimitPng, Buffer.concat([PNG_BYTES, Buffer.alloc(900 - PNG_BYTES.length, 2)]));
    await writeFile(mp3Path, Buffer.from([0xff, 0xfb, 0x90, 0x64]));
    const imageSymlink = fileSymlinkFixture(validPng, symlinkPath);
    onTestFinished(() => imageSymlink.restore());

    const hashValid = 'a'.repeat(64);
    const hashMedium = 'b'.repeat(64);
    const hashNearLimit = '1'.repeat(64);
    const hashAudio = 'c'.repeat(64);
    const hashSymlink = 'd'.repeat(64);
    const hashOtherPlugin = 'e'.repeat(64);
    const filesMap = new Map([
      [hashValid, validPng],
      [hashMedium, mediumPng],
      [hashNearLimit, nearLimitPng],
      [hashAudio, mp3Path],
      [hashSymlink, symlinkPath],
    ]);
    context.resolveMedia.mockImplementation(async hash => filesMap.get(hash));

    const manyScalars = Object.fromEntries(Array.from({ length: 10 }, (_, idx) => [`f${idx}`, 'v']));
    const invalidCases = [
      { body: { prompt: 'x' } },
      { body: { prompt: 'x' }, files: {} },
      { body: { prompt: 'x' }, files: { image: [] } },
      { body: { prompt: 'x' }, files: { unknown: hashValid } },
      { body: { prompt: 'x' }, files: { 'image[]': hashValid } },
      { body: { prompt: 'x' }, files: { image: [hashValid, hashValid, hashValid] } },
      { body: { prompt: 'x' }, files: { image: hashValid, mask: [hashValid, hashValid] } },
      { body: { prompt: 'x' }, files: { image: '/etc/passwd' } },
      { body: { prompt: 'x' }, files: { image: `cindy-media://blobs/${hashValid}.png` } },
      { body: { prompt: 'x' }, files: { image: 'data:image/png;base64,AQID' } },
      { body: { prompt: 'x' }, files: { image: 'A'.repeat(64) } },
      { body: { prompt: 'x', image: hashValid }, files: { image: hashValid } },
      { body: { prompt: 'x', 'image[]': 'spoof' }, files: { image: hashValid } },
      { body: { prompt: 'x', nested: { a: 1 } }, files: { image: hashValid } },
      { body: { prompt: 'x', tags: ['a'] }, files: { image: hashValid } },
      { body: { prompt: 'x', n: Number.NaN }, files: { image: hashValid } },
      { body: { prompt: 'x' }, files: { image: hashOtherPlugin } },
      { body: { prompt: 'x' }, files: { image: hashAudio } },
      { body: { prompt: 'x' }, files: { image: hashSymlink } },
      { body: { prompt: 'x' }, files: { image: [hashMedium, hashMedium] } },
      { body: { prompt: 'edit' }, files: { image: hashNearLimit } },
      { body: manyScalars, files: { image: hashValid } },
    ];
    for (const payload of invalidCases) {
      expect(await dispatch({ operation: 'image.edit', model, ...payload }, context)).toMatchObject({
        ok: false, errorCode: 'INVALID_INPUT',
      });
    }
    expect(context.resolveMedia).not.toHaveBeenCalledWith('/etc/passwd');

    imageSymlink.restore();
    const originalLstat = fsp.lstat.bind(fsp);
    const swapSpy = vi.spyOn(fsp, 'lstat').mockImplementationOnce(async (candidate, opts) => {
      const stat = await originalLstat(candidate, opts as { bigint: true });
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
        ino: stat.ino === 1n ? 2n : 1n,
      });
    });
    try {
      expect(await dispatch({ operation: 'image.edit', model, body: { prompt: 'x' }, files: { image: hashValid } }, context))
        .toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    } finally {
      swapSpy.mockRestore();
    }

    context.resolveMedia.mockImplementationOnce(async () => {
      context.isCurrent.mockReturnValueOnce(false);
      return validPng;
    });
    expect(await dispatch({ operation: 'image.edit', model, body: { prompt: 'x' }, files: { image: hashValid } }, context))
      .toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });

    const unavailableGuides: ResolvedMediaInvocationGuide[] = [
      { ...baseGuide, guide: { ...baseGuide.guide, operations: baseGuide.guide.operations.filter(item => item.capability !== 'image.edit') } },
      {
        ...baseGuide,
        guide: {
          ...baseGuide.guide,
          operations: baseGuide.guide.operations.map(item => item.capability !== 'image.edit' ? item : {
            ...item, response: { mode: 'async', taskIdPath: ['task', 'id'], poll },
          }),
        },
      },
      multipartOp(fileGuides, 4096, { mode: 'async', taskIdPath: ['task', 'id'], poll }),
      multipartOp([{ bodyField: 'audio', formField: 'audio', kind: 'audio', maxItems: 1 }]),
    ];
    for (const variant of unavailableGuides) {
      getGuide.mockResolvedValueOnce(variant);
      expect(await dispatch({ operation: 'image.edit', model, body: { prompt: 'x' }, files: { image: hashValid } }, context))
        .toMatchObject({ ok: false, errorCode: 'UNAVAILABLE' });
    }
    expect(send).not.toHaveBeenCalled();
    expect(prepareBilling).not.toHaveBeenCalled();
  });

  it('records a successful submission before reading its failing response body', async () => {
    const { context, dispatch, send, prepareBilling, recordBilling, finishBilling } = setup();
    const response = new Response(new ReadableStream({
      start(controller) { controller.error(new Error('response stream disconnected')); },
    }), { headers: { 'X-Nova-AIGateway-Billing': '{"cost":0.01}' } });
    send.mockResolvedValueOnce(response);
    expect(await dispatch({ operation: 'image.generate', model, body: {} }, context)).toMatchObject({
      ok: false, errorCode: 'OUTCOME_UNKNOWN',
    });
    expect(prepareBilling.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
    expect(recordBilling).toHaveBeenCalledExactlyOnceWith(response);
    expect(finishBilling).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
  });

  it('passes a write fence from the caller to billing only when the caller supplies one', async () => {
    const { context, dispatch, send, prepareBilling } = setup();
    send.mockImplementation(async () => Response.json({}));
    await dispatch({ operation: 'image.generate', model, body: {} }, context);
    expect(prepareBilling.mock.calls[0]![0]).not.toHaveProperty('preSend');
    const writeFence = vi.fn();
    await dispatch({ operation: 'image.generate', model, body: {} }, { ...context, writeFence });
    expect(prepareBilling.mock.calls[1]![0]).toMatchObject({ preSend: writeFence });
    expect(writeFence).not.toHaveBeenCalled();
  });

  it('does not retry after a lost submission response and bounds streamed bodies', async () => {
    const { context, dispatch, send } = setup();
    const request = { operation: 'image.generate', model, body: {} };
    send.mockRejectedValueOnce(new Error('connection lost'));
    expect(await dispatch(request, context)).toMatchObject({ ok: false, errorCode: 'OUTCOME_UNKNOWN' });
    expect(send).toHaveBeenCalledOnce();
    send.mockResolvedValueOnce(new Response(new Uint8Array(4097)));
    expect(await dispatch(request, context)).toMatchObject({ ok: false, errorCode: 'RESPONSE_TOO_LARGE' });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('honors guide request limits up to 128 MiB and response limits up to 64 MiB while still clamping above hard caps', async ({ onTestFinished }) => {
    const { context, dispatch, getGuide, send, prepareBilling } = setup();
    const baseGuide = await getGuide();
    const withLimits = (maxRequestBytes: number, maxResponseBytes: number): ResolvedMediaInvocationGuide => ({
      ...baseGuide,
      guide: {
        ...baseGuide.guide,
        operations: baseGuide.guide.operations.map(item => item.capability !== 'image.edit' ? item : {
          ...item,
          request: {
            ...item.request,
            path: '/v1/images/edits',
            bodyEncoding: 'multipart' as const,
            multipartFiles: [{ bodyField: 'image', formField: 'image[]', kind: 'image', maxItems: 10 }],
            maxRequestBytes,
            maxResponseBytes,
          },
        }),
      },
    });
    const folder = await mkdtemp(join(tmpdir(), 'plugin-media-large-'));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    const largePngPath = join(folder, 'large.png');
    await writeFile(largePngPath, Buffer.concat([PNG_BYTES, Buffer.alloc(17 * 1024 * 1024, 0)]));
    const largeHash = 'f'.repeat(64);
    context.resolveMedia.mockResolvedValue(largePngPath);

    getGuide.mockResolvedValueOnce(withLimits(128 * 1024 * 1024, 64 * 1024 * 1024));
    const largeResponseBytes = new Uint8Array(33 * 1024 * 1024);
    send.mockResolvedValueOnce(new Response(largeResponseBytes, { headers: { 'content-type': 'image/png' } }));
    const accepted = await dispatch({
      operation: 'image.edit', model, body: { prompt: 'multi-ref' }, files: { image: [largeHash, largeHash] },
    }, context);
    expect(accepted).toMatchObject({ ok: true, status: 200, encoding: 'base64' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(prepareBilling).toHaveBeenCalledTimes(1);

    getGuide.mockResolvedValueOnce(withLimits(256 * 1024 * 1024, 256 * 1024 * 1024));
    const overRequestCap = await dispatch({
      operation: 'image.edit', model, body: { prompt: 'over-128m' }, files: { image: Array(8).fill(largeHash) },
    }, context);
    expect(overRequestCap).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(prepareBilling).toHaveBeenCalledTimes(1);

    getGuide.mockResolvedValueOnce(withLimits(256 * 1024 * 1024, 256 * 1024 * 1024));
    send.mockResolvedValueOnce(new Response(null, {
      headers: { 'content-type': 'application/json', 'content-length': String(64 * 1024 * 1024 + 1) },
    }));
    const overResponseCap = await dispatch({
      operation: 'image.edit', model, body: { prompt: 'over-64m-res' }, files: { image: largeHash },
    }, context);
    expect(overResponseCap).toMatchObject({ ok: false, errorCode: 'RESPONSE_TOO_LARGE' });
  });

  it('aborts before gateway dispatch when beforeDispatch turns non-null during guide, media read, or billing preparation, while preserving post-send settlement', async () => {
    const observer: VideoSettlementObserver = {
      register: vi.fn(async () => true),
      observe: vi.fn(async () => {}),
    };
    const { context, dispatch, getGuide, send, prepareBilling, recordBilling, finishBilling } = setup(observer);
    const unavailable = { ok: false as const, errorCode: 'UNAVAILABLE', message: 'call closed' };
    let live = true;
    const guardedContext = { ...context, beforeDispatch: () => (live ? null : unavailable) };

    const defaultGuide = await getGuide();
    getGuide.mockImplementationOnce(async () => {
      live = false;
      return defaultGuide;
    });
    expect(await dispatch({ operation: 'image.generate', model, body: {} }, guardedContext)).toEqual(unavailable);
    expect(prepareBilling).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    live = true;
    context.resolveMedia.mockImplementationOnce(async () => {
      live = false;
      return '/tmp/unreachable-audio.mp3';
    });
    expect(await dispatch({ operation: 'audio.transcribe', model, audioHash: 'b'.repeat(64), body: {} }, guardedContext)).toEqual(unavailable);
    expect(send).not.toHaveBeenCalled();

    live = true;
    getGuide.mockResolvedValueOnce({
      modelId: model,
      guide: {
        ...defaultGuide.guide,
        operations: defaultGuide.guide.operations.map(item => item.capability !== 'image.edit' ? item : {
          ...item,
          request: {
            ...item.request,
            path: '/v1/images/edits',
            bodyEncoding: 'multipart' as const,
            multipartFiles: [{ bodyField: 'image', formField: 'image[]', kind: 'image', maxItems: 2 }],
          },
        }),
      },
    });
    context.resolveMedia.mockImplementationOnce(async () => {
      live = false;
      return '/tmp/unreachable-image.png';
    });
    expect(await dispatch({
      operation: 'image.edit', model, body: { prompt: 'edit' }, files: { image: 'c'.repeat(64) },
    }, guardedContext)).toEqual(unavailable);
    expect(prepareBilling).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    live = true;
    prepareBilling.mockImplementationOnce(async () => {
      live = false;
      return Object.assign(recordBilling, { finish: finishBilling });
    });
    expect(await dispatch({ operation: 'image.generate', model, body: {} }, guardedContext)).toEqual(unavailable);
    expect(send).not.toHaveBeenCalled();
    expect(finishBilling).toHaveBeenCalledOnce();

    live = true;
    send.mockImplementationOnce(async (_url, _init, beforeDispatch) => {
      live = false;
      beforeDispatch?.();
      return Response.json({ image: 'should-not-send' });
    });
    expect(await dispatch({ operation: 'image.generate', model, body: {} }, guardedContext)).toEqual(unavailable);
    expect(finishBilling).toHaveBeenCalledTimes(2);

    live = true;
    const pendingProjection = { mode: 'final', settlement: { ref: 'ref-video-1', state: 'pending', currency: 'CNY' } } as const;
    prepareBilling.mockImplementationOnce(async (input) => {
      const recorder = vi.fn<(response: Response) => Promise<void>>(async () => {
        await input.onVideoFinal?.(pendingProjection, {
          dbOwnerId: 'owner',
          db: {} as DbClient,
          model,
          createdAt: 456,
        });
      });
      return Object.assign(recorder, { finish: finishBilling });
    });
    send.mockImplementationOnce(async (_url, _init, beforeDispatch) => {
      beforeDispatch?.();
      live = false;
      return Response.json({ task: { id: 'task-settled-after-close' } }, { status: 200 });
    });
    const created = await dispatch({ operation: 'video.generate', model, body: {} }, guardedContext);
    expect(created).toMatchObject({ ok: true, status: 200, jobRef: expect.any(String) });
    expect(observer.register).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ owner: 'owner', taskId: 'task-settled-after-close', model, createdAt: 456 }),
      pendingProjection,
    );
  });
});
