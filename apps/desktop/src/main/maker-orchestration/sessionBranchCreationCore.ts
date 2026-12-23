import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isIpcError } from '../../shared/ipc-errors.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export type ForkErrorCode =
  | 'SOURCE_NOT_FOUND'
  | 'MESSAGE_NOT_FOUND'
  | 'NOT_USER_MESSAGE'
  | 'NOT_CODEX_SESSION'
  | 'REMOTE_NOT_SUPPORTED'
  | 'SOURCE_NEVER_RAN'
  | 'NO_PRIOR_ASSISTANT'
  | 'CODEX_FORK_STATE_UNAVAILABLE'
  | 'UNSUPPORTED_HISTORY';

const FORK_ERROR_BRAND = Symbol('cindy.forkError');

export function forkError(code: ForkErrorCode, message: string): Error & { code: ForkErrorCode } {
  const err = new Error(message) as Error & { code: ForkErrorCode; [FORK_ERROR_BRAND]?: true };
  err.code = code;
  err[FORK_ERROR_BRAND] = true;
  return err;
}

export function isForkError(err: unknown): err is Error & { code: ForkErrorCode } {
  return err instanceof Error && (err as { [FORK_ERROR_BRAND]?: unknown })[FORK_ERROR_BRAND] === true;
}

export function canRecoverLocalAcpSideChat(
  source: { agentKind: string; agentDeviceId?: string | null },
  marker: { content: string; created_at: number; rewind_at: number | null },
): boolean {
  if (source.agentKind !== 'acp' || source.agentDeviceId || marker.rewind_at !== marker.created_at) return false;
  try {
    const value: unknown = JSON.parse(marker.content);
    return typeof value === 'object' && value !== null &&
      'reason' in value && value.reason === 'message-rewind' &&
      'sourceAgentKind' in value && value.sourceAgentKind === 'acp' &&
      'handoff' in value && typeof value.handoff === 'string' &&
      'consumed' in value && typeof value.consumed === 'boolean';
  } catch {
    return false;
  }
}

export async function createSideChatWithWriter<Session extends { id: string }>(sourceSessionId: string, childId: string | undefined, ports: {
  activeDataOwnerId(): string | null;
  ownerGeneration(): number;
  isOwnerBoundaryPending(): boolean;
  getDbClient(): unknown;
  createSideChat(sourceSessionId: string, childId: string | undefined, assertOwner: () => void): Promise<Session>;
  broadcastSessionCreated(sessionId: string): void;
  onFailure(error: unknown): never;
}): Promise<Session> {
  const owner = ports.activeDataOwnerId();
  const generation = ports.ownerGeneration();
  const client = ports.getDbClient();
  const assertOwner = () => {
    if (ports.activeDataOwnerId() !== owner || ports.ownerGeneration() !== generation
      || ports.isOwnerBoundaryPending() || ports.getDbClient() !== client) {
      throwIpcError('PERMISSION_DENIED', 'The side chat owner changed');
    }
  };
  try {
    assertOwner();
    const session = await ports.createSideChat(sourceSessionId, childId, assertOwner);
    assertOwner();
    ports.broadcastSessionCreated(session.id);
    return session;
  } catch (error) {
    if (isIpcError(error) && !isForkError(error)) throw error;
    return ports.onFailure(error);
  }
}

