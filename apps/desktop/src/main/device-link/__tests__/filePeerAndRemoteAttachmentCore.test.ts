import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, renameSync, mkdirSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as pinnedDirectory from '../../utils/pinnedDirectory.js';
import { createFilePeerCore } from '../filePeerCore.js';
import { writePeerBlock } from '../filePeerIngressCore.js';
import { createMediaTransfer } from '../mediaTransfer.js';
import { createPeerAttachmentStore } from '../peerAttachmentStoreCore.js';
import { createRemoteAttachmentCore, openTransferStage, parseRemoteAttachmentRef, pinTransferEntry } from '../remoteAttachmentCore.js';

const bytes = Buffer.from('hello');
const integrity = { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
let root: string;
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'file-peer-')));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

function fixture() {
  const directory = path.join(root, 'inbox');
  const inbox = createPeerAttachmentStore(() => ({ root: directory, current: () => state.owner }));
  const controller = new AbortController();
  const state = { held: false, owner: true, lease: true, document: true };
  const deliver = () => {
    controller.signal.throwIfAborted();
    if (!state.owner || !state.lease || !state.document) throw new Error('RETIRED');
  };
  const write = () => {
    deliver();
    if (state.held) throw new Error('HELD');
  };
  const guard = { root, peer: 'sender', signal: controller.signal, assertCurrent: write, assertDeliveryCurrent: deliver };
  const presign = async <T>() => ({ getUrl: 'https://fixture.invalid/blob' }) as T;
  const transfer = createMediaTransfer({
    deviceLinkApiFetch: presign, officialDeviceLinkApiFetch: presign,
    mediaRouteForUpload: () => { throw new Error('unexpected upload route'); },
    requireAppCapability: write, uploadFetch: async () => { throw new Error('unexpected upload'); },
    fetch: async url => {
      expect(url).toBe('https://fixture.invalid/blob');
      return new Response(bytes);
    },
  });
  const materialize = createRemoteAttachmentCore({ ...transfer, ...inbox });
  const send = (request: Record<string, unknown>) => inbox.handlePeerAttachment('sender', request, write, deliver);
  return { inbox, directory, controller, state, guard, write, deliver, transfer, materialize, send };
}

it('keeps a committed block offset after hold starts while its write resolves', async () => {
  const f = fixture();
  const file = await fs.open(path.join(root, 'block'), 'wx');
  const sink = { size: bytes.length, offset: 0, busy: false, file };
  try {
    const pending = writePeerBlock(sink, 0, bytes.toString('base64'), f.write, f.deliver);
    f.state.held = true;
    await pending;
    expect(sink.offset).toBe(bytes.length);
    expect((await file.stat()).size).toBe(bytes.length);
  } finally { await file.close(); }
});

it.each(['write', 'finish'])('revocation after staging %s prevents manifest publication and restores prior bytes', async op => {
  const f = fixture();
  const { ticket } = await f.send({ op: 'begin', ...integrity });
  const file = path.join(f.directory, String(ticket));
  const block = { op: 'write', ticket, offset: 0, data: bytes };
  if (op === 'finish') await f.send(block);
  const previous = await fs.readFile(file + '.json');
  const write = fs.writeFile;
  const rename = vi.spyOn(pinnedDirectory, 'replacePinnedSibling');
  vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
    await write(...args);
    f.state.lease = false;
  });
  await expect(f.send(op === 'finish' ? { op, ticket } : block)).rejects.toThrow('RETIRED');
  expect(rename).not.toHaveBeenCalled();
  expect(await fs.readFile(file + '.json')).toEqual(previous);
  expect(await fs.readFile(file)).toEqual(op === 'finish' ? bytes : Buffer.alloc(0));
  expect(await fs.readdir(f.directory)).toHaveLength(2);
});

