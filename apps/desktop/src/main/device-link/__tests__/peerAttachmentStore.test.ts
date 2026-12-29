import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
const state = vi.hoisted(() => ({ root: '', peer: 'a', current: true }));
vi.mock('../../appSessionState', () => ({ ownerScopedUserDataPath: () => state.root }));
vi.mock('../broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: () => ({}),
  isDataOwnerBroadcastScopeCurrent: () => state.current,
}));
vi.mock('../invoke-context', () => ({
  getDeviceLinkInvokeContext: () => ({ controllerDeviceId: state.peer }),
}));
import { handlePeerAttachment, copyPeerAttachment } from '../peerAttachmentStore';
beforeEach(async () => {
  state.root = await mkdtemp(path.join(os.tmpdir(), 'cindy-peer-upload-'));
  state.current = true;
  state.peer = 'a';
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(state.root, { recursive: true, force: true });
});
const metadata = {
  size: 5,
  sha256: createHash('sha256').update('hello').digest('hex'),
  mimeType: 'text/plain',
};
it('frees a finished but never delivered ticket when its sender releases it', async () => {
  const { ticket } = (await handlePeerAttachment('a', { op: 'begin', ...metadata })) as { ticket: string };
  await handlePeerAttachment('a', { op: 'write', ticket, offset: 0, data: 'aGVsbG8=' });
  await handlePeerAttachment('a', { op: 'finish', ticket });
  await expect(handlePeerAttachment('b', { op: 'cancel', ticket })).rejects.toThrow('DENIED');
  expect((await fs.readdir(state.root)).sort()).toEqual([ticket, `${ticket}.json`]);
  await handlePeerAttachment('a', { op: 'cancel', ticket });
  expect(await fs.readdir(state.root)).toEqual([]);
});
it('expires unfinished tickets after one idle hour even without admission sweeping', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  const { ticket } = (await handlePeerAttachment('a', { op: 'begin', ...metadata })) as {
    ticket: string;
  };
  clock.mockReturnValue(60 * 60_000 + 1);
  await expect(
    handlePeerAttachment('a', { op: 'write', ticket, offset: 0, data: 'aGVsbG8=' }),
  ).rejects.toThrow('DENIED');
  await expect(handlePeerAttachment('a', { op: 'finish', ticket })).rejects.toThrow('DENIED');
  await expect(handlePeerAttachment('a', { op: 'cancel', ticket })).resolves.toEqual({ ok: true });
});
it('serializes admission sweeping with an in-flight ticket write and rechecks its timestamp', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  const { ticket } = (await handlePeerAttachment('a', { op: 'begin', ...metadata })) as {
    ticket: string;
  };
  clock.mockReturnValue(60 * 60_000 - 1);
  const rename = fs.rename.bind(fs);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const spy = vi.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
    await hold;
    await rename(from, to);
  });
  const write = handlePeerAttachment('a', { op: 'write', ticket, offset: 0, data: 'aGVsbG8=' });
  await vi.waitFor(() => expect(spy).toHaveBeenCalled());
  clock.mockReturnValue(60 * 60_000 + 1);
  const admission = handlePeerAttachment('a', { op: 'begin', ...metadata });
  release();
  await Promise.all([write, admission]);
  expect(await readFile(path.join(state.root, ticket), 'utf8')).toBe('hello');
  await handlePeerAttachment('a', { op: 'finish', ticket });
  clock.mockReturnValue(2 * 60 * 60_000);
  await copyPeerAttachment({ ...metadata, ticket }, path.join(state.root, 'completed'));
});
it('verifies complete bytes, retains retryable staging and fences another controller', async () => {
  const { ticket } = (await handlePeerAttachment('a', { op: 'begin', ...metadata })) as {
    ticket: string;
  };
  await handlePeerAttachment('a', {
    op: 'write',
    ticket,
    offset: 0,
    data: Buffer.from('hello').toString('base64'),
  });
  await expect(
    copyPeerAttachment({ ...metadata, ticket }, path.join(state.root, 'out')),
  ).rejects.toThrow();
  await handlePeerAttachment('a', { op: 'finish', ticket });
  await copyPeerAttachment({ ...metadata, ticket }, path.join(state.root, 'out'));
  expect(await readFile(path.join(state.root, 'out'), 'utf8')).toBe('hello');
  state.peer = 'b';
  await copyPeerAttachment({ ...metadata, ticket }, path.join(state.root, 'out-explicit'), 'a');
  expect(await readFile(path.join(state.root, 'out-explicit'), 'utf8')).toBe('hello');
  await expect(
    copyPeerAttachment({ ...metadata, ticket }, path.join(state.root, 'out2')),
  ).rejects.toThrow('DENIED');
  await expect(handlePeerAttachment('b', { op: 'cancel', ticket })).rejects.toThrow('DENIED');
  state.current = false;
  await expect(handlePeerAttachment('a', { op: 'cancel', ticket })).rejects.toThrow('CANCELLED');
});
it('rejects incorrect hashes and out of order writes', async () => {
  const { ticket } = (await handlePeerAttachment('a', { op: 'begin', ...metadata })) as {
    ticket: string;
  };
  await expect(
    handlePeerAttachment('a', { op: 'write', ticket, offset: 2, data: 'eA==' }),
  ).rejects.toThrow('BLOCK');
  await handlePeerAttachment('a', {
    op: 'write',
    ticket,
    offset: 0,
    data: Buffer.from('wrong').toString('base64'),
  });
  await expect(handlePeerAttachment('a', { op: 'finish', ticket })).rejects.toThrow('INTEGRITY');
});
it('admits attachments of any size when the disk has room, reserving unwritten in-flight bytes', async () => {
  const gib = 1024 ** 3;
  const statfs = vi.spyOn(fs, 'statfs');
  statfs.mockResolvedValue({ bavail: 16, bsize: gib } as Awaited<ReturnType<typeof fs.statfs>>);
  const large = { size: 5 * gib, sha256: 'a'.repeat(64) };
  const first = (await handlePeerAttachment('a', { op: 'begin', ...large })) as { ticket: string };
  expect(first.ticket).toMatch(/^[a-f0-9-]{36}$/);
  await expect(handlePeerAttachment('a', { op: 'begin', ...large })).rejects.toThrow(
    'FILE_PEER_STORAGE',
  );
  await handlePeerAttachment('a', { op: 'cancel', ticket: first.ticket });
  statfs.mockResolvedValue({ bavail: 15, bsize: gib } as Awaited<ReturnType<typeof fs.statfs>>);
  await expect(handlePeerAttachment('a', { op: 'begin', ...large })).rejects.toThrow(
    'FILE_PEER_STORAGE',
  );
});
it('accepts raw-byte blocks and lands writes dispatched back to back in order', async () => {
  const content = Buffer.from('hello world');
  const meta = { size: content.length, sha256: createHash('sha256').update(content).digest('hex') };
  const { ticket } = (await handlePeerAttachment('a', { op: 'begin', ...meta })) as {
    ticket: string;
  };
  await Promise.all([
    handlePeerAttachment('a', { op: 'write', ticket, offset: 0, data: content.subarray(0, 4) }),
    handlePeerAttachment('a', { op: 'write', ticket, offset: 4, data: content.subarray(4, 8) }),
    handlePeerAttachment('a', {
      op: 'write',
      ticket,
      offset: 8,
      data: content.subarray(8).toString('base64'),
    }),
  ]);
  await handlePeerAttachment('a', { op: 'finish', ticket });
  expect(await readFile(path.join(state.root, ticket))).toEqual(content);
  const empty = (await handlePeerAttachment('a', { op: 'begin', ...meta })) as { ticket: string };
  await expect(
    handlePeerAttachment('a', {
      op: 'write',
      ticket: empty.ticket,
      offset: 0,
      data: Buffer.alloc(0),
    }),
  ).rejects.toThrow('BLOCK');
  await expect(
    handlePeerAttachment('a', {
      op: 'write',
      ticket: empty.ticket,
      offset: 0,
      data: Buffer.alloc(1024 * 1024 + 1),
    }),
  ).rejects.toThrow('BLOCK');
});

