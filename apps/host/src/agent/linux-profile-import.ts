import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, fstatSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rename, rm, symlink, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import type { MigrationRuntimeManifest } from '../../../desktop/src/main/localDb/migrationRunner.js';
import {
  AdmissionError, isHostProfileAdopted, WRITER_ADMISSION_LEDGER_FILE, WRITER_ADMISSION_MARKER_FILE,
} from '@cindy/maker-core/handover-gate';
import { restartStableIdentity } from '../../../desktop/src/main/restartStableIdentityCore.js';
import { classifyManagedCodexLinkPath, readManagedCodexLinks, type ManagedCodexLinks } from './managedCodexLinksCore.js';
import { readManagedSkillLinks, type ManagedSkillLinks } from './managedSkillLinksCore.js';
import { profileLinkKind, readProfileLink } from './profileLinksCore.js';

const run = promisify(execFile);
const sourceTransient = new Set(['.dev-instances', 'SingletonLock', 'SingletonCookie', 'SingletonSocket',
  'DevToolsActivePort', 'host-endpoint.json', WRITER_ADMISSION_LEDGER_FILE, 'handover-reboot.sqlite',
  'cindy-host-service.lock.db', 'dev-single-instance-lock', 'cindy-versions']);
const marker = '.host-profile-import';

export type ChromiumSingletonName = 'SingletonLock' | 'SingletonCookie' | 'SingletonSocket';

function isChromiumSingletonName(name: string): name is ChromiumSingletonName {
  return name === 'SingletonLock' || name === 'SingletonCookie' || name === 'SingletonSocket';
}

async function readLinuxBootStartNs(): Promise<bigint | null> {
  if (process.platform !== 'linux') return null;
  try {
    const statText = await readFile('/proc/stat', 'utf8');
    const match = /^btime (\d+)$/m.exec(statText);
    return match ? BigInt(match[1]) * 1_000_000_000n : null;
  } catch {
    return null;
  }
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export async function verifyStaleChromiumSingleton(
  entryPath: string,
  name: ChromiumSingletonName,
  beforeStat: import('node:fs').BigIntStats,
  options?: {
    bootStartNs?: bigint | null;
    isPidAlive?: (pid: number) => boolean;
    readCmdline?: (pid: number) => Promise<string | null>;
    hostname?: string;
  },
): Promise<void> {
  if (!beforeStat.isSymbolicLink()) return refuse();
  const beforeKey = physicalKey(beforeStat);
  const beforeRevision = [beforeStat.dev, beforeStat.size, beforeStat.mtimeNs, beforeStat.ctimeNs].join('/');
  const target = await readlink(entryPath);
  if (!target || target.includes('\0')) return refuse();
  if (name === 'SingletonLock') {
    const match = /^([^/]+)-([1-9]\d{0,9})$/.exec(target);
    if (!match) return refuse();
    const expectedHostname = options?.hostname ?? hostname();
    if (!expectedHostname || match[1] !== expectedHostname) return refuse();
    const pid = Number(match[2]);
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return refuse();
    const alive = (options?.isPidAlive ?? defaultIsPidAlive)(pid);
    if (alive) {
      const bootStartNs = options?.bootStartNs !== undefined ? options.bootStartNs : await readLinuxBootStartNs();
      if (bootStartNs === null || beforeStat.mtimeNs >= bootStartNs) return refuse();
      const cmdline = await (options?.readCmdline
        ? options.readCmdline(pid)
        : readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => null));
      if (cmdline === null || cmdline.includes(dirname(entryPath))) return refuse();
    }
  } else if (name === 'SingletonCookie') {
    if (!/^\d{1,24}$/.test(target)) return refuse();
  } else {
    if (!isAbsolute(target) || target.split('/').includes('..') || basename(target) !== 'SingletonSocket') return refuse();
    if (await maybeIdentity(target) !== null) return refuse();
  }
  const after = await identity(entryPath);
  if (after.key !== beforeKey || after.revision !== beforeRevision) return refuse();
}

