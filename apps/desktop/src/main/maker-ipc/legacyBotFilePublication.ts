import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, copyFileSync, fstatSync, fsyncSync, futimesSync, linkSync, lstatSync, openSync, readdirSync, readSync,
  renameSync, unlinkSync, utimesSync, writeSync, type BigIntStats, type Stats } from 'node:fs';
import path from 'node:path';
import { createLogger } from '../logger.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

type FileDigest = { size: number; sha256: string };
type FileIdentity = { dev: string; ino: string };
type PublishIntent = FileDigest & { target: string; stage: string; identity?: FileIdentity };
class PublicationChangedError extends Error {}

class InterruptedPublicationError extends Error {
  readonly code: string | undefined;
  constructor(cause: unknown) {
    super('Legacy memory publication failed after opening its destination; the original was retained', { cause });
    this.code = errno(cause);
  }
}

export type PendingMemoryShards = Map<string, Error | undefined>;

const unsupportedLink = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EXDEV', 'EISDIR']);
const log = createLogger('maker-ipc:legacy-file-publication');
const fileStat = (file: string) => lstatSync(file, { bigint: true, throwIfNoEntry: false });
const errno = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

function sameVersion(before: BigIntStats, after: BigIntStats | undefined): boolean {
  return !!after?.isFile() && before.dev === after.dev && before.ino === after.ino && before.size === after.size
    && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

function fingerprint(file: string, flush = false) {
  const entry = fileStat(file);
  if (!entry?.isFile()) throw new PublicationChangedError('Legacy migration requires a regular file');
  const access = flush && process.platform === 'win32' ? constants.O_RDWR : constants.O_RDONLY;
  const fd = openSync(file, access | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!sameVersion(entry, before)) throw new PublicationChangedError('Legacy migration file changed before verification');
    const size = Number(before.size);
    if (!Number.isSafeInteger(size)) throw new Error('Legacy migration file is too large to verify');
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, size));
    const hash = createHash('sha256');
    let remaining = size;
    while (remaining > 0) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
      if (count === 0) throw new PublicationChangedError('Legacy migration file was truncated');
      hash.update(buffer.subarray(0, count));
      remaining -= count;
    }
    if (!sameVersion(before, fstatSync(fd, { bigint: true })) || !sameVersion(before, fileStat(file))) {
      throw new PublicationChangedError('Legacy migration file changed during verification');
    }
    if (flush) fsyncSync(fd);
    return { size, sha256: hash.digest('hex') };
  } finally { closeSync(fd); }
}

function matches(left: FileDigest, right: FileDigest): boolean {
  return left.size === right.size && left.sha256 === right.sha256;
}

function unlinkIfPresent(file: string): void {
  try { unlinkSync(file); }
  catch (error) { if (errno(error) !== 'ENOENT') throw error; }
}

function readIntent(file: string, target?: string, repair = true): PublishIntent | undefined {
  const main = fileStat(file);
  const backup = fileStat(file + '.bak');
  if (!main && !backup) return;
  if ([main, backup].some(entry => entry && (!entry.isFile() || entry.size > 128n * 1024n))) {
    throw new Error('Invalid legacy file publication state');
  }
  const raw = readAtomicFileSync(file, { repair });
  if (raw === null && !repair) return;
  const value = JSON.parse(raw ?? 'null') as PublishIntent | null;
  if (!value || typeof value.target !== 'string' || !path.isAbsolute(value.target)
    || (target !== undefined && value.target !== target) || intentPath(path.dirname(file), value.target) !== file
    || !Number.isSafeInteger(value.size) || value.size < 0
    || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256)
    || typeof value.stage !== 'string' || !/^\.cindy\.migration-[a-f0-9-]{36}$/.test(value.stage)
    || (value.identity !== undefined && (!value.identity || typeof value.identity.dev !== 'string'
      || !/^\d+$/.test(value.identity.dev) || typeof value.identity.ino !== 'string' || !/^[1-9]\d*$/.test(value.identity.ino)))) {
    throw new Error('Invalid legacy file publication intent');
  }
  return value;
}

function clearIntent(file: string): void {
  unlinkIfPresent(file + '.bak');
  unlinkIfPresent(file);
}