it('resumes only the same peer and content, using the stored byte count even after a lost finish reply', async () => {
  const { ticket } = (await handlePeerAttachment('a', { op: 'begin', ...metadata })) as { ticket: string };
  await handlePeerAttachment('a', { op: 'write', ticket, offset: 0, data: Buffer.from('hel') });
  const resume = { op: 'resume', ticket, ...metadata };
  await expect(handlePeerAttachment('b', resume)).rejects.toThrow('FILE_PEER_DENIED');
  await expect(handlePeerAttachment('a', { ...resume, size: 6 })).rejects.toThrow('FILE_PEER_DENIED');
  await expect(handlePeerAttachment('a', { ...resume, sha256: 'b'.repeat(64) })).rejects.toThrow(
    'FILE_PEER_DENIED',
  );
  await expect(handlePeerAttachment('a', resume)).resolves.toEqual({ ticket, offset: 3 });
  await handlePeerAttachment('a', { op: 'write', ticket, offset: 3, data: Buffer.from('lo') });
  await handlePeerAttachment('a', { op: 'finish', ticket });
  await expect(handlePeerAttachment('a', resume)).resolves.toEqual({ ticket, offset: 5 });
  state.current = false;
  await expect(handlePeerAttachment('a', resume)).rejects.toThrow();
});
