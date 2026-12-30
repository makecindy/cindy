import { createHash, randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { teammateFolderName } from '@cindy/maker-shared/teammate-project';
import { assertBotHome, captureWorkspaceWithIdentity } from '../workspace-migration/service.js';
import { createLogger } from '../logger.js';
import { workspaceEntryIdentity } from '../workspace-migration/tree.js';
import { pinDirectory } from '../utils/pinnedDirectory.js';
import { isNetworkOrDevicePath } from './chatServerReplyAttachments.js';

const maxFile = 25 * 1024 * 1024;
const maxTotal = 4 * maxFile;
const lifetime = 600_000;

export interface AttachmentTarget {
  sessionId: string;
  teammateId: string;
  groupId: string;
  threadRootId?: string;
}

type Source =
  | { kind: 'workspace'; workingDir: string; path: string }
  | { kind: 'private'; name: string; read: (maxBytes: number) => Promise<Buffer> };

export interface AttachmentDestination extends AttachmentTarget {
  groupName: string;
  isExternal?: boolean;
  threadTitle?: string;
}

export interface AttachmentSummary {
  groupName: string;
  isExternal: boolean;
  threadTitle?: string;
  files: { name: string; size: number }[];
  totalBytes: number;
}

interface Receipt {
  ref: string;
  name: string;
  size: number;
  sha256: string;
  expiresAt: number;
}

type DestinationLookup = (sessionId: string, groupId: string, targetMessageId?: string) => Promise<AttachmentDestination | null>;
interface Entry {
  target: AttachmentTarget;
  receipt: Receipt;
  read: () => Promise<Buffer>;
  lookup?: DestinationLookup;
}

const entries = new Map<string, Entry>();

function reject(code: string): never {
  throw new AttachmentError(code);
}
class AttachmentError extends Error {}

const log = createLogger('teammate-attachment');
const diagnosticCodes = new Set([
  'EACCES', 'EPERM', 'ENOENT', 'ELOOP', 'ENOTDIR', 'EIO', 'EMFILE',
  'MODULE_NOT_FOUND', 'ERR_DLOPEN_FAILED', 'PRECONDITION_FAILED',
]);
const lastWarning = new Map<string, number>();

function failure(error: unknown, stage: 'issue' | 'resolve' | 'summary') {
  if (error instanceof AttachmentError) return { ok: false as const, errorCode: error.message };
  const raw = error instanceof Error ? Object.getOwnPropertyDescriptor(error, 'code')?.value : undefined;
  const code = typeof raw === 'string' && diagnosticCodes.has(raw) ? raw : 'UNKNOWN';
  const key = stage + ':' + code;
  const now = Date.now();
  const previous = lastWarning.get(key);
  if (previous === undefined || now - previous >= 60_000) {
    lastWarning.set(key, now);
    log.warn('Attachment operation failed', { stage, code });
  }
  return { ok: false as const, errorCode: 'ATTACHMENT_UNAVAILABLE' };
}

function insideCanonicalRoot(root: string, file: string) {
  return file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

async function captureWorkspaceRoot(root: string, teammateId: string) {
  const initial = await fs.lstat(root, { bigint: true });
  if (initial.isDirectory()) {
    const identity = workspaceEntryIdentity(initial);
    return {
      directory: root,
      assertPinnedRoot(stat: BigIntStats) {
        if (workspaceEntryIdentity(stat) !== identity) reject('FILE_CHANGED');
      },
    };
  }
  if (!initial.isSymbolicLink()) reject('UNSAFE_FILE');
  const home = path.dirname(root);
  const owner = path.dirname(path.dirname(home));
  const segment = teammateFolderName(teammateId);
  if (!segment || path.relative(path.join(owner, 'bots', segment, 'workspace'), root)) reject('UNSAFE_FILE');
  const homePin = pinDirectory(owner, home);
  try {
    await assertBotHome(owner, teammateId);
    const workspace = await captureWorkspaceWithIdentity(owner, teammateId);
    if (!workspace.completedRedirect) reject('UNSAFE_FILE');
    return {
      directory: workspace.directory,
      assertPinnedRoot: workspace.assertPinnedRoot,
      assertCurrent() {
        const pin = pinDirectory(owner, home);
        try {
          if (pin.stat.dev !== homePin.stat.dev || pin.stat.ino !== homePin.stat.ino) reject('FILE_CHANGED');
          workspace.assertCurrent();
        } finally { pin.close(); }
      },
    };
  } finally { homePin.close(); }
}

function workspaceRelativePath(root: string, file: string) {
  const relative = path.relative(root, file);
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) return;
  return relative;
}

async function workspaceReader(source: Extract<Source, { kind: 'workspace' }>, teammateId: string) {
  const root = path.resolve(source.workingDir);
  if (!path.isAbsolute(source.workingDir) || isNetworkOrDevicePath(source.workingDir) ||
      isNetworkOrDevicePath(source.path)) reject('OUTSIDE_WORKSPACE');
  const workspace = await captureWorkspaceRoot(root, teammateId);
  const requested = path.resolve(root, source.path);
  const relative = workspaceRelativePath(root, requested) ??
    (workspace.assertCurrent && path.isAbsolute(source.path) ? workspaceRelativePath(workspace.directory, requested) : undefined);
  if (!relative) reject('OUTSIDE_WORKSPACE');
  const file = path.join(root, relative);
  const canonical = await fs.realpath(root);
  if (workspace.assertCurrent && path.relative(workspace.directory, canonical)) reject('FILE_CHANGED');
  return async () => {
    workspace.assertCurrent?.();
    const real = await fs.realpath(file);
    if (!insideCanonicalRoot(canonical, real)) reject('SYMLINK_OUTSIDE_WORKSPACE');
    const parentPath = path.join(workspace.directory, path.relative(canonical, path.dirname(real)));
    const parent = pinDirectory(workspace.directory, parentPath, { assertRoot: workspace.assertPinnedRoot });
    try {
      workspace.assertCurrent?.();
      const pinnedFile = path.join(parent.path, path.basename(real));
      const expected = await fs.lstat(pinnedFile, { bigint: true });
      if (!expected.isFile() || expected.nlink !== 1n || !expected.ino) reject('UNSAFE_FILE');
      if (expected.size > BigInt(maxFile)) reject('FILE_TOO_LARGE');
      const handle = await fs.open(pinnedFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const before = await handle.stat({ bigint: true });
        if (before.dev !== expected.dev || before.ino !== expected.ino || before.size !== expected.size ||
            before.nlink !== 1n || await fs.realpath(file) !== real) reject('FILE_CHANGED');
        const bytes = Buffer.alloc(Number(before.size));
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) reject('FILE_CHANGED');
          offset += bytesRead;
        }
        const after = await handle.stat({ bigint: true });
        if (after.nlink !== 1n || before.size !== after.size || before.ctimeNs !== after.ctimeNs ||
            before.mtimeNs !== after.mtimeNs) reject('FILE_CHANGED');
        workspace.assertCurrent?.();
        return bytes;
      } finally {
        await handle.close();
      }
    } finally {
      parent.close();
    }
  };
}

