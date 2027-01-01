import { createHash } from 'node:crypto';
import { type BigIntStats, closeSync, constants, fstatSync, openSync, readSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { samePersistedDigest } from '../restartStableIdentityCore.js';
import type { PortableWorkspace } from './workspace.js';

export const maxRepository = 32 * 1024 ** 2;
export type TaskGit = NonNullable<PortableWorkspace['git']>;

function invalid(): never { throw new Error('MIGRATION_INVALID_MANIFEST'); }

export function checkGitDescription(git: TaskGit, id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id) || git.ref !== 'refs/cindy/migration/' + id ||
      ![git.head, git.indexTree].every(value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)) ||
      (git.headRef !== null && (typeof git.headRef !== 'string' || !/^refs\/heads\/[\w./-]{1,180}$/.test(git.headRef) ||
        git.headRef.includes('..') || git.headRef.includes('//')))) invalid();
}

export function reservedTaskPath(name: string) {
  return /^(?:\.git|\.ssh|\.gnupg|\.aws|\.env(?:\..*)?|\.cindy-worktrees|\.worktrees|__proto__)$/i.test(name);
}

function checkTree(bytes: Buffer) {
  for (let pos = 0; pos < bytes.length;) {
    const end = bytes.indexOf(0, pos);
    if (end < pos || end + 21 > bytes.length) invalid();
    const item = bytes.subarray(pos, end).toString('utf8');
    const entry = /^(40000|100644|100755) ([^/\\]+)$/.exec(item);
    if (!entry || reservedTaskPath(entry[2]) || /[. ]$/.test(entry[2]) || entry[2].includes('\uFFFD')) invalid();
    pos = end + 21;
  }
}

export function readTaskBundle(bytes: Buffer, git: TaskGit, id: string) {
  checkGitDescription(git, id);
  const end = bytes.indexOf('\n\n');
  if (end < 0 || end > 256 || bytes.length > maxRepository) invalid();
  const header = bytes.subarray(0, end).toString('latin1');
  const tip = header.split('\n')[1]?.slice(0, 40);
  if (!tip || !/^[a-f0-9]{40}$/.test(tip) || header !== '# v2 git bundle\n' + tip + ' ' + git.ref) invalid();
  const pack = bytes.subarray(end + 2);
  if (pack.length < 32 || pack.readUInt32BE(0) !== 0x5041434b || pack.readUInt32BE(4) !== 2) invalid();
  const count = pack.readUInt32BE(8);
  if (!count || count > 8192) invalid();
  let offset = 12, remaining = maxRepository;
  for (let i = 0; i < count; i++) {
    let byte = pack.readUInt8(offset++);
    const type = (byte >> 4) & 7;
    if (![1, 2, 3].includes(type)) invalid();
    let size = byte & 15;
    for (let shift = 4; byte & 128; shift += 7) {
      if (shift > 25) invalid();
      byte = pack.readUInt8(offset++);
      size += (byte & 127) * 2 ** shift;
    }
    if (size > remaining) invalid();
    remaining -= size;
    const { buffer, engine } = inflateSync(pack.subarray(offset), { info: true, maxOutputLength: size + 1 }) as
      unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    if (buffer.length !== size || !engine.bytesWritten) invalid();
    if (type === 2) checkTree(buffer);
    offset += engine.bytesWritten;
  }
  if (offset + 20 !== pack.length ||
      !createHash('sha1').update(pack.subarray(0, offset)).digest().equals(pack.subarray(offset))) invalid();
  return { pack, tip };
}

