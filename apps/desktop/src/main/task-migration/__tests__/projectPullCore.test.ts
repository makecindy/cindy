import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parsePeerAttachmentRef, PROJECT_READ_BYTES, type MigrationFile } from '@cindy/device-link';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { projectTransferPath } from '../../../shared/setupMigration.js';
import { createProjectPull } from '../projectPullCore.js';

const noop = () => {};
it('uses only the selected peer and its live connection when the transport has no Agent-Net path', () => {
  const open = {
    deviceId: 'source', open: true, path: 'relay' as const,
    rttMs: 42, sentAgoMs: 1, receivedAgoMs: 2,
  };
  const links = [{ ...open, deviceId: 'other', path: 'direct' as const }, open];
  expect(projectTransferPath({ links }, 'source')).toBe('relay');
  expect(projectTransferPath({ links }, 'unseen')).toBeNull();
  expect(projectTransferPath({ links: [{ ...open, open: false }] }, 'source')).toBeNull();
  expect(projectTransferPath({
    links, agentNetRoutes: [{ deviceId: 'source', path: 'direct', rttMs: 3 }],
  }, 'source')).toBe('direct');
  expect(projectTransferPath({
    links, agentNetRoutes: [{ deviceId: 'source', path: 'connecting', rttMs: null }],
  }, 'source')).toBe('relay');
});

let root: string;
let dir: string;
let file: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-pull-'));
  dir = await fs.mkdtemp(path.join(root, 'grant-'));
  file = path.join(dir, 'payload');
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});
function ticket(file: MigrationFile) {
  if ('parts' in file) throw new Error('unexpected multipart');
  return parsePeerAttachmentRef(file.ref)!.ticket;
}

it('serves only the authorized snapshot in bounded chunks, including the short final block', async () => {
  const bytes = randomBytes(PROJECT_READ_BYTES + 7);
  await fs.writeFile(file, bytes);
  const source = createProjectPull(dir);
  const ref = ticket(await source.register(file, noop));
  const first = await source.block(ref, 0, noop);
  const last = await source.block(ref, PROJECT_READ_BYTES, noop);
  expect(Buffer.from(first.data, 'base64').length).toBe(PROJECT_READ_BYTES);
  expect(Buffer.concat([Buffer.from(first.data, 'base64'), Buffer.from(last.data, 'base64')]).equals(bytes)).toBe(true);
  for (const offset of [-1, 1, 2 * PROJECT_READ_BYTES])
    await expect(source.block(ref, offset, noop)).rejects.toThrow('MIGRATION_ACCESS_REVOKED');
  await expect(createProjectPull(dir).block(ref, 0, noop)).rejects.toThrow('MIGRATION_ACCESS_REVOKED');
  let calls = 0;
  await expect(source.block(ref, 0, () => {
    if (++calls === 3) throw new Error('MIGRATION_ACCESS_REVOKED');
  })).rejects.toThrow('MIGRATION_ACCESS_REVOKED');
});

it('refuses paths outside staging, hard links and replacements after approval', async () => {
  const outside = path.join(root, 'other');
  await fs.writeFile(outside, 'other');
  const source = createProjectPull(dir);
  await expect(source.register(outside, noop)).rejects.toThrow('MIGRATION_INVALID_FILE');
  await fs.link(outside, file);
  await expect(source.register(file, noop)).rejects.toThrow('MIGRATION_INVALID_FILE');
  await fs.unlink(file);
  await fs.writeFile(file, 'first');
  const ref = ticket(await source.register(file, noop));
  await fs.rename(file, path.join(dir, 'old'));
  await fs.writeFile(file, 'newer');
  await expect(source.block(ref, 0, noop)).rejects.toThrow('MIGRATION_WORKSPACE_CHANGED');
});
