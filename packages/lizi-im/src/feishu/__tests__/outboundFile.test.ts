import { movieFixture } from '../../__tests__/movieFixture.js';
import fsSync from 'node:fs';
import { createHash } from 'node:crypto';
import * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFeishuSdk } from '../sdk.js';

beforeAll(async () => {
  await loadFeishuSdk();
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const mocks = vi.hoisted(() => ({
  createFile: vi.fn(),
  createImage: vi.fn(),
  deleteReaction: vi.fn(),
  createMessage: vi.fn(async () => ({ data: { message_id: 'om_sent' } })),
  getMessage: vi.fn(),
  listMessages: vi.fn(),
  replyMessage: vi.fn(),
}));

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class {
    im = {
      v1: {
        message: { create: mocks.createMessage, get: mocks.getMessage, list: mocks.listMessages, reply: mocks.replyMessage },
        messageReaction: { create: vi.fn(), delete: mocks.deleteReaction },
        image: { create: mocks.createImage },
      },
      file: { create: mocks.createFile },
    };
  },
  Domain: { Feishu: 'feishu-domain', Lark: 'lark-domain' },
}));

vi.mock('../ownerGuard.js', () => ({
  firstAllowed: vi.fn(() => 'ou_owner'),
  check: vi.fn(() => true),
}));

vi.mock('../moduleScope.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../moduleScope.js')>()),
  getLog: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import * as outbound from '../outbound.js';
import { createFeishuScope, runInScope } from '../moduleScope.js';
import type { IMHost } from '../../types.js';

const tempDirs: string[] = [];

async function readStream(stream: NodeJS.ReadableStream | Buffer): Promise<string> {
  if (Buffer.isBuffer(stream)) return stream.toString('utf8');
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fileFixture(name: string, content: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-feishu-file-'));
  tempDirs.push(root);
  const absPath = path.join(root, name);
  await fs.writeFile(absPath, content);
  return absPath;
}

function stubWindowsPathHelper(candidate: string, outcome = 'success', onFd?: (fd: number) => void) {
  if (process.platform !== 'win32') return null;
  outbound.setWindowsHandleLoaderForTest(() => null);
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    kill: vi.fn(() => {
      queueMicrotask(() => child.emit('close', null));
      return true;
    }),
  });
  vi.mocked(childProcess.spawn).mockImplementationOnce((_command, _args, options) => {
    onFd?.((options!.stdio as [number, string, string])[0]);
    if (outcome !== 'timeout') {
      queueMicrotask(() => {
        child.stdout.end(Buffer.from(path.win32.toNamespacedPath(candidate), 'utf8'));
        child.emit('close', 0);
      });
    }
    return child as unknown as childProcess.ChildProcess;
  });
  return child;
}

describe('Feishu reaction removal', () => {
  afterEach(() => outbound.unbindClient());

  it('propagates network and business failures, then permits successful cleanup', async () => {
    outbound.bindClient({ appId: 'cli_reaction_test', appSecret: 'secret', service: 'feishu' });
    const networkError = new Error('network unavailable');
    mocks.deleteReaction.mockRejectedValueOnce(networkError)
      .mockResolvedValueOnce({ code: 999, msg: 'rejected' })
      .mockResolvedValueOnce({ code: 0 });
    await expect(outbound.removeReaction('message-id', 'reaction-id')).rejects.toBe(networkError);
    await expect(outbound.removeReaction('message-id', 'reaction-id')).rejects.toThrow('code=999');
    await expect(outbound.removeReaction('message-id', 'reaction-id')).resolves.toBeUndefined();
  });
});