function refuse(): never { throw new AdmissionError('HANDOVER_UNVERIFIED'); }
function inside(parent: string, child: string) {
  const part = relative(parent, child);
  return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep);
}
async function identity(path: string) {
  const s = await lstat(path, { bigint: true });
  return { key: physicalKey(s), revision: [s.dev, s.size, s.mtimeNs, s.ctimeNs].join('/'), stat: s };
}
async function syncDirectory(path: string) {
  const fd = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await fd.sync(); } finally { await fd.close(); }
}
async function maybeIdentity(path: string) {
  try { return await identity(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

type ImportEntry = { name: string; key: string; digest: string };
type Publication = { version: 2; source: string; target: string; stage: string; stageKey: string; entries: ImportEntry[]; pendingFence?: ImportEntry };

const fencePayload = '.host-import-fence-payload';
const fenceRecord = '.host-import-fence-record';

function physicalKey(stat: import('node:fs').BigIntStats) {
  if (!stat.ino) return refuse();
  return restartStableIdentity(stat);
}

function sameDirectory(stat: import('node:fs').BigIntStats, opened: Awaited<ReturnType<typeof identity>>) {
  return stat.dev === opened.stat.dev && physicalKey(stat) === opened.key;
}

function syncDir(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function assertSidecar(path: string, expected?: ImportEntry) {
  if (!expected) {
    if (lstatSync(path, { bigint: true, throwIfNoEntry: false })) return refuse();
    return;
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || physicalKey(stat) !== expected.key) return refuse();
    const hash = createHash('sha256').update('file:');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (let count; (count = readSync(fd, buffer)) > 0;) hash.update(buffer.subarray(0, count));
    if (hash.digest('hex') !== expected.digest) return refuse();
  } finally { closeSync(fd); }
}

function replaceEntry(entries: ImportEntry[], next: ImportEntry) {
  return [...entries.filter(entry => entry.name !== next.name), next];
}

async function verifySourceLogPointer(directory: string) {
  const pointer = join(directory, 'current.log');
  const before = await identity(pointer);
  if (!before.stat.isSymbolicLink()) return refuse();
  const name = await readlink(pointer);
  const day = /^main-(\d{4}-\d{2}-\d{2})\.log$/.exec(name)?.[1];
  if (!day || name !== 'main-' + day + '.log') return refuse();
  const date = new Date(day + 'T00:00:00Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) return refuse();
  const target = await maybeIdentity(join(directory, name));
  if (!target?.stat.isFile() || target.stat.nlink !== 1n) return refuse();
  const after = await identity(pointer);
  if (before.key !== after.key || before.revision !== after.revision) return refuse();
}

async function verifyAnchoredDirectory(source: string, check: () => void, walk: (anchored: string) => Promise<void>): Promise<void> {
  const before = await identity(source);
  if (!before.stat.isDirectory()) return refuse();
  check();
  const handle = await open(source, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY);
  try {
    const pinned = await handle.stat({ bigint: true });
    if (pinned.dev !== before.stat.dev || pinned.ino !== before.stat.ino) return refuse();
    await walk('/proc/self/fd/' + handle.fd);
  } finally {
    await handle.close();
  }
  const after = await identity(source);
  if (after.key !== before.key || after.revision !== before.revision) return refuse();
}

async function verifySourceCustomVersionsDirectory(source: string, check: () => void): Promise<void> {
  await verifyAnchoredDirectory(source, check, async anchoredRoot => {
    for (const name of (await readdir(anchoredRoot)).sort()) {
      const childPath = join(anchoredRoot, name);
      if (name !== 'versions') {
        await snapshotEntry(childPath, undefined, check);
        continue;
      }
      await verifyAnchoredDirectory(childPath, check, async anchoredVersions => {
        for (const versionName of (await readdir(anchoredVersions)).sort()) {
          const versionPath = join(anchoredVersions, versionName);
          const versionStat = await lstat(versionPath, { bigint: true });
          if (versionStat.isFile()) {
            await snapshotEntry(versionPath, undefined, check);
            continue;
          }
          if (!versionStat.isDirectory()) return refuse();
          await verifyAnchoredDirectory(versionPath, check, async anchoredVersion => {
            for (const entryName of (await readdir(anchoredVersion)).sort()) {
              const entryPath = join(anchoredVersion, entryName);
              if (entryName === 'runtime') {
                await verifyAnchoredDirectory(entryPath, check, async () => {});
                continue;
              }
              await snapshotEntry(entryPath, undefined, check);
            }
          });
        }
      });
    }
  });
}

export interface RewriteLinkTargetsOptions {
  from: readonly string[];
  to: string;
  canonicalFrom?: string;
}

export interface SnapshotLinuxImportOptions {
  sourceLogRoot?: boolean;
  profileRoot?: string;
  logicalPath?: string;
  rewriteLinkTargets?: RewriteLinkTargetsOptions;
  managedLinks?: ManagedSkillLinks;
  managedCodexLinks?: ManagedCodexLinks;
  allowPreservedLinks?: boolean;
  anchorDirectory?: (fd: number, directory: string) => string;
}

function stripTrailingSlashes(value: string): string {
  return value.length > 1 ? value.replace(/\/+$/, '') : value;
}

function splitTailAfterPrefix(text: string, prefix: string): string | null {
  const clean = stripTrailingSlashes(prefix);
  if (text === clean) return '';
  if (clean === '/') return text.startsWith('/') ? text : null;
  return text.startsWith(clean + '/') ? text.slice(clean.length) : null;
}

function analyzeInsideTail(
  initialSegments: readonly string[],
  tail: string,
): { escapes: boolean; topSegment?: string } {
  const stack = [...initialSegments];
  for (const segment of tail.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (stack.length === 0) return { escapes: true };
      stack.pop();
    } else {
      stack.push(segment);
    }
  }
  return { escapes: false, topSegment: stack[0] };
}

function isNonCopiedSourceRootEntry(name: string): boolean {
  return isSourceTransient(name) || name === 'host-api-token';
}

function prefixEndIndices(absPath: string): number[] {
  const indices: number[] = [];
  let i = 0;
  while (i < absPath.length) {
    while (i < absPath.length && absPath[i] === '/') i += 1;
    if (i >= absPath.length) break;
    while (i < absPath.length && absPath[i] !== '/') i += 1;
    indices.push(i);
  }
  return indices;
}

async function tryRewriteAbsoluteToTarget(
  text: string,
  rewrite: RewriteLinkTargetsOptions,
): Promise<string | null> {
  const targetRoot = stripTrailingSlashes(rewrite.to);
  for (const fromRoot of rewrite.from) {
    if (!fromRoot || !isAbsolute(fromRoot)) continue;
    const tail = splitTailAfterPrefix(text, fromRoot);
    if (tail === null) continue;
    const analysis = analyzeInsideTail([], tail);
    if (analysis.escapes) return null;
    if (analysis.topSegment && isNonCopiedSourceRootEntry(analysis.topSegment)) return null;
    return targetRoot + tail;
  }
  const canonicalFrom = rewrite.canonicalFrom
    ? stripTrailingSlashes(rewrite.canonicalFrom)
    : rewrite.from[0] ? stripTrailingSlashes(resolve(rewrite.from[0])) : null;
  if (!canonicalFrom || !isAbsolute(canonicalFrom)) return null;
  for (const endIndex of prefixEndIndices(text)) {
    const prefix = text.slice(0, endIndex);
    const resolved = await realpath(prefix).catch(() => null);
    if (resolved === null) break;
    if (resolved !== canonicalFrom && !inside(canonicalFrom, resolved)) continue;
    const rel = relative(canonicalFrom, resolved);
    const initialSegments = rel ? rel.split(sep) : [];
    const tail = text.slice(endIndex);
    const analysis = analyzeInsideTail(initialSegments, tail);
    if (analysis.escapes) return null;
    if (analysis.topSegment && isNonCopiedSourceRootEntry(analysis.topSegment)) return null;
    const mappedPrefix = rel ? join(targetRoot, rel) : targetRoot;
    return mappedPrefix + tail;
  }
  return null;
}

function splitLeadingRelativeTraversals(text: string): { upCount: number; restRaw: string } {
  let upCount = 0;
  let cursor = 0;
  while (cursor < text.length) {
    const slash = text.indexOf('/', cursor);
    const end = slash === -1 ? text.length : slash;
    const segment = text.slice(cursor, end);
    if (segment === '' || segment === '.') {
      cursor = slash === -1 ? text.length : slash + 1;
      continue;
    }
    if (segment === '..') {
      upCount += 1;
      cursor = slash === -1 ? text.length : slash + 1;
      continue;
    }
    return { upCount, restRaw: text.slice(cursor) };
  }
  return { upCount, restRaw: '' };
}

async function rewriteProfileLinkTarget(
  rawTarget: Buffer,
  logicalPath: string,
  profileRoot: string | undefined,
  rewrite?: RewriteLinkTargetsOptions,
): Promise<Buffer> {
  if (!rewrite) return rawTarget;
  const text = rawTarget.toString('utf8');
  if (!text || !Buffer.from(text, 'utf8').equals(rawTarget) || text.includes('\0')) {
    return rawTarget;
  }
  if (isAbsolute(text)) {
    const rewritten = await tryRewriteAbsoluteToTarget(text, rewrite);
    return rewritten === null ? rawTarget : Buffer.from(rewritten, 'utf8');
  }
  const sourceRoot = profileRoot ?? rewrite.canonicalFrom;
  if (!sourceRoot || !isAbsolute(sourceRoot) || !inside(sourceRoot, logicalPath)) return rawTarget;
  const sourceLinkDir = dirname(logicalPath);
  const relLinkDir = relative(sourceRoot, sourceLinkDir);
  const depthSegments = relLinkDir ? relLinkDir.split(sep) : [];
  if (!analyzeInsideTail(depthSegments, text).escapes) return rawTarget;

  const targetRoot = stripTrailingSlashes(rewrite.to);
  const targetLinkDir = relLinkDir ? join(targetRoot, relLinkDir) : targetRoot;
  const { upCount, restRaw } = splitLeadingRelativeTraversals(text);
  if (upCount > depthSegments.length) {
    const base = resolve(sourceLinkDir, '../'.repeat(upCount));
    const candidateAbs = restRaw
      ? (base === '/' ? '/' + restRaw : base + '/' + restRaw)
      : base;
    const rewrittenAbs = await tryRewriteAbsoluteToTarget(candidateAbs, rewrite);
    if (rewrittenAbs !== null) {
      const relToTargetRoot = relative(targetLinkDir, targetRoot) || '.';
      const suffix = rewrittenAbs.slice(targetRoot.length);
      if (!suffix) return Buffer.from(relToTargetRoot, 'utf8');
      return Buffer.from(relToTargetRoot === '.' ? suffix.replace(/^\/+/, '') : relToTargetRoot + suffix, 'utf8');
    }
    const relBase = relative(targetLinkDir, base) || '.';
    if (!restRaw) {
      return Buffer.from(text.endsWith('/') && !relBase.endsWith('/') ? relBase + '/' : relBase, 'utf8');
    }
    return Buffer.from(relBase === '.' ? restRaw : relBase + '/' + restRaw, 'utf8');
  }

  let current = sourceLinkDir;
  let depth = depthSegments.length;
  for (const segment of text.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (depth === 0) break;
      current = dirname(current);
      depth -= 1;
      continue;
    }
    const next = join(current, segment);
    const stat = await lstat(next, { bigint: true }).catch(() => null);
    if (stat?.isSymbolicLink()) return rawTarget;
    current = next;
    depth += 1;
  }
  const resolvedAbs = resolve(sourceLinkDir, text);
  const rewrittenAbs = await tryRewriteAbsoluteToTarget(resolvedAbs, rewrite);
  const rebased = relative(targetLinkDir, rewrittenAbs ?? resolvedAbs) || '.';
  return Buffer.from(text.endsWith('/') && !rebased.endsWith('/') ? rebased + '/' : rebased, 'utf8');
}

async function copyAndHashSymlink(
  rawTarget: Buffer,
  logicalPath: string,
  profileRoot: string | undefined,
  destination: string | undefined,
  hash: ReturnType<typeof createHash>,
  rewrite?: RewriteLinkTargetsOptions,
): Promise<void> {
  const finalTarget = await rewriteProfileLinkTarget(rawTarget, logicalPath, profileRoot, rewrite);
  hash.update('symlink:').update(finalTarget);
  if (destination) {
    await symlink(finalTarget, destination);
    const created = await identity(destination);
    if (!created.stat.isSymbolicLink()) return refuse();
    const writtenTarget = await readlink(destination, { encoding: 'buffer' });
    if (Buffer.compare(writtenTarget, finalTarget) !== 0) return refuse();
  }
}

export async function snapshotLinuxImportEntry(
  source: string,
  destination: string | undefined,
  check: () => void,
  options?: SnapshotLinuxImportOptions,
): Promise<string | null> {
  const sourceLogRoot = options?.sourceLogRoot ?? false;
  const profileRoot = options?.profileRoot;
  const logicalPath = options?.logicalPath ?? source;
  const managedLinks = sourceLogRoot ? undefined : options?.managedLinks;
  const managedCodexLinks = sourceLogRoot ? undefined : options?.managedCodexLinks;
  const allowPreservedLinks = sourceLogRoot ? false : (options?.allowPreservedLinks ?? false);
  if (allowPreservedLinks && destination) return refuse();
  const before = await identity(source);
  const hash = createHash('sha256');
  if (sourceLogRoot && !before.stat.isDirectory()) return refuse();
  check();
  if (before.stat.isDirectory()) {
    hash.update('directory:');
    const handle = await open(source, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY);
    try {
      const pinned = await handle.stat({ bigint: true });
      if (pinned.dev !== before.stat.dev || pinned.ino !== before.stat.ino) return refuse();
      if (destination) await mkdir(destination, { mode: 0o700 });
      const anchored = process.platform === 'linux' || !options?.anchorDirectory
        ? '/proc/self/fd/' + handle.fd
        : options.anchorDirectory(handle.fd, source);
      for (const name of (await readdir(anchored)).sort()) {
        if (sourceLogRoot && name === 'current.log') {
          await verifySourceLogPointer(anchored);
          continue;
        }
        const childOptions: SnapshotLinuxImportOptions | undefined =
          profileRoot || options?.rewriteLinkTargets || managedLinks || managedCodexLinks || allowPreservedLinks || options?.anchorDirectory
            ? {
                profileRoot,
                logicalPath: join(logicalPath, name),
                rewriteLinkTargets: options?.rewriteLinkTargets,
                managedLinks,
                managedCodexLinks,
                allowPreservedLinks,
                anchorDirectory: options?.anchorDirectory,
              }
            : undefined;
        const digest = await snapshotLinuxImportEntry(
          join(anchored, name),
          destination && join(destination, name),
          check,
          childOptions,
        );
        if (digest === null) continue;
        hash.update(JSON.stringify([name, digest]));
      }
      if (destination) await syncDirectory(destination);
    } finally { await handle.close(); }
  } else if (before.stat.isFile()) {
    hash.update('file:');
    const allowHardLink = Boolean(
      destination && !sourceLogRoot && profileRoot && profileLinkKind(profileRoot, logicalPath) === 'recorded',
    );
    const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let fileDigest: string;
    try {
      const pinned = await input.stat({ bigint: true });
      if (
        !pinned.isFile() ||
        pinned.nlink < 1n ||
        (!allowHardLink && pinned.nlink !== 1n) ||
        pinned.dev !== before.stat.dev ||
        pinned.ino !== before.stat.ino
      ) return refuse();
      const output = destination ? await open(destination, 'wx', 0o600) : undefined;
      try {
        const bytes = Buffer.allocUnsafe(256 * 1024);
        let copiedBytes = 0n;
        for (;;) {
          const { bytesRead } = await input.read(bytes, 0, bytes.length, null);
          if (!bytesRead) break;
          check();
          copiedBytes += BigInt(bytesRead);
          hash.update(bytes.subarray(0, bytesRead));
          let offset = 0;
          while (output && offset < bytesRead) {
            const written = await output.write(bytes, offset, bytesRead - offset);
            if (!written.bytesWritten) return refuse();
            offset += written.bytesWritten;
          }
        }
        if (copiedBytes !== pinned.size) return refuse();
        if (output) {
          if ((await output.stat({ bigint: true })).size !== pinned.size) return refuse();
          await output.chmod(Number(pinned.mode & 0o700n) | 0o600);
          await output.sync();
        }
      } finally { await output?.close(); }
      fileDigest = hash.digest('hex');
      if (allowHardLink && pinned.nlink > 1n) {
        const pinnedAfter = await input.stat({ bigint: true });
        if (
          !pinnedAfter.isFile() ||
          pinnedAfter.size !== pinned.size ||
          pinnedAfter.mtimeNs !== pinned.mtimeNs ||
          pinnedAfter.ctimeNs !== pinned.ctimeNs
        ) return refuse();
        const recheck = createHash('sha256').update('file:');
        const verifyBuf = Buffer.allocUnsafe(256 * 1024);
        let pos = 0;
        let verifiedBytes = 0n;
        for (;;) {
          const { bytesRead } = await input.read(verifyBuf, 0, verifyBuf.length, pos);
          if (!bytesRead) break;
          check();
          recheck.update(verifyBuf.subarray(0, bytesRead));
          pos += bytesRead;
          verifiedBytes += BigInt(bytesRead);
        }
        if (verifiedBytes !== pinned.size || recheck.digest('hex') !== fileDigest) return refuse();
      }
    } finally { await input.close(); }
    const after = await identity(source);
    if (after.key !== before.key || after.revision !== before.revision) return refuse();
    return fileDigest;
  } else if (before.stat.isSymbolicLink()) {
    if (managedLinks && await managedLinks.verify(source, before.stat) !== null) {
      const after = await identity(source);
      if (after.key !== before.key || after.revision !== before.revision) return refuse();
      return null;
    }
    const codexKind = !sourceLogRoot && profileRoot ? classifyManagedCodexLinkPath(profileRoot, logicalPath) : null;
    if (managedCodexLinks) {
      const codexRaw = await managedCodexLinks.verify(logicalPath, before.stat, source);
      if (codexRaw !== null) {
        if (codexKind === 'auth') {
          const after = await identity(source);
          if (after.key !== before.key || after.revision !== before.revision) return refuse();
          return null;
        }
        if (codexKind === 'skill' || codexKind === 'plugin') {
          await copyAndHashSymlink(
            Buffer.from(codexRaw, 'utf8'),
            logicalPath,
            profileRoot,
            destination,
            hash,
            options?.rewriteLinkTargets,
          );
          const after = await identity(source);
          if (after.key !== before.key || after.revision !== before.revision) return refuse();
          return hash.digest('hex');
        }
        return refuse();
      }
    }
    const linkKind = profileRoot ? profileLinkKind(profileRoot, logicalPath) : null;
    if (linkKind === 'plugin-skill' && profileRoot) {
      const encodedTarget = await readProfileLink(
        profileRoot,
        logicalPath,
        before.stat,
        allowPreservedLinks ? 'recorded' : 'plugin-skill',
        source,
      );
      await copyAndHashSymlink(
        Buffer.from(encodedTarget, 'base64'),
        logicalPath,
        profileRoot,
        destination,
        hash,
        allowPreservedLinks ? undefined : options?.rewriteLinkTargets,
      );
    } else if (allowPreservedLinks && profileRoot && (codexKind === 'skill' || codexKind === 'plugin')) {
      const encodedTarget = await readProfileLink(profileRoot, logicalPath, before.stat, 'recorded', source);
      await copyAndHashSymlink(
        Buffer.from(encodedTarget, 'base64'),
        logicalPath,
        profileRoot,
        undefined,
        hash,
      );
    } else if (linkKind === 'recorded' && profileRoot) {
      const encodedTarget = await readProfileLink(profileRoot, logicalPath, before.stat, 'recorded', source);
      await copyAndHashSymlink(
        Buffer.from(encodedTarget, 'base64'),
        logicalPath,
        profileRoot,
        destination,
        hash,
        allowPreservedLinks ? undefined : options?.rewriteLinkTargets,
      );
    } else {
      return refuse();
    }
  } else return refuse();
  const after = await identity(source);
  if (after.key !== before.key || after.revision !== before.revision) return refuse();
  return hash.digest('hex');
}

async function snapshotEntry(
  source: string,
  destination: string | undefined,
  check: () => void,
  options?: SnapshotLinuxImportOptions,
): Promise<string> {
  const digest = await snapshotLinuxImportEntry(source, destination, check, options);
  if (digest === null) return refuse();
  return digest;
}

function validName(name: unknown): name is string {
  return typeof name === 'string' && !!name && basename(name) === name && name !== '.' && name !== '..';
}
function isSourceTransient(name: string) {
  return sourceTransient.has(name) ||
    /^(?:writer-admission\.sqlite|handover-reboot\.sqlite|cindy-host-.*\.lock\.db)(?:-(?:shm|wal|journal))?$/.test(name);
}
function isTargetTransient(name: string) {
  return isSourceTransient(name) ||
    name === WRITER_ADMISSION_MARKER_FILE ||
    /^\.writer-admission\.adopted\.json\.\d+-[0-9a-f]{16}\.tmp$/.test(name);
}

const accountCompanion = /^(cindy-.+\.db)-(wal|shm)$/;

function checkpointStagedAccount(path: string, walSize: number) {
  const db = new DatabaseSync(path);
  try {
    const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size);
    const frameSize = pageSize + 24;
    const frames = (walSize - 32) / frameSize;
    const result = db.prepare('PRAGMA wal_checkpoint(FULL)').get();
    const committed = Number(result?.log);
    if (!Number.isSafeInteger(frames) || result?.busy !== 0 || !Number.isSafeInteger(committed) ||
        committed < 1 || committed > frames || result.checkpointed !== committed) return refuse();
    if (committed === frames) return;
    const fd = openSync(path + '-wal', constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const salt = Buffer.alloc(8);
      const tail = Buffer.alloc(8);
      if (readSync(fd, salt, 0, 8, 16) !== 8 || readSync(fd, tail, 0, 8, 32 + committed * frameSize + 8) !== 8 ||
          salt.equals(tail)) return refuse();
    } finally { closeSync(fd); }
  } finally { db.close(); }
}

async function copyAccount(source: string, destination: string, check: () => void) {
  const dbFiles = ['', '-wal', '-shm'];
  const revisions = async () => Promise.all(dbFiles.map(async suffix => {
    const info = await maybeIdentity(source + suffix);
    if (!info) return null;
    if (!info.stat.isFile() || info.stat.nlink !== 1n) return refuse();
    return info.key + ':' + info.revision;
  }));
  const before = await revisions();
  let digest = await snapshotEntry(source, destination, check);
  if (before[1]) {
    await snapshotEntry(source + '-wal', destination + '-wal', check);
    const walSize = (await lstat(destination + '-wal', { bigint: true })).size;
    if (walSize > BigInt(Number.MAX_SAFE_INTEGER)) return refuse();
    if (walSize) {
      checkpointStagedAccount(destination, Number(walSize));
      const main = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { await main.sync(); } finally { await main.close(); }
      digest = await snapshotEntry(destination, undefined, check);
    }
    for (const suffix of ['-wal', '-shm']) await rm(destination + suffix, { force: true });
  }
  const after = await revisions();
  if (before.some((value, i) => value !== after[i])) return refuse();
  return digest;
}

function clearFencedWal(path: string, entry: ImportEntry, check: () => void) {
  const companions = ['-wal', '-shm'];
  function validate() {
    check();
    assertSidecar(path, entry);
    for (const suffix of companions) {
      const stat = lstatSync(path + suffix, { bigint: true, throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1n || (suffix === '-wal' && stat.size !== 0n))) return refuse();
    }
  }
  validate();
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE');
    if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal') return refuse();
    validate();
    for (const suffix of companions) {
      if (lstatSync(path + suffix, { bigint: true, throwIfNoEntry: false })) unlinkSync(path + suffix);
    }
  } finally { db.close(); }
}

