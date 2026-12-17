import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeTurnEnd, parseHookMessage, serializeHookMessage, TELEGRAM_UPLOAD_CHUNK,
  TELEGRAM_UPLOAD_LIMIT } from '@cindy/slack-hook-protocol';
import { expect, it, vi } from 'vitest';
import { createTelegramUpload } from '../telegramUpload';
import { collectOutboundAttachments } from '../outbound';

it('retries only the missing acknowledgement and reports acknowledged progress', async () => {
  const offsets: number[] = [];
  const progress = vi.fn();
  const ids = new Set<string>();
  const requests = new Set<string>();
  const upload = createTelegramUpload(async (_, frame) => {
    expect(frame.toString('utf8', 0, 4)).toBe('CTG1');
    requests.add(frame.toString('utf8', 4, 40));
    ids.add(frame.toString('utf8', 40, 76));
    offsets.push(frame.readUInt32BE(80));
    expect(frame.at(-1)).toBe(42);
    return offsets.length === 2 ? 'retry' : 'ok';
  });
  const id = await upload(Buffer.alloc(TELEGRAM_UPLOAD_CHUNK + 3, 42), progress);
  expect(ids).toEqual(new Set([id]));
  expect(requests.size).toBe(3);
  expect(offsets).toEqual([0, TELEGRAM_UPLOAD_CHUNK, TELEGRAM_UPLOAD_CHUNK]);
  expect(progress.mock.calls).toEqual([[99], [100]]);
});

it('checks cancellation before reading the next chunk', async () => {
  const abort = new AbortController();
  const send = vi.fn(async () => { abort.abort(); return 'ok' as const; });
  await expect(createTelegramUpload(send)(Buffer.alloc(TELEGRAM_UPLOAD_CHUNK + 1), undefined,
    () => abort.signal.throwIfAborted())).rejects.toThrow();
  expect(send).toHaveBeenCalledOnce();
});

it('delivers 50 MiB originals and more than 16 attachments without embedding them in turn.end', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg clips '));
  try {
    const links: string[] = [];
    for (let i = 0; i < 20; i++) {
      const file = path.join(dir, i + (i < 10 ? '.mp4' : '.zip'));
      await writeFile(file, 'sample');
      if (i === 0 || i === 19) await truncate(file, TELEGRAM_UPLOAD_LIMIT + (i === 19 ? 1 : 0));
      links.push('[' + i + '](' + pathToFileURL(file).href.replace('file:', 'xdt-file:') + ')');
    }
    const progress = vi.fn();
    let bytes = 0;
    const upload = createTelegramUpload(async (_, frame) => {
      bytes += frame.length - 84;
      return 'ok';
    });
    const result = await collectOutboundAttachments([...links, links[0]].join('\n'), [], {
      log: { warn: vi.fn() }, provider: 'telegram', allowedFileRoots: [dir],
      resolveImageUrl: () => { throw new Error(); },
      uploadProgress: progress,
      uploadTelegram: (file, report) => String(file).endsWith(path.sep + '4.mp4')
        ? Promise.reject(new Error('failed')) : upload(file, report),
    });
    expect(bytes).toBe(TELEGRAM_UPLOAD_LIMIT + 17 * 6);
    expect(result.attachments).toHaveLength(18);
    expect(result.skipped).toBe(2);
    expect(result.text).toContain('19 (over 50 MB)');
    expect(result.text).toContain('4');
    expect(result.text).not.toContain(dir);
    expect(progress).toHaveBeenCalledWith(expect.stringContaining('100%'));
    const frame = makeTurnEnd({ requestId: randomUUID(), externalKey: 'telegram:dm:bot:user:g0', sessionId: 'session',
      status: 'ok', finalText: result.text, errorMessage: null, usage: { durationMs: 1 }, attachments: result.attachments });
    const wire = serializeHookMessage(frame);
    expect(wire.length).toBeLessThan(4096);
    expect(parseHookMessage(wire).ok).toBe(true);
    result.attachments[0].telegramUploadId = '../invalid';
    expect(parseHookMessage(serializeHookMessage(frame)).ok).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps final media in order across link styles, skips drafts and continues past failed audio', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg mixed '));
  try {
    const files = ['clip.mp4', 'mix.m4a', 'poster.png', 'broken.wav', 'robot.glb', 'cover.jpg', 'notes.txt'];
    for (const name of files) await writeFile(path.join(dir, name), name);
    const notes = pathToFileURL(path.join(dir, 'notes.txt')).href.replace('file:', 'xdt-file:');
    const text = [
      '[成片](cindy-media://blobs/clip.mp4)', '[配乐][mix]', '![海报](cindy-media://blobs/poster.png)',
      '[下载](cindy-media://blobs/mix.m4a)', '[录音](cindy-media://blobs/broken.wav)', '[说明](' + notes + ')',
      '[模型](cindy-media://blobs/robot.glb)', '[封面](cindy-media://blobs/cover.jpg)',
      '', '[mix]: cindy-media://blobs/mix.m4a',
    ].join('\n');
    const upload = vi.fn(async (file: string | Buffer) => {
      if (String(file).endsWith('broken.wav')) throw new Error('failed');
      return randomUUID();
    });
    const resolve = vi.fn((url: string) => ({ absPath: path.join(dir, path.basename(url)) }));
    const result = await collectOutboundAttachments(text, [path.join(dir, 'extra.mp3')], {
      refScanText: '[草稿](cindy-media://blobs/demo.mp3)\n![预览](cindy-media://blobs/draft.mp4)\n' + text,
      provider: 'telegram', log: { warn: vi.fn() }, allowedFileRoots: [dir],
      resolveImageUrl: resolve, uploadTelegram: upload,
    });
    expect(result.attachments.map(a => a.name)).toEqual(['clip.mp4', 'mix.m4a', 'poster.png', 'notes.txt', 'robot.glb', 'cover.jpg']);
    expect(result.attachments[1]).toMatchObject({ mimeType: 'audio/mp4', dataBase64: '', telegramUploadId: expect.any(String) });
    expect(result.attachments[4].mimeType).toBe('model/gltf-binary');
    expect(upload).toHaveBeenCalledTimes(5);
    expect(resolve).not.toHaveBeenCalledWith('cindy-media://blobs/draft.mp4');
    expect(result.skipped).toBe(1);
    expect(result.text).toContain('(录音)');
    expect(result.text).not.toContain('cindy-media://');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