it('delivers the committed manifest when hold starts at rename and preserves a foreign stage', async () => {
  const f = fixture();
  const { ticket } = await f.send({ op: 'begin', ...integrity });
  const tmp = path.join(f.directory, ticket + '.json.tmp');
  await fs.writeFile(tmp, 'foreign');
  const block = { op: 'write', ticket, offset: 0, data: bytes };
  await expect(f.send(block)).rejects.toMatchObject({ code: 'EEXIST' });
  expect(await fs.readFile(tmp, 'utf8')).toBe('foreign');
  await fs.unlink(tmp);
  await f.send(block);
  const rename = pinnedDirectory.replacePinnedSibling;
  vi.spyOn(pinnedDirectory, 'replacePinnedSibling').mockImplementation(async (...args) => {
    await rename(...args);
    f.state.held = true;
  });
  await expect(f.send({ op: 'finish', ticket })).resolves.toEqual({ ok: true });
  expect(f.state.held).toBe(true);
});

it.each(['held', 'owner', 'lease', 'document', 'abort', 'swap'])('blocks media publication after last progress for %s', async change => {
  const f = fixture();
  const target = path.join(root, 'out');
  await fs.mkdir(target);
  const destination = path.join(target, 'blob');
  const guard = { ...f.guard, root: target };
  const progress = vi.fn(() => {
    if (change === 'abort') f.controller.abort();
    else if (change === 'swap') {
      renameSync(target, target + '-old');
      mkdirSync(target);
    } else if (change === 'held') f.state.held = true;
    else f.state[change as 'owner' | 'lease' | 'document'] = false;
  });
  await expect(f.transfer.downloadToFile('key', destination, integrity, progress, guard.signal, guard)).rejects.toThrow();
  expect(progress).toHaveBeenCalledWith(bytes.length);
  expect(await fs.readdir(target)).toEqual([]);
  if (existsSync(target + '-old')) expect(await fs.readdir(target + '-old')).toEqual([]);
});

it('rejects traversal, existing destinations and redirected output directories before download', async () => {
  const f = fixture();
  const dest = path.join(root, 'existing');
  await fs.writeFile(dest, 'prior');
  const link = path.join(root, 'link');
  await fs.symlink(root, link, 'junction');
  for (const file of [dest, path.join(root, '..', 'outside'), path.join(link, 'out')]) {
    await expect(f.materialize({ ossKey: 'key' }, file, integrity, f.guard)).rejects.toThrow('FILE_PEER_DENIED');
  }
  expect(await fs.readFile(dest, 'utf8')).toBe('prior');
});

it.each(['held', 'owner', 'lease', 'document', 'abort'])('rechecks delivery after publishing media for %s', async change => {
  const f = fixture();
  const dest = path.join(root, 'out');
  const guard = { ...f.guard, assertDeliveryCurrent() {
    if (existsSync(dest)) {
      if (change === 'abort') f.controller.abort();
      else if (change === 'held') f.state.held = true;
      else f.state[change as 'owner' | 'lease' | 'document'] = false;
    }
    f.deliver();
  } };
  const result = f.materialize({ ossKey: 'key' }, dest, integrity, guard);
  if (change === 'held') await expect(result).resolves.toBeUndefined();
  else await expect(result).rejects.toThrow();
  expect(await fs.readFile(dest)).toEqual(bytes);
});