export async function importLinuxProfileOnce(sourcePath: string, targetPath: string, check: () => void) {
  if (process.platform !== 'linux') return refuse();
  const source = await realpath(sourcePath);
  const target = await realpath(targetPath);
  if (inside(source, target) || inside(target, source)) return refuse();
  const original = await identity(source);
  const destination = await identity(target);
  const recordPath = join(target, marker);
  const assertRoots = async () => {
    check();
    if (!sameDirectory((await identity(sourcePath)).stat, original) || !sameDirectory((await identity(targetPath)).stat, destination))
      return refuse();
    if (isHostProfileAdopted(source)) return refuse();
  };
  await assertRoots();
  const recordIdentity = await maybeIdentity(recordPath);
  let manifestKey = recordIdentity?.key;
  let record: Publication;
  if (recordIdentity) {
    if (!recordIdentity.stat.isFile() || recordIdentity.stat.nlink !== 1n || recordIdentity.stat.size > 1024n * 1024n) return refuse();
    record = JSON.parse(await readFile(recordPath, 'utf8')) as Publication;
    if (record?.version !== 2 || record.source !== original.key || record.target !== destination.key ||
        !validName(record.stage) || !record.stage.startsWith('.host-import-') || typeof record.stageKey !== 'string' || !Array.isArray(record.entries) ||
        !record.entries.every(e => e && validName(e.name) && !isTargetTransient(e.name) && e.name !== marker &&
          !e.name.startsWith('.host-import-') && typeof e.key === 'string' && typeof e.digest === 'string' && /^[0-9a-f]{64}$/.test(e.digest))) return refuse();
  } else {
    const targetNames = await readdir(target);
    if (targetNames.some(name => !isTargetTransient(name))) return refuse();
    const stage = await mkdtemp(join(dirname(target), '.host-import-'));
    let recorded = false;
    try {
      await chmod(stage, 0o700);
      const [managedLinks, managedCodexLinks] = await Promise.all([
        readManagedSkillLinks(source),
        readManagedCodexLinks(source),
      ]);
      const sourceRoots = resolve(sourcePath) !== source ? [source, resolve(sourcePath)] : [source];
      const entries: ImportEntry[] = [];
      const names = new Set((await readdir(source)).sort());
      for (const name of names) {
        if (isSourceTransient(name) || name === 'host-api-token') {
          const transientPath = join(source, name);
          const stat = await lstat(transientPath, { bigint: true });
          if (name === 'cindy-versions' && stat.isDirectory()) await verifySourceCustomVersionsDirectory(transientPath, check);
          else if (stat.isDirectory()) await snapshotEntry(transientPath, undefined, check);
          else if (isChromiumSingletonName(name) && stat.isSymbolicLink()) await verifyStaleChromiumSingleton(transientPath, name, stat);
          else if (!stat.isFile() || stat.nlink !== 1n) return refuse();
          continue;
        }
        if (name === WRITER_ADMISSION_MARKER_FILE || name === marker || name.startsWith('.host-import-')) return refuse();
        const companion = accountCompanion.exec(name);
        if (companion) {
          if (!names.has(companion[1])) return refuse();
          continue;
        }
        const from = join(source, name);
        const to = join(stage, name);
        const digest = /^cindy-.+\.db$/.test(name)
          ? await copyAccount(from, to, check)
          : await snapshotEntry(from, to, check, {
              sourceLogRoot: name === 'logs',
              profileRoot: source,
              logicalPath: from,
              rewriteLinkTargets: { from: sourceRoots, to: target, canonicalFrom: source },
              managedLinks: name === 'logs' ? undefined : managedLinks,
              managedCodexLinks: name === 'logs' ? undefined : managedCodexLinks,
            });
        entries.push({ name, digest, key: (await identity(join(stage, name))).key });
      }
      if ((await identity(source)).revision !== original.revision) return refuse();
      record = { version: 2, stageKey: (await identity(stage)).key, source: original.key, target: destination.key, stage: basename(stage), entries };
      const text = JSON.stringify(record);
      if (Buffer.byteLength(text) > 1024 * 1024) return refuse();
      const temporary = join(stage, '.publication');
      const file = await open(temporary, 'wx', 0o600);
      try {
        await file.writeFile(text);
        await file.sync();
        manifestKey = physicalKey(await file.stat({ bigint: true }));
      } finally { await file.close(); }
      await syncDirectory(stage);
      await syncDirectory(dirname(stage));
      await assertRoots();
      await rename(temporary, recordPath);
      recorded = true;
      await syncDirectory(target);
    } finally {
      if (!recorded) await rm(stage, { recursive: true, force: true });
    }
  }
  let stage = join(dirname(target), record.stage);
  const checkedStage = () => {
    const stat = lstatSync(stage, { bigint: true, throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || physicalKey(stat) !== record.stageKey)) return refuse();
    return stat;
  };
  function assertSourceUnadopted() {
    let canonical: string;
    let stat: import('node:fs').BigIntStats;
    try {
      canonical = realpathSync(sourcePath);
      stat = lstatSync(source, { bigint: true });
    } catch {
      return refuse();
    }
    if (canonical !== source || !sameDirectory(stat, original) || isHostProfileAdopted(source)) return refuse();
  }
  function persist(next: Publication) {
    check();
    assertSourceUnadopted();
    if (!checkedStage() || !sameDirectory(lstatSync(targetPath, { bigint: true }), destination)) return refuse();
    const text = JSON.stringify(next);
    if (Buffer.byteLength(text) > 1024 * 1024) return refuse();
    const temp = join(stage, fenceRecord);
    writeFileSync(temp, text, { flag: 'wx', mode: 0o600, flush: true });
    manifestKey = physicalKey(lstatSync(temp, { bigint: true }));
    renameSync(temp, recordPath);
    syncDir(target);
    syncDir(stage);
    record = next;
  }
  checkedStage();
  const intent = record.pendingFence;
  let entries = record.entries;
  if (intent) {
    if (!validName(intent.name) || !/^cindy-.+\.db\.migration-runtime\.json$/.test(intent.name) ||
        !entries.some(e => e.name + '.migration-runtime.json' === intent.name) ||
        typeof intent.key !== 'string' || !/^[0-9a-f]{64}$/.test(intent.digest)) return refuse();
    const payload = join(stage, fencePayload);
    const prepared = await maybeIdentity(payload);
    if (!prepared) entries = replaceEntry(entries, intent);
    else if (prepared.key !== intent.key || await snapshotEntry(payload, undefined, check) !== intent.digest) return refuse();
  }
  const expected = new Map(entries.map(entry => [entry.name, entry.key]));
  if (expected.size !== entries.length) return refuse();
  async function verifyPublication() {
    await assertRoots();
    const stageIdentity = await maybeIdentity(stage);
    if (stageIdentity && (!stageIdentity.stat.isDirectory() || stageIdentity.key !== record.stageKey)) return refuse();
    const pending = new Set(stageIdentity ? await readdir(stage) : []);
    pending.delete(fenceRecord);
    pending.delete(fencePayload);
    const published = new Set((await readdir(target)).filter(name => name !== marker && !isTargetTransient(name)));
    const cleanup = new Set<string>();
    for (const name of published) {
      const companion = accountCompanion.exec(name);
      if (!companion) continue;
      const dbName = companion[1];
      if (!expected.has(dbName) || !published.has(dbName) || expected.has(name)) return refuse();
      cleanup.add(dbName);
      published.delete(name);
    }
    if (pending.size + published.size !== expected.size) return refuse();
    for (const entry of entries) {
      if (pending.has(entry.name) === published.has(entry.name)) return refuse();
      const entryRoot = published.has(entry.name) ? target : stage;
      const path = join(entryRoot, entry.name);
      if ((await identity(path)).key !== entry.key || await snapshotEntry(path, undefined, check, {
        profileRoot: entryRoot,
        logicalPath: path,
        allowPreservedLinks: true,
      }) !== entry.digest) return refuse();
    }
    for (const entry of entries) {
      if (cleanup.has(entry.name)) clearFencedWal(join(target, entry.name), entry, check);
    }
    return pending;
  }
  const pending = await verifyPublication();
  for (const entry of entries) {
    if (!pending.has(entry.name)) continue;
    await assertRoots();
    const prepared = join(stage, entry.name);
    const final = join(target, entry.name);
    if ((await identity(prepared)).key !== entry.key) return refuse();
    check();
    assertSourceUnadopted();
    if (!sameDirectory(lstatSync(targetPath, { bigint: true }), destination)) return refuse();
    await run('/usr/bin/mv', ['-nT', '--', prepared, final], { timeout: 15_000 });
    if ((await identity(final)).key !== entry.key) return refuse();
    await syncDirectory(target);
    await syncDirectory(stage);
  }
  if ((await verifyPublication()).size) return refuse();
  for (const name of [fenceRecord, fencePayload]) {
    const path = join(stage, name);
    const item = await maybeIdentity(path);
    if (item && (!item.stat.isFile() || item.stat.nlink !== 1n)) return refuse();
  }
  async function removeScratch(name: string) {
    await unlink(join(stage, name)).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  await removeScratch(fenceRecord);
  if (intent) persist({ ...record, entries, pendingFence: undefined });
  await removeScratch(fencePayload);

  function publishManifest(dbPath: string, manifest: MigrationRuntimeManifest) {
    check();
    assertSourceUnadopted();
    const dbName = basename(dbPath);
    if (manifest.version !== 2 || dirname(dbPath) !== target || !/^cindy-.+\.db$/.test(dbName) ||
        expected.get(dbName) !== physicalKey(lstatSync(dbPath, { bigint: true }))) return refuse();
    if (!checkedStage()) {
      stage = mkdtempSync(join(dirname(target), '.host-import-'));
      syncDir(dirname(stage));
      record = { ...record, stage: basename(stage), stageKey: physicalKey(lstatSync(stage, { bigint: true })) };
      persist(record);
    }
    const name = dbName + '.migration-runtime.json';
    const path = join(target, name);
    const prior = record.entries.find(e => e.name === name);
    assertSidecar(path, prior);
    const bytes = JSON.stringify(manifest) + '\n';
    const payload = join(stage, fencePayload);
    writeFileSync(payload, bytes, { flag: 'wx', mode: 0o600, flush: true });
    syncDir(stage);
    const next = { name, key: physicalKey(lstatSync(payload, { bigint: true })),
      digest: createHash('sha256').update('file:').update(bytes).digest('hex') };
    persist({ ...record, pendingFence: next });
    check();
    assertSourceUnadopted();
    assertSidecar(path, prior);
    assertSidecar(payload, next);
    renameSync(payload, path);
    syncDir(target);
    syncDir(stage);
    persist({ ...record, entries: replaceEntry(record.entries, next), pendingFence: undefined });
  }
  function finish(published?: (manifest: { key: string; text: string }) => void) {
    check();
    assertSourceUnadopted();
    for (const entry of record.entries) {
      if (/^cindy-.+\.db\.migration-runtime\.json$/.test(entry.name)) assertSidecar(join(target, entry.name), entry);
    }
    if (checkedStage()) rmdirSync(stage);
    if (manifestKey) published?.({ key: manifestKey, text: JSON.stringify(record) });
  }
  return { files: expected, publishManifest, finish };
}