export function bindHistoryDirectory(profileRoot: string, directory: string, beforeCreate?: () => void): () => void {
  const absolute = path.resolve(directory);
  const root = path.resolve(profileRoot);
  const relative = path.relative(root, absolute);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep))
    throw new Error('History directory outside profile');
  const entries: string[] = [];
  let prefix = root;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    prefix = path.join(prefix, segment);
    entries.push(prefix);
  }
  const physicalRoot = fs.realpathSync.native(root);
  const bound = new Map<string, fs.BigIntStats>();
  const bind = (entry: string) => {
    const current = fs.lstatSync(entry, { bigint: true });
    if (!current.isDirectory() || !current.ino) throw new Error('Invalid history directory');
    if (fs.constants.O_DIRECTORY && fs.constants.O_NOFOLLOW) {
      const fd = fs.openSync(entry, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      try {
        const opened = fs.fstatSync(fd, { bigint: true });
        if (opened.dev !== current.dev || opened.ino !== current.ino) throw new Error('History directory changed');
      } finally { fs.closeSync(fd); }
    }
    bound.set(entry, current);
  };
  bind(root);
  const check = () => {
    if (fs.realpathSync.native(root) !== physicalRoot) throw new Error('History directory changed');
    for (const [entry, previous] of bound) {
      const current = fs.lstatSync(entry, { bigint: true, throwIfNoEntry: false });
      if (!current?.isDirectory() || current.dev !== previous.dev || current.ino !== previous.ino)
        throw new Error('History directory changed');
    }
  };
  let firstMissing = 0;
  for (const entry of entries) {
    check();
    if (!fs.lstatSync(entry, { bigint: true, throwIfNoEntry: false })) break;
    bind(entry);
    firstMissing++;
  }
  beforeCreate?.();
  check();
  for (const entry of entries.slice(firstMissing)) {
    check();
    if (!fs.lstatSync(entry, { bigint: true, throwIfNoEntry: false })) {
      try { fs.mkdirSync(entry, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    bind(entry);
  }
  return check;
}

export function claimSideChat(profileRoot: string, directory: string, childId: string, parent: string, anchor: string, snapshot: string, check: () => void) {
  check();
  const current = bindHistoryDirectory(profileRoot, directory, check);
  const key = createHash('sha256').update(childId).digest('hex');
  const file = path.join(directory, key + '.claim');
  const exclusive = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const readFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const source = createHash('sha256').update(snapshot).digest('hex');
  const binding = JSON.stringify({ childId, parent, anchor, source });
  const refused = () => throwIpcError('PRECONDITION_FAILED', 'This side chat already has a creation request');
  const checkDirectory = () => { check(); current(); };
  function matches(filePath: string, value: string) {
    const fd = fs.openSync(filePath, readFlags);
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      return stat.isFile() && stat.nlink === 1n && stat.size === BigInt(Buffer.byteLength(value)) && fs.readFileSync(fd, 'utf8') === value;
    } finally { fs.closeSync(fd); }
  }
  function openRecord(filePath: string, guard: () => void) {
    guard();
    let fd: number;
    try { fd = fs.openSync(filePath, exclusive, 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
      throw error;
    }
    let identity: fs.BigIntStats;
    try { identity = fs.fstatSync(fd, { bigint: true }); }
    catch (error) { fs.closeSync(fd); throw error; }
    const verify = () => {
      guard();
      const entry = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
      if (!entry?.isFile() || !identity.ino || entry.dev !== identity.dev || entry.ino !== identity.ino || entry.nlink !== 1n)
        throw new Error('Side chat reservation changed');
    };
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      fs.closeSync(fd);
    };
    return {
      verify,
      write(value: string) {
        verify();
        fs.writeFileSync(fd, value);
        fs.fsyncSync(fd);
        verify();
      },
      discardIfOwned() {
        try { close(); verify(); fs.unlinkSync(filePath); } catch {}
      },
      close,
    };
  }

  const sourceFile = path.join(directory, key + '.source');
  const claim = JSON.stringify({ childId, parent, anchor, source, claimId: randomUUID() });
  const reservation = openRecord(file, checkDirectory) ?? refused();
  const assertCurrent = reservation.verify;
  try {
    reservation.write(claim);
    const sourceRecord = openRecord(sourceFile, assertCurrent);
    if (sourceRecord) {
      try { sourceRecord.write(binding); }
      catch (error) { sourceRecord.discardIfOwned(); throw error; }
      finally { sourceRecord.close(); }
    } else if (!matches(sourceFile, binding)) refused();
  } catch (error) {
    reservation.discardIfOwned();
    throw error;
  } finally { reservation.close(); }
  return {
    assertCurrent,
    release() {
      assertCurrent();
      if (!matches(file, claim) || !matches(sourceFile, binding)) throw new Error('Side chat reservation changed');
      assertCurrent();
      fs.unlinkSync(file);
    },
  };
}