it.each(['held', 'owner', 'lease', 'document', 'abort'])('streams a real peer file and never cancels a finished ticket after %s', async change => {
  const f = fixture();
  const source = path.join(root, 'source');
  const payload = Buffer.alloc(1024 * 1024 + 1, 7);
  await fs.writeFile(source, payload);
  const core = createFilePeerCore({
    tempRoot: () => root,
    readDeviceLinkSettings: () => ({ remoteControlEnabled: true, revokedControllers: [] }),
    resolveAuthorizedMedia: async () => ({ absPath: source, mimeType: 'application/octet-stream' }),
    handlePeerAttachment: f.inbox.handlePeerAttachment,
    captureGuard: () => f.guard,
  });
  core.setFilePeerStreamTransport(() => true);
  const ops: string[] = [];
  const rpc = async (_channel: string, args: unknown[]) => {
    const request = args[0] as { request: { op: string } };
    ops.push(request.request.op);
    const result = await core.requestFilePeer('sender', request, rpc);
    if (request.request.op === 'finish') {
      if (change === 'abort') f.controller.abort();
      else if (change === 'held') f.state.held = true;
      else f.state[change as 'owner' | 'lease' | 'document'] = false;
    }
    return { ok: true, result };
  };
  const invoke = async (_peer: string, _channel: string, args: unknown[]) =>
    ({ ok: true, result: await core.requestFilePeer('sender', args[0], rpc) });
  try {
    const received = await core.tryPeerFile('receiver', 'xdt-file://local/?path=/test', invoke);
    expect((await fs.readFile(received!.path)).equals(payload)).toBe(true);
    await received!.dispose();
    const result = core.tryUploadPeerAttachment('receiver', source, undefined, invoke);
    if (change === 'held') {
      const ref = parseRemoteAttachmentRef((await result)!)!;
      expect(f.state.held).toBe(true);
      f.state.held = false;
      const copy = path.join(root, 'copy');
      await f.materialize(ref, copy, undefined, f.guard);
      expect((await fs.readFile(copy)).equals(payload)).toBe(true);
      await expect(f.materialize(ref, copy + '2', undefined, { ...f.guard, peer: 'other' })).rejects.toThrow('FILE_PEER_DENIED');
      expect(existsSync(copy + '2')).toBe(false);
    } else await expect(result).rejects.toThrow();
    expect(ops).toEqual(['begin', 'write', 'write', 'finish']);
    expect(await fs.readdir(f.directory)).toHaveLength(2);
  } finally { core.stopFilePeers(); }
});

it('rejects a queued hold before creating a ticket and removes only its own staged begin', async () => {
  const f = fixture();
  const begin = () => f.send({ op: 'begin', ...integrity });
  const queued = begin();
  f.state.held = true;
  await expect(queued).rejects.toThrow('HELD');
  expect(existsSync(f.directory)).toBe(false);
  f.state.held = false;
  const write = fs.writeFile;
  vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
    await write(...args);
    f.state.owner = false;
  });
  await expect(begin()).rejects.toThrow('FILE_PEER_CANCELLED');
  expect(await fs.readdir(f.directory)).toEqual([]);
});

it('does not send a queued block after a progress callback revokes writing', async () => {
  const { uploadPeerAttachment } = await import('@cindy/device-link');
  const f = fixture();
  const ops: unknown[] = [];
  await expect(uploadPeerAttachment(
    { ...integrity, size: 1024 * 1024 + 1 },
    async () => bytes.toString('base64'),
    async request => {
      ops.push(request.op);
      return { ticket: 'cccccccc-cccc-cccc-cccc-cccccccccccc' };
    },
    f.write, () => { f.state.held = true; }, false, f.deliver,
  )).rejects.toThrow('HELD');
  expect(ops).toEqual(['begin', 'write', 'cancel']);
});

it('rejects guarded destination publication atomically without overwriting an existing file', async () => {
  const f = fixture();
  const targetDir = path.join(root, 'race');
  await fs.mkdir(targetDir);
  const dest = path.join(targetDir, 'blob');
  const directory = pinTransferEntry(targetDir, true);
  const first = await openTransferStage(dest + '.first.part', directory);
  const second = await openTransferStage(dest + '.second.part', directory);
  try {
    await fs.writeFile(first.handle, 'first-payload');
    await first.handle.close();
    await fs.writeFile(second.handle, 'second-payload');
    await second.handle.close();
    await first.publish(dest);
    await expect(second.publish(dest)).rejects.toThrow('FILE_PEER_DENIED');
    await second.discard();
    expect(await fs.readFile(dest, 'utf8')).toBe('first-payload');
    expect(await fs.readdir(targetDir)).toEqual(['blob']);
  } finally {
    await first.discard();
    await second.discard();
  }
  const dest2 = path.join(targetDir, 'media');
  const guard = { ...f.guard, root: targetDir };
  const [a, b] = await Promise.allSettled([
    f.materialize({ ossKey: 'key-a' }, dest2, integrity, guard),
    f.materialize({ ossKey: 'key-b' }, dest2, integrity, guard),
  ]);
  const fulfilled = [a, b].filter(r => r.status === 'fulfilled');
  const rejected = [a, b].filter(r => r.status === 'rejected');
  expect(fulfilled).toHaveLength(1);
  expect(rejected).toHaveLength(1);
  expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ message: 'FILE_PEER_DENIED' });
  expect(await fs.readFile(dest2)).toEqual(bytes);
  expect((await fs.readdir(targetDir)).sort()).toEqual(['blob', 'media']);
});

