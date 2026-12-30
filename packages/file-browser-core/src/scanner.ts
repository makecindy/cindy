import childProcess from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { promises as fs, type BigIntStats, type Stats, type Dirent } from 'node:fs';
import path from 'node:path';

import { scopedLogger } from './logging.js';
import { loadIgnoreMatcher, type Matcher } from './ignore.js';

const log = scopedLogger('file-browser/scanner');

const entryNameCollator = new Intl.Collator(undefined, { numeric: true });

const DIRECTORY_SCAN_BATCH_SIZE = 64;
const OPENDIR_MAX_BUFFER_SIZE = 256;

function isSameOrInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

type ContainmentPathOps = Pick<typeof path, 'resolve' | 'parse' | 'sep'>;

function normalizeForContainment(value: string, pathOps: ContainmentPathOps): string {
  const resolved = pathOps.resolve(value);
  const root = pathOps.parse(resolved).root;
  const normalizedRoot = /^[A-Za-z]:/.test(root) ? root[0].toLowerCase() + root.slice(1) : root;
  return normalizedRoot + resolved.slice(root.length);
}

function isChildPath(normalizedParent: string, normalizedChild: string, pathOps: ContainmentPathOps): boolean {
  const prefix = normalizedParent.endsWith(pathOps.sep)
    ? normalizedParent
    : `${normalizedParent}${pathOps.sep}`;
  return normalizedChild.startsWith(prefix);
}

export function isContainedPath(
  parent: string,
  child: string,
  pathOps: ContainmentPathOps = path,
): boolean {
  if (!parent || !child) return false;
  const normalizedParent = normalizeForContainment(parent, pathOps);
  const normalizedChild = normalizeForContainment(child, pathOps);
  return normalizedParent === normalizedChild || isChildPath(normalizedParent, normalizedChild, pathOps);
}

function isGitMetadata(root: string, target: string): boolean {
  return path.relative(root, target).split(path.sep).some(segment => segment.toLowerCase() === '.git');
}

const MAX_FILE_BYTES = 2 * 1024 * 1024;

const PDF_SIGNATURE = Buffer.from('%PDF-', 'latin1');
const PDF_SIGNATURE_WINDOW = 1024;

function isBinaryProbe(probe: Buffer, relPath: string): boolean {
  if (probe.includes(0)) return true;
  if (!hasPdfExtension(relPath)) return false;
  return probe.subarray(0, PDF_SIGNATURE_WINDOW).includes(PDF_SIGNATURE);
}

function decodeText(bytes: Buffer, truncated: boolean): { content: string; notUtf8: boolean } {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    return { content: decoder.decode(bytes, { stream: truncated }), notUtf8: false };
  } catch {
    return { content: bytes.toString('utf8'), notUtf8: true };
  }
}

