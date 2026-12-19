import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { TELEGRAM_LOCAL_LIMIT, TELEGRAM_UPLOAD_CHUNK, makeTaskDispatch, parseHookMessage, serializeHookMessage } from '@cindy/slack-hook-protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAttachmentUpload } from '../attachmentUpload';
import { createTelegramDownload } from '../telegramDownloadCore';
import { buildHookPromptNote, collectOutboundAttachments } from '../outbound';

let dir: string;

beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'cindy-download-')); });
afterEach(async () => { await rm(dir, { force: true, recursive: true }); });

it('packs uneven source fragments into bounded CTG1 chunks and verifies before submission', async () => {
  const frames: number[] = [];
  const upload = createAttachmentUpload(async (_, frame) => {
    expect(frame.subarray(0, 4).toString()).toBe('CTG1');
    frames.push(frame.length - 84);
    return 'ok';
  }, 'telegram', TELEGRAM_LOCAL_LIMIT);
  const source = {
    length: TELEGRAM_UPLOAD_CHUNK + 5,
    open: () => new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(Buffer.alloc(6));
      controller.enqueue(Buffer.alloc(TELEGRAM_UPLOAD_CHUNK - 1));
      controller.close();
    } }),
    verify: vi.fn(),
  };
  await upload(source);
  expect(frames).toEqual([TELEGRAM_UPLOAD_CHUNK, 5]);
  expect(source.verify).toHaveBeenCalledOnce();
  await expect(upload({ ...source, length: TELEGRAM_LOCAL_LIMIT + 1 })).rejects.toThrow('UPLOAD_SIZE');
  await expect(upload({ ...source, verify: () => { throw new Error('changed'); } })).rejects.toThrow('changed');
  expect(buildHookPromptNote('telegram', true, upload.maxBytes)).toContain('2,000 MB');
  expect(buildHookPromptNote('telegram', true)).toContain('50 MiB');
});

it('does not return a sendable id when the server digest is missing or incorrect', async () => {
  const file = path.join(dir, 'sample.bin');
  await writeFile(file, '');
  await truncate(file, 50 * 1024 ** 2 + 1);
  for (const ack of ['ok', { sha256: 'unmatched' }] as const) {
    const upload = createAttachmentUpload(async () => ack, 'telegram', TELEGRAM_LOCAL_LIMIT);
    await expect(upload(file)).rejects.toThrow('UPLOAD_CHECKSUM');
  }
});

it('stops a slow large upload before starting another chunk after the deadline', async () => {
  const file = path.join(dir, 'slow.bin');
  await writeFile(file, '');
  await truncate(file, 50 * 1024 ** 2 + 1);
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    const send = vi.fn(async () => {
      clock.mockReturnValue(now + 60 * 60_000);
      return 'ok' as const;
    });
    await expect(createAttachmentUpload(send, 'telegram', TELEGRAM_LOCAL_LIMIT)(file)).rejects.toThrow('UPLOAD_TIMEOUT');
    expect(send).toHaveBeenCalledOnce();
  } finally {
    clock.mockRestore();
  }
});

it('sends a maximum-size original by reference only after the server opts in', async () => {
  const file = path.join(dir, 'large.zip');
  await writeFile(file, '');
  await truncate(file, TELEGRAM_LOCAL_LIMIT);
  const link = '[original](' + pathToFileURL(file).href.replace('file:', 'xdt-file:') + ')';
  const id = randomUUID();
  const send = vi.fn(async () => id);
  const run = (maxBytes?: number) => collectOutboundAttachments(link, [], {
    log: { warn: vi.fn() }, provider: 'telegram', allowedFileRoots: [dir],
    resolveImageUrl: () => { throw new Error(); }, uploadAttachment: Object.assign(send, { maxBytes }),
  });
  expect((await run()).skipped).toBe(1);
  expect(send).not.toHaveBeenCalled();
  expect((await run(TELEGRAM_LOCAL_LIMIT)).attachments).toEqual([
    expect.objectContaining({ telegramUploadId: id, dataBase64: '' }),
  ]);
  expect(send).toHaveBeenCalledOnce();
  await truncate(file, TELEGRAM_LOCAL_LIMIT + 1);
  expect((await run(TELEGRAM_LOCAL_LIMIT)).skipped).toBe(1);
  expect(send).toHaveBeenCalledOnce();
});

it('validates the task origin, size and exclusivity of a Telegram reference', () => {
  const ref = { id: randomUUID(), size: TELEGRAM_LOCAL_LIMIT };
  const parse = (im: 'telegram' | 'slack', size: number, dataBase64 = '') => parseHookMessage(serializeHookMessage(makeTaskDispatch({
    requestId: 'sample', externalKey: 'chat', workspace: 'demo', prompt: 'check', source: { im },
    attachments: [{ name: 'a.zip', mimeType: 'application/zip', dataBase64, telegramDownload: { ...ref, size } }],
  })));
  expect(parse('telegram', ref.size).ok).toBe(true);
  expect(parse('telegram', ref.size + 1).ok).toBe(false);
  expect(parse('telegram', ref.size, 'YWJj').ok).toBe(false);
  expect(parse('slack', ref.size).ok).toBe(false);
});

it('writes a verified attachment once without exposing the download location to the task', async () => {
  const bytes = Buffer.from('example');
  const ref = { id: randomUUID(), size: bytes.length };
  const target = path.join(dir, 'file.bin');
  const reader = createTelegramDownload('wss://hook.test/prefix/ws', async () => randomUUID(), () => true, async (url, init) => {
    expect(String(url)).toBe('https://hook.test/prefix/telegram/task-file');
    expect(init?.redirect).toBe('error');
    expect(JSON.parse(String(init?.body))).toEqual({ id: ref.id, requestId: 'request' });
    return new Response(bytes, { headers: {
      'content-length': String(bytes.length), 'x-cindy-sha256': createHash('sha256').update(bytes).digest('hex'),
    } });
  });
  await reader('request', ref, target);
  expect(await readFile(target)).toEqual(bytes);
  expect(await readdir(dir)).toEqual(['file.bin']);
});

it('cleans incomplete data and refuses stale connections before opening a request', async () => {
  let current = true;
  const request = vi.fn<typeof fetch>(async () => new Response('ab', {
    headers: { 'content-length': '3', 'x-cindy-sha256': 'invalid' },
  }));
  const reader = createTelegramDownload('wss://hook.test/ws', async () => randomUUID(), () => current, request);
  const ref = { id: randomUUID(), size: 3 };
  await expect(reader('request', ref, path.join(dir, 'a'))).rejects.toThrow('INCOMPLETE');
  current = false;
  await expect(reader('request', ref, path.join(dir, 'a'))).rejects.toThrow('EXPIRED');
  expect(request).toHaveBeenCalledOnce();
  expect(await readdir(dir)).toEqual([]);
});