describe('Feishu parent-chat file reuse', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    outbound.unbindClient();
    outbound.bindClient({ appId: 'cli_file_test', appSecret: 'secret', service: 'feishu' });
    mocks.getMessage.mockImplementation(async ({ path: target }) => ({ code: 0, data: { items: [
      { message_id: target.message_id, chat_id: 'oc_original', msg_type: 'file' },
    ] } }));
    mocks.createFile.mockImplementation(
      async ({ data }: { data: { file: NodeJS.ReadableStream } }) => {
        await readStream(data.file);
        return { file_key: 'file-key' };
      },
    );
    mocks.createImage.mockImplementation(
      async ({ data }: { data: { image: NodeJS.ReadableStream } }) => {
        await readStream(data.image);
        return { image_key: 'image-key' };
      },
    );
  });

  afterEach(async () => {
    vi.useRealTimers();
    outbound.setWindowsHandleLoaderForTest(null);
    vi.mocked(childProcess.spawn).mockRestore();
    outbound.unbindClient();
    await Promise.all(
      tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  it('routes only images within the file limit to attachment fallback when too large for a preview', async () => {
    const image = await fileFixture('large.png', '');
    await fs.truncate(image, 10 * 1024 * 1024 + 1);
    await expect(outbound.uploadImage(image)).resolves.toEqual({ asFile: true });
    await fs.truncate(image, 30 * 1024 * 1024);
    await expect(outbound.uploadImage(image)).resolves.toEqual({ asFile: true });
    await fs.truncate(image, 30 * 1024 * 1024 + 1);
    await expect(outbound.uploadImage(image)).resolves.toBeNull();
    expect(mocks.createImage).not.toHaveBeenCalled();
  });

  it.each([
    ['report.txt', undefined],
    ['image.png', undefined],
    ['report.txt', 'om_original'],
    ['image.png', 'om_original'],
  ] as const)('blocks delivery of %s to %s when the caller is revoked during upload', async (filename, replyToMessageId) => {
    const absPath = await fileFixture(filename, 'attachment body');
    stubWindowsPathHelper(fsSync.realpathSync.native(absPath));
    const upload = filename.endsWith('.png') ? mocks.createImage : mocks.createFile;
    let revoked = false;
    upload.mockImplementationOnce(async () => {
      revoked = true;
      return { file_key: 'file-key', image_key: 'image-key' };
    });
    const result = await outbound.sendFile('ou_owner', absPath, filename, {
      ...(replyToMessageId ? { replyToMessageId } : {}),
      assertCurrent: () => { if (revoked) throw new Error('Task stopped during upload'); },
    });
    expect(upload).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ ok: false, reason: 'UPLOAD_FAIL' });
    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(mocks.replyMessage).not.toHaveBeenCalled();
  });

  it.each(['report.txt', 'image.png'])('rejects explicit topic replies before uploading %s to another topic', async filename => {
    const absPath = await fileFixture(filename, 'attachment body');
    stubWindowsPathHelper(fsSync.realpathSync.native(absPath));
    mocks.getMessage.mockResolvedValueOnce({ data: { items: [
      { message_id: 'om_other', chat_id: 'oc_original', thread_id: 'omt_other' },
    ] } });
    const result = await outbound.sendFile('g/oc_original/omt_topic', absPath, filename, {
      replyToMessageId: 'om_other',
    });
    expect(result).toMatchObject({ ok: false, reason: 'SEND_FAIL' });
    expect(mocks.createFile).not.toHaveBeenCalled();
    expect(mocks.createImage).not.toHaveBeenCalled();
    expect(mocks.replyMessage).not.toHaveBeenCalled();
    expect(mocks.createMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['report.txt', 'lane', 'receipt'], ['image.png', 'lane', 'receipt'],
    ['report.txt', 'topic', 'receipt'], ['image.png', 'topic', 'receipt'],
    ['report.txt', 'threadTs', 'receipt'], ['image.png', 'threadTs', 'receipt'],
    ['report.txt', 'lane', 'wrong-topic'], ['image.png', 'lane', 'wrong-topic'],
    ['report.txt', 'lane', 'unsupported'], ['image.png', 'lane', 'unsupported'],
  ] as const)('verifies explicit same-topic %s replies (%s, %s)', async (filename, targetKind, receipt) => {
    const stored = new Map<string, string>();
    const host = { secrets: {
      readResult: (key: string) => stored.has(key) ? { kind: 'value', value: stored.get(key)! } : { kind: 'missing' },
      write: (key: string, value: string) => { stored.set(key, value); return true; },
    } } as IMHost;
    const absPath = await fileFixture(filename, 'attachment body');
    stubWindowsPathHelper(fsSync.realpathSync.native(absPath));
    const location = { chat_id: 'oc_original', thread_id: 'omt_topic' };
    mocks.getMessage.mockResolvedValueOnce({ data: { items: [{ ...location, message_id: 'om_anchor' }] } });
    mocks.replyMessage.mockResolvedValueOnce({ code: receipt === 'unsupported' ? 230072 : 0,
      data: receipt === 'unsupported' ? { message_id: '' } : { ...location, message_id: 'om_answer',
        ...(receipt === 'wrong-topic' ? { thread_id: 'omt_other' } : {}) } });
    await runInScope(createFeishuScope({ host }), async () => {
      outbound.bindClient({ appId: 'cli_topic_file', appSecret: 'test', service: 'feishu' });
      const topic = 'feishu-topic:om_root:omt_topic:oc_original';
      const target = targetKind === 'lane' ? 'g/oc_original/omt_topic' : targetKind === 'topic' ? topic : 'ou_owner';
      const result = await outbound.sendFile(target, absPath, filename, {
        replyToMessageId: 'om_anchor', ...(targetKind === 'threadTs' ? { threadTs: topic } : {}),
      });
      if (receipt === 'receipt') expect(result).toMatchObject({ ok: true, messageId: 'om_answer' });
      else expect(result).toMatchObject({ ok: false,
        reason: receipt === 'unsupported' ? 'SEND_REJECTED:230072' : 'SEND_FAIL' });
      expect(mocks.replyMessage).toHaveBeenCalledExactlyOnceWith({
        path: { message_id: 'om_anchor' }, data: expect.objectContaining({ reply_in_thread: true }),
      });
      expect(mocks.createMessage).not.toHaveBeenCalled();
      outbound.unbindClient();
    });
  });

  it.each(['report.txt', 'image.png'].flatMap(filename =>
    ['found', 'wrong-topic', 'unreadable', 'unknown', 'revoked', 'rebound'].map(outcome => ({ filename, outcome })),
  ))('reconciles explicit topic attachments before uploading a retry with a new key (%j)', async ({ filename, outcome }) => {
    const stored = new Map<string, string>();
    const host = { secrets: {
      readResult: (key: string) => stored.has(key) ? { kind: 'value', value: stored.get(key)! } : { kind: 'missing' },
      write: (key: string, value: string) => { stored.set(key, value); return true; },
    } } as IMHost;
    const credentials = { appId: 'cli_explicit_retry', appSecret: 'test', service: 'feishu' as const };
    const location = { chat_id: 'oc_original', thread_id: 'omt_topic' };
    const file = await fileFixture(filename, 'same attachment');
    const retryFile = await fileFixture(filename, 'same attachment');
    let active = true;
    mocks.getMessage.mockImplementation(async ({ path: target }) => {
      if (target.message_id === 'om_anchor') return { data: { items: [{ ...location, message_id: 'om_anchor' }] } };
      throw new Error('receipt lookup unavailable');
    });
    const upload = filename.endsWith('.png') ? mocks.createImage : mocks.createFile;
    upload.mockResolvedValueOnce({ file_key: 'file-first', image_key: 'image-first' })
      .mockResolvedValue({ file_key: 'file-fresh', image_key: 'image-fresh' });
    mocks.replyMessage.mockResolvedValue({ data: { message_id: 'om_accepted' } });
    if (outcome === 'unknown') mocks.replyMessage.mockRejectedValueOnce(new Error('connection lost after POST'));
    const send = (source: string) => outbound.sendFile('g/oc_original/omt_topic', source, filename, {
      replyToMessageId: 'om_anchor',
      assertCurrent: () => { if (!active) throw new Error('Task stopped during reconciliation'); },
    });
    await runInScope(createFeishuScope({ host }), async () => {
      outbound.bindClient(credentials);
      stubWindowsPathHelper(fsSync.realpathSync.native(file));
      expect(await send(file)).toMatchObject({ ok: false, ...(outcome === 'unknown' ? {} : { messageId: 'om_accepted' }) });
      outbound.unbindClient();
    });
    mocks.getMessage.mockImplementation(async ({ path: target }) => {
      if (target.message_id !== 'om_anchor' && outcome === 'unreadable') throw new Error('receipt still unavailable');
      if (target.message_id !== 'om_anchor' && outcome === 'revoked') active = false;
      if (target.message_id !== 'om_anchor' && outcome === 'rebound') outbound.bindClient({ ...credentials, appId: 'cli_replaced' });
      return { data: { items: [{ ...location, message_id: target.message_id,
        ...(target.message_id !== 'om_anchor' && outcome === 'wrong-topic' ? { thread_id: 'omt_other' } : {}) }] } };
    });
    await runInScope(createFeishuScope({ host }), async () => {
      outbound.bindClient(credentials);
      stubWindowsPathHelper(fsSync.realpathSync.native(retryFile));
      expect(await send(retryFile)).toMatchObject(outcome === 'found'
        ? { ok: true, messageId: 'om_accepted' } : { ok: false });
      expect(mocks.replyMessage).toHaveBeenCalledTimes(1);
      expect(upload).toHaveBeenCalledTimes(1);
      if (outcome === 'revoked') {
        expect(JSON.parse([...stored.values()][0]!).entries).toHaveLength(1);
      }
      if (outcome === 'found') {
        stubWindowsPathHelper(fsSync.realpathSync.native(retryFile));
        expect(await send(retryFile)).toMatchObject({ ok: true, messageId: 'om_accepted' });
        expect(mocks.replyMessage).toHaveBeenCalledTimes(2);
        expect(upload).toHaveBeenCalledTimes(2);
      }
      outbound.unbindClient();
    });
  });

  it.each(['report.txt', 'image.png', 'clip.mp4'])('reconciles a pre-upgrade per-content receipt for %s', async (filename) => {
    const stored = new Map<string, string>();
    const host = { secrets: {
      readResult: (key: string) => stored.has(key) ? { kind: 'value', value: stored.get(key)! } : { kind: 'missing' },
      write: (key: string, value: string) => { stored.set(key, value); return true; },
    } } as IMHost;
    const credentials = { appId: 'cli_old_receipt', appSecret: 'test', service: 'feishu' as const };
    const location = { chat_id: 'oc_original', thread_id: 'omt_topic' };
    const fileKey = 'file_from_previous_version';
    const imageKey = 'image_from_previous_version';
    const msgType = filename.endsWith('.png') ? 'image' : 'file';
    const content = JSON.stringify(msgType === 'image' ? { image_key: imageKey } : { file_key: fileKey });
    const digest = createHash('sha256').update(JSON.stringify([msgType, content, undefined])).digest('hex');
    const topicKey = 'om_anchor:omt_topic:oc_original';
    const identity = JSON.stringify([credentials.appId, credentials.service, 'ou_owner']);
    const legacyKey = createHash('sha256').update(JSON.stringify([identity, topicKey])).digest('hex');
    const oldReceiptKey = createHash('sha256').update(JSON.stringify([legacyKey, digest])).digest('hex');
    stored.set('feishu_unknown_topic_receipts_v1', JSON.stringify({ version: 1, entries: [
      { key: oldReceiptKey, digest, messageId: 'om_pre_upgrade' },
    ] }));
    const file = await fileFixture(filename, 'attachment from before upgrade');
    mocks.getMessage.mockImplementation(async ({ path: target }) => ({ data: { items: [{
      ...location,
      message_id: target.message_id,
    }] } }));
    if (msgType === 'image') mocks.createImage.mockResolvedValue({ image_key: imageKey });
    else mocks.createFile.mockResolvedValue({ file_key: fileKey });
    mocks.replyMessage.mockResolvedValue({ code: 0, data: {
      ...location, message_id: 'om_duplicate',
    } });

    await runInScope(createFeishuScope({ host }), async () => {
      outbound.bindClient(credentials);
      stubWindowsPathHelper(fsSync.realpathSync.native(file));
      try {
        expect(await outbound.sendFile('g/oc_original/omt_topic', file, filename, {
          replyToMessageId: 'om_anchor',
        })).toMatchObject({ ok: true, messageId: 'om_pre_upgrade' });
        expect(msgType === 'image' ? mocks.createImage : mocks.createFile).toHaveBeenCalledOnce();
        expect(mocks.replyMessage).not.toHaveBeenCalled();
        expect(mocks.getMessage).toHaveBeenCalledWith({ path: { message_id: 'om_pre_upgrade' } });
        expect(JSON.parse(stored.get('feishu_unknown_topic_receipts_v1')!).entries)
          .not.toContainEqual(expect.objectContaining({ key: oldReceiptKey }));
      } finally {
        outbound.unbindClient();
      }
    });
  });

  it.each(['report.txt', 'image.png'])('preserves a pre-upgrade %s receipt when cleanup persistence fails', async filename => {
    const stored = new Map<string, string>();
    let cleanupWrites = 0;
    const host = { secrets: {
      readResult: (key: string) => stored.has(key) ? { kind: 'value', value: stored.get(key)! } : { kind: 'missing' },
      write: (key: string, value: string) => {
        if (key.endsWith('feishu_unknown_topic_receipts_v1') && JSON.parse(value).entries.length === 0) {
          cleanupWrites++;
          if (cleanupWrites === 2) return false;
        }
        stored.set(key, value);
        return true;
      },
    } } as IMHost;
    const credentials = { appId: 'cli_old_receipt_cleanup', appSecret: 'test', service: 'feishu' as const };
    const location = { chat_id: 'oc_original', thread_id: 'omt_topic' };
    const msgType = filename.endsWith('.png') ? 'image' : 'file';
    const content = JSON.stringify(msgType === 'image'
      ? { image_key: 'image_from_previous_version' }
      : { file_key: 'file_from_previous_version' });
    const digest = createHash('sha256').update(JSON.stringify([msgType, content, undefined])).digest('hex');
    const topicKey = 'om_anchor:omt_topic:oc_original';
    const identity = JSON.stringify([credentials.appId, credentials.service, 'ou_owner']);
    const legacyKey = createHash('sha256').update(JSON.stringify([identity, topicKey])).digest('hex');
    const oldReceiptKey = createHash('sha256').update(JSON.stringify([legacyKey, digest])).digest('hex');
    stored.set('feishu_unknown_topic_receipts_v1', JSON.stringify({ version: 1, entries: [
      { key: oldReceiptKey, digest, messageId: 'om_pre_upgrade' },
    ] }));
    const file = await fileFixture(filename, 'attachment from before upgrade');
    mocks.getMessage.mockImplementation(async ({ path: target }) => ({ data: { items: [{
      ...location,
      message_id: target.message_id,
    }] } }));
    mocks.createFile.mockResolvedValue({ file_key: 'file_from_previous_version' });
    mocks.createImage.mockResolvedValue({ image_key: 'image_from_previous_version' });
    mocks.replyMessage.mockResolvedValue({ code: 0, data: {
      ...location, message_id: 'om_duplicate',
    } });

    await runInScope(createFeishuScope({ host }), async () => {
      outbound.bindClient(credentials);
      stubWindowsPathHelper(fsSync.realpathSync.native(file));
      try {
        let result = await outbound.sendFile('g/oc_original/omt_topic', file, filename, {
          replyToMessageId: 'om_anchor',
        });
        if (!result.ok) {
          result = await outbound.sendFile('g/oc_original/omt_topic', file, filename, {
            replyToMessageId: 'om_anchor',
          });
        }
        expect(result).toMatchObject({ ok: true, messageId: 'om_pre_upgrade' });
        expect(cleanupWrites).toBe(1);
        expect(mocks.replyMessage).not.toHaveBeenCalled();
      } finally {
        outbound.unbindClient();
      }
    });
  });

  it('background file is delivered to the original group once and rejects escaped paths', async () => {
    const secrets = new Map<string, string>();
    const scope = createFeishuScope({ host: { secrets: {
      read: (key: string) => secrets.get(key) ?? null,
      readResult: (key: string) => secrets.has(key) ? { kind: 'value', value: secrets.get(key)! } : { kind: 'missing' },
      write: (key: string, value: string) => { secrets.set(key, value); return true; },
    } } as IMHost });
    await runInScope(scope, async () => {
      outbound.bindClient({ appId: 'cli_background', appSecret: 'test', service: 'feishu' });
      try {
        const file = await fileFixture('report.md', '# Report');
        mocks.createFile.mockImplementation(async ({ data }) => {
          expect(Buffer.isBuffer(data.file)).toBe(true);
          expect(data.file.toString()).toBe('# Report');
          return { file_key: 'report-key' };
        });
        const send = () => outbound.sendReplyFile('g/oc_original', file, path.dirname(file), 'task', undefined, () => true);
        expect(await send()).toMatchObject({ ok: true, messageId: 'om_sent' });
        expect(await send()).toMatchObject({ ok: true, messageId: 'om_sent' });
        expect(mocks.createMessage).toHaveBeenCalledTimes(1);
        expect(mocks.createMessage).toHaveBeenCalledWith(expect.objectContaining({
          params: { receive_id_type: 'chat_id' }, data: expect.objectContaining({ receive_id: 'oc_original', msg_type: 'file' }),
        }));
        const outside = await fileFixture('outside.md', 'private');
        expect(await outbound.sendReplyFile('g/oc_original', outside, path.dirname(file), 'task', undefined, () => true))
          .toMatchObject({ ok: false, reason: 'PERMISSION_DENIED' });
        await expect(outbound.sendReplyFile('g/oc_original', file, path.dirname(file), 'task', undefined, () => false))
          .rejects.toThrow('NO_ACTIVE_FEISHU_SCOPE');
        expect(mocks.createMessage).toHaveBeenCalledTimes(1);
        const link = path.join(path.dirname(file), 'escape.md');
        let createdFileLink = false;
        try {
          await fs.symlink(outside, link);
          createdFileLink = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
        }
        if (createdFileLink) {
          expect(await outbound.sendReplyFile('g/oc_original', link, path.dirname(file), 'task', undefined, () => true))
            .toMatchObject({ ok: false, reason: 'PERMISSION_DENIED' });
        } else {
          const escapedDir = path.join(path.dirname(file), 'escape-dir');
          await fs.symlink(path.dirname(outside), escapedDir, 'junction');
          expect(await outbound.sendReplyFile('g/oc_original', path.join(escapedDir, path.basename(outside)), path.dirname(file), 'task', undefined, () => true))
            .toMatchObject({ ok: false, reason: 'PERMISSION_DENIED' });
        }
        const hardLink = path.join(path.dirname(file), 'hard-escape.md');
        await fs.link(outside, hardLink);
        expect(await outbound.sendReplyFile('g/oc_original', hardLink, path.dirname(file), 'task', undefined, () => true))
          .toMatchObject({ ok: false, reason: 'PERMISSION_DENIED' });
        expect(mocks.createFile).toHaveBeenCalledTimes(1);
        let active = true;
        mocks.createFile.mockImplementationOnce(async () => { active = false; return { file_key: 'late' }; });
        await expect(outbound.sendReplyFile('g/oc_original', file, path.dirname(file), 'second-task', undefined, () => active))
          .resolves.toMatchObject({ ok: false, reason: 'UPLOAD_FAIL' });
        expect(mocks.createMessage).toHaveBeenCalledTimes(1);
      } finally { outbound.unbindClient(); }
    });
  }, 30_000);

  it.each(['anchor lookup', 'authorization', 'corrupt snapshot', 'account replacement'])(
    'isolates %s during recovery without replaying uncertain deliveries', async (failure) => {
      const storageKey = 'feishu_reply_file_deliveries_v1';
      const payload = { sessionId: 'task', lane: 'g/oc_original', root: '/synthetic', name: 'report.md',
        filePath: '/synthetic/report.md', identity: JSON.stringify(['cli_isolation', 'feishu', 'ou_owner']),
        digest: createHash('sha256').update('report').digest('hex'), base64: Buffer.from('report').toString('base64'), createdAt: Date.now() };
      const entries = [
        { key: 'first', state: 'pending', payload: { ...payload,
          lane: failure === 'anchor lookup' ? 'g/oc_original/omt_topic' : payload.lane,
          digest: failure === 'corrupt snapshot' ? 'invalid' : payload.digest } },
        { key: 'uncertain', state: 'uncertain', payload },
        { key: 'healthy', state: 'pending', payload },
      ];
      const secrets = new Map([[storageKey, JSON.stringify({ version: 1, entries })]]);
      const host = { secrets: {
        readResult: (key: string) => secrets.has(key) ? { kind: 'value', value: secrets.get(key)! } : { kind: 'missing' },
        write: (key: string, value: string) => { secrets.set(key, value); return true; },
      } } as IMHost;
      await runInScope(createFeishuScope({ host }), async () => {
        outbound.bindClient({ appId: 'cli_isolation', appSecret: 'test', service: 'feishu' });
        try {
          mocks.createFile.mockResolvedValue({ file_key: 'recovered' });
          mocks.listMessages.mockRejectedValueOnce(new Error('lookup offline')).mockResolvedValue({ code: 0, data: { items: [
            { message_id: 'om_anchor', chat_id: 'oc_original', thread_id: 'omt_topic' },
          ] } });
          mocks.replyMessage.mockResolvedValue({ data: { message_id: 'om_topic_sent' } });
          mocks.getMessage.mockImplementation(async ({ path: target }) => ({ code: 0, data: { items: [
            { message_id: target.message_id, chat_id: 'oc_original', msg_type: 'file',
              ...(target.message_id === 'om_topic_sent' ? { thread_id: 'omt_topic' } : {}) },
          ] } }));
          const authorize = vi.fn(async () => true);
          if (failure === 'authorization') authorize.mockRejectedValueOnce(new Error('authorization unavailable'));
          if (failure === 'account replacement') authorize.mockImplementationOnce(async () => {
            outbound.bindClient({ appId: 'cli_other', appSecret: 'test', service: 'feishu' });
            throw new Error('account changed');
          });
          if (failure === 'account replacement') {
            await expect(outbound.recoverReplyFiles(authorize)).rejects.toThrow();
            expect(mocks.createFile).not.toHaveBeenCalled();
            expect(mocks.createMessage).not.toHaveBeenCalled();
            return;
          }
          await expect(outbound.recoverReplyFiles(authorize)).resolves.toBe(failure !== 'corrupt snapshot');
          expect(mocks.createMessage).toHaveBeenCalledTimes(1);
          expect(mocks.createFile).toHaveBeenCalledTimes(1);
          expect(JSON.parse(secrets.get(storageKey)!).entries).toEqual(expect.arrayContaining([
            expect.objectContaining({ key: 'first', state: 'pending' }),
            expect.objectContaining({ key: 'uncertain', state: 'uncertain' }),
            expect.objectContaining({ key: 'healthy', state: 'sent' }),
          ]));
          await expect(outbound.recoverReplyFiles(authorize)).resolves.toBe(false);
          expect(mocks.createFile).toHaveBeenCalledTimes(failure === 'corrupt snapshot' ? 1 : 2);
          expect(mocks.createMessage.mock.calls.length + mocks.replyMessage.mock.calls.length)
            .toBe(failure === 'corrupt snapshot' ? 1 : 2);
        } finally { outbound.unbindClient(); }
      });
    });

  it.each([false, true])('reconciles an accepted attachment after restart without resending (expired: %s)', async expired => {
    mocks.createFile.mockResolvedValue({ file_key: 'verification-key' });
    const secrets = new Map<string, string>();
    const host = { secrets: {
      readResult: (key: string) => secrets.has(key) ? { kind: 'value', value: secrets.get(key)! } : { kind: 'missing' },
      write: (key: string, value: string) => { secrets.set(key, value); return true; },
    } } as IMHost;
    const file = await fileFixture('check.md', '# Verification only');
    const enter = (run: () => Promise<void>) => runInScope(createFeishuScope({ host }), async () => {
      outbound.bindClient({ appId: 'cli_verify', appSecret: 'test', service: 'feishu' });
      try { await run(); } finally { outbound.unbindClient(); }
    });
    const send = () => outbound.sendReplyFile('g/oc_original', file, path.dirname(file), 'task', undefined, () => true);
    await enter(async () => {
      mocks.getMessage.mockRejectedValueOnce(new Error('GET offline'));
      expect(await send()).toMatchObject({ ok: false, reason: 'DELIVERY_UNKNOWN' });
      expect(await send()).toMatchObject({ ok: false, reason: 'DELIVERY_UNKNOWN' });
    });
    if (expired) {
      for (const [key, raw] of secrets) {
        const ledger = JSON.parse(raw);
        for (const entry of ledger.entries ?? []) {
          if (entry.payload) entry.payload.createdAt = Date.now() - 25 * 60 * 60 * 1000;
        }
        secrets.set(key, JSON.stringify(ledger));
      }
    }
    await enter(async () => {
      mocks.getMessage.mockResolvedValueOnce({ code: 0, data: { items: [{
        message_id: 'om_sent', chat_id: 'oc_other', msg_type: 'file',
      }] } });
      await outbound.recoverReplyFiles(async () => true);
      expect(await send()).toMatchObject({ ok: false, reason: 'DELIVERY_UNKNOWN' });
      mocks.getMessage.mockResolvedValueOnce({ code: 0, data: { items: [{
        message_id: 'om_sent', chat_id: 'oc_original', thread_id: 'omt_other', msg_type: 'file',
      }] } });
      await outbound.recoverReplyFiles(async () => true);
      expect(await send()).toMatchObject({ ok: false, reason: 'DELIVERY_UNKNOWN' });
      await outbound.recoverReplyFiles(async () => false);
      expect(await send()).toMatchObject({ ok: false, reason: 'DELIVERY_UNKNOWN' });
      await outbound.recoverReplyFiles(async () => true);
      expect(await send()).toMatchObject({ ok: true, messageId: 'om_sent' });
    });
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(mocks.createFile).toHaveBeenCalledTimes(1);
    expect(mocks.getMessage).toHaveBeenCalledTimes(4);
  }, 30_000);

  it.each(['cancel', 'disconnect', 'replace', 'post-cancel'].flatMap(event => ['md', 'png'].map(ext => ({ event, ext }))))('settles attachment authority changes without unsafe replay (%j)', async ({ event, ext }) => {
    const secrets = new Map<string, string>();
    const host = { secrets: {
      readResult: (key: string) => secrets.has(key) ? { kind: 'value', value: secrets.get(key)! } : { kind: 'missing' },
      write: (key: string, value: string) => { secrets.set(key, value); return true; },
    } } as IMHost;
    const file = await fileFixture('authority.' + ext, 'attachment');
    await runInScope(createFeishuScope({ host }), async () => {
      const credentials = { appId: 'cli_authority', appSecret: 'test', service: 'feishu' as const };
      outbound.bindClient(credentials);
      let active = true;
      const revoke = () => {
        active = false;
        if (event === 'disconnect') outbound.unbindClient();
        if (event === 'replace') outbound.bindClient({ ...credentials, appId: 'cli_replaced' });
      };
      const upload = ext === 'png' ? mocks.createImage : mocks.createFile;
      upload.mockImplementationOnce(async () => {
        if (event !== 'post-cancel') revoke();
        return ext === 'png' ? { image_key: 'image-key' } : { file_key: 'file-key' };
      });
      if (event === 'post-cancel') mocks.createMessage.mockImplementationOnce(async () => {
        revoke();
        return { data: { message_id: 'om_sent' } };
      });
      try {
        const send = outbound.sendReplyFile('g/oc_original', file, path.dirname(file), 'task', undefined, () => active);
        if (event === 'replace') await expect(send).rejects.toThrow('DELIVERY_AUTHORIZATION_CHANGED');
        else expect(await send).toMatchObject({ ok: false });
        const entry = JSON.parse([...secrets.values()][0]!).entries[0];
        expect(entry.state).toBe(event === 'replace' ? 'sending' : event === 'post-cancel' ? 'uncertain' : 'pending');
        expect(mocks.createMessage).toHaveBeenCalledTimes(event === 'post-cancel' ? 1 : 0);
        if (event === 'replace') return;
        outbound.bindClient(credentials);
        upload.mockResolvedValue(ext === 'png' ? { image_key: 'image-key' } : { file_key: 'file-key' });
        active = true;
        await outbound.recoverReplyFiles(async () => true);
        expect(mocks.createMessage).toHaveBeenCalledTimes(1);
        expect(upload).toHaveBeenCalledTimes(event === 'post-cancel' ? 1 : 2);
        expect(JSON.parse([...secrets.values()][0]!).entries[0].state).toBe('sent');
      } finally { outbound.unbindClient(); }
    });
  });

  it.each(['response', 'throw', 'ambiguous', 'receipt'].flatMap(outcome => ['md', 'png', 'mp4'].map(ext => ({ outcome, ext }))))('preserves definitive topic rejection without replaying unknown sends (%j)', async ({ outcome, ext }) => {
    const secrets = new Map<string, string>();
    const host = { secrets: {
      readResult: (key: string) => secrets.has(key) ? { kind: 'value', value: secrets.get(key)! } : { kind: 'missing' },
      write: (key: string, value: string) => { secrets.set(key, value); return true; },
    } } as IMHost;
    const file = await fileFixture('rejected.' + ext, 'attachment');
    const definitive = outcome === 'response' || outcome === 'throw';
    mocks.createFile.mockResolvedValue({ file_key: 'file-key' });
    mocks.createImage.mockResolvedValue({ image_key: 'image-key' });
    mocks.replyMessage.mockResolvedValue({ code: 0, data: { message_id: 'om_sent', chat_id: 'oc_original', thread_id: 'omt_topic' } });
    if (outcome === 'throw') mocks.replyMessage.mockRejectedValueOnce({ response: { data: { code: 230072 } } });
    else if (outcome === 'ambiguous') mocks.replyMessage.mockRejectedValueOnce(new Error('socket lost'));
    else mocks.replyMessage.mockResolvedValueOnce({ code: 230072, data: outcome === 'receipt' ? { message_id: 'om_sent' } : {} });
    await runInScope(createFeishuScope({ host }), async () => {
      outbound.bindClient({ appId: 'cli_rejection', appSecret: 'test', service: 'feishu' });
      const send = () => outbound.sendReplyFile('feishu-topic:om_root:omt_topic:oc_original', file, path.dirname(file), 'task', undefined, () => true);
      try {
        expect(await send()).toMatchObject({ ok: false, reason: definitive ? 'SEND_REJECTED:230072' : 'DELIVERY_UNKNOWN' });
        const raw = [...secrets.entries()].find(([key]) => key.endsWith('feishu_reply_file_deliveries_v1'))![1];
        expect(JSON.parse(raw).entries[0].state).toBe(definitive ? 'pending' : 'uncertain');
        mocks.getMessage.mockResolvedValue({ code: 0, data: { items: [{ message_id: 'om_sent', chat_id: 'oc_original', thread_id: 'omt_topic', msg_type: ext === 'png' ? 'image' : ext === 'mp4' ? 'media' : 'file' }] } });
        if (definitive) {
          expect(await send()).toMatchObject({ ok: true });
          expect(mocks.replyMessage).toHaveBeenCalledTimes(2);
        } else {
          expect(await send()).toMatchObject({ reason: 'DELIVERY_UNKNOWN' });
          expect(mocks.replyMessage).toHaveBeenCalledTimes(1);
        }
      } finally { outbound.unbindClient(); }
    });
  }, 15_000);

  it('allows resending the same topic message after a 5xx rejection with another business code', async () => {
    const secrets = new Map<string, string>();
    const host = { secrets: {
      readResult: (key: string) => secrets.has(key) ? { kind: 'value', value: secrets.get(key)! } : { kind: 'missing' },
      write: (key: string, value: string) => { secrets.set(key, value); return true; },
    } } as IMHost;
    mocks.replyMessage
      .mockReset()
      .mockRejectedValueOnce({ response: { status: 503, data: { code: 230050 } } })
      .mockResolvedValue({ code: 0, data: { message_id: 'om_sent', chat_id: 'oc_original', thread_id: 'omt_topic' } });
    await runInScope(createFeishuScope({ host }), async () => {
      outbound.bindClient({ appId: 'cli_topic_5xx', appSecret: 'test', service: 'feishu' });
      try {
        await expect(
          outbound.sendText('feishu-topic:om_root:omt_topic:oc_original', 'same topic message'),
        ).rejects.toMatchObject({ response: { status: 503, data: { code: 230050 } } });
        await expect(
          outbound.sendText('feishu-topic:om_root:omt_topic:oc_original', 'same topic message'),
        ).resolves.toEqual({ messageId: 'om_sent' });
        expect(mocks.replyMessage).toHaveBeenCalledTimes(2);
      } finally {
        mocks.replyMessage.mockReset();
        outbound.unbindClient();
      }
    });
  });

  it('returns SEND_REJECTED for sendFile and keeps ledger pending after a 5xx rejection with another business code', async () => {
    const secrets = new Map<string, string>();
    const host = { secrets: {
      readResult: (key: string) => secrets.has(key) ? { kind: 'value', value: secrets.get(key)! } : { kind: 'missing' },
      write: (key: string, value: string) => { secrets.set(key, value); return true; },
    } } as IMHost;
    const file = await fileFixture('rejected-5xx.md', 'attachment');
    mocks.createFile.mockResolvedValue({ file_key: 'file-key' });
    mocks.replyMessage
      .mockReset()
      .mockRejectedValueOnce({ response: { status: 503, data: { code: 230050 } } })
      .mockRejectedValueOnce({ response: { status: 503, data: { code: 230050 } } })
      .mockResolvedValue({ code: 0, data: { message_id: 'om_sent', chat_id: 'oc_original', thread_id: 'omt_topic' } });
    await runInScope(createFeishuScope({ host }), async () => {
      outbound.bindClient({ appId: 'cli_file_5xx', appSecret: 'test', service: 'feishu' });
      try {
        const direct = await outbound.sendFile('g/oc_original', file, 'rejected-5xx.md', {
          replyTo: { messageId: 'om_q1', replyInThread: false },
        });
        expect(direct).toMatchObject({ ok: false, reason: 'SEND_REJECTED:230050' });

        const sendReply = () => outbound.sendReplyFile('feishu-topic:om_root:omt_topic:oc_original', file, path.dirname(file), 'task', undefined, () => true);
        expect(await sendReply()).toMatchObject({ ok: false, reason: 'SEND_REJECTED:230050' });
        const raw = [...secrets.entries()].find(([key]) => key.endsWith('feishu_reply_file_deliveries_v1'))![1];
        expect(JSON.parse(raw).entries[0].state).toBe('pending');
        mocks.getMessage.mockResolvedValue({ code: 0, data: { items: [{ message_id: 'om_sent', chat_id: 'oc_original', thread_id: 'omt_topic', msg_type: 'file' }] } });
        expect(await sendReply()).toMatchObject({ ok: true, messageId: 'om_sent' });
      } finally {
        mocks.replyMessage.mockReset();
        outbound.unbindClient();
      }
    });
  });

  it.each(['prepare', 'put', 'remove'].flatMap(failure => ['md', 'png'].map(ext => ({ failure, ext }))))('reconciles known attachment receipt after topic bookkeeping failure (%j)', async ({ failure, ext }) => {
    const secrets = new Map<string, string>();
    let fail = true;
    const host = { secrets: {
      readResult: (key: string) => secrets.has(key) ? { kind: 'value', value: secrets.get(key)! } : { kind: 'missing' },
      write: (key: string, value: string) => {
        const entries = JSON.parse(value).entries;
        if (fail && key.endsWith('feishu_unknown_topic_receipts_v1') &&
          (failure === 'prepare' ? entries.some((entry: { messageId?: string }) => !entry.messageId) : failure === 'put' ? entries.some((entry: { messageId?: string }) => entry.messageId) : entries.length === 0)) {
          fail = false;
          return false;
        }
        secrets.set(key, value); return true;
      },
    } } as IMHost;
    const file = await fileFixture('bookkeeping.' + ext, 'attachment');
    mocks.createFile.mockResolvedValue({ file_key: 'file-key' });
    mocks.createImage.mockResolvedValue({ image_key: 'image-key' });
    mocks.replyMessage.mockResolvedValue({ code: 0, data: { message_id: 'om_sent', chat_id: 'oc_original', thread_id: 'omt_topic' } });
    await runInScope(createFeishuScope({ host }), async () => {
      const credentials = { appId: 'cli_receipt_storage', appSecret: 'test', service: 'feishu' as const };
      outbound.bindClient(credentials);
      const send = () => outbound.sendReplyFile('feishu-topic:om_root:omt_topic:oc_original', file, path.dirname(file), 'task', undefined, () => true);
      try {
        expect(await send()).toMatchObject({ reason: failure === 'prepare' ? 'UPLOAD_FAIL' : 'DELIVERY_UNKNOWN' });
        expect(mocks.replyMessage).toHaveBeenCalledTimes(failure === 'prepare' ? 0 : 1);
        const raw = [...secrets.entries()].find(([key]) => key.endsWith('feishu_reply_file_deliveries_v1'))![1];
        expect(JSON.parse(raw).entries[0]).toMatchObject(failure === 'prepare' ? { state: 'pending' } : { state: 'uncertain', messageId: 'om_sent' });
        outbound.unbindClient(); outbound.bindClient(credentials);
        mocks.getMessage.mockResolvedValue({ code: 0, data: { items: [{ message_id: 'om_sent', chat_id: 'oc_original', thread_id: 'omt_topic', msg_type: ext === 'png' ? 'image' : 'file' }] } });
        await outbound.recoverReplyFiles(async () => true);
        expect(mocks.getMessage).toHaveBeenCalledExactlyOnceWith({ path: { message_id: 'om_sent' } });
        expect(await send()).toMatchObject({ ok: true, messageId: 'om_sent' });
        expect(mocks.replyMessage).toHaveBeenCalledTimes(1);
        expect(ext === 'png' ? mocks.createImage : mocks.createFile).toHaveBeenCalledTimes(failure === 'prepare' ? 2 : 1);
      } finally { outbound.unbindClient(); }
    });
  }, 15_000);

  it('recovers a renewed explicit resend after its old pending snapshot expired', async () => {
    const secrets = new Map<string, string>();
    const host = { secrets: {
      readResult: (key: string) => secrets.has(key) ? { kind: 'value', value: secrets.get(key)! } : { kind: 'missing' },
      write: (key: string, value: string) => { secrets.set(key, value); return true; },
    } } as IMHost;
    const file = await fileFixture('renewed.md', '# Renewed attachment');
    const enter = (run: () => Promise<void>) => runInScope(createFeishuScope({ host }), async () => {
      outbound.bindClient({ appId: 'cli_renewed', appSecret: 'test', service: 'feishu' });
      try { await run(); } finally { outbound.unbindClient(); }
    });
    const send = () => outbound.sendReplyFile('g/oc_original', file, path.dirname(file), 'task', undefined, () => true);
    mocks.createFile.mockRejectedValue(new Error('upload offline'));
    await enter(async () => { expect(await send()).toMatchObject({ reason: 'UPLOAD_FAIL' }); });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60 * 1000);
    try {
      await enter(async () => {
        await outbound.recoverReplyFiles(async () => true);
        expect(mocks.createFile).toHaveBeenCalledTimes(1);
        expect(await send()).toMatchObject({ reason: 'UPLOAD_FAIL' });
      });
      mocks.createFile.mockImplementation(async ({ data }) => {
        expect(data.file.toString()).toBe('# Renewed attachment');
        return { file_key: 'renewed-key' };
      });
      await enter(async () => {
        await outbound.recoverReplyFiles(async () => true);
        expect(mocks.createFile).toHaveBeenCalledTimes(3);
        expect(mocks.createMessage).toHaveBeenCalledTimes(1);
        expect(await send()).toMatchObject({ ok: true, messageId: 'om_sent' });
        expect(mocks.createFile).toHaveBeenCalledTimes(3);
      });
    } finally { clock.mockRestore(); }
  }, 30_000);

  it.each(['file', 'image'])('recovers pending %s uploads after restart and does not retry uncertain POSTs', async (kind) => {
    const secrets = new Map<string, string>();
    const host = { secrets: {
      readResult: (key: string) => secrets.has(key) ? { kind: 'value', value: secrets.get(key)! } : { kind: 'missing' },
      write: (key: string, value: string) => { secrets.set(key, value); return true; },
    } } as IMHost;
    const file = await fileFixture(kind === 'image' ? 'verification.png' : 'verification.md', '# Attachment verification');
    const upload = kind === 'image' ? mocks.createImage : mocks.createFile;
    const enter = (run: () => Promise<void>) => runInScope(createFeishuScope({ host }), async () => {
      outbound.bindClient({ appId: 'cli_recovery', appSecret: 'test', service: 'feishu' });
      try { await run(); } finally { outbound.unbindClient(); }
    });
    await enter(async () => {
      upload.mockRejectedValueOnce(new Error('upload offline'));
      expect(await outbound.sendReplyFile('g/oc_original', file, path.dirname(file), 'task', undefined, () => true))
        .toMatchObject({ ok: false, reason: 'UPLOAD_FAIL' });
    });
    await fs.unlink(file);
    upload.mockImplementation(async ({ data }) => {
      expect((data.file ?? data.image).toString()).toBe('# Attachment verification');
      return kind === 'image' ? { image_key: 'snapshot-key' } : { file_key: 'snapshot-key' };
    });
    await enter(async () => {
      const authorize = vi.fn(async (payload: import('../fileDeliveryLedger.js').FileDeliveryPayload) => { void payload; return false; });
      await outbound.recoverReplyFiles(authorize);
      expect(mocks.createMessage).not.toHaveBeenCalled();
      authorize.mockImplementation(async payload => payload.sessionId === 'task' && payload.lane === 'g/oc_original');
      await outbound.recoverReplyFiles(authorize);
      expect(mocks.createMessage).toHaveBeenCalledTimes(1);
      expect(mocks.createMessage).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ receive_id: 'oc_original' }),
      }));
    });
    await enter(async () => {
      await outbound.recoverReplyFiles(async () => true);
      expect(mocks.createMessage).toHaveBeenCalledTimes(1);
      const ambiguous = await fileFixture(kind === 'image' ? 'uncertain.png' : 'uncertain.md', 'uncertain');
      upload.mockResolvedValueOnce(kind === 'image' ? { image_key: 'uncertain-key' } : { file_key: 'uncertain-key' });
      mocks.createMessage.mockRejectedValueOnce(new Error('lost POST receipt'));
      expect(await outbound.sendReplyFile('g/oc_original', ambiguous, path.dirname(ambiguous), 'task', undefined, () => true))
        .toMatchObject({ ok: false, reason: 'DELIVERY_UNKNOWN' });
    });
    await enter(async () => {
      await outbound.recoverReplyFiles(async () => true);
      expect(mocks.createMessage).toHaveBeenCalledTimes(2);
    });
  });

  it.each(process.platform === 'win32' ? ['success', 'timeout', 'mismatch'] : ['native'])(
    'uploads a regular file once and reuses its file_key with helper outcome %s', async (outcome) => {
      const absPath = await fileFixture('报告.txt', 'trusted report');
      const expectedPath = fsSync.realpathSync.native(absPath);
      const expectedIdentity = fsSync.statSync(absPath, { bigint: true });
      let uploaded = '';
      mocks.createFile.mockImplementation(async ({ data }: { data: { file: NodeJS.ReadableStream } }) => {
        uploaded = await readStream(data.file);
        return { file_key: 'file-key' };
      });

      const candidate = outcome === 'mismatch'
        ? await fileFixture('decoy.txt', 'different inode')
        : absPath;
      let inheritedIdentity: fsSync.BigIntStats | undefined;
      const child = stubWindowsPathHelper(candidate, outcome, (fd) => {
        inheritedIdentity = fsSync.fstatSync(fd, { bigint: true });
      });

      if (outcome === 'timeout') vi.useFakeTimers();
      const sending = outbound.sendFile('ou_owner', absPath, 'report.txt');
      if (outcome === 'timeout') {
        await vi.waitFor(() => expect(childProcess.spawn).toHaveBeenCalledOnce());
        expect(mocks.createFile).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(15_000);
        expect(child!.kill).toHaveBeenCalledOnce();
        vi.useRealTimers();
      }

      const primary = await sending;
      if (outcome !== 'native') {
        expect(inheritedIdentity).toMatchObject({
          dev: expectedIdentity.dev,
          ino: expectedIdentity.ino,
        });
      }
      expect(primary).toMatchObject({
        ok: true,
        messageId: 'om_sent',
        reusableMessage: {
          msgType: 'file',
          content: JSON.stringify({ file_key: 'file-key' }),
        },
        uploadedSource: {
          realPath: expect.any(String),
          dev: expect.any(String),
          ino: expect.any(String),
          ancestors: [],
        },
      });
      expect(primary.uploadedSource).toMatchObject({
        dev: String(expectedIdentity.dev),
        ino: String(expectedIdentity.ino),
      });
      if (outcome === 'success') {
        expect(primary.uploadedSource!.realPath).toBe(expectedPath);
      } else if (outcome === 'timeout' || outcome === 'mismatch') {
        expect(primary.uploadedSource!.realPath).toBe('');
      } else if (['linux', 'darwin'].includes(process.platform)) {
        expect(primary.uploadedSource!.realPath).toBe(expectedPath);
      } else {
        expect(primary.uploadedSource!.realPath).toBe('');
      }

      await expect(
        outbound.sendFileToChat('oc_group', primary.reusableMessage!, 'u1'),
      ).resolves.toEqual({ ok: true, messageId: 'om_sent' });

      expect(mocks.createFile).toHaveBeenCalledOnce();
      expect(mocks.createImage).not.toHaveBeenCalled();
      expect(mocks.createMessage).toHaveBeenCalledTimes(2);
      expect(uploaded).toBe('trusted report');
      if (outcome !== 'native') expect(childProcess.spawn).toHaveBeenCalledOnce();
  });

  it('proves a Unicode file only through the same pinned directory object chain', async () => {
    const allowedRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-feishu-chain-allowed-'));
    const outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-feishu-chain-outside-'));
    tempDirs.push(allowedRoot, outsideRoot);
    const segments = ['子目录', '报告.txt'];
    await Promise.all([
      fs.mkdir(path.join(allowedRoot, segments[0])),
      fs.mkdir(path.join(outsideRoot, segments[0])),
    ]);
    const allowedFile = path.join(allowedRoot, ...segments);
    const outsideFile = path.join(outsideRoot, ...segments);
    await Promise.all([
      fs.writeFile(allowedFile, 'allowed'),
      fs.writeFile(outsideFile, 'outside'),
    ]);

    const rootFd = fsSync.openSync(allowedRoot, fsSync.constants.O_RDONLY);
    const allowedFd = fsSync.openSync(allowedFile, fsSync.constants.O_RDONLY);
    const outsideFd = fsSync.openSync(outsideFile, fsSync.constants.O_RDONLY);
    try {
      await expect(
        outbound.attestOpenFileWithinDirectory(allowedFd, rootFd, segments),
      ).resolves.toBe(true);
      await expect(
        outbound.attestOpenFileWithinDirectory(outsideFd, rootFd, segments),
      ).resolves.toBe(false);
    } finally {
      fsSync.closeSync(outsideFd);
      fsSync.closeSync(allowedFd);
      fsSync.closeSync(rootFd);
    }
  }, 30_000);

  it('rejects a source reached only through an intermediate directory link', async () => {
    const allowedRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-feishu-chain-link-'));
    const outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-feishu-chain-secret-'));
    tempDirs.push(allowedRoot, outsideRoot);
    const outsideFile = path.join(outsideRoot, 'secret.txt');
    await fs.writeFile(outsideFile, 'secret');
    const linked = path.join(allowedRoot, 'linked');
    try {
      await fs.symlink(outsideRoot, linked, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return;
      throw error;
    }

    const rootFd = fsSync.openSync(allowedRoot, fsSync.constants.O_RDONLY);
    const sourceFd = fsSync.openSync(outsideFile, fsSync.constants.O_RDONLY);
    try {
      await expect(
        outbound.attestOpenFileWithinDirectory(sourceFd, rootFd, ['linked', 'secret.txt']),
      ).resolves.toBe(false);
    } finally {
      fsSync.closeSync(sourceFd);
      fsSync.closeSync(rootFd);
    }
  });

  it('rejects missing paths, directories as leaf, invalid segments, and invalid fds without spawning PowerShell on Windows', async () => {
    const allowedRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-feishu-chain-edge-'));
    tempDirs.push(allowedRoot);
    const subDir = path.join(allowedRoot, 'sub');
    await fs.mkdir(subDir);
    const targetFile = path.join(subDir, 'report.txt');
    await fs.writeFile(targetFile, 'ok');

    const rootFd = fsSync.openSync(allowedRoot, fsSync.constants.O_RDONLY);
    const fileFd = fsSync.openSync(targetFile, fsSync.constants.O_RDONLY);
    try {
      await expect(
        outbound.attestOpenFileWithinDirectory(fileFd, rootFd, ['sub', 'report.txt']),
      ).resolves.toBe(true);
      await expect(
        outbound.attestOpenFileWithinDirectory(fileFd, rootFd, ['sub', 'missing.txt']),
      ).resolves.toBe(false);
      await expect(
        outbound.attestOpenFileWithinDirectory(fileFd, rootFd, ['missing-dir', 'report.txt']),
      ).resolves.toBe(false);
      await expect(
        outbound.attestOpenFileWithinDirectory(fileFd, rootFd, ['sub']),
      ).resolves.toBe(false);
      await expect(
        outbound.attestOpenFileWithinDirectory(fileFd, rootFd, ['..', 'report.txt']),
      ).resolves.toBe(false);
      await expect(
        outbound.attestOpenFileWithinDirectory(fileFd, rootFd, ['sub', 'report.txt:ads']),
      ).resolves.toBe(false);
      await expect(
        outbound.attestOpenFileWithinDirectory(-1, rootFd, ['sub', 'report.txt']),
      ).resolves.toBe(false);
      if (process.platform === 'win32') {
        expect(childProcess.spawn).not.toHaveBeenCalled();
      }
    } finally {
      fsSync.closeSync(fileFd);
      fsSync.closeSync(rootFd);
    }
  });

  it('rejects a file reached through a leaf symlink', async () => {
    const allowedRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-feishu-leaf-link-'));
    const outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-feishu-leaf-secret-'));
    tempDirs.push(allowedRoot, outsideRoot);
    const outsideFile = path.join(outsideRoot, 'secret.txt');
    await fs.writeFile(outsideFile, 'secret');
    const linkFile = path.join(allowedRoot, 'alias.txt');
    try {
      await fs.symlink(outsideFile, linkFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return;
      throw error;
    }

    const rootFd = fsSync.openSync(allowedRoot, fsSync.constants.O_RDONLY);
    const sourceFd = fsSync.openSync(outsideFile, fsSync.constants.O_RDONLY);
    try {
      await expect(
        outbound.attestOpenFileWithinDirectory(sourceFd, rootFd, ['alias.txt']),
      ).resolves.toBe(false);
    } finally {
      fsSync.closeSync(sourceFd);
      fsSync.closeSync(rootFd);
    }
  });

  it('attests Windows handle path natively via koffi without spawning PowerShell', async () => {
    if (process.platform !== 'win32') return;
    const absPath = await fileFixture('原生路径.txt', 'native koffi');
    const expectedPath = fsSync.realpathSync.native(absPath);
    const fd = fsSync.openSync(absPath, fsSync.constants.O_RDONLY);
    try {
      const stat = fsSync.fstatSync(fd, { bigint: true });
      await expect(
        outbound.attestedRealPath(fd, { dev: String(stat.dev), ino: String(stat.ino) }),
      ).resolves.toBe(expectedPath);
      expect(childProcess.spawn).not.toHaveBeenCalled();
    } finally {
      fsSync.closeSync(fd);
    }
  });

  it('falls back to PowerShell containment helper when native koffi bindings are unavailable on Windows', async () => {
    if (process.platform !== 'win32') return;
    const allowedRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-feishu-fallback-'));
    tempDirs.push(allowedRoot);
    const targetFile = path.join(allowedRoot, 'report.txt');
    await fs.writeFile(targetFile, 'fallback');
    outbound.setWindowsHandleLoaderForTest(() => null);

    const rootFd = fsSync.openSync(allowedRoot, fsSync.constants.O_RDONLY);
    const fileFd = fsSync.openSync(targetFile, fsSync.constants.O_RDONLY);
    try {
      for (const [stdoutText, exitCode, expected] of [
        ['1', 0, true],
        ['', 1, false],
      ] as const) {
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          kill: vi.fn(),
        });
        vi.mocked(childProcess.spawn).mockImplementationOnce((_command, _args, options) => {
          expect((options!.stdio as [number, string, number])[0]).toBe(rootFd);
          expect((options!.stdio as [number, string, number])[2]).toBe(fileFd);
          const encoded = (options!.env as Record<string, string>).CINDY_HANDLE_SEGMENTS;
          expect(JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'))).toEqual(['report.txt']);
          queueMicrotask(() => {
            child.stdout.end(Buffer.from(stdoutText, 'utf8'));
            child.emit('close', exitCode);
          });
          return child as unknown as childProcess.ChildProcess;
        });
        await expect(
          outbound.attestOpenFileWithinDirectory(fileFd, rootFd, ['report.txt']),
        ).resolves.toBe(expected);
      }
      expect(childProcess.spawn).toHaveBeenCalledTimes(2);
    } finally {
      fsSync.closeSync(fileFd);
      fsSync.closeSync(rootFd);
    }
  });

  it.each([false, true])('reuses the video file key and respects asDocument=%s', async asDocument => {
    const absPath = await fileFixture('clip.mp4', '');
    const bytes = movieFixture(512 * 1024);
    await fs.writeFile(absPath, bytes);
    stubWindowsPathHelper(absPath);
    const primary = await outbound.sendFile('ou_owner', absPath, '年度回顾', { asDocument });
    expect(primary.reusableMessage).toEqual({
      msgType: asDocument ? 'file' : 'media', content: JSON.stringify({ file_key: 'file-key' }),
    });
    const data = mocks.createFile.mock.calls[0]![0].data;
    expect(data.duration).toBe(asDocument ? undefined : 51750);
    expect(data.file.bytesRead).toBe(bytes.length);
    await expect(outbound.sendFileToChat('oc_group', primary.reusableMessage!, 'video-id'))
      .resolves.toEqual({ ok: true, messageId: 'om_sent' });
    expect(mocks.createFile).toHaveBeenCalledOnce();
    expect(mocks.createMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ msg_type: asDocument ? 'file' : 'media' }),
    }));
  });

  it('uploads an image once and reuses its image_key for the parent chat', async () => {
    const absPath = await fileFixture('preview.png', 'trusted image');
    stubWindowsPathHelper(absPath);

    const primary = await outbound.sendFile('ou_owner', absPath);
    expect(primary.reusableMessage).toEqual({
      msgType: 'image',
      content: JSON.stringify({ image_key: 'image-key' }),
    });

    await expect(
      outbound.sendFileToChat('oc_group', primary.reusableMessage!, 'u2'),
    ).resolves.toEqual({ ok: true, messageId: 'om_sent' });

    expect(mocks.createImage).toHaveBeenCalledOnce();
    expect(mocks.createFile).not.toHaveBeenCalled();
    expect(mocks.createMessage).toHaveBeenCalledTimes(2);
  });

  it('reports a parent-message failure without uploading the local file again', async () => {
    const absPath = await fileFixture('report.txt', 'trusted report');
    stubWindowsPathHelper(absPath);
    const primary = await outbound.sendFile('ou_owner', absPath);
    mocks.createMessage.mockRejectedValueOnce(new Error('group unavailable'));

    await expect(
      outbound.sendFileToChat('oc_group', primary.reusableMessage!, 'u3'),
    ).resolves.toEqual({ ok: false, reason: 'SEND_FAIL' });

    expect(mocks.createFile).toHaveBeenCalledOnce();
    expect(mocks.createImage).not.toHaveBeenCalled();
  });

  it('refuses a file that was replaced after the sender was allowed to send it', async () => {
    const absPath = await fileFixture('report.txt', 'trusted report');
    const stat = await fs.stat(absPath, { bigint: true });
    const expectedFileIdentity = { realPath: await fs.realpath(absPath), dev: stat.dev, ino: stat.ino };
    const replacement = await fileFixture('secret.txt', 'LEAKED SECRET');
    stubWindowsPathHelper(absPath);
    await expect(outbound.sendFile('ou_owner', absPath, undefined, { expectedFileIdentity }))
      .resolves.toMatchObject({ ok: true });
    await fs.rename(replacement, absPath);
    stubWindowsPathHelper(absPath);

    await expect(outbound.sendFile('ou_owner', absPath, undefined, { expectedFileIdentity }))
      .resolves.toEqual({ ok: false, reason: 'FILE_ACCESS_DENIED' });

    expect(mocks.createFile).toHaveBeenCalledOnce();
    expect(mocks.createMessage).toHaveBeenCalledOnce();
  });

  it('uploads the inode opened for identity when the path is replaced before the stream starts', async () => {
    const absPath = await fileFixture('report.txt', 'trusted report');
    stubWindowsPathHelper(absPath);
    const outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-feishu-outside-'));
    tempDirs.push(outsideRoot);
    const outside = path.join(outsideRoot, 'secret.txt');
    await fs.writeFile(outside, 'LEAKED SECRET');

    let uploaded = '';
    mocks.createFile.mockImplementation(
      async ({ data }: { data: { file: NodeJS.ReadableStream } }) => {
        uploaded = await readStream(data.file);
        return { file_key: 'file-key' };
      },
    );

    const realCreateReadStream = fsSync.createReadStream;
    const spy = vi.spyOn(fsSync, 'createReadStream').mockImplementation(((
      file: unknown,
      options?: unknown,
    ) => {
      if (file === absPath) {
        fsSync.unlinkSync(absPath);
        fsSync.copyFileSync(outside, absPath);
      }
      return realCreateReadStream(
        file as Parameters<typeof realCreateReadStream>[0],
        options as Parameters<typeof realCreateReadStream>[1],
      );
    }) as typeof fsSync.createReadStream);

    try {
      const primary = await outbound.sendFile('ou_owner', absPath, 'report.txt');
      expect(primary.ok).toBe(true);
      expect(uploaded).toBe('trusted report');
      expect(primary.uploadedSource).toMatchObject({
        realPath: expect.any(String),
        dev: expect.any(String),
        ino: expect.any(String),
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('does not attest a path-based fallback when the Windows helper is unavailable', async () => {
    const absPath = await fileFixture('report.txt', 'trusted report');
    outbound.setWindowsHandleLoaderForTest(() => null);
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const realStat = fsSync.statSync.bind(fsSync);
    const stat = vi.spyOn(fsSync, 'statSync').mockImplementation(((
      file: unknown,
      options?: unknown,
    ) => {
      if (String(file).toLowerCase().endsWith('\\powershell.exe')) {
        throw new Error('Windows helper unavailable');
      }
      return realStat(
        file as Parameters<typeof realStat>[0],
        options as Parameters<typeof realStat>[1],
      );
    }) as typeof fsSync.statSync);

    try {
      const primary = await outbound.sendFile('ou_owner', absPath, 'report.txt');
      expect(primary.ok).toBe(true);
      expect(primary.uploadedSource).toMatchObject({
        realPath: '',
        dev: expect.any(String),
        ino: expect.any(String),
      });
    } finally {
      stat.mockRestore();
      platform.mockRestore();
    }
  });

  it('keeps Darwin containment independent of Electron RunAsNode', async () => {
    const source = (
      await fs.readFile(new URL('../outbound.ts', import.meta.url), 'utf8')
    ).replace(/\r\n/g, '\n');
    const helperStart = source.indexOf('const DARWIN_HANDLE_CONTAINMENT_SCRIPT');
    const helperEnd = source.indexOf('const out_SLOT', helperStart);
    const helper = source.slice(helperStart, helperEnd);
    const launcherStart = source.indexOf('async function darwinHandleContainment');
    const launcherEnd = source.indexOf('export async function attestOpenFileWithinDirectory', launcherStart);
    const launcher = source.slice(launcherStart, launcherEnd);

    expect(helperStart).toBeGreaterThanOrEqual(0);
    expect(helperEnd).toBeGreaterThan(helperStart);
    expect(launcherStart).toBeGreaterThanOrEqual(0);
    expect(launcherEnd).toBeGreaterThan(launcherStart);
    expect(helper).toContain('O_NOFOLLOW');
    expect(helper).toContain('SYS_openat');
    expect(helper).not.toContain('/dev/fd/');
    expect(launcher).toContain("'/usr/bin/perl'");
    expect(launcher).not.toContain('process.execPath');
    expect(launcher).not.toContain('ELECTRON_RUN_AS_NODE');
  });

  it('does not attest the restored in-root path after the opened file is retargeted', async () => {
    const allowedRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-feishu-retarget-in-'));
    const outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-feishu-retarget-out-'));
    tempDirs.push(allowedRoot, outsideRoot);
    const secret = path.join(outsideRoot, 'secret.txt');
    await fs.writeFile(secret, 'LEAKED SECRET');
    const absPath = path.join(allowedRoot, 'report.txt');
    try {
      await fs.symlink(secret, absPath);
    } catch {
      return;
    }
    const secretStat = fsSync.statSync(secret, { bigint: true });

    const realRealpath = fsSync.realpathSync.native.bind(fsSync.realpathSync);
    const spy = vi.spyOn(fsSync.realpathSync, 'native').mockImplementation(((
      file: unknown,
      options?: unknown,
    ) => {
      try {
        if (fsSync.lstatSync(absPath).isSymbolicLink()) {
          fsSync.unlinkSync(absPath);
          fsSync.writeFileSync(absPath, 'trusted decoy');
        }
      } catch {
      }
      return realRealpath(
        file as Parameters<typeof realRealpath>[0],
        options as Parameters<typeof realRealpath>[1],
      );
    }) as typeof fsSync.realpathSync.native);

    try {
      const primary = await outbound.sendFile('ou_owner', absPath, 'report.txt');
      expect(primary.ok).toBe(true);
      const decoyReal = realRealpath(absPath);
      const decoyStat = fsSync.statSync(decoyReal, { bigint: true });
      expect(primary.uploadedSource).toMatchObject({
        dev: String(secretStat.dev),
        ino: String(secretStat.ino),
      });
      expect(primary.uploadedSource!.ino).not.toBe(String(decoyStat.ino));
      expect(primary.uploadedSource!.realPath).not.toBe(decoyReal);
      if (primary.uploadedSource!.realPath) {
        const named = fsSync.statSync(primary.uploadedSource!.realPath, { bigint: true });
        expect(String(named.ino)).toBe(primary.uploadedSource!.ino);
        expect(String(named.dev)).toBe(primary.uploadedSource!.dev);
      }
    } finally {
      spy.mockRestore();
    }
  });
});