function confirmsPublishedTarget(intent: PublishIntent, entry: BigIntStats, memory: boolean): boolean {
  if (!entry.isFile() || entry.size !== BigInt(intent.size)) return false;
  try { return matches(fingerprint(intent.target), intent); }
  catch (error) {
    const code = errno(error);
    if (code === 'EACCES' || code === 'EPERM') return false;
    if (memory && (error instanceof PublicationChangedError || code === 'ENOENT' || code === 'ELOOP')) return false;
    throw error;
  }
}

export function legacyPublicationRoot(ownerRoot: string): string {
  const root = path.join(ownerRoot, '.cindy-legacy-file-publication-v1');
  const status = fileStat(root);
  if (status && !status.isDirectory()) throw new Error('Invalid legacy file publication directory');
  return root;
}

function intentPath(root: string, target: string): string {
  return path.join(root, createHash('sha256').update(target).digest('hex') + '.json');
}

function matchesIdentity(identity: FileIdentity | undefined, entry: BigIntStats | undefined): boolean {
  return !!identity && !!entry?.isFile() && identity.dev === String(entry.dev) && identity.ino === String(entry.ino);
}

function memoryIntents(ownerRoot: string, file: string, opened: BigIntStats): (PublishIntent | undefined)[] {
  const root = legacyPublicationRoot(ownerRoot);
  if (!fileStat(root)) return [];
  const journals = new Set(readdirSync(root).filter(name => /^[a-f0-9]{64}\.json(?:\.bak)?$/.test(name))
    .map(name => name.replace(/\.bak$/, '')));
  const intents: (PublishIntent | undefined)[] = [];
  for (const name of journals) {
    const intent = readIntent(path.join(root, name), undefined, false);
    if (!intent || path.dirname(intent.target) !== path.dirname(file)) continue;
    const target = fileStat(intent.target);
    if (matchesIdentity(intent.identity, opened) || (opened.ino !== 0n && target?.isFile()
      && target.dev === opened.dev && target.ino === opened.ino)) intents.push(intent);
    else if (opened.ino === 0n || (!target && !intent.identity)) intents.push(undefined);
  }
  return intents;
}

export function hasPendingLegacyMemoryPublication(ownerRoot: string, file: string): boolean {
  const current = fileStat(file);
  return !!current?.isFile() && memoryIntents(ownerRoot, file, current).length !== 0;
}

export function validateLegacyMemoryRead(ownerRoot: string, file: string, opened: BigIntStats): (bytes: Buffer) => boolean {
  const initial = memoryIntents(ownerRoot, file, opened);
  return bytes => {
    const intents = [...initial, ...memoryIntents(ownerRoot, file, opened)];
    if (!intents.length) return true;
    const digest = { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    return intents.every(intent => intent !== undefined && matches(digest, intent));
  };
}

function copyExclusivelyThroughFd(stage: string, target: string, recordIdentity?: (entry: BigIntStats) => void, times?: Stats): void {
  const source = openSync(stage, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const snapshot = fstatSync(source, { bigint: true });
    if (!snapshot.isFile()) throw new PublicationChangedError('Legacy staging file is no longer a regular file');
    const destination = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, Number(snapshot.mode & 0o777n));
    try {
      try {
        recordIdentity?.(fstatSync(destination, { bigint: true }));
        const buffer = Buffer.allocUnsafe(64 * 1024);
        for (let read = readSync(source, buffer, 0, buffer.length, null); read > 0;
          read = readSync(source, buffer, 0, buffer.length, null)) {
          for (let offset = 0; offset < read;) {
            const written = writeSync(destination, buffer, offset, read - offset, null);
            if (!written) throw new Error('Legacy publication write made no progress');
            offset += written;
          }
        }
        if (times) futimesSync(destination, times.atime, times.mtime);
        fsyncSync(destination);
      } finally { closeSync(destination); }
    } catch (error) { throw new InterruptedPublicationError(error); }
  } finally { closeSync(source); }
}

function recover(file: string, intent: PublishIntent, assertWritable: () => void, memory: boolean): 'missing' | 'conflict' | 'settled' {
  const entry = fileStat(intent.target);
  if (memory && intent.identity && !matchesIdentity(intent.identity, entry)) {
    const dir = path.dirname(intent.target);
    if (readdirSync(dir).some(name => matchesIdentity(intent.identity, fileStat(path.join(dir, name))))) return 'conflict';
  }
  const conflict = entry && !confirmsPublishedTarget(intent, entry, memory);
  assertWritable();
  unlinkIfPresent(path.join(path.dirname(intent.target), intent.stage));
  if (conflict) {
    log.warn('Legacy publication conflict: retained destination, legacy source and recovery journal', {
      publicationId: path.basename(file, '.json'),
    });
    return 'conflict';
  } else clearIntent(file);
  return entry ? 'settled' : 'missing';
}