function hasPdfExtension(relPath: string): boolean {
  const name = relPath.slice(relPath.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 && name.slice(dot).toLowerCase() === '.pdf';
}

export const XDT_TMP_SUFFIX = '.xdt-tmp';

export interface DirEntry {
  name: string;
  relPath: string;
  type: 'file' | 'directory';
  size: number;
  mtimeMs: number;
  symlinkTarget?: string;
}

export interface FileReadResult {
  resolvedPath?: string;
  relPath: string;
  content: string;
  size: number;
  mtimeMs: number;
  truncated: boolean;
  notUtf8?: boolean;
}

export interface FileStat {
  relPath: string;
  type: 'file' | 'directory';
  size: number;
  mtimeMs: number;
}

export function assertInsideWorkdir(workdir: string, relPath: string): string {
  if (
    path.posix.isAbsolute(relPath) ||
    path.win32.isAbsolute(relPath) ||
    /^[a-zA-Z]:/.test(relPath)
  ) {
    throw new Error(`absolute path not allowed: ${relPath}`);
  }
  const normalized = process.platform === 'win32' ? relPath.replace(/\\/g, '/') : relPath;
  const cleaned = normalized.replace(/^\.\/+/, '');
  if (cleaned === '' || cleaned === '.') return '';
  const abs = path.resolve(workdir, cleaned);
  const wdAbs = path.resolve(workdir);
  if (!isContainedPath(wdAbs, abs)) {
    throw new Error(`path escapes workdir: ${relPath}`);
  }
  return cleaned;
}

async function resolveRealPathInsideWorkdir(
  workdir: string,
  absPath: string,
): Promise<{ realRoot: string; realTarget: string }> {
  if (absPath === workdir) {
    const realRoot = await fs.realpath(workdir);
    return { realRoot, realTarget: realRoot };
  }
  const [wdReal, targetReal] = await Promise.all([
    fs.realpath(workdir),
    fs.realpath(absPath),
  ]);
  if (!isContainedPath(wdReal, targetReal)) {
    throw new Error(`path escapes workdir via symlink: ${path.relative(workdir, absPath)}`);
  }
  return { realRoot: wdReal, realTarget: targetReal };
}

async function assertRealPathInsideWorkdir(
  workdir: string,
  absPath: string,
): Promise<string> {
  return (await resolveRealPathInsideWorkdir(workdir, absPath)).realTarget;
}

async function assertRealParentInsideWorkdir(
  workdir: string,
  absPath: string,
): Promise<void> {
  const [wdReal, parentReal] = await Promise.all([
    fs.realpath(workdir),
    fs.realpath(path.dirname(absPath)),
  ]);
  if (!isContainedPath(wdReal, parentReal)) {
    throw new Error(`path escapes workdir via symlink: ${path.relative(workdir, absPath)}`);
  }
}

async function resolveDirectoryLink(realRoot: string, abs: string): Promise<{ abs: string; stat: Stats } | null> {
  try {
    const realAbs = await fs.realpath(abs);
    if (!isSameOrInside(realRoot, realAbs) || isGitMetadata(realRoot, realAbs)) return null;
    const stat = await fs.stat(realAbs);
    return stat.isDirectory() ? { abs: realAbs, stat } : null;
  } catch {
    return null;
  }
}

export interface ListDirOptions {
  maxEntries?: number;
  docMode?: boolean;
  accepts?(relPath: string): boolean;
}

const DOC_MODE_EXTS = new Set([
  'md',
  'txt',
  'json',
  'yaml',
  'yml',
  'toml',
  'ini',
  'xml',
  'csv',
]);

function isDocModeFile(name: string): boolean {
  const dot = name.lastIndexOf('.');
  if (dot < 0 || dot === name.length - 1) return false;
  return DOC_MODE_EXTS.has(name.slice(dot + 1).toLowerCase());
}

type Found = { v: boolean };

const docDirentsInFlight = new Map<string, Promise<Dirent[]>>();

function readDocDirents(abs: string): Promise<Dirent[]> {
  const key = path.resolve(abs);
  const current = docDirentsInFlight.get(key);
  if (current) return current;

  const read = fs.readdir(abs, { withFileTypes: true });
  docDirentsInFlight.set(key, read);
  void read.then(
    () => {
      if (docDirentsInFlight.get(key) === read) docDirentsInFlight.delete(key);
    },
    () => {
      if (docDirentsInFlight.get(key) === read) docDirentsInFlight.delete(key);
    },
  );
  return read;
}

async function hasDocDescendantInner(
  realRoot: string,
  abs: string,
  relPath: string,
  matcher: Matcher,
  found: Found,
  ancestors: ReadonlySet<string>,
  accepts?: (relPath: string) => boolean,
): Promise<boolean> {
  if (found.v) return true;
  let dirents: Dirent[];
  let realAbs: string;
  try {
    realAbs = await fs.realpath(abs);
    if (!isSameOrInside(realRoot, realAbs) || isGitMetadata(realRoot, realAbs)) return false;
    if ([...ancestors].some(ancestor => isSameOrInside(realAbs, ancestor))) return false;
    dirents = await readDocDirents(realAbs);
  } catch {
    return false;
  }
  if (found.v) return true;
  const realSub = path.relative(realRoot, realAbs).split(path.sep).join('/');
  const nextAncestors = new Set(ancestors).add(realAbs);
  const subdirs: { abs: string; childRel: string }[] = [];
  for (const d of dirents) {
    const canonicalRel = realSub === '' ? d.name : `${realSub}/${d.name}`;
    if (accepts?.(canonicalRel) === false) continue;
    const childRel = relPath === '' ? d.name : `${relPath}/${d.name}`;
    let isDir = d.isDirectory();
    let childAbs = path.join(realAbs, d.name);
    if (d.isSymbolicLink()) {
      if (matcher.ignores(childRel, true)) continue;
      const target = await resolveDirectoryLink(realRoot, childAbs);
      if (!target) continue;
      const targetRel = path.relative(realRoot, target.abs).split(path.sep).join('/');
      if (accepts?.(targetRel) === false) continue;
      childAbs = target.abs;
      isDir = true;
    }
    if (matcher.ignores(childRel, isDir)) continue;
    if (isDir) {
      subdirs.push({ abs: childAbs, childRel });
    } else if (d.isFile() && isDocModeFile(d.name)) {
      found.v = true;
      return true;
    }
  }
  if (subdirs.length === 0 || found.v) return found.v;
  for (const s of subdirs) {
    if (await hasDocDescendantInner(realRoot, s.abs, s.childRel, matcher, found, nextAncestors, accepts)) return true;
  }
  return false;
}

async function hasDocDescendant(
  realRoot: string,
  abs: string,
  relPath: string,
  matcher: Matcher,
  ancestors: ReadonlySet<string>,
  accepts?: (relPath: string) => boolean,
): Promise<boolean> {
  return hasDocDescendantInner(realRoot, abs, relPath, matcher, { v: false }, ancestors, accepts);
}

async function isDirentAccepted(
  realRoot: string,
  abs: string,
  realSub: string,
  entry: Dirent,
  accepts?: (relPath: string) => boolean,
): Promise<boolean> {
  if (!accepts) return true;
  const canonicalRel = realSub === '' ? entry.name : `${realSub}/${entry.name}`;
  if (accepts(canonicalRel) === false) return false;
  let isLink = entry.isSymbolicLink();
  if (!isLink && !entry.isFile() && !entry.isDirectory()) {
    try {
      isLink = (await fs.lstat(path.join(abs, entry.name), { bigint: true })).isSymbolicLink();
    } catch {
      return false;
    }
  }
  if (!isLink) return true;
  try {
    const target = await fs.realpath(path.join(abs, entry.name));
    if (!isSameOrInside(realRoot, target)) return false;
    const targetRel = path.relative(realRoot, target).split(path.sep).join('/');
    return accepts(targetRel) !== false;
  } catch {
    return false;
  }
}

async function readDirentsWithLimit(
  realRoot: string,
  abs: string,
  realSub: string,
  maxEntries: number,
  accepts?: (relPath: string) => boolean,
): Promise<Dirent[]> {
  const bufferSize = Math.min(maxEntries + 1, OPENDIR_MAX_BUFFER_SIZE);
  const dir = await fs.opendir(abs, { bufferSize });
  const dirents: Dirent[] = [];
  try {
    for (;;) {
      const entry = await dir.read();
      if (entry === null) return dirents;
      if (!(await isDirentAccepted(realRoot, abs, realSub, entry, accepts))) continue;
      if (dirents.length >= maxEntries) {
        throw new Error('DIRECTORY_TOO_LARGE');
      }
      dirents.push(entry);
    }
  } finally {
    await dir.close().catch(() => undefined);
  }
}

export async function listDir(
  workdir: string,
  relPath: string,
  matcher: Matcher | null = null,
  opts: ListDirOptions = {},
): Promise<DirEntry[]> {
  if (opts.maxEntries !== undefined && (!Number.isSafeInteger(opts.maxEntries) || opts.maxEntries < 1)) {
    throw new Error('Invalid directory entry limit');
  }
  const sub = assertInsideWorkdir(workdir, relPath);
  const { realRoot, realTarget: abs } = await resolveRealPathInsideWorkdir(
    workdir,
    sub === '' ? workdir : path.join(workdir, sub),
  );
  if (matcher && (isGitMetadata(realRoot, abs) || sub.split('/').some(segment => segment.toLowerCase() === '.git'))) {
    throw new Error('Directory presentation cannot enter .git metadata');
  }
  let ancestors: Promise<string[]> | undefined;
  const loadAncestors = () => ancestors ??= (async () => {
    const folders = [realRoot];
    let current = workdir;
    for (const segment of sub.split('/').filter(Boolean)) {
      current = path.join(current, segment);
      folders.push(await fs.realpath(current));
    }
    return folders;
  })();
  const realSub = path.relative(realRoot, abs).split(path.sep).join('/');
  const dirents = opts.maxEntries !== undefined
    ? await readDirentsWithLimit(realRoot, abs, realSub, opts.maxEntries, opts.accepts)
    : (opts.docMode
      ? await readDocDirents(abs)
      : await fs.readdir(abs, { withFileTypes: true })).filter(
        entry => opts.accepts?.(realSub === '' ? entry.name : `${realSub}/${entry.name}`) !== false,
      );
  const docAncestors = opts.docMode ? new Set(await loadAncestors()) : undefined;

  const candidates: (DirEntry | null)[] = [];
  for (let offset = 0; offset < dirents.length; offset += DIRECTORY_SCAN_BATCH_SIZE) {
    candidates.push(...await Promise.all(
      dirents.slice(offset, offset + DIRECTORY_SCAN_BATCH_SIZE).map(async (d): Promise<DirEntry | null> => {
        const childRel = sub === '' ? d.name : `${sub}/${d.name}`;
        let isDir = d.isDirectory() || d.isSymbolicLink();
        if (matcher?.ignores(childRel, isDir)) return null;
        if (matcher && !isDir && d.name.endsWith(XDT_TMP_SUFFIX)) return null;
        if (opts.docMode && !isDir && d.isFile() && !isDocModeFile(d.name)) return null;
        let childAbs = path.join(abs, d.name);
        let symlinkTarget: string | undefined;
        let st: Stats;
        try {
          st = await fs.lstat(childAbs);
        } catch (error) {
          if (!matcher) throw error;
          return null;
        }
        if (st.isSymbolicLink()) {
          if (!matcher) return null;
          const target = await resolveDirectoryLink(realRoot, childAbs);
          if (!target) return null;
          if ((await loadAncestors()).some(ancestor => isSameOrInside(target.abs, ancestor))) return null;
          childAbs = target.abs;
          st = target.stat;
          symlinkTarget = path.relative(realRoot, target.abs).split(path.sep).join('/');
          if (opts.accepts?.(symlinkTarget) === false) return null;
        }
        if (!st.isDirectory() && !st.isFile()) return null;
        isDir = st.isDirectory();
        if (matcher?.ignores(childRel, isDir)) return null;
        if (opts.docMode) {
          if (isDir) {
            if (!(await hasDocDescendant(realRoot, childAbs, childRel, matcher ?? { ignores: () => false }, docAncestors!, opts.accepts))) {
              return null;
            }
          } else if (!isDocModeFile(d.name)) {
            return null;
          }
        }
        return {
          name: d.name,
          relPath: childRel,
          type: isDir ? 'directory' : 'file',
          size: isDir ? 0 : st.size,
          mtimeMs: st.mtimeMs,
          ...(symlinkTarget === undefined ? {} : { symlinkTarget }),
        };
      }),
    ));
  }
  const out: DirEntry[] = candidates.filter((e): e is DirEntry => e !== null);

  out.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    const aName = a.name.toLocaleLowerCase();
    const bName = b.name.toLocaleLowerCase();
    return entryNameCollator.compare(aName, bName) || aName.localeCompare(bName);
  });

  return out;
}