function indexFingerprint(file: string, initial: BigIntStats) {
  if (initial.size < 32n || initial.size > BigInt(maxRepository)) invalid();
  const same = (s: BigIntStats) => {
    if (s.dev !== initial.dev || s.ino !== initial.ino || s.ctimeNs !== initial.ctimeNs ||
        s.size !== initial.size || s.mtimeNs !== initial.mtimeNs || !s.isFile() || s.nlink !== 1n) invalid();
  };
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
  const data = Buffer.alloc(Number(initial.size));
  try {
    same(fstatSync(fd, { bigint: true }));
    if (readSync(fd, data, 0, data.length, 0) !== data.length) invalid();
    same(fstatSync(fd, { bigint: true }));
    same(lstatSync(file, { bigint: true }));
  } finally {
    closeSync(fd);
  }
  const body = data.subarray(0, -20);
  if (body.readUInt32BE(0) !== 0x44495243 ||
      !createHash('sha1').update(body).digest().equals(data.subarray(-20))) invalid();
  const version = body.readUInt32BE(4);
  if (version !== 2 && version !== 3) return;
  const count = body.readUInt32BE(8);
  let pos = 12;
  for (let i = 0; i < count; ++i) {
    if (pos + 62 >= body.length) invalid();
    const flags = body.readUInt16BE(pos + 60);
    if ((flags & 0xf000) !== 0 || ![0o100644, 0o100755].includes(body.readUInt32BE(pos + 24))) return;
    const name = pos + 62;
    const end = body.indexOf(0, name);
    if (end <= name || Math.min(end - name, 0xfff) !== (flags & 0xfff)) invalid();
    body.fill(0, pos, pos + 24);
    body.fill(0, pos + 28, pos + 40);
    pos += Math.ceil((end + 1 - pos) / 8) * 8;
    if (pos > body.length) invalid();
  }
  return createHash('sha256').update(body).digest('hex');
}

function scanGit(root: string, recovery: boolean) {
  const legacyLogical = recovery ? createHash('sha256') : undefined;
  const stableLogical = recovery ? createHash('sha256') : undefined;
  const hash = createHash('sha256');
  let count = 0;
  let rootDev: bigint | undefined;
  let stableEligible = process.platform !== 'win32';
  function scan(file: string, depth: number) {
    if (++count > 4096 || depth > 32) invalid();
    const stat = lstatSync(file, { bigint: true });
    const directory = stat.isDirectory();
    if (!stat.ino || (!directory && (depth === 0 || !stat.isFile() || stat.nlink !== 1n))) invalid();
    const name = path.relative(root, file);
    const identity = [String(stat.ino), String(stat.birthtimeNs),
      ...(directory ? [] : [String(stat.ctimeNs), String(stat.size), String(stat.mtimeNs)])];
    hash.update(JSON.stringify([name, String(stat.dev), ...identity]));
    if (legacyLogical && stableLogical) {
      if (stat.dev !== rootDev || stat.birthtimeNs <= 0n) stableEligible = false;
      const index = file === path.join(metadata, 'index') ? indexFingerprint(file, stat) : undefined;
      legacyLogical.update(JSON.stringify([name, String(stat.dev), String(stat.uid), String(stat.gid),
        String(stat.mode), index ?? identity]));
      stableLogical.update(JSON.stringify([name, String(stat.uid), String(stat.gid),
        String(stat.mode), index ?? identity]));
    }
    if (directory) for (const name of readdirSync(file).sort()) scan(path.join(file, name), depth + 1);
  }
  const metadata = path.join(root, '.git');
  if (legacyLogical && stableLogical) {
    const project = lstatSync(root, { bigint: true });
    if (!project.isDirectory() || !project.ino) invalid();
    rootDev = project.dev;
    if (project.birthtimeNs <= 0n) stableEligible = false;
    legacyLogical.update(JSON.stringify([project.dev, project.ino, project.birthtimeNs, project.uid,
      project.gid, project.mode].map(String)));
    stableLogical.update(JSON.stringify([project.ino, project.birthtimeNs, project.uid,
      project.gid, project.mode].map(String)));
  }
  scan(metadata, 0);
  if (realpathSync.native(metadata) !== path.join(realpathSync.native(root), '.git')) invalid();
  const legacyDigest = legacyLogical?.digest('hex');
  const stableDigest = stableEligible ? stableLogical?.digest('hex') : legacyDigest;
  return { stamp: hash.digest('hex'), logical: stableDigest, legacyLogical: legacyDigest };
}

export function taskGitStamp(root: string) {
  return scanGit(root, false).stamp;
}

export function taskGitRecoveryStamp(root: string, strict?: string) {
  const { stamp, logical } = scanGit(root, true);
  if (!logical || (strict !== undefined && strict !== stamp) || taskGitStamp(root) !== stamp) invalid();
  return logical;
}

export function sameTaskGitRecoveryStamp(
  root: string,
  recorded: string | null | undefined,
  options?: { readonly platform?: NodeJS.Platform },
) {
  const { stamp, logical, legacyLogical } = scanGit(root, true);
  if (!logical || !legacyLogical || taskGitStamp(root) !== stamp) invalid();
  return samePersistedDigest(logical, legacyLogical, recorded, options);
}