export function publishLegacyBotFile(source: string, target: string, assertWritable: () => void, intentRoot?: string,
  preserveMemoryTimes?: Stats): boolean {
  assertWritable();
  const existingTarget = () => {
    const entry = fileStat(target);
    return entry ? !preserveMemoryTimes || entry.isFile() : undefined;
  };
  const intentFile = intentRoot && intentPath(intentRoot, target);
  const intent = intentFile ? readIntent(intentFile, target) : undefined;
  if (intent && intentFile) {
    const recovered = recover(intentFile, intent, assertWritable, !!preserveMemoryTimes);
    if (recovered !== 'missing') return recovered === 'settled' || !preserveMemoryTimes;
  }
  const existing = existingTarget();
  if (existing !== undefined) return existing;
  if (!fileStat(source)?.isFile()) return false;

  const stageName = '.cindy.migration-' + randomUUID();
  const stage = path.join(path.dirname(target), stageName);
  let staged = false;
  try {
    copyFileSync(source, stage, constants.COPYFILE_EXCL);
    staged = true;
    const checkedStage = (flush = false) => {
      const publication = fingerprint(stage, flush);
      if (!matches(publication, fingerprint(source))) throw new Error('Legacy stage does not match its source');
      return publication;
    };
    if (preserveMemoryTimes) utimesSync(stage, preserveMemoryTimes.atime, preserveMemoryTimes.mtime);
    const verified = preserveMemoryTimes ? checkedStage(true) : undefined;
    assertWritable();
    try { linkSync(stage, target); return true; }
    catch (error) {
      if (errno(error) === 'EEXIST') return existingTarget() ?? false;
      if (!unsupportedLink.has(errno(error) ?? '') || (errno(error) === 'EISDIR' && process.platform !== 'win32')) throw error;
    }
    const { size, sha256 } = verified ?? checkedStage();
    assertWritable();
    if (!preserveMemoryTimes) {
      const concurrent = existingTarget();
      if (concurrent !== undefined) return concurrent;
    }
    if (!intentFile) {
      renameSync(stage, target);
      return true;
    }
    const publication = { target, stage: stageName, size, sha256 } satisfies PublishIntent;
    atomicWriteFileSync(intentFile, JSON.stringify(publication), { durable: true });
    assertWritable();
    const recordIdentity = preserveMemoryTimes && ((entry: BigIntStats) => {
      assertWritable();
      if (entry.ino === 0n) throw new Error('Legacy publication destination identity is unavailable');
      const identity = { dev: String(entry.dev), ino: String(entry.ino) };
      atomicWriteFileSync(intentFile, JSON.stringify({ ...publication, identity }), { durable: true });
    });
    try { copyExclusivelyThroughFd(stage, target, recordIdentity, preserveMemoryTimes); }
    catch (error) {
      if (error instanceof InterruptedPublicationError || errno(error) !== 'EEXIST') throw error;
      if (preserveMemoryTimes) {
        const entry = fileStat(target);
        if (!entry || !confirmsPublishedTarget(publication, entry, true)) return false;
      }
      assertWritable();
      clearIntent(intentFile);
      return existingTarget() ?? false;
    }
    if (preserveMemoryTimes) {
      const published = fileStat(target);
      if (!published || !confirmsPublishedTarget(publication, published, true)) return false;
    } else if (!matches(publication, fingerprint(target))) throw new Error('Legacy destination does not match its source');
    assertWritable();
    clearIntent(intentFile);
    return true;
  } finally { if (staged) unlinkIfPresent(stage); }
}

export function publishLegacyMemoryShard(source: string, target: string, assertWritable: () => void,
  intentRoot: string, stat: Stats, pending: PendingMemoryShards): boolean {
  const filename = path.basename(target);
  try {
    if (publishLegacyBotFile(source, target, assertWritable, intentRoot, stat)) return true;
    if (!pending.has(filename)) pending.set(filename, undefined);
  } catch (error) {
    if (!(error instanceof InterruptedPublicationError)) throw error;
    pending.set(filename, error);
  }
  return false;
}