it('cancels the response stream and aborts fetch when guarded download fails before pipeline', async () => {
  const f = fixture();
  let cancelled = false;
  let fetchAborted = false;
  const presign = async <T>() => ({ getUrl: 'https://fixture.invalid/blob' }) as T;
  const transfer = createMediaTransfer({
    deviceLinkApiFetch: presign,
    officialDeviceLinkApiFetch: presign,
    mediaRouteForUpload: () => { throw new Error('unexpected upload route'); },
    requireAppCapability: f.write,
    uploadFetch: async () => { throw new Error('unexpected upload'); },
    fetch: async (_url, init) => {
      init?.signal?.addEventListener('abort', () => { fetchAborted = true; });
      f.state.held = true;
      const body = new ReadableStream<Uint8Array>({
        cancel() { cancelled = true; },
      });
      return new Response(body);
    },
  });
  await expect(
    transfer.downloadToFile('key', path.join(root, 'aborted'), integrity, undefined, f.guard.signal, f.guard),
  ).rejects.toThrow('HELD');
  expect(cancelled).toBe(true);
  expect(fetchAborted).toBe(true);
});

it.each([false, true])('cleans up a late guarded begin ticket on upload abort only when guard stays valid (revoked=%s)', async (revoked) => {
  const f = fixture();
  const core = createFilePeerCore({
    tempRoot: () => root,
    readDeviceLinkSettings: () => ({ remoteControlEnabled: true, revokedControllers: [] }),
    resolveAuthorizedMedia: async () => ({ absPath: path.join(root, 'unused') }),
    handlePeerAttachment: f.inbox.handlePeerAttachment,
    captureGuard: () => f.guard,
  });
  core.setFilePeerStreamTransport(() => true);
  let releaseBegin!: () => void;
  const beginStarted = new Promise<void>(resolve => { releaseBegin = resolve; });
  let resolveBeginResponse!: () => void;
  let markCancelDone!: () => void;
  const cancelDone = new Promise<void>(resolve => { markCancelDone = resolve; });
  const ops: string[] = [];
  const rpc = async (_channel: string, args: unknown[]) => {
    const request = args[0] as { request: { op: string } };
    ops.push(request.request.op);
    if (request.request.op === 'begin') {
      const actual = await core.requestFilePeer('sender', request, rpc);
      releaseBegin();
      await new Promise<void>(resolve => { resolveBeginResponse = resolve; });
      return { ok: true, result: actual };
    }
    const res = await core.requestFilePeer('sender', request, rpc);
    if (request.request.op === 'cancel') markCancelDone();
    return { ok: true, result: res };
  };
  const invoke = async (_peer: string, _channel: string, args: unknown[]) =>
    ({ ok: true, result: await core.requestFilePeer('sender', args[0], rpc) });
  const uploadAbort = new AbortController();
  try {
    const pending = core.tryUploadPeerAttachment('receiver', bytes, undefined, invoke, undefined, uploadAbort.signal);
    await beginStarted;
    if (revoked) f.state.lease = false;
    uploadAbort.abort();
    await expect(pending).rejects.toThrow('FILE_PEER_CANCELLED');
    resolveBeginResponse();
    if (revoked) {
      await new Promise<void>(resolve => setImmediate(resolve));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(ops).toEqual(['begin']);
    } else {
      await cancelDone;
      expect(ops).toEqual(['begin', 'cancel']);
      expect(await fs.readdir(f.directory)).toEqual([]);
    }
  } finally {
    core.stopFilePeers();
  }
});