function digest(bytes: Buffer) {
  if (bytes.length > maxFile) reject('FILE_TOO_LARGE');
  if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) reject('INVALID_PDF');
  return createHash('sha256').update(bytes).digest('hex');
}

export async function issueAttachmentRef(input: AttachmentTarget & { source: Source; lookup?: DestinationLookup }) {
  try {
    const { sessionId, teammateId, groupId, threadRootId, source, lookup } = input;
    if (!sessionId || !teammateId || !groupId || threadRootId === '') reject('INVALID_TARGET');
    const target = { sessionId, teammateId, groupId, threadRootId };
    const name = source.kind === 'workspace' ? path.basename(source.path) : source.name;
    if (!name || /[\\/\p{Cc}\p{Cf}]/u.test(name) || !/\.pdf$/i.test(name)) reject('INVALID_FILENAME');
    const read = source.kind === 'workspace' ? await workspaceReader(source, teammateId) : privateReader(source);
    const bytes = await read();
    const sha256 = digest(bytes);
    const now = Date.now();
    for (const [key, entry] of entries) {
      if (entry.receipt.expiresAt <= now) entries.delete(key);
    }
    if (entries.size >= 2048) reject('ATTACHMENT_STORE_FULL');
    const receipt = { ref: randomUUID(), name, size: bytes.length, sha256, expiresAt: now + lifetime };
    entries.set(receipt.ref, { receipt, target, read, lookup });
    setTimeout(() => entries.delete(receipt.ref), lifetime).unref();
    return { ok: true as const, ...receipt };
  } catch (error) {
    return failure(error, 'issue');
  }
}

