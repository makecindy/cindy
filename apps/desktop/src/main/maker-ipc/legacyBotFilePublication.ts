import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, copyFileSync, fstatSync, linkSync, lstatSync, openSync, readSync,
  renameSync, unlinkSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { createLogger } from '../logger.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

type FileDigest = { size: number; sha256: string };
type PublishIntent = FileDigest & { target: string; stage: string };

const unsupportedLink = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EXDEV', 'EISDIR']);
const log = createLogger('maker-ipc:legacy-file-publication');
const fileStat = (file: string) => lstatSync(file, { bigint: true, throwIfNoEntry: false });
const errno = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

function sameVersion(before: BigIntStats, after: BigIntStats | undefined): boolean {
  return !!after?.isFile() && before.dev === after.dev && before.ino === after.ino && before.size === after.size
    && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

function fingerprint(file: string) {
  const entry = fileStat(file);
  if (!entry?.isFile()) throw new Error('Legacy migration requires a regular file');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!sameVersion(entry, before)) throw new Error('Legacy migration file changed before verification');
    const size = Number(before.size);
    if (!Number.isSafeInteger(size)) throw new Error('Legacy migration file is too large to verify');
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, size));
    const hash = createHash('sha256');
    let remaining = size;
    while (remaining > 0) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
      if (count === 0) throw new Error('Legacy migration file was truncated');
      hash.update(buffer.subarray(0, count));
      remaining -= count;
    }
    if (!sameVersion(before, fstatSync(fd, { bigint: true })) || !sameVersion(before, fileStat(file))) {
      throw new Error('Legacy migration file changed during verification');
    }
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

function readIntent(file: string, target: string): PublishIntent | undefined {
  const main = fileStat(file);
  const backup = fileStat(file + '.bak');
  if (!main && !backup) return;
  if ([main, backup].some(entry => entry && (!entry.isFile() || entry.size > 128n * 1024n))) {
    throw new Error('Invalid legacy file publication state');
  }
  const value = JSON.parse(readAtomicFileSync(file) ?? 'null') as PublishIntent | null;
  if (!value || value.target !== target || !Number.isSafeInteger(value.size) || value.size < 0
    || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256)
    || typeof value.stage !== 'string' || !/^\.cindy\.migration-[a-f0-9-]{36}$/.test(value.stage)) {
    throw new Error('Invalid legacy file publication intent');
  }
  return value;
}

function clearIntent(file: string): void {
  unlinkIfPresent(file + '.bak');
  unlinkIfPresent(file);
}

function confirmsPublishedTarget(intent: PublishIntent, entry: BigIntStats): boolean {
  if (!entry.isFile() || entry.size !== BigInt(intent.size)) return false;
  try { return matches(fingerprint(intent.target), intent); }
  catch (error) {
    const code = errno(error);
    if (code === 'EACCES' || code === 'EPERM') return false;
    throw error;
  }
}

function recover(file: string, intent: PublishIntent, assertWritable: () => void): boolean {
  const entry = fileStat(intent.target);
  const conflict = entry && !confirmsPublishedTarget(intent, entry);
  assertWritable();
  unlinkIfPresent(path.join(path.dirname(intent.target), intent.stage));
  if (conflict) {
    log.warn('Legacy publication conflict: retained destination, legacy source and recovery journal', {
      publicationId: path.basename(file, '.json'),
    });
  } else clearIntent(file);
  return entry !== undefined;
}

export function publishLegacyBotFile(source: string, target: string, assertWritable: () => void, intentRoot?: string): void {
  assertWritable();
  const intentFile = intentRoot && path.join(intentRoot, createHash('sha256').update(target).digest('hex') + '.json');
  const intent = intentFile ? readIntent(intentFile, target) : undefined;
  if (intent && intentFile && recover(intentFile, intent, assertWritable)) return;
  if (fileStat(target) || !fileStat(source)?.isFile()) return;

  const stageName = '.cindy.migration-' + randomUUID();
  const stage = path.join(path.dirname(target), stageName);
  let staged = false;
  try {
    copyFileSync(source, stage, constants.COPYFILE_EXCL);
    staged = true;
    assertWritable();
    try { linkSync(stage, target); return; }
    catch (error) {
      if (errno(error) === 'EEXIST') return;
      if (!unsupportedLink.has(errno(error) ?? '') || (errno(error) === 'EISDIR' && process.platform !== 'win32')) throw error;
    }

    const { size, sha256 } = fingerprint(stage);
    if (!matches({ size, sha256 }, fingerprint(source))) throw new Error('Legacy stage does not match its source');
    assertWritable();
    if (fileStat(target)) return;
    if (!intentFile) {
      renameSync(stage, target);
      return;
    }
    const publication = { target, stage: stageName, size, sha256 } satisfies PublishIntent;
    atomicWriteFileSync(intentFile, JSON.stringify(publication), { durable: true });
    assertWritable();
    try { copyFileSync(stage, target, constants.COPYFILE_EXCL); }
    catch (error) {
      if (errno(error) !== 'EEXIST') throw error;
      clearIntent(intentFile);
      return;
    }
    if (!matches(publication, fingerprint(target))) throw new Error('Legacy destination does not match its source');
    assertWritable();
    clearIntent(intentFile);
  } finally { if (staged) unlinkIfPresent(stage); }
}
