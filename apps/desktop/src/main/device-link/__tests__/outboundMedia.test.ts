import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { createHash } from 'node:crypto';

const uploadLocalFile = vi.hoisted(() => vi.fn());
const uploadBuffer = vi.hoisted(() => vi.fn());
const removeRemote = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../mediaTransfer.desktop', () => ({ uploadLocalFile, uploadBuffer, removeRemote, mimeOf: () => 'text/plain' }));

const resolveSafe = vi.hoisted(() => vi.fn());
vi.mock('../../imageCacheStore.desktop', () => ({ resolveSafe }));

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { rewriteOutboundMedia, withPeerAttachmentUpload, __testing } from '../outboundMedia';
import { withSourceFileAccessRecovery } from '../sourceFileAccessRecovery';
import { buildPeerAttachmentRef, parsePeerAttachmentRef } from '@cindy/device-link';
import { buildUserMessageAttachmentPayload } from '../../../renderer/lib/messageAttachmentPayload';
import { stringifyUserContent } from '../../../renderer/lib/imageRef';
import { REVIEW_START_REQUEST_LIMITS } from '../../maker-ipc/reviewStartHandler';

vi.mock('../../maker-ipc/reviewOutboundInput', () => ({
  withPreparedOutboundReview: (request: unknown, upload: (value: unknown) => unknown) => upload(request),
}));
import { withSharedTaskMedia } from '../sharedTaskMediaContext.js';
import { assertSharedTaskReferences } from '../sharedTaskDispatch.js';
import { parseAttachmentOssRef, isAttachmentOssRef } from '../../../shared/attachmentOssRef';
import { setStructuredDiagnosticRecorder } from '../../log-upload/diagnosticSink';
import { agentNetMediaPeerUnavailable } from '../agentNetMediaFailure';

const SHA256 = 'a'.repeat(64);

beforeEach(() => {
  vi.clearAllMocks();
  uploadLocalFile.mockResolvedValue({
    key: 'cindy/device-link/u/x.png',
    size: 10,
    contentType: 'image/png',
    sha256: SHA256,
  });
  uploadBuffer.mockResolvedValue({
    key: 'cindy/device-link/u/b.png',
    size: 5,
    contentType: 'image/png',
    sha256: SHA256,
  });
});

describe('attachments that are gone from this computer', () => {
  const gone = (file: string) => Object.assign(new Error(`ENOENT: no such file or directory, stat '${file}'`),
    { code: 'ENOENT', syscall: 'stat', path: file });
  const queued = (...names: string[]) => ['session', {
    files: names.map((name) => ({ name, path: `/missing-source/${name}`, size: 5 })),
  }];

  afterEach(() => { setStructuredDiagnosticRecorder(null); });

  it('reports positions only and still records the original reason', async () => {
    const recorded: unknown[] = [];
    setStructuredDiagnosticRecorder((entry) => { recorded.push(entry); });
    uploadLocalFile.mockImplementation(async (file: string) => { throw gone(file); });
    const error = await rewriteOutboundMedia('maker:input:enqueue', queued('secret.txt')).catch((failure) => failure);
    expect(error.message).toBe('Attachment transfer failed (source_missing:0)');
    expect(error.cause).toBeUndefined();
    expect(recorded).toMatchObject([{ meta: { reason: 'ENOENT' } }]);
    expect(JSON.stringify(recorded)).not.toContain('secret');
  });

  it('finds every missing file even though the first failure stops the others', async () => {
    uploadLocalFile.mockImplementation(async (file: string) => { throw gone(file); });
    await expect(rewriteOutboundMedia('maker:input:enqueue', queued('a', 'b', 'c', 'd', 'e', 'f')))
      .rejects.toThrow('(source_missing:0,1,2,3,4,5)');
  });

  it('does not wait for a disk that never answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stat = vi.spyOn(fsp, 'stat').mockReturnValue(new Promise(() => {}));
    uploadLocalFile.mockImplementation(async (file: string) => { throw gone(file); });
    try {
      const failure = expect(rewriteOutboundMedia('maker:input:enqueue', queued('a', 'b'))).rejects.toThrow('source_missing:0)');
      await vi.advanceTimersByTimeAsync(1_000);
      await failure;
    } finally {
      stat.mockRestore();
      vi.useRealTimers();
    }
  });

  describe('when Windows reports the path in its own form', () => {
    const { normalize, resolve } = path.win32;
    const windowsQueued = (...names: string[]) => ['session', {
      files: names.map((name) => ({ name, path: `C:/Users/me/${name}`, size: 5 })),
    }];

    beforeEach(() => {
      vi.spyOn(path, 'resolve').mockImplementation(resolve);
      vi.spyOn(fsp, 'stat').mockImplementation(async (file) => { throw gone(normalize(String(file))); });
    });

    afterEach(() => { vi.restoreAllMocks(); });

    it('recognizes the first missing file', async () => {
      uploadLocalFile.mockImplementation(async (file: string) => { throw gone(normalize(file)); });
      await expect(rewriteOutboundMedia('maker:input:enqueue', windowsQueued('a')))
        .rejects.toThrow('(source_missing:0)');
    });

    it('finds the other missing files', async () => {
      uploadLocalFile.mockImplementation(async (file: string) => { throw gone(file); });
      await expect(rewriteOutboundMedia('maker:input:enqueue', windowsQueued('a', 'b', 'c')))
        .rejects.toThrow('(source_missing:0,1,2)');
    });

    it('leaves a different missing path unchanged', async () => {
      const failure = gone('C:\\Users\\me\\else');
      uploadLocalFile.mockRejectedValue(failure);
      await expect(rewriteOutboundMedia('maker:input:enqueue', windowsQueued('a'))).rejects.toBe(failure);
    });
  });

  it.each([
    ['another reason', new Error('OSS PUT failed (403)')],
    ['a different missing path', gone('/somewhere/else')],
  ])('leaves %s unchanged', async (_what, failure) => {
    uploadLocalFile.mockRejectedValue(failure);
    await expect(rewriteOutboundMedia('maker:input:enqueue', queued('a'))).rejects.toBe(failure);
  });
});

