import { createDecipheriv, createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import * as tar from 'tar';
import { pinTransferEntry } from '../device-link/remoteAttachmentCore.js';
import { inventoryWorktree, sameRestoredWorktreeFiles } from '../worktree/recoveryArchiveIO.js';
import { selectPortableEntries } from './portableEntries.js';
import { readTaskMoveBindings, type TaskMoveBindingsBundle } from './moveBindingsBundle.js';
import { assertMemoryCapacity } from './resources.js';
import { checkGitDescription, reservedTaskPath } from './taskGitCore.js';
import type { PortableWorkspace } from './workspace.js';

function invalid(): never { throw new Error('MIGRATION_INVALID_MANIFEST'); }

function readMove(move: unknown, allowMove: boolean, sourceSessionId?: string) {
  if (move === undefined) return;
  if (!allowMove || !move || typeof move !== 'object' || Array.isArray(move) ||
      typeof (move as { autoContinue?: unknown }).autoContinue !== 'boolean') invalid();
  const { autoContinue, bindings, sourceWorkingDir, ...unknown } = move as Record<string, unknown> & { autoContinue: boolean };
  if (Object.keys(unknown).length) throw new Error('MIGRATION_UNSUPPORTED');
  if (bindings === undefined && sourceWorkingDir === undefined) return { autoContinue };
  if (!sourceSessionId) throw new Error('MIGRATION_UNSUPPORTED');
  if (typeof sourceWorkingDir !== 'string' || sourceWorkingDir.length > 4096 || sourceWorkingDir.includes('\0') ||
      !(path.posix.isAbsolute(sourceWorkingDir) || path.win32.isAbsolute(sourceWorkingDir))) invalid();
  const moved = readTaskMoveBindings(bindings, new Set([sourceSessionId]));
  if (!moved || (!moved.schedules.length && !moved.goals.length)) invalid();
  return { autoContinue, bindings: moved, sourceWorkingDir };
}

export function readPeerWorkspace(bytes: Buffer, allowMove = false, handoff?: string, sourceSessionId?: string) {
  const workspace = JSON.parse(bytes.toString('utf8')) as PortableWorkspace & {
    move?: { autoContinue: boolean; bindings?: TaskMoveBindingsBundle; sourceWorkingDir?: string };
    workers?: unknown; additionalWorkspaces?: unknown; transcripts?: unknown[];
  };
  const archive = workspace?.archive;
  if (workspace?.git !== undefined) {
    if (!allowMove || !workspace.move || !handoff || !workspace.git) invalid();
    checkGitDescription(workspace.git, handoff);
  }
  if (workspace?.version !== 1) invalid();
  const move = readMove(workspace.move, allowMove, sourceSessionId);
  if (workspace.gitMove || workspace.workers || workspace.additionalWorkspaces || workspace.transcripts?.length ||
      typeof archive?.file !== 'string' || !/^[a-f0-9-]{1,128}\.tar\.gz\.enc$/.test(archive.file) ||
      typeof workspace.key !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(workspace.key) ||
      typeof archive.iv !== 'string' || Buffer.from(archive.iv, 'base64').length !== 12 ||
      typeof archive.tag !== 'string' || Buffer.from(archive.tag, 'base64').length !== 16 ||
      !Number.isSafeInteger(workspace.unpackedBytes) || workspace.unpackedBytes < 0 ||
      workspace.unpackedBytes > 64 * 1024 ** 2 || !archive.files ||
      typeof archive.files !== 'object' || Array.isArray(archive.files)) invalid();
  const entries = Object.entries(archive.files);
  if (entries.length > 4096 || entries.some(([name, entry]) => name.split('/').some(reservedTaskPath) || entry?.kind === 'link') ||
      selectPortableEntries(archive.files, [], '/').skipped.length) invalid();
  return { ...workspace, move };
}

export async function restorePeerWorkspace(
  workspace: PortableWorkspace, encrypted: Buffer, dir: string, check: () => void,
  capture?: (file: string, directory: boolean) => void,
) {
  const { archive, unpackedBytes } = workspace;
  const maxOutputLength = unpackedBytes + 8 * 1024 ** 2;
  assertMemoryCapacity(maxOutputLength * 2 + encrypted.length * 3);
  check();
  const key = Buffer.from(workspace.key, 'base64');
  const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(archive.iv, 'base64'));
  key.fill(0);
  cipher.setAuthTag(Buffer.from(archive.tag, 'base64'));
  const plain = Buffer.concat([cipher.update(encrypted), cipher.final()]);
  check();
  const data = await promisify(gunzip)(plain, { maxOutputLength });
  check();
  const contents = new Map<string, Buffer[]>();
  let bytes = 0, rejected = false;
  const modeMask = process.platform === 'win32' ? 0o666 : 0o777;
  const entries = Object.entries(archive.files);
  const reader = tar.t({
    strict: true,
    onReadEntry(entry) {
      const name = entry.path.replace(/\/$/, '');
      if (name === '.' && !entries.length && entry.type === 'Directory') return void entry.resume();
      const expected = Object.hasOwn(archive.files, name) && archive.files[name];
      if (!expected || contents.has(name) || ((entry.mode ?? 0) & ~0o777) !== 0 ||
          ((entry.mode ?? 0) & modeMask) !== (expected.mode & modeMask) ||
          entry.type !== (expected.kind === 'file' ? 'File' : 'Directory')) {
        rejected = true;
        entry.resume();
        return;
      }
      const chunks: Buffer[] = [];
      contents.set(name, chunks);
      entry.on('data', (chunk: Buffer) => {
        bytes += chunk.byteLength;
        if (bytes > unpackedBytes) rejected = true;
        else chunks.push(chunk);
      });
    },
  });
  await pipeline(Readable.from([data]), reader);
  if (rejected || contents.size !== entries.length || bytes !== unpackedBytes) invalid();
  const pins = new Map<string, () => void>([[dir, pinTransferEntry(dir, true)]]);
  const sorted = entries.sort(([a], [b]) => a.length - b.length);
  for (const [name, entry] of sorted) {
    const target = path.join(dir, name);
    check();
    (pins.get(path.dirname(target)) ?? invalid)();
    const body = Buffer.concat(contents.get(name) ?? invalid());
    if (entry.kind === 'directory') {
      if (body.length) invalid();
      await fs.mkdir(target, { mode: 0o700 });
      pins.set(target, pinTransferEntry(target, true));
      capture?.(target, true);
    } else {
      if (createHash('sha256').update(body).digest('hex') !== entry.hash) invalid();
      const handle = await fs.open(target, 'wx', 0o600);
      try {
        const original = await handle.stat({ bigint: true });
        check();
        await handle.writeFile(body);
        check();
        const current = await fs.lstat(target, { bigint: true });
        check();
        if (original.dev !== current.dev || original.ino !== current.ino ||
            original.birthtimeNs !== current.birthtimeNs || current.size !== BigInt(body.length)) invalid();
        pins.set(target, pinTransferEntry(target));
        capture?.(target, false);
      } finally {
        await handle.close();
      }
    }
  }
  for (const [name, entry] of sorted.reverse()) {
    const target = path.join(dir, name);
    check();
    pins.get(target)!();
    await fs.chmod(target, entry.mode & modeMask);
    pins.get(target)!();
    capture?.(target, entry.kind === 'directory');
  }
  const expected = Object.fromEntries(entries.map(([name, entry]) => [
    name.split('/').join(path.sep), { ...entry, mode: entry.mode & modeMask },
  ]));
  if (!sameRestoredWorktreeFiles(await inventoryWorktree(dir, unpackedBytes), expected)) invalid();
  check();
}
