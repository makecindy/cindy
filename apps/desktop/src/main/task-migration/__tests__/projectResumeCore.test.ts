import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parsePeerAttachmentRef } from '@cindy/device-link';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createProjectResumes } from '../projectResumeCore.js';
import { stageProject } from '../projectTransferCore.js';

vi.mock('../projectTransferCore.js', () => ({
  stageProject: vi.fn(async () => ({})),
  publishProject: async (_snapshot: unknown, dir: string, send: (file: string) => Promise<unknown>) => {
    const file = path.join(dir, 'archive');
    await fs.writeFile(file, 'verified test copy');
    return send(file);
  },
}));

let root: string;
beforeEach(async () => {
  vi.clearAllMocks();
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'resume-check-'));
});
afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(root, { recursive: true, force: true });
});

function example() {
  const transfer = createProjectResumes();
  const file = { size: 3, sha256: 'a'.repeat(64), ref: 'test' };
  const input: Parameters<typeof transfer>[0] = {
    id: 'transfer',
    owner: {},
    peer: 'receiver',
    roots: ['/source'],
    root,
    current: () => true,
    source: { check: () => {} } as Parameters<typeof transfer>[0]['source'],
    upload: vi.fn(async (_file, checkpoint) => {
      if (!checkpoint.parts.length) {
        checkpoint.parts.push({ ticket: 'local-fixture', paths: new Set(['direct']) });
        throw Error('MIGRATION_DIRECT_UNAVAILABLE');
      }
      checkpoint.parts[0].resumedBytes = 2;
      checkpoint.parts[0].paths!.add('relay');
      return file;
    }),
  };
  return { transfer, input, file };
}

it('binds a frozen copy to the same account, computer and worktrees and replays only its receipt', async () => {
  const { transfer, input, file } = example();
  await expect(transfer(input)).rejects.toThrow('MIGRATION_DIRECT_UNAVAILABLE');
  for (const changed of [
    { owner: {} },
    { peer: 'other' },
    { source: { ...input.source, projectHistory: true } },
    { source: { ...input.source, projectReplay: true } },
    { source: { ...input.source, projectDelta: true } },
    { roots: ['/other'] },
    { roots: ['/source', '/tree'] },
  ]) {
    await expect(transfer({ ...input, ...changed })).rejects.toThrow('MIGRATION_ACCESS_REVOKED');
  }
  const receipt = await transfer(input);
  expect(receipt).toEqual({ file, transfer: { paths: ['direct', 'relay'], resumedBytes: 2 } });
  expect(await transfer(input)).toEqual(receipt);
  expect(stageProject).toHaveBeenCalledTimes(1);
  expect(input.upload).toHaveBeenCalledTimes(2);
  expect(await fs.readdir(root)).toEqual([]);
});

it('drops staging as soon as the owner changes during transfer', async () => {
  const { transfer, input } = example();
  await expect(transfer({ ...input, current: () => false })).rejects.toThrow();
  expect(await fs.readdir(root)).toEqual([]);
  await expect(transfer(input)).rejects.toThrow('MIGRATION_DIRECT_UNAVAILABLE');
  expect(stageProject).toHaveBeenCalledTimes(2);
});

it('fences receiver-initiated reads by peer, owner, authorization generation and release', async () => {
  const { transfer, input } = example();
  const pull = { ...input, access: '1:0' };
  const receipt = await transfer(pull);
  expect(input.upload).not.toHaveBeenCalled();
  expect(await transfer(pull)).toEqual(receipt);
  if ('parts' in receipt.file) throw new Error('unexpected multipart');
  const token = receipt.pullToken!;
  const ticket = parsePeerAttachmentRef(receipt.file.ref)!.ticket;
  const request = { action: 'project-read' as const, token, ticket, offset: 0 };
  const read = (owner = input.owner, peer = input.peer, access = pull.access) =>
    transfer.serve(request, owner, peer, () => access, input.source.check);
  await expect(read({})).rejects.toThrow('MIGRATION_ACCESS_REVOKED');
  await expect(transfer.serve({ action: 'project-delta', token, tree: 0, mask: 'AQ==' },
    input.owner, input.peer, () => pull.access, input.source.check)).rejects.toThrow('MIGRATION_ACCESS_REVOKED');
  await expect(read(input.owner, 'other')).rejects.toThrow('MIGRATION_ACCESS_REVOKED');
  await expect(read(input.owner, input.peer, '2:0')).rejects.toThrow('MIGRATION_ACCESS_REVOKED');
  await expect(read()).resolves.toEqual({ offset: 0, data: Buffer.from('verified test copy').toString('base64') });
  const close = { action: 'project-release' as const, token };
  await expect(transfer.serve(close, input.owner, 'other', () => pull.access, input.source.check))
    .rejects.toThrow('MIGRATION_ACCESS_REVOKED');
  await transfer.serve(close, input.owner, input.peer, () => pull.access, input.source.check);
  expect(await fs.readdir(root)).toEqual([]);
  await expect(read()).rejects.toThrow('MIGRATION_ACCESS_REVOKED');
});

it('expires an interrupted snapshot after 30 minutes and starts a new one on a late retry', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { transfer, input } = example();
  await expect(transfer(input)).rejects.toThrow();
  const [dir] = await fs.readdir(root);
  expect(dir).toMatch(/^resume-/);
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  await expect(transfer(input)).rejects.toThrow('MIGRATION_DIRECT_UNAVAILABLE');
  expect(stageProject).toHaveBeenCalledTimes(2);
  vi.useRealTimers();
  await expect.poll(() => fs.readdir(root)).not.toContain(dir);
});