describe('rewriteOutboundMedia — channel gating', () => {
  it('confirms the denied original and resumes its upload without changing the draft payload', async () => {
    const file = '/private/wechat/test.pdf';
    const args = ['session', { type: 'user', content: [{ type: 'file', path: file }] }];
    const denied = Object.assign(new Error('denied'), { code: 'EPERM', syscall: 'open', path: file });
    uploadLocalFile.mockRejectedValueOnce(denied);
    const selectFile = vi.fn(async () => file);
    const result = await withSourceFileAccessRecovery({ selectFile, assertCurrent: () => {} },
      () => rewriteOutboundMedia('maker:send', args));
    expect(isAttachmentOssRef((result[1] as { content: Array<{ path: string }> }).content[0].path)).toBe(true);
    expect(selectFile).toHaveBeenCalledWith(file);
    expect(uploadLocalFile).toHaveBeenCalledTimes(2);
    expect((args[1] as { content: Array<{ path: string }> }).content[0].path).toBe(file);
  });

  it('discards an uploaded object if its owner becomes stale while retaining the sent image', async () => {
    let current = true;
    const file = '/private/wechat/test.pdf';
    const signal = new AbortController().signal;
    await expect(withSourceFileAccessRecovery({ signal, selectFile: async () => file, assertCurrent: () => { if (!current) throw new Error('stale'); } },
      () => withPeerAttachmentUpload(async () => null,
        () => rewriteOutboundMedia('maker:send', ['session', { type: 'user', content: [{ type: 'file', path: file }] }]),
        async () => { current = false; }))).rejects.toThrow('stale');
    expect(uploadLocalFile).toHaveBeenCalledWith(file, expect.objectContaining({ signal, assertCurrent: expect.any(Function) }));
    expect(removeRemote).toHaveBeenCalledWith('cindy/device-link/u/x.png');
  });

  it('discards earlier objects in the same unsent batch when a later file loses its owner', async () => {
    const controller = new AbortController();
    let current = true;
    uploadLocalFile.mockResolvedValueOnce({ key: 'first-object', size: 1, contentType: 'application/octet-stream', sha256: SHA256 });
    uploadLocalFile.mockImplementationOnce(async () => { current = false; controller.abort(); throw new Error('UPLOAD_CANCELLED'); });
    await expect(withSourceFileAccessRecovery({ signal: controller.signal, selectFile: async () => null, assertCurrent: () => { if (!current) throw new Error('stale'); } },
      () => rewriteOutboundMedia('maker:send', ['session', { type: 'user', content: [{ type: 'file', path: '/first' }, { type: 'file', path: '/second' }] }]))).rejects.toThrow('stale');
    expect(removeRemote).toHaveBeenCalledExactlyOnceWith('first-object');
  });

  it.each([null, '/private/another.pdf'])('keeps the original unsent when confirmation returns %s', async selected => {
    const file = '/private/wechat/test.pdf';
    uploadLocalFile.mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES', syscall: 'open', path: file }));
    await expect(withSourceFileAccessRecovery({ selectFile: async () => selected, assertCurrent: () => {} },
      () => rewriteOutboundMedia('maker:send', ['session', { type: 'user', content: [{ type: 'file', path: file }] }]))
    ).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_ACCESS_DENIED' });
    expect(uploadLocalFile).toHaveBeenCalledOnce();
  });

  it('does not read again after the confirmation owner changes', async () => {
    const file = '/private/wechat/test.pdf';
    let current = true;
    uploadLocalFile.mockRejectedValue(Object.assign(new Error('denied'), { code: 'EPERM', syscall: 'open', path: file }));
    await expect(withSourceFileAccessRecovery({
      selectFile: async () => { current = false; return file; },
      assertCurrent: () => { if (!current) throw new Error('cancelled'); },
    }, () => rewriteOutboundMedia('maker:send', ['session', { type: 'user', content: [{ type: 'file', path: file }] }]))
    ).rejects.toThrow('cancelled');
    expect(uploadLocalFile).toHaveBeenCalledOnce();
  });

  it('asks once per denied file and does not confirm transport failures', async () => {
    const file = '/private/wechat/test.pdf';
    const selectFile = vi.fn(async () => file);
    const run = () => withSourceFileAccessRecovery({ selectFile, assertCurrent: () => {} },
      () => rewriteOutboundMedia('maker:send', ['session', { type: 'user', content: [{ type: 'file', path: file }] }]));
    uploadLocalFile.mockRejectedValue(Object.assign(new Error('denied'), { code: 'EPERM', syscall: 'open', path: file }));
    await expect(run()).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_ACCESS_DENIED' });
    expect(selectFile).toHaveBeenCalledOnce();
    expect(uploadLocalFile).toHaveBeenCalledTimes(2);
    selectFile.mockClear();
    uploadLocalFile.mockRejectedValue(new Error('network'));
    await expect(run()).rejects.toThrow('network');
    expect(selectFile).not.toHaveBeenCalled();
  });

  it('isolates a cancelled confirmation from another controller send', async () => {
    const first = '/private/one.pdf';
    const second = '/private/two.pdf';
    const attempted = new Set<string>();
    uploadLocalFile.mockImplementation(async (file: string) => {
      if (!attempted.has(file)) {
        attempted.add(file);
        throw Object.assign(new Error('denied'), { code: 'EPERM', syscall: 'open', path: file });
      }
      return { key: 'cindy/device-link/u/ok.pdf', size: 10, contentType: 'application/pdf', sha256: SHA256 };
    });
    const send = (file: string, selected: string | null) => withSourceFileAccessRecovery({
      selectFile: async source => { expect(source).toBe(file); return selected; }, assertCurrent: () => {},
    }, () => rewriteOutboundMedia('maker:send', ['session', { type: 'user', content: [{ type: 'file', path: file }] }]));
    const [cancelled, completed] = await Promise.allSettled([send(first, null), send(second, second)]);
    expect(cancelled.status).toBe('rejected');
    expect(completed.status).toBe('fulfilled');
    if (completed.status === 'fulfilled') expect(isAttachmentOssRef((completed.value[1] as { content: Array<{ path: string }> }).content[0].path)).toBe(true);
    expect(uploadLocalFile.mock.calls.map(([file]) => file)).toEqual([first, second, second]);
  });
  it.each([
    ['count', () => Array.from({ length: 21 }, () => ({ name: 'a', path: '/controller/a' }))],
    ['metadata', () => [{ name: 'a', path: '/controller/a' }, { name: 'x'.repeat(4097), path: '/controller/b' }]],
    ['total metadata', () => Array.from({ length: 5 }, () => ({ name: 'a', url: 'a'.repeat(64 * 1024) }))],
    ['single inline payload', () => [{ name: 'a', base64: 'a'.repeat(REVIEW_START_REQUEST_LIMITS.attachmentBase64Chars + 1) }]],
    ['total inline payload', () => Array.from({ length: 3 }, () => ({ name: 'a', base64: 'a'.repeat(24 * 1024 * 1024) }))],
  ] as const)('rejects Review %s limits before reading, compressing or staging any attachment', async (_label, attachments) => {
    const peerUpload = vi.fn();
    await expect(withPeerAttachmentUpload(peerUpload, () => rewriteOutboundMedia('maker:review:start', [{
      sourceSessionId: 'source', attachments: attachments(),
    }]))).rejects.toThrow('INVALID_PARAMS');
    expect(peerUpload).not.toHaveBeenCalled();
    expect(uploadLocalFile).not.toHaveBeenCalled();
    expect(uploadBuffer).not.toHaveBeenCalled();
    expect(resolveSafe).not.toHaveBeenCalled();
  });

  it('uploads Review attachments and strips controller-local paths without mutating the request', async () => {
    const request = { sourceSessionId: 'source', focus: 'docs', attachments: [
      { name: 'notes.md', path: '/controller/notes.md', category: 'text' },
    ] };
    const result = await rewriteOutboundMedia('maker:review:start', [request]);
    const rewritten = result[0] as typeof request;
    expect(rewritten.sourceSessionId).toBe('source');
    expect(rewritten.focus).toBe('docs');
    expect(isAttachmentOssRef(rewritten.attachments[0].path)).toBe(true);
    expect(JSON.stringify(result)).not.toContain('/controller/notes.md');
    expect(request.attachments[0].path).toBe('/controller/notes.md');
    expect(uploadLocalFile).toHaveBeenCalledOnce();
  });

  it('rejects Review when attachment upload fails', async () => {
    uploadLocalFile.mockRejectedValue(new Error('upload failed'));
    await expect(rewriteOutboundMedia('maker:review:start', [{
      sourceSessionId: 'source', attachments: [{ name: 'notes.md', path: '/controller/notes.md' }],
    }])).rejects.toThrow('upload failed');
  });
  it.each(['EPERM', 'EACCES'])('classifies %s on the source file without exposing its path', async code => {
    const file = '/private/wechat/temp/drag/inventory.xlsx';
    uploadLocalFile.mockRejectedValue(Object.assign(new Error(`${code}: open '${file}'`), {
      code, syscall: 'open', path: file,
    }));
    await expect(rewriteOutboundMedia('maker:send', ['session', {
      type: 'user', content: [{ type: 'file', path: file }],
    }])).rejects.toMatchObject({
      code: 'DEVICE_LINK_MEDIA_ACCESS_DENIED',
      message: '[DEVICE_LINK_MEDIA_ACCESS_DENIED] Cannot read the source attachment. Save a copy to an accessible folder, remove the original attachment, and add the copy again.',
    });
  });

  it.each(['open', 'fstat', 'read'])('does not try OSS after the peer source %s is denied', async syscall => {
    const file = '/private/source.xlsx';
    const direct = vi.fn().mockRejectedValue(Object.assign(new Error('access denied'), {
      code: 'EPERM', syscall, path: file,
    }));
    await expect(withPeerAttachmentUpload(direct, () => rewriteOutboundMedia('maker:send', ['session', {
      type: 'user', content: [{ type: 'file', path: file }],
    }]))).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_ACCESS_DENIED' });
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('does not classify transport or another file permission error as source access denial', async () => {
    for (const details of [
      { code: 'EACCES', syscall: 'connect' },
      { code: 'EPERM', syscall: 'open', path: '/other/cache' },
      { code: 'EACCES', syscall: 'fstat' },
      { code: 'EPERM', syscall: 'read' },
      {},
    ]) {
      const error = Object.assign(new Error('upload failed'), details);
      uploadLocalFile.mockRejectedValue(error);
      await expect(rewriteOutboundMedia('maker:send', ['session', {
        type: 'user', content: [{ type: 'file', path: '/source.xlsx' }],
      }])).rejects.toBe(error);
    }
  });

  it('propagates foreground cancellation to peer upload and never falls back to OSS', async () => {
    const controller = new AbortController();
    const direct = vi.fn(async (_source: string | Buffer, _mime?: string, signal?: AbortSignal) => {
      expect(signal).toBe(controller.signal);
      controller.abort();
      throw new Error('FILE_PEER_CANCELLED');
    });
    await expect(withSourceFileAccessRecovery({ signal: controller.signal, selectFile: async () => null, assertCurrent: () => { controller.signal.throwIfAborted(); } },
      () => withPeerAttachmentUpload(direct, () => rewriteOutboundMedia('maker:send', ['session', {
        type: 'user', content: [{ type: 'file', path: '/controller/a.txt' }],
      }])))).rejects.toThrow();
    expect(direct).toHaveBeenCalledOnce();
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('uses peer staging for exact file bytes, preserves the name and retains OSS fallback', async () => {
    const direct = vi.fn(async () => buildPeerAttachmentRef({ ticket: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', size: 10, sha256: SHA256, mimeType: 'text/plain' }));
    const args = ['session', { type: 'user', content: [{ type: 'file', path: '/controller/a.txt', originalName: 'a.txt' }] }];
    const result = await withPeerAttachmentUpload(direct, () => rewriteOutboundMedia('maker:send', args));
    const ref = (result[1] as { content: Array<{ path: string }> }).content[0].path;
    expect(parsePeerAttachmentRef(ref)?.originalName).toBe('a.txt');
    expect(uploadLocalFile).not.toHaveBeenCalled();
    await withPeerAttachmentUpload(async () => null, () => rewriteOutboundMedia('maker:send', args));
    expect(uploadLocalFile).toHaveBeenCalledOnce();
  });
  it('uploads a real Desktop composer image even when its payload says desktop-host', async () => {
    const attachment = buildUserMessageAttachmentPayload([{ id: 'image', name: 'a.png', path: '/controller/a.png', url: 'xdt-image://task/a.png', size: 10, ext: '.png', category: 'image', mimeType: 'image/png' }]);
    expect(attachment.serializedFiles?.[0].pathOrigin).toBe('desktop-host');
    resolveSafe.mockReturnValue({ absPath: '/cache/a.png', mimeType: 'image/png' });
    uploadLocalFile.mockResolvedValue({ key: 'cindy/device-link/shared-task/sharedTask/u/a.png', contentType: 'image/png', size: 10, sha256: SHA256 });
    const item = { files: attachment.serializedFiles, persistedContent: JSON.stringify({ images: attachment.persistImageRefs }), chatMessage: { images: attachment.imageAttachments } };
    const result = await withSharedTaskMedia('sharedTask', () => rewriteOutboundMedia('maker:input:enqueue', ['task', item]));
    expect(uploadLocalFile).toHaveBeenCalledWith('/cache/a.png', { contentType: 'image/png' });
    expect(() => assertSharedTaskReferences(result[1], 'task', 0, 'sharedTask')).not.toThrow();
  });
  it('rewrites newly added shared queue-edit attachments and preserves host-owned existing files', async () => {
    uploadLocalFile.mockResolvedValue({ key: 'cindy/device-link/shared-task/sharedTask/u/new.png', contentType: 'image/png', size: 10, sha256: SHA256 });
    const item = { files: [{ path: '/host/cache/old.png', pathOrigin: 'desktop-host' }, { path: '/controller/new.png' }], persistedContent: JSON.stringify({ files: [{ path: '/host/cache/old.png' }, { path: '/controller/new.png' }] }) };
    const result = await withSharedTaskMedia('sharedTask', () => rewriteOutboundMedia('maker:input:update-content', ['task', 'client', item], new Set(['/host/cache/old.png'])));
    expect(uploadLocalFile).toHaveBeenCalledTimes(1);
    expect(uploadLocalFile).toHaveBeenCalledWith('/controller/new.png', {});
    const rewritten = result[2] as typeof item;
    expect(rewritten.files[0].path).toBe('/host/cache/old.png');
    expect(parseAttachmentOssRef(rewritten.files[1].path)?.ossKey).toBe('cindy/device-link/shared-task/sharedTask/u/new.png');
    expect(rewritten.persistedContent).not.toContain('/controller/new.png');
  });
  it('rewrites newly added ordinary device-link queue-edit attachments', async () => {
    uploadLocalFile.mockResolvedValue({ key: 'cindy/device-link/u/new.png', contentType: 'image/png', size: 10, sha256: SHA256 });
    const item = { files: [{ path: '/target/cache/old.png' }, { path: '/controller/new.png' }], persistedContent: JSON.stringify({ files: [{ path: '/target/cache/old.png' }, { path: '/controller/new.png' }] }) };
    const result = await rewriteOutboundMedia('maker:input:update-content', ['task', 'client', item], new Set(['/target/cache/old.png']));
    expect(uploadLocalFile).toHaveBeenCalledTimes(1);
    expect(uploadLocalFile).toHaveBeenCalledWith('/controller/new.png', {});
    const rewritten = result[2] as typeof item;
    expect(rewritten.files[0].path).toBe('/target/cache/old.png');
    expect(parseAttachmentOssRef(rewritten.files[1].path)?.ossKey).toBe('cindy/device-link/u/new.png');
    expect(rewritten.persistedContent).not.toContain('/controller/new.png');
  });
  it('非媒体 channel → 原样,不上传', async () => {
    const args = [{ a: 1 }];
    const out = await rewriteOutboundMedia('maker:set-model', args);
    expect(out).toBe(args);
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('send 纯文本(string message)→ 原样', async () => {
    const out = await rewriteOutboundMedia('maker:send', ['sess', 'hello']);
    expect(out[1]).toBe('hello');
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('send 无附件 content → 不上传', async () => {
    await rewriteOutboundMedia('maker:send', [
      'sess',
      { type: 'user', content: [{ type: 'text', text: 'hi' }] },
    ]);
    expect(uploadLocalFile).not.toHaveBeenCalled();
    expect(uploadBuffer).not.toHaveBeenCalled();
  });
});

describe('rewriteQueued — persistedContent 同批改写 + 去重单上传', () => {
  it('keeps clipboard images with their original messages when a steer upload finishes before an enqueue', async () => {
    const first = 'iVBORw0KGgoAAAANSUhEUgAAABgAAAAQCAIAAACDRijCAAAAH0lEQVR4nGOQTFEmiN7xSxJEDKMGjRo0atCoQZQZBADzWUiQfHtWjwAAAABJRU5ErkJggg==';
    const second = 'iVBORw0KGgoAAAANSUhEUgAAABgAAAAQCAIAAACDRijCAAAAH0lEQVR4nGM4mKJMEL3jP0gQMYwaNGrQqEGjBlFmEAD1CkSfCcMZTgAAAABJRU5ErkJggg==';
    const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    const pending = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    uploadBuffer.mockImplementation(async (bytes: Buffer) => {
      if (uploadBuffer.mock.calls.length === 1) {
        started.resolve();
        await pending.promise;
      }
      const sha256 = hash(bytes);
      return { key: `cindy/device-link/u/${sha256}.png`, contentType: 'image/png', size: bytes.length, sha256 };
    });
    const send = async (channel: string, task: string, pngs: string[]) => {
      const attachments = buildUserMessageAttachmentPayload(pngs.map((base64, i) => ({
        id: `paste-${i}`, name: 'clipboard.png', path: 'clipboard://paste-1',
        category: 'image', ext: '.png', mimeType: 'image/png', size: Buffer.byteLength(base64, 'base64'), base64,
        ...(i === 1 ? { url: '' } : {}),
      })), 'remote-device');
      const [target, sent] = await rewriteOutboundMedia(channel, [task, {
        clientId: `message-${task}`, files: attachments.serializedFiles,
        persistedContent: stringifyUserContent('look', attachments.persistImageRefs),
      }]);
      expect(target).toBe(task);
      const item = sent as { clientId: string; files: Array<{ url: string }>; persistedContent: string };
      const images = JSON.parse(item.persistedContent).images;
      expect(item.clientId).toBe(`message-${task}`);
      expect(images).toHaveLength(pngs.length);
      pngs.forEach((png, i) => {
        const bytes = Buffer.from(png, 'base64');
        const sha256 = hash(bytes);
        expect(parseAttachmentOssRef(item.files[i].url)?.sha256).toBe(sha256);
        expect(images[i]).toEqual({ url: item.files[i].url, mimeType: 'image/png', originalName: 'clipboard.png', size: bytes.length, sha256 });
      });
      expect(item.persistedContent).not.toContain('clipboard://');
    };
    const enqueue = send('maker:input:enqueue', 'first-task', [first, second]);
    await started.promise;
    try {
      await send('maker:input:steer', 'second-task', [second]);
    } finally {
      pending.resolve();
      await enqueue;
    }
    expect(uploadBuffer).toHaveBeenCalledTimes(3);
  });

  it('sends a shared Desktop attachment without leaking local optimistic/retry paths', async () => {
    uploadLocalFile.mockResolvedValue({ key: 'cindy/device-link/shared-task/shared/u/file.pdf', size: 10, contentType: 'application/pdf', sha256: SHA256 });
    const file = { name: 'file.pdf', path: '/local/file.pdf', mimeType: 'application/pdf', category: 'file' };
    const input = { text: 'Read this', files: [file], persistedContent: JSON.stringify({ text: 'Read this', files: [{ name: file.name, path: file.path }] }),
      chatMessage: { role: 'user', content: 'Read this', files: [file], images: [{ url: '/local/preview.png' }], retryFiles: [file], retryMentions: [{ path: '/local/file.pdf' }] } };
    const result = await withSharedTaskMedia('shared', () => rewriteOutboundMedia('maker:input:enqueue', ['task', input]));
    expect(() => assertSharedTaskReferences(result[1], 'task', 0, 'shared')).not.toThrow();
    expect(uploadLocalFile).toHaveBeenCalledTimes(1);
    expect((result[1] as typeof input).chatMessage).toEqual({ role: 'user', content: 'Read this' });
    expect(input.chatMessage.files).toEqual([file]);
  });
  it('files[] 与 persistedContent 的同一附件用同一 OSS 引用,只上传一次', async () => {
    resolveSafe.mockReturnValue({ absPath: '/abs/a.png', mimeType: 'image/png' });
    uploadLocalFile
      .mockResolvedValueOnce({
        key: 'cindy/device-link/u/img.png',
        size: 1,
        contentType: 'image/png',
        sha256: SHA256,
      })
      .mockResolvedValueOnce({
        key: 'cindy/device-link/u/doc.pdf',
        size: 1,
        contentType: 'application/pdf',
        sha256: SHA256,
      });

    const item = {
      clientId: 'c1',
      files: [
        { url: 'xdt-image://s/a.png', mimeType: 'image/png', category: 'image' },
        { path: '/abs/d.pdf', mimeType: 'application/pdf', category: 'file' },
      ],
      persistedContent: JSON.stringify({
        text: 'hi',
        images: [{ url: 'xdt-image://s/a.png', mimeType: 'image/png', originalName: 'a.png' }],
        files: [{ name: 'd.pdf', path: '/abs/d.pdf' }],
      }),
    };

    const out = (await __testing.rewriteQueued(item)) as {
      files: Array<{ url: string; path: string; size: number; sha256: string }>;
      persistedContent: string;
    };

    expect(uploadLocalFile).toHaveBeenCalledTimes(2);

    const imgRef = out.files[0].url;
    const fileRef = out.files[1].url;
    expect(isAttachmentOssRef(imgRef)).toBe(true);
    expect(isAttachmentOssRef(fileRef)).toBe(true);
    expect(out.files[0]).toMatchObject({ size: 1, sha256: SHA256 });
    expect(out.files[1]).toMatchObject({ size: 1, sha256: SHA256 });

    const pc = JSON.parse(out.persistedContent) as {
      images: Array<{ url: string; size: number; sha256: string }>;
      files: Array<{ path: string; size: number; sha256: string }>;
    };
    expect(pc.images[0]).toMatchObject({ url: imgRef, size: 1, sha256: SHA256 });
    expect(pc.files[0]).toMatchObject({ path: fileRef, size: 1, sha256: SHA256 });
  });

  it('persistedContent 解析失败 → 原样保留(降级),files[] 仍照常改写', async () => {
    uploadLocalFile.mockResolvedValue({
      key: 'cindy/device-link/u/x.png',
      size: 1,
      contentType: 'image/png',
      sha256: SHA256,
    });
    const item = {
      files: [{ path: '/abs/x.png', mimeType: 'image/png' }],
      persistedContent: 'not-json{',
    };
    const out = (await __testing.rewriteQueued(item)) as {
      files: Array<{ url: string }>;
      persistedContent: string;
    };
    expect(isAttachmentOssRef(out.files[0].url)).toBe(true);
    expect(out.persistedContent).toBe('not-json{');
  });
});

describe('rewriteOutboundMedia — send/steer content-block 形态', () => {
  it('maker:send 同批改写 message 与持久内容，同一附件只上传一次并传播原名', async () => {
    uploadLocalFile.mockResolvedValue({
      key: 'cindy/device-link/u/setup.bin',
      size: 42,
      contentType: 'application/octet-stream',
      sha256: SHA256,
    });
    const persistedContent = JSON.stringify({
      text: 'check it',
      images: [],
      files: [{ name: 'setup.exe', path: 'C:\\cache\\setup.exe.bin' }],
    });

    const out = await rewriteOutboundMedia('maker:send', [
      'sess',
      {
        type: 'user',
        content: [
          {
            type: 'file',
            path: 'C:\\cache\\setup.exe.bin',
            mimeType: 'application/octet-stream',
            originalName: 'setup.exe',
          },
        ],
      },
      undefined,
      { persistUserMessage: { clientId: 'c1', content: persistedContent } },
    ]);

    expect(uploadLocalFile).toHaveBeenCalledTimes(1);
    const block = (out[1] as { content: Array<{ path: string; originalName: string }> }).content[0];
    const pc = JSON.parse(
      ((out[3] as { persistUserMessage: { content: string } }).persistUserMessage.content),
    ) as { files: Array<{ path: string }> };
    expect(pc.files[0].path).toBe(block.path);
    expect(block.originalName).toBe('setup.exe');
    expect(parseAttachmentOssRef(block.path)?.originalName).toBe('setup.exe');
  });

  it('uses queued file.name when originalName is absent', async () => {
    const out = await rewriteOutboundMedia('maker:input:enqueue', [
      'sess',
      {
        files: [
          {
            name: 'archive.zip',
            path: '/abs/archive.zip',
            mimeType: 'application/zip',
          },
        ],
      },
    ]);
    const ref = (out[1] as { files: Array<{ path: string }> }).files[0].path;
    expect(parseAttachmentOssRef(ref)?.originalName).toBe('archive.zip');
  });

  it('xdt-image:// 块 → resolveSafe → uploadLocalFile → block.path 变 OSS 引用,base64 清掉', async () => {
    resolveSafe.mockReturnValue({ absPath: '/cache/a.png', mimeType: 'image/png' });
    const out = await rewriteOutboundMedia('maker:send', [
      'sess',
      {
        type: 'user',
        content: [
          { type: 'text', text: 'hi' },
          { type: 'image', path: 'xdt-image://s/a.png', mimeType: 'image/png' },
        ],
      },
    ]);
    expect(resolveSafe).toHaveBeenCalledWith('xdt-image://s/a.png');
    expect(uploadLocalFile).toHaveBeenCalledWith('/cache/a.png', { contentType: 'image/png' });
    const block = (out[1] as { content: Array<{ type: string; path?: string }> }).content[1];
    expect(isAttachmentOssRef(block.path!)).toBe(true);
    expect(parseAttachmentOssRef(block.path!)?.ossKey).toBe('cindy/device-link/u/x.png');
  });

  it('base64 块 → uploadBuffer', async () => {
    const out = await rewriteOutboundMedia('maker:steer', [
      'sess',
      {
        type: 'user',
        content: [
          { type: 'image', base64: Buffer.from([1, 2]).toString('base64'), mimeType: 'image/png' },
        ],
      },
    ]);
    expect(uploadBuffer).toHaveBeenCalled();
    const block = (out[1] as { content: Array<{ path?: string; base64?: string }> }).content[0];
    expect(isAttachmentOssRef(block.path!)).toBe(true);
    expect(block.base64).toBeUndefined();
  });

  it('绝对路径块 → uploadLocalFile(原路径)', async () => {
    await rewriteOutboundMedia('maker:send', [
      'sess',
      {
        type: 'user',
        content: [{ type: 'file', path: '/abs/doc.pdf', mimeType: 'application/pdf' }],
      },
    ]);
    expect(uploadLocalFile).toHaveBeenCalledWith('/abs/doc.pdf', {
      contentType: 'application/pdf',
    });
  });
});

describe('rewriteOutboundMedia — enqueue files 形态', () => {
  it.each([
    ['report.pdf', 'pdf', 'application/pdf'],
    ['demo.mp4', 'file', 'video/mp4'],
    ['audio.mp3', 'file', 'audio/mpeg'],
  ] as const)('uploads new remote-draft %s attachments before removing controller paths', async (name, category, mimeType) => {
    const localPath = path.resolve('controller-files', name);
    const payload = buildUserMessageAttachmentPayload([{
      id: name, name, path: localPath, size: 42, ext: path.extname(name), category, mimeType,
    }]);
    const item = {
      clientId: 'new-remote-draft', files: payload.serializedFiles,
      persistedContent: JSON.stringify({ text: 'read this', files: payload.persistFileRefs }),
    };
    uploadLocalFile.mockResolvedValue({ key: `cindy/device-link/u/${name}`, size: 42, contentType: mimeType, sha256: SHA256 });
    const out = await rewriteOutboundMedia('maker:input:enqueue', ['sess', item]);
    const rewritten = out[1] as typeof item;
    expect(uploadLocalFile).toHaveBeenCalledExactlyOnceWith(localPath, { contentType: mimeType });
    expect(parseAttachmentOssRef(rewritten.files![0].path)).toMatchObject({ originalName: name, mimeType });
    expect(JSON.stringify(out)).not.toContain(JSON.stringify(localPath).slice(1, -1));
    expect(item.files![0].path).toBe(localPath);
    uploadLocalFile.mockRejectedValueOnce(new Error('upload failed'));
    await expect(rewriteOutboundMedia('maker:input:enqueue', ['sess', item])).rejects.toThrow('upload failed');
  });
  it.each([
    ['maker:input:enqueue', undefined],
    ['maker:input:steer', { touchUserSend: true }],
    ['maker:input:steer', { removeFromQueue: false }],
  ])('uploads a new local HTML attachment for %s with %j', async (channel, opts) => {
    const localPath = path.resolve('controller-files', 'report.html');
    const payload = buildUserMessageAttachmentPayload([{
      id: 'html',
      name: 'report.html',
      path: localPath,
      size: 42,
      ext: '.html',
      category: 'text',
      mimeType: 'text/html',
    }]);
    uploadLocalFile.mockResolvedValue({
      key: 'cindy/device-link/u/report.html',
      size: 42,
      contentType: 'text/html',
      sha256: SHA256,
    });
    const item = {
      clientId: 'new-html',
      files: payload.serializedFiles,
      persistedContent: JSON.stringify({ text: 'read this', files: payload.persistFileRefs }),
    };

    const out = await rewriteOutboundMedia(channel, ['sess', item, opts]);
    const rewritten = out[1] as typeof item;
    const ref = rewritten.files![0].path;
    expect(uploadLocalFile).toHaveBeenCalledExactlyOnceWith(localPath, { contentType: 'text/html' });
    expect(parseAttachmentOssRef(ref)).toMatchObject({
      originalName: 'report.html',
      mimeType: 'text/html',
      size: 42,
      sha256: SHA256,
    });
    expect(JSON.parse(rewritten.persistedContent).files[0].path).toBe(ref);
    expect(item.files![0].path).toBe(localPath);
  });

  it.each([
    ['cached HTML', 'xdt-image://sess/report.html', 'report.html', 'text/html'],
    ['absolute PDF path', undefined, 'report.pdf', 'application/pdf'],
    ['media blob', `cindy-media://blobs/${SHA256}.png`, 'picture.png', 'image/png'],
  ])('preserves host-owned %s when sending an existing queue item', async (_label, url, name, mimeType) => {
    const hostPath = `/remote/cache/sess/${name}`;
    const item = {
      clientId: 'already-queued',
      text: 'read this',
      files: [{ name, path: hostPath, ...(url ? { url } : {}), mimeType }],
      persistedContent: JSON.stringify({ text: 'read this', files: [{ name, path: hostPath }] }),
    };
    const args = ['sess', item, { removeFromQueue: true, expectedClearBoundaryMs: null }];
    resolveSafe.mockReturnValue({ absPath: path.resolve('missing-controller-cache', name), mimeType });
    uploadLocalFile.mockRejectedValue(new Error('ENOENT: host attachment is not on the controller'));

    const out = await rewriteOutboundMedia('maker:input:steer', args);

    expect(out).toEqual(args);
    expect(out[1]).toBe(item);
    expect(resolveSafe).not.toHaveBeenCalled();
    expect(uploadLocalFile).not.toHaveBeenCalled();
    expect(uploadBuffer).not.toHaveBeenCalled();
  });

  it('item.files[] 上传 + url/path 变引用、base64 清掉(buildMakerUserMessage 取 url)', async () => {
    const out = await rewriteOutboundMedia('maker:input:enqueue', [
      'sess',
      {
        text: 'hi',
        files: [
          {
            id: '1',
            name: 'a.png',
            category: 'image',
            mimeType: 'image/png',
            base64: Buffer.from([9]).toString('base64'),
          },
        ],
      },
    ]);
    expect(uploadBuffer).toHaveBeenCalled();
    const f = (out[1] as { files: Array<{ url?: string; base64?: string }> }).files[0];
    expect(isAttachmentOssRef(f.url!)).toBe(true);
    expect(f.base64).toBeUndefined();
  });

  it('enqueue 无 files → 原样', async () => {
    const item = { text: 'hi' };
    const out = await rewriteOutboundMedia('maker:input:enqueue', ['sess', item]);
    expect(out[1]).toBe(item);
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('maker:input:steer 同 enqueue 形态(steer 带附件也必须改写)', async () => {
    const out = await rewriteOutboundMedia('maker:input:steer', [
      'sess',
      {
        text: 'hi',
        files: [
          { id: '1', name: 'a.png', category: 'image', mimeType: 'image/png', path: '/abs/a.png' },
        ],
      },
    ]);
    expect(uploadLocalFile).toHaveBeenCalledWith('/abs/a.png', { contentType: 'image/png' });
    const f = (out[1] as { files: Array<{ url?: string }> }).files[0];
    expect(isAttachmentOssRef(f.url!)).toBe(true);
  });
});

describe('rewriteOutboundMedia — 失败传播', () => {
  it('上传失败 → 抛错(handleInvoke 转 MEDIA_TRANSFER_FAILED,整条不发)', async () => {
    uploadLocalFile.mockRejectedValue(new Error('OSS PUT 失败 (403)'));
    await expect(
      rewriteOutboundMedia('maker:send', [
        'sess',
        { type: 'user', content: [{ type: 'image', path: '/abs/a.png' }] },
      ]),
    ).rejects.toThrow(/OSS PUT/);
  });

  it('clipboard 占位 → 抛错', async () => {
    await expect(
      rewriteOutboundMedia('maker:send', [
        'sess',
        { type: 'user', content: [{ type: 'image', path: 'clipboard://paste-1' }] },
      ]),
    ).rejects.toThrow(/clipboard/);
  });
});

describe('rewriteOutboundMedia — 有界并发、单飞去重与权限弹窗串行', () => {

  it.each([false, true])('已知大小的小文件无需等待慢盘探测，取消后不启动迟到的文件 (cancel=%s)', async cancel => {
    const gate = Promise.withResolvers<void>();
    const slow = '/slow/first.bin';
    const small = '/batch/second.txt';
    const controller = new AbortController();
    const stat = vi.spyOn(fsp, 'stat').mockImplementationOnce(async () => {
      await gate.promise;
      return { size: __testing.LARGE_UPLOAD_BYTES + 1 } as Awaited<ReturnType<typeof fsp.stat>>;
    });
    uploadLocalFile.mockImplementation(async (file: string) => ({
      key: `cindy/device-link/u/${path.basename(file)}`, size: 5, contentType: 'text/plain', sha256: SHA256,
    }));
    const pending = withSourceFileAccessRecovery(
      { signal: controller.signal, selectFile: async () => null, assertCurrent: () => {} },
      () => __testing.rewriteQueued({ files: [{ path: slow }, { path: small, size: 5 }] }),
    );
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(stat).toHaveBeenCalledWith(slow);
      expect(uploadLocalFile.mock.calls.map(([file]) => file)).toEqual([small]);
      if (cancel) {
        controller.abort(new Error('cancel batch'));
        await expect(pending).rejects.toThrow('cancel batch');
        expect(removeRemote).toHaveBeenCalledExactlyOnceWith('cindy/device-link/u/second.txt');
        gate.resolve();
        await new Promise(resolve => setImmediate(resolve));
        expect(uploadLocalFile).toHaveBeenCalledTimes(1);
      } else {
        gate.resolve();
        const result = await pending as { files: { path: string }[] };
        expect(result.files.map(file => parseAttachmentOssRef(file.path)?.ossKey)).toEqual([
          'cindy/device-link/u/first.bin', 'cindy/device-link/u/second.txt',
        ]);
      }
    } finally {
      gate.resolve();
      await pending.catch(() => undefined);
      stat.mockRestore();
    }
  });

  it('多附件并发上传上限为 4 且输出严格保持原顺序', async () => {
    const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
    let active = 0;
    let maxActive = 0;
    const started: string[] = [];
    uploadLocalFile.mockImplementation(async (file: string) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      started.push(file);
      const gate = Promise.withResolvers<void>();
      gates.set(file, gate);
      try {
        await gate.promise;
        return { key: `cindy/device-link/u/${path.basename(file)}`, size: 10, contentType: 'text/plain', sha256: SHA256 };
      } finally {
        active -= 1;
      }
    });

    const content = Array.from({ length: 6 }, (_, i) => ({
      type: 'file',
      path: `/batch/file-${i}.txt`,
      mimeType: 'text/plain',
    }));
    const pending = rewriteOutboundMedia('maker:send', ['sess', { type: 'user', content }]);
    await vi.waitFor(() => expect(started).toHaveLength(4));
    expect(maxActive).toBe(__testing.MAX_CONCURRENT_UPLOADS);

    gates.get('/batch/file-3.txt')!.resolve();
    gates.get('/batch/file-1.txt')!.resolve();
    await vi.waitFor(() => expect(started).toHaveLength(6));
    expect(maxActive).toBe(__testing.MAX_CONCURRENT_UPLOADS);

    gates.get('/batch/file-5.txt')!.resolve();
    gates.get('/batch/file-2.txt')!.resolve();
    gates.get('/batch/file-4.txt')!.resolve();
    gates.get('/batch/file-0.txt')!.resolve();

    const out = await pending;
    const blocks = (out[1] as { content: Array<{ path: string }> }).content;
    expect(blocks.map((b) => parseAttachmentOssRef(b.path)?.ossKey)).toEqual([
      'cindy/device-link/u/file-0.txt',
      'cindy/device-link/u/file-1.txt',
      'cindy/device-link/u/file-2.txt',
      'cindy/device-link/u/file-3.txt',
      'cindy/device-link/u/file-4.txt',
      'cindy/device-link/u/file-5.txt',
    ]);
  });

  it('超过 10 MiB 的大文件独立限流为 2 且不阻塞排在后面的小文件并行', async () => {
    const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
    const started: string[] = [];
    uploadLocalFile.mockImplementation(async (file: string) => {
      started.push(file);
      const gate = Promise.withResolvers<void>();
      gates.set(file, gate);
      await gate.promise;
      return { key: `cindy/device-link/u/${path.basename(file)}`, size: 10, contentType: 'application/octet-stream', sha256: SHA256 };
    });

    const largeSize = __testing.LARGE_UPLOAD_BYTES + 1;
    const item = {
      files: [
        { path: '/batch/large-1.bin', size: largeSize, mimeType: 'application/octet-stream' },
        { path: '/batch/large-2.bin', size: largeSize, mimeType: 'application/octet-stream' },
        { path: '/batch/large-3.bin', size: largeSize, mimeType: 'application/octet-stream' },
        { path: '/batch/small-1.png', size: 1024, mimeType: 'image/png' },
        { path: '/batch/small-2.png', size: 1024, mimeType: 'image/png' },
      ],
    };

    const pending = rewriteOutboundMedia('maker:input:enqueue', ['sess', item]);
    await vi.waitFor(() => expect(started).toHaveLength(4));
    expect(started).toEqual([
      '/batch/large-1.bin',
      '/batch/large-2.bin',
      '/batch/small-1.png',
      '/batch/small-2.png',
    ]);

    gates.get('/batch/small-1.png')!.resolve();
    gates.get('/batch/small-2.png')!.resolve();
    await Promise.resolve();
    expect(started).toHaveLength(4);

    gates.get('/batch/large-1.bin')!.resolve();
    await vi.waitFor(() => expect(started).toHaveLength(5));
    expect(started[4]).toBe('/batch/large-3.bin');

    gates.get('/batch/large-2.bin')!.resolve();
    gates.get('/batch/large-3.bin')!.resolve();
    const out = await pending;
    const files = (out[1] as { files: Array<{ path: string }> }).files;
    expect(files.map((f) => parseAttachmentOssRef(f.path)?.ossKey)).toEqual([
      'cindy/device-link/u/large-1.bin',
      'cindy/device-link/u/large-2.bin',
      'cindy/device-link/u/large-3.bin',
      'cindy/device-link/u/small-1.png',
      'cindy/device-link/u/small-2.png',
    ]);
  });

  it('同批次重复引用同一附件走单飞去重且 persistedContent 统一改写', async () => {
    const gate = Promise.withResolvers<void>();
    uploadLocalFile.mockImplementation(async (file: string) => {
      await gate.promise;
      return { key: `cindy/device-link/u/${path.basename(file)}`, size: 12, contentType: 'image/png', sha256: SHA256 };
    });

    const item = {
      files: [
        { path: '/dup/shared.png', mimeType: 'image/png' },
        { path: '/dup/other.png', mimeType: 'image/png' },
        { path: '/dup/shared.png', mimeType: 'image/png' },
      ],
      persistedContent: JSON.stringify({
        text: 'dup',
        files: [{ path: '/dup/shared.png' }, { path: '/dup/other.png' }],
      }),
    };

    const pending = rewriteOutboundMedia('maker:input:enqueue', ['sess', item]);
    await vi.waitFor(() => expect(uploadLocalFile).toHaveBeenCalledTimes(2));
    gate.resolve();
    const out = await pending;
    const rewritten = out[1] as { files: Array<{ path: string }>; persistedContent: string };
    expect(uploadLocalFile).toHaveBeenCalledTimes(2);
    expect(rewritten.files[0].path).toBe(rewritten.files[2].path);
    expect(rewritten.files[0].path).not.toBe(rewritten.files[1].path);
    const persisted = JSON.parse(rewritten.persistedContent) as { files: Array<{ path: string }> };
    expect(persisted.files[0].path).toBe(rewritten.files[0].path);
    expect(persisted.files[1].path).toBe(rewritten.files[1].path);
  });

  it('并发批次任一附件失败时中止兄弟上传、清理已上传对象且不启动剩余排队项', async () => {
    let siblingAborted = false;
    const allSlotsFilled = Promise.withResolvers<void>();
    const failGate = Promise.withResolvers<void>();
    const started: string[] = [];
    let waitingSiblings = 0;
    uploadLocalFile.mockImplementation(async (file: string, opts?: { signal?: AbortSignal }) => {
      started.push(file);
      if (file === '/fail/a.txt') {
        return { key: 'uploaded-a', size: 1, contentType: 'text/plain', sha256: SHA256 };
      }
      if (file === '/fail/b.txt') {
        await failGate.promise;
        throw new Error('network boom');
      }
      if (file === '/fail/c.txt' || file === '/fail/d.txt' || file === '/fail/e.txt') {
        waitingSiblings += 1;
        if (waitingSiblings === 3 && started.includes('/fail/b.txt')) allSlotsFilled.resolve();
        await new Promise<void>((_, reject) => {
          const onAbort = () => {
            siblingAborted = true;
            reject(new Error('UPLOAD_CANCELLED'));
          };
          if (opts?.signal?.aborted) onAbort();
          else opts?.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      return { key: `uploaded-${path.basename(file)}`, size: 1, contentType: 'text/plain', sha256: SHA256 };
    });

    const content = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => ({
      type: 'file',
      path: `/fail/${name}.txt`,
      size: 1,
    }));

    const pending = withSourceFileAccessRecovery(
      { selectFile: async () => null, assertCurrent: () => {} },
      () => rewriteOutboundMedia('maker:send', ['sess', { type: 'user', content }]),
    );
    await allSlotsFilled.promise;
    failGate.resolve();
    await expect(pending).rejects.toThrow('network boom');
    expect(siblingAborted).toBe(true);
    expect(started).not.toContain('/fail/f.txt');
    expect(removeRemote).toHaveBeenCalledExactlyOnceWith('uploaded-a');
  });

  it('并发批次多个附件同时遇到权限错误时串行弹出授权框，首个取消后不再弹出第二个', async () => {
    const first = '/private/denied-1.pdf';
    const second = '/private/denied-2.pdf';
    const granted = new Set<string>();
    uploadLocalFile.mockImplementation(async (file: string) => {
      if (!granted.has(file)) {
        throw Object.assign(new Error('denied'), { code: 'EPERM', syscall: 'open', path: file });
      }
      return { key: `cindy/device-link/u/${path.basename(file)}`, size: 5, contentType: 'application/pdf', sha256: SHA256 };
    });

    let activeDialogs = 0;
    let maxDialogs = 0;
    const dialogGates = new Map<string, ReturnType<typeof Promise.withResolvers<string | null>>>();
    const prompted: string[] = [];
    const selectFile = vi.fn(async (source: string) => {
      activeDialogs += 1;
      maxDialogs = Math.max(maxDialogs, activeDialogs);
      prompted.push(source);
      const gate = Promise.withResolvers<string | null>();
      dialogGates.set(source, gate);
      try {
        const chosen = await gate.promise;
        if (chosen) granted.add(chosen);
        return chosen;
      } finally {
        activeDialogs -= 1;
      }
    });

    const approved = withSourceFileAccessRecovery(
      { selectFile, assertCurrent: () => {} },
      () => rewriteOutboundMedia('maker:send', ['sess', {
        type: 'user',
        content: [{ type: 'file', path: first }, { type: 'file', path: second }],
      }]),
    );
    await vi.waitFor(() => expect(prompted).toHaveLength(1));
    expect(maxDialogs).toBe(1);
    const firstPrompted = prompted[0]!;
    dialogGates.get(firstPrompted)!.resolve(firstPrompted);
    await vi.waitFor(() => expect(prompted).toHaveLength(2));
    expect(maxDialogs).toBe(1);
    const secondPrompted = prompted[1]!;
    dialogGates.get(secondPrompted)!.resolve(secondPrompted);
    await expect(approved).resolves.toBeDefined();
    expect(selectFile).toHaveBeenCalledTimes(2);

    granted.clear();
    selectFile.mockClear();
    prompted.length = 0;
    dialogGates.clear();
    const cancelled = withSourceFileAccessRecovery(
      { selectFile, assertCurrent: () => {} },
      () => rewriteOutboundMedia('maker:send', ['sess', {
        type: 'user',
        content: [{ type: 'file', path: first }, { type: 'file', path: second }],
      }]),
    );
    await vi.waitFor(() => expect(prompted).toHaveLength(1));
    dialogGates.get(prompted[0]!)!.resolve(null);
    await expect(cancelled).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_ACCESS_DENIED' });
    expect(selectFile).toHaveBeenCalledTimes(1);
  });

  it('同批次不同 sourceRefKey 指向同一文件时并发遇 EPERM 只弹一次授权框且两个附件都成功上传', async () => {
    const absPath = '/private/cache/shared-photo.png';
    const xdtUrl = 'xdt-image://shared-photo.png';
    resolveSafe.mockReturnValue({ absPath, mimeType: 'image/png' });
    let authorized = false;
    const bothFailedFirstRead = Promise.withResolvers<void>();
    let failedAttempts = 0;
    uploadLocalFile.mockImplementation(async (file: string) => {
      if (!authorized) {
        failedAttempts += 1;
        if (failedAttempts === 2) bothFailedFirstRead.resolve();
        throw Object.assign(new Error('denied'), { code: 'EPERM', syscall: 'open', path: file });
      }
      return { key: 'cindy/device-link/u/shared-photo.png', size: 12, contentType: 'image/png', sha256: SHA256 };
    });

    const dialog = Promise.withResolvers<string | null>();
    const selectFile = vi.fn(async () => {
      const chosen = await dialog.promise;
      if (chosen) authorized = true;
      return chosen;
    });

    const pending = withSourceFileAccessRecovery(
      { selectFile, assertCurrent: () => {} },
      () => rewriteOutboundMedia('maker:send', ['sess', {
        type: 'user',
        content: [
          { type: 'image', url: xdtUrl, mimeType: 'image/png', size: 12 },
          { type: 'file', path: absPath, size: 12 },
        ],
      }]),
    );

    await bothFailedFirstRead.promise;
    await vi.waitFor(() => expect(selectFile).toHaveBeenCalledTimes(1));
    dialog.resolve(absPath);

    const rewritten = await pending as [string, { content: Array<{ path?: string }> }];
    expect(selectFile).toHaveBeenCalledTimes(1);
    expect(parseAttachmentOssRef(rewritten[1].content[0]?.path ?? '')?.ossKey).toBe('cindy/device-link/u/shared-photo.png');
    expect(parseAttachmentOssRef(rewritten[1].content[1]?.path ?? '')?.ossKey).toBe('cindy/device-link/u/shared-photo.png');
  });

  it('同批次兄弟附件失败时立即中断挂起的授权弹窗并清理已上传对象', async () => {
    const okFile = '/private/batch/ok.bin';
    const protectedFile = '/private/batch/protected.bin';
    const missingFile = '/private/batch/missing.bin';
    const dialog = Promise.withResolvers<string | null>();
    const missingGate = Promise.withResolvers<void>();
    const selectFile = vi.fn(async () => dialog.promise);
    const missingError = Object.assign(new Error('ENOENT: missing'), { code: 'ENOENT', syscall: 'stat', path: missingFile });

    uploadLocalFile.mockImplementation(async (file: string) => {
      if (file === okFile) {
        return { key: 'cindy/device-link/u/ok.bin', size: 10, contentType: 'application/octet-stream', sha256: SHA256 };
      }
      if (file === protectedFile) {
        throw Object.assign(new Error('denied'), { code: 'EPERM', syscall: 'open', path: file });
      }
      await missingGate.promise;
      throw missingError;
    });

    const pending = withSourceFileAccessRecovery(
      { selectFile, assertCurrent: () => {} },
      () => rewriteOutboundMedia('maker:send', ['sess', {
        type: 'user',
        content: [
          { type: 'file', path: okFile, size: 10 },
          { type: 'file', path: protectedFile, size: 10 },
          { type: 'file', path: missingFile, size: 10 },
        ],
      }]),
    );

    await vi.waitFor(() => expect(selectFile).toHaveBeenCalledTimes(1));
    missingGate.resolve();
    await expect(pending).rejects.toBe(missingError);
    expect(removeRemote).toHaveBeenCalledWith('cindy/device-link/u/ok.bin');

    dialog.resolve(null);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});

describe('rewriteOutboundMedia — upload failure diagnostics', () => {
  const recordedFailures = () => {
    const recorder = vi.fn();
    setStructuredDiagnosticRecorder(recorder);
    return () => recorder.mock.calls.map(([event]) => event).filter((event) => event.category === 'media-error');
  };

  afterEach(() => setStructuredDiagnosticRecorder(null));

  const waitingForAbort = (opts?: { signal?: AbortSignal }) => new Promise<never>((_, reject) => {
    opts?.signal?.addEventListener('abort', () => reject(new Error('UPLOAD_CANCELLED')), { once: true });
  });

  it('keeps one event per failed upload and tags the siblings cancelled by the first failure', async () => {
    const failures = recordedFailures();
    const siblingsWaiting = Promise.withResolvers<void>();
    const failGate = Promise.withResolvers<void>();
    let waiting = 0;
    uploadLocalFile.mockImplementation(async (file: string, opts?: { signal?: AbortSignal }) => {
      if (file === '/batch/root.txt') {
        await failGate.promise;
        throw new Error('network boom');
      }
      if (++waiting === 3) siblingsWaiting.resolve();
      return waitingForAbort(opts);
    });
    const content = ['root', 'b', 'c', 'd'].map((name) => ({ type: 'file', path: `/batch/${name}.txt`, size: 1 }));

    const pending = withSourceFileAccessRecovery(
      { selectFile: async () => null, assertCurrent: () => {} },
      () => rewriteOutboundMedia('maker:send', ['sess', { type: 'user', content }]),
    );
    await siblingsWaiting.promise;
    failGate.resolve();
    await expect(pending).rejects.toThrow('network boom');

    expect(failures()).toHaveLength(4);
    expect(failures().map((event) => event.code)).toEqual(Array(4).fill('UPLOAD_FAILED'));
    expect(failures().map((event) => event.meta.reason).sort()).toEqual([
      'CANCELLED_BY_SIBLING_FAILURE', 'CANCELLED_BY_SIBLING_FAILURE', 'CANCELLED_BY_SIBLING_FAILURE', 'OTHER',
    ]);
    expect(failures().every((event) => event.meta.sizeBucket === '<1MB')).toBe(true);
  });

  it('tags uploads in a batch the sender cancelled', async () => {
    const failures = recordedFailures();
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    let running = 0;
    uploadLocalFile.mockImplementation(async (_file: string, opts?: { signal?: AbortSignal }) => {
      if (++running === 2) started.resolve();
      return waitingForAbort(opts);
    });

    const pending = withSourceFileAccessRecovery({ signal: controller.signal, selectFile: async () => null, assertCurrent: () => {} },
      () => rewriteOutboundMedia('maker:send', ['session', { type: 'user', content: [
        { type: 'file', path: '/sender/a.pdf', size: 1 }, { type: 'file', path: '/sender/b.pdf', size: 1 },
      ] }]));
    await started.promise;
    controller.abort();
    await expect(pending).rejects.toBeDefined();

    expect(failures().map((event) => event.meta.reason)).toEqual(['CANCELLED_BY_SENDER', 'CANCELLED_BY_SENDER']);
  });

  it('records which peer check refused the upload after direct transfer gave up', async () => {
    const failures = recordedFailures();
    const direct = vi.fn(async () => null);
    uploadLocalFile.mockRejectedValueOnce(agentNetMediaPeerUnavailable('PEER_CERT_MISSING'));
    const file = { type: 'file', path: '/private/report.zip', name: 'report.zip', size: 150 * 1024 * 1024 };

    await expect(withPeerAttachmentUpload(direct, () => withSourceFileAccessRecovery(
      { selectFile: async () => null, assertCurrent: () => {} },
      () => rewriteOutboundMedia('maker:send', ['session', { type: 'user', content: [file] }]),
    ))).rejects.toThrow('AGENT_NET_MEDIA_PEER_UNAVAILABLE');

    expect(direct).toHaveBeenCalledOnce();
    expect(failures()).toEqual([expect.objectContaining({
      code: 'UPLOAD_PEER_UNAVAILABLE',
      meta: { service: 'media', uploadKind: 'attachment', mediaType: 'file', source: 'main', reason: 'PEER_CERT_MISSING', sizeBucket: '>100MB' },
    })]);
  });

  it('tags a single upload the sender cancelled', async () => {
    const failures = recordedFailures();
    const controller = new AbortController();
    uploadLocalFile.mockImplementationOnce(async () => { controller.abort(); throw new Error('UPLOAD_CANCELLED'); });

    await expect(withSourceFileAccessRecovery({ signal: controller.signal, selectFile: async () => null, assertCurrent: () => {} },
      () => rewriteOutboundMedia('maker:send', ['session', { type: 'user', content: [{ type: 'file', path: '/cancelled.pdf', size: 1 }] }]),
    )).rejects.toThrow('UPLOAD_CANCELLED');

    expect(failures()).toHaveLength(1);
    expect(failures()[0]).toMatchObject({ code: 'UPLOAD_FAILED', meta: { reason: 'CANCELLED_BY_SENDER' } });
  });

  it.each([
    ['the abort reason itself', (signal: AbortSignal) => signal.reason, 'CANCELLED_BY_SENDER'],
    ['an abort error from somewhere else', () => Object.assign(new Error('aborted'), { name: 'AbortError' }), 'ABORTED'],
  ] as const)('credits the sender only for %s', async (_name, failure, reason) => {
    const failures = recordedFailures();
    const controller = new AbortController();
    uploadLocalFile.mockImplementationOnce(async () => { controller.abort(); throw failure(controller.signal); });

    await expect(withSourceFileAccessRecovery({ signal: controller.signal, selectFile: async () => null, assertCurrent: () => {} },
      () => rewriteOutboundMedia('maker:send', ['session', { type: 'user', content: [{ type: 'file', path: '/aborted.pdf', size: 1 }] }]),
    )).rejects.toBeDefined();

    expect(failures()).toHaveLength(1);
    expect(failures()[0].meta.reason).toBe(reason);
  });

  it('does not credit the sender with a peer cancellation that can also come from a stale connection', async () => {
    const failures = recordedFailures();
    const controller = new AbortController();
    uploadLocalFile.mockImplementationOnce(async () => { controller.abort(); throw new Error('FILE_PEER_CANCELLED'); });

    await expect(withSourceFileAccessRecovery({ signal: controller.signal, selectFile: async () => null, assertCurrent: () => {} },
      () => rewriteOutboundMedia('maker:send', ['session', { type: 'user', content: [{ type: 'file', path: '/stale.pdf', size: 1 }] }]),
    )).rejects.toThrow('FILE_PEER_CANCELLED');

    expect(failures()).toHaveLength(1);
    expect(failures()[0].meta.reason).toBe('FILE_PEER_CANCELLED');
  });

  it('does not call a cancellation-shaped error a cancellation when nobody cancelled', async () => {
    const failures = recordedFailures();
    uploadLocalFile.mockRejectedValueOnce(new Error('UPLOAD_CANCELLED'));

    await expect(withSourceFileAccessRecovery({ signal: new AbortController().signal, selectFile: async () => null, assertCurrent: () => {} },
      () => rewriteOutboundMedia('maker:send', ['session', { type: 'user', content: [{ type: 'file', path: '/unexpected.pdf' }] }]),
    )).rejects.toThrow('UPLOAD_CANCELLED');

    expect(failures()).toHaveLength(1);
    expect(failures()[0].meta.reason).toBe('UPLOAD_CANCELLED');
  });

  it('records synchronously without reading the file when the sender gave no size', async () => {
    const failures = recordedFailures();
    const stat = vi.spyOn(fsp, 'stat');
    try {
      uploadLocalFile.mockRejectedValueOnce(Object.assign(new Error('OSS upload failed'), { name: 'OssPutNetworkUnavailableError' }));

      await expect(withSourceFileAccessRecovery({ selectFile: async () => null, assertCurrent: () => {} },
        () => rewriteOutboundMedia('maker:send', ['session', { type: 'user', content: [{ type: 'file', path: '/clip.mov' }] }]),
      )).rejects.toThrow('OSS upload failed');

      expect(failures()).toHaveLength(1);
      expect(failures()[0].meta).toMatchObject({ reason: 'OSS_NETWORK_UNAVAILABLE' });
      expect(failures()[0].meta).not.toHaveProperty('sizeBucket');
      expect(stat).not.toHaveBeenCalled();
      expect(JSON.stringify(failures()[0])).not.toContain('clip.mov');
    } finally {
      stat.mockRestore();
    }
  });

  it('keeps the original error when reading it for the diagnostic throws', async () => {
    const failures = recordedFailures();
    const hostile = {};
    for (const key of ['name', 'code', 'message', 'cause']) {
      Object.defineProperty(hostile, key, { get() { throw new Error('getter exploded'); } });
    }
    const controller = new AbortController();
    uploadBuffer.mockImplementationOnce(async () => { controller.abort(); throw hostile; });

    await expect(withSourceFileAccessRecovery({ signal: controller.signal, selectFile: async () => null, assertCurrent: () => {} },
      () => rewriteOutboundMedia('maker:send', ['session', { type: 'user', content: [{ type: 'file', base64: 'aGk=', mimeType: 'text/plain' }] }]),
    )).rejects.toBe(hostile);

    expect(failures()).toHaveLength(1);
    expect(failures()[0].meta.reason).toBe('OTHER');
  });
});