function privateReader({ kind, read }: Extract<Source, { kind: 'private' }>) {
  if (kind !== 'private') reject('INVALID_SOURCE');
  return async () => {
    const bytes = await read(maxFile);
    if (bytes.length > maxFile) reject('FILE_TOO_LARGE');
    return Buffer.from(bytes);
  };
}

function check(target: AttachmentTarget, refs: readonly string[]) {
  if (!refs.length || refs.length > 10) reject('INVALID_ATTACHMENT_COUNT');
  let totalBytes = 0;
  const selected = refs.map(ref => {
    const entry = entries.get(ref);
    if (!entry) reject('UNKNOWN_ATTACHMENT');
    const bound = entry.target;
    if (bound.sessionId !== target.sessionId || bound.teammateId !== target.teammateId ||
        bound.groupId !== target.groupId || bound.threadRootId !== target.threadRootId) reject('TARGET_MISMATCH');
    if (entry.receipt.expiresAt <= Date.now()) reject('ATTACHMENT_EXPIRED');
    totalBytes += entry.receipt.size;
    if (totalBytes > maxTotal) reject('ATTACHMENTS_TOO_LARGE');
    return entry;
  });
  return { selected, totalBytes };
}

export async function resolveAttachmentRefs(input: AttachmentTarget & { refs: readonly string[] }) {
  try {
    const { selected } = check(input, input.refs);
    const files = [];
    for (const { receipt, read } of selected) {
      const bytes = await read();
      if (digest(bytes) !== receipt.sha256 || bytes.length !== receipt.size) reject('FILE_CHANGED');
      files.push({ ...receipt, bytes });
    }
    if (selected.some(entry => entry.receipt.expiresAt <= Date.now())) reject('ATTACHMENT_EXPIRED');
    return { ok: true as const, files };
  } catch (error) {
    return failure(error, 'resolve');
  }
}

export async function attachmentSummary(sessionId: string, thread: boolean, args: Record<string, unknown>) {
  try {
    const { attachment_refs: refs, group_id: group, target_message_id: message } = args;
    if (!Array.isArray(refs) || !refs.length || refs.length > 10 || refs.some(ref => typeof ref !== 'string') ||
        (group !== undefined && (typeof group !== 'string' || !group.trim())) ||
        (thread && (typeof message !== 'string' || !message)) || args.also_share_to_main) reject('INVALID_ATTACHMENTS');
    const first = entries.get(refs[0]);
    if (!first || first.target.sessionId !== sessionId || !first.lookup) reject('UNKNOWN_ATTACHMENT');
    const target = await first.lookup(sessionId, typeof group === 'string' ? group : 'current',
      thread ? String(message) : undefined);
    if (!target || target.isExternal !== false || !target.groupName) reject('EXTERNAL_GROUP');
    if (target.sessionId !== sessionId || thread !== !!target.threadRootId ||
        (thread && !target.threadTitle)) reject('TARGET_MISMATCH');
    const { selected, totalBytes } = check(target, refs);
    const summary: AttachmentSummary = {
      groupName: target.groupName, isExternal: false, threadTitle: target.threadTitle,
      files: selected.map(({ receipt: { name, size } }) => ({ name, size })), totalBytes,
    };
    return { ok: true as const, summary };
  } catch (error) {
    return failure(error, 'summary');
  }
}