export async function readFile(
  workdir: string,
  relPath: string,
): Promise<FileReadResult> {
  const sub = assertInsideWorkdir(workdir, relPath);
  if (sub === '') throw new Error('cannot read workdir root as file');
  const abs = path.join(workdir, sub);
  const { realRoot, realTarget: realAbs } = await resolveRealPathInsideWorkdir(workdir, abs);
  const st = await fs.stat(realAbs);
  if (st.isDirectory()) throw new Error(`is a directory: ${relPath}`);

  const truncated = st.size > MAX_FILE_BYTES;
  const handle = await fs.open(realAbs, 'r');
  try {
    const readLen = Math.min(st.size, MAX_FILE_BYTES);
    const buf = Buffer.alloc(readLen);
    let filled = 0;
    while (filled < readLen) {
      const { bytesRead } = await handle.read(buf, filled, readLen - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    const content = buf.subarray(0, filled);
    const probe = content.subarray(0, Math.min(content.length, 4096));
    if (isBinaryProbe(probe, sub)) {
      const err = new Error(`binary file: ${relPath}`);
      (err as Error & { code?: string }).code = 'BINARY_FILE';
      throw err;
    }
    return {
      relPath: sub,
      resolvedPath: path.relative(realRoot, realAbs).split(path.sep).join('/'),
      ...decodeText(content, truncated),
      size: st.size,
      mtimeMs: st.mtimeMs,
      truncated,
    };
  } finally {
    await handle.close();
  }
}

export interface FileChunkResult {
  data: Buffer;
  eof: boolean;
  size: number;
  mtimeMs: number;
}

export const FILE_CHUNK_MAX_LENGTH = 1024 * 1024;

export async function readFileChunk(
  workdir: string,
  relPath: string,
  offset: number,
  length: number,
): Promise<FileChunkResult> {
  const sub = assertInsideWorkdir(workdir, relPath);
  if (sub === '') throw new Error('cannot read workdir root as file');
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error(`bad offset: ${offset}`);
  const len = Math.max(0, Math.min(length, FILE_CHUNK_MAX_LENGTH));
  const abs = path.join(workdir, sub);
  const realAbs = await assertRealPathInsideWorkdir(workdir, abs);
  const st = await fs.stat(realAbs);
  if (st.isDirectory()) throw new Error(`is a directory: ${relPath}`);

  const readLen = Math.max(0, Math.min(len, st.size - offset));
  const handle = await fs.open(realAbs, 'r');
  try {
    const buf = Buffer.alloc(readLen);
    let filled = 0;
    while (filled < readLen) {
      const { bytesRead } = await handle.read(buf, filled, readLen - filled, offset + filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return {
      data: filled === readLen ? buf : buf.subarray(0, filled),
      eof: offset + filled >= st.size,
      size: st.size,
      mtimeMs: st.mtimeMs,
    };
  } finally {
    await handle.close();
  }
}

export async function writeFile(
  workdir: string,
  relPath: string,
  content: string,
  expectedResolvedPath?: string,
  assertCurrent?: () => void,
  options?: { preserveAccessAcl?: boolean },
): Promise<{ size: number; mtimeMs: number; resolvedPath: string }> {
  const sub = assertInsideWorkdir(workdir, relPath);
  if (sub === '') throw new Error('cannot write workdir root');
  const abs = path.join(workdir, sub);
  const { realRoot, realTarget: realAbs } = await resolveRealPathInsideWorkdir(workdir, abs);

  const resolvedPath = path.relative(realRoot, realAbs).split(path.sep).join('/');
  const assertTarget = async () => {
    if (expectedResolvedPath !== undefined && (expectedResolvedPath !== resolvedPath
        || await assertRealPathInsideWorkdir(workdir, abs) !== realAbs)) {
      throw new Error('FILE_TARGET_CHANGED: file target changed; reopen the file before saving');
    }
    assertCurrent?.();
  };
  await assertTarget();

  const st = await fs.stat(realAbs, { bigint: true });
  if (st.isDirectory()) throw new Error(`is a directory: ${relPath}`);
  if (st.size > MAX_FILE_BYTES) {
    throw new Error(`file too large to edit (>${MAX_FILE_BYTES} bytes): ${relPath}`);
  }

  const buf = Buffer.from(content, 'utf8');
  if (buf.length > MAX_FILE_BYTES) {
    throw new Error(`content too large (>${MAX_FILE_BYTES} bytes)`);
  }

  const existing = await fs.readFile(realAbs);
  if (isBinaryProbe(existing.subarray(0, 4096), sub)) {
    throw new Error(`binary file: ${relPath}`);
  }
  if (!isUtf8(existing)) {
    throw new Error(`FILE_NOT_UTF8: saving would corrupt non-UTF-8 file: ${relPath}`);
  }

  const acl = options?.preserveAccessAcl && process.platform === 'linux' && st.isFile()
    ? await readAccessAcl(realAbs) : undefined;
  await publishFileBytes(realAbs, buf, st, async () => {
    if (acl) {
      const current = await fs.lstat(realAbs, { bigint: true });
      if (current.dev !== st.dev || current.ino !== st.ino || current.ctimeNs !== st.ctimeNs
          || await readAccessAcl(realAbs) !== acl) throw aclError('verify', 'SOURCE_CHANGED');
    }
    await assertTarget();
  }, acl);
  const after = await fs.stat(realAbs);
  return { size: after.size, mtimeMs: after.mtimeMs, resolvedPath };
}

export async function writeFileBytes(workdir: string, relPath: string, bytes: Uint8Array,
  assertCurrent: () => Promise<void>): Promise<void> {
  const sub = assertInsideWorkdir(workdir, relPath);
  if (!sub) throw new Error('cannot write workdir root');
  const abs = path.join(workdir, sub);
  let ancestor = path.dirname(abs);
  for (;;) {
    try { await assertRealPathInsideWorkdir(workdir, ancestor); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || ancestor === path.dirname(ancestor)) throw error;
      ancestor = path.dirname(ancestor);
    }
  }
  await assertCurrent();
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await assertRealParentInsideWorkdir(workdir, abs);
  const replaced = await fs.lstat(abs, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  await assertCurrent();
  await publishFileBytes(abs, bytes, replaced, async () => {
    await assertRealParentInsideWorkdir(workdir, abs);
    try {
      const stat = await fs.lstat(abs);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('target is not a regular file');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await assertCurrent();
  });
}

type AclCommand = 'getfacl' | 'setfacl' | 'ls';
type AclStage = AclCommand | 'chown' | 'verify';

function aclError(stage: AclStage, code: string | number) {
  warnAclFailure(stage, code);
  return Object.assign(new Error('FILE_ACCESS_ACL: cannot preserve file permissions'), { aclFailureLogged: true });
}

const aclWarnings = new Map<string, number>();

function warnAclFailure(stage: AclStage, code: string | number) {
  const key = `${stage}:${code}`;
  const now = Date.now();
  const last = aclWarnings.get(key);
  if (last !== undefined && now >= last && now - last < 60_000) return;
  aclWarnings.delete(key);
  if (aclWarnings.size >= 64) aclWarnings.delete(aclWarnings.keys().next().value!);
  aclWarnings.set(key, now);
  if (stage === 'chown') log.warn('ACL ownership restore failed', { code });
  else if (stage === 'verify') log.warn('ACL verification failed', { code });
  else log.warn('ACL helper failed', { command: stage, code });
}

async function aclCommand(command: AclCommand, args: string[]): Promise<string | undefined> {
  for (const dir of ['/usr/bin', '/bin', '/run/current-system/sw/bin']) {
    try {
      return await new Promise<string>((resolve, reject) => {
        childProcess.execFile(`${dir}/${command}`, args, (error, stdout) => {
          if (error) reject(error);
          else resolve(stdout.trim());
        });
      });
    } catch (error) {
      const code = (error as childProcess.ExecFileException).code;
      if (code === 'ENOENT') continue;
      const known = typeof code === 'number' || (typeof code === 'string'
        && ['EACCES', 'EPERM', 'EIO', 'EAGAIN', 'ENOMEM', 'EMFILE', 'ENFILE', 'E2BIG', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'].includes(code));
      throw aclError(command, known ? code : 'UNKNOWN');
    }
  }
}

const ACL_PERMISSIONS = '[r-][w-][x-]';
const BASE_ACCESS_ACL = new RegExp(
  `^user::${ACL_PERMISSIONS}\\ngroup::${ACL_PERMISSIONS}\\nother::${ACL_PERMISSIONS}$`,
);
const EXTENDED_ACCESS_ACL = new RegExp(
  `^user::${ACL_PERMISSIONS}(?:\\nuser:\\d+:${ACL_PERMISSIONS})*\\ngroup::${ACL_PERMISSIONS}`
  + `(?:\\ngroup:\\d+:${ACL_PERMISSIONS})*\\nmask::${ACL_PERMISSIONS}\\nother::${ACL_PERMISSIONS}$`,
);

async function readAccessAcl(file: string): Promise<string | undefined> {
  const acl = await aclCommand('getfacl', ['-acnE', file]);
  if (acl === undefined) {
    const listing = await aclCommand('ls', ['-Lldn', file]);
    if (listing !== undefined && !/^-.{9}[. ]/.test(listing)) throw aclError('ls', 'ACL_MARKER');
    return undefined;
  }
  if (BASE_ACCESS_ACL.test(acl)) return undefined;
  if (EXTENDED_ACCESS_ACL.test(acl)) return acl;
  throw aclError('getfacl', 'INVALID_OUTPUT');
}

async function publishFileBytes(realAbs: string, buf: Uint8Array, replaced: Stats | BigIntStats | undefined,
  beforePublish?: () => Promise<void>, acl?: string): Promise<void> {
  const original = process.platform !== 'win32' && replaced?.isFile()
    ? { mode: Number(replaced.mode) & 0o777, uid: Number(replaced.uid), gid: Number(replaced.gid) } : undefined;
  const groupAndOthers = original ? (original.mode >> 3) & original.mode & 0o007 : 0;
  const safeMode = original && ((original.mode & 0o700) | (groupAndOthers << 3) | groupAndOthers);
  const tmp = path.join(path.dirname(realAbs), `.${randomBytes(8).toString('hex')}${XDT_TMP_SUFFIX}`);
  let verified: BigIntStats | undefined;
  const handle = await fs.open(tmp, 'wx', acl ? 0o600 : safeMode);
  try {
    try {
      if (original && safeMode !== undefined) {
        let staged = await handle.stat({ bigint: true });
        if (Number(staged.uid) !== original.uid || Number(staged.gid) !== original.gid) {
          if (acl) {
            await handle.chown(original.uid, original.gid).catch((error: NodeJS.ErrnoException) => {
              const code = error.code;
              const known = code && ['EPERM', 'EACCES', 'EIO', 'EROFS', 'EINVAL', 'EBADF', 'ENOMEM'].includes(code);
              throw aclError('chown', known && code ? code : 'UNKNOWN');
            });
          } else {
            await handle.chown(original.uid, original.gid)
              .catch(() => handle.chown(Number(staged.uid), original.gid))
              .catch(() => {});
          }
          staged = await handle.stat({ bigint: true });
        }
        if (acl) {
          if (Number(staged.uid) !== original.uid || Number(staged.gid) !== original.gid) throw aclError('chown', 'OWNER_MISMATCH');
          const target = `/proc/${process.pid}/fd/${handle.fd}`;
          const result = await aclCommand('setfacl', ['-n', '--set=' + acl.replaceAll('\n', ','), target]);
          if (result === undefined) throw aclError('setfacl', 'ENOENT');
          if (await readAccessAcl(target) !== acl) throw aclError('setfacl', 'ACL_MISMATCH');
        } else {
          await handle.chmod(Number(staged.gid) === original.gid ? original.mode : safeMode).catch(() => {});
        }
      }
      await handle.writeFile(buf);
      if (acl && original) {
        const current = await handle.stat({ bigint: true });
        if (Number(current.uid) !== original.uid || Number(current.gid) !== original.gid
            || (Number(current.mode) & 0o777) !== original.mode) {
          throw aclError('verify', 'METADATA_MISMATCH');
        }
        verified = current;
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    await beforePublish?.();
    if (verified) {
      const entry = await fs.lstat(tmp, { bigint: true });
      if (verified.ino !== entry.ino || verified.dev !== entry.dev || verified.ctimeNs !== entry.ctimeNs) throw aclError('verify', 'TEMP_CHANGED');
    }
    await fs.rename(tmp, realAbs);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export async function createFile(
  workdir: string,
  relPath: string,
  assertCurrent?: () => void,
): Promise<FileStat> {
  const sub = assertInsideWorkdir(workdir, relPath);
  if (sub === '') throw new Error('cannot create at workdir root');
  const abs = path.join(workdir, sub);
  await assertRealParentInsideWorkdir(workdir, abs);
  assertCurrent?.();
  const handle = await fs.open(abs, 'wx');
  await handle.close();
  const st = await fs.stat(abs);
  return { relPath: sub, type: 'file', size: st.size, mtimeMs: st.mtimeMs };
}

export async function createFolder(
  workdir: string,
  relPath: string,
  assertCurrent?: () => void,
): Promise<FileStat> {
  const sub = assertInsideWorkdir(workdir, relPath);
  if (sub === '') throw new Error('cannot create at workdir root');
  const abs = path.join(workdir, sub);
  await assertRealParentInsideWorkdir(workdir, abs);
  assertCurrent?.();
  await fs.mkdir(abs, { recursive: false });
  const st = await fs.stat(abs);
  return { relPath: sub, type: 'directory', size: 0, mtimeMs: st.mtimeMs };
}

export async function renameEntry(
  workdir: string,
  fromRel: string,
  toRel: string,
  assertCurrent?: () => void,
): Promise<FileStat> {
  const fromSub = assertInsideWorkdir(workdir, fromRel);
  const toSub = assertInsideWorkdir(workdir, toRel);
  if (fromSub === '') throw new Error('cannot rename workdir root');
  if (toSub === '') throw new Error('cannot rename to workdir root');
  if (fromSub === toSub) {
    const realFrom = await assertRealPathInsideWorkdir(workdir, path.join(workdir, fromSub));
    const st = await fs.lstat(realFrom);
    return {
      relPath: fromSub,
      type: st.isDirectory() ? 'directory' : 'file',
      size: st.isDirectory() ? 0 : st.size,
      mtimeMs: st.mtimeMs,
    };
  }
  const absFrom = path.join(workdir, fromSub);
  const absTo = path.join(workdir, toSub);
  const realFrom = await assertRealPathInsideWorkdir(workdir, absFrom);
  const source = path.join(await assertRealPathInsideWorkdir(workdir, path.dirname(absFrom)), path.basename(absFrom));
  const st = await fs.stat(realFrom);
  await assertRealParentInsideWorkdir(workdir, absTo);
  const caseOnly = fromSub.toLowerCase() === toSub.toLowerCase();
  if (caseOnly) {
    try {
      const [fromStat, toStat] = await Promise.all([fs.lstat(source), fs.lstat(absTo)]);
      if (fromStat.dev !== toStat.dev || fromStat.ino !== toStat.ino) {
        throw new Error(`目标已存在: ${toSub}`);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw err;
    }
  } else {
    try {
      await fs.lstat(absTo);
      throw new Error(`目标已存在: ${toSub}`);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw err;
    }
  }
  assertCurrent?.();
  await fs.rename(source, absTo);
  return {
    relPath: toSub,
    type: st.isDirectory() ? 'directory' : 'file',
    size: st.isDirectory() ? 0 : st.size,
    mtimeMs: st.mtimeMs,
  };
}

export async function deleteEntry(workdir: string, relPath: string, assertCurrent?: () => void): Promise<void> {
  const sub = assertInsideWorkdir(workdir, relPath);
  if (sub === '') throw new Error('cannot delete workdir root');
  const abs = path.join(workdir, sub);
  if (path.relative(workdir, abs) === '') throw new Error('cannot delete workdir root');
  await assertRealPathInsideWorkdir(workdir, abs);
  const entryAbs = path.join(await assertRealPathInsideWorkdir(workdir, path.dirname(abs)), path.basename(abs));
  assertCurrent?.();
  await fs.rm(entryAbs, { recursive: true, force: true });
}

export async function statEntry(
  workdir: string,
  relPath: string,
): Promise<FileStat> {
  const sub = assertInsideWorkdir(workdir, relPath);
  if (sub === '') throw new Error('cannot stat workdir root');
  const realAbs = await assertRealPathInsideWorkdir(workdir, path.join(workdir, sub));
  const st = await fs.stat(realAbs);
  return {
    relPath: sub,
    type: st.isDirectory() ? 'directory' : 'file',
    size: st.isDirectory() ? 0 : st.size,
    mtimeMs: st.mtimeMs,
  };
}

export async function listRoot(
  workdir: string,
  opts: { hideMetaFiles?: boolean; docMode?: boolean } = {},
): Promise<{ entries: DirEntry[]; matcher: Matcher }> {
  const matcher = await loadIgnoreMatcher(workdir, opts);
  const entries = await listDir(workdir, '', matcher, { docMode: opts.docMode });
  log.debug(`listRoot ${workdir} → ${entries.length} entries`);
  return { entries, matcher };
}
