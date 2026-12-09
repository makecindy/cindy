import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FILE_CHUNK_MAX_LENGTH,
  buildSensitiveMediaBlocklist,
  getSensitiveMediaBlocklist,
  isDirectoryArchiveAllowed,
  isPathAllowedAgainst,
  type FileChunkResult,
} from '@cindy/file-browser-core';

const DARWIN_O_NOFOLLOW_ANY = 0x20000000;

export interface AbsFileStat {
  absPath: string;
  type: 'file' | 'directory';
  size: number;
  mtimeMs: number;
  archiveRoot?: string;
}

export interface AbsFilePolicyOptions {
  baseDir?: string;
  homeDir?: string;
  blocklist?: readonly string[];
}

function taggedError(code: 'BAD_REQUEST' | 'FORBIDDEN', message: string): never {
  const err = new Error(message);
  (err as Error & { fsRpcCode?: string }).fsRpcCode = code;
  throw err;
}

function isInsideRealDir(realChild: string, realBase: string): boolean {
  const rel = path.relative(realBase, realChild);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function resolveBlocklist(opts?: AbsFilePolicyOptions): readonly string[] {
  if (opts?.blocklist) return opts.blocklist;
  if (opts?.homeDir !== undefined) return buildSensitiveMediaBlocklist({ homeDir: opts.homeDir });
  return getSensitiveMediaBlocklist();
}

function expandAndNormalizeAbsPath(rawPath: string, homeDir?: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.includes('\0')) {
    taggedError('BAD_REQUEST', 'param "absPath" must be a non-empty path without NUL');
  }
  let expanded = rawPath;
  if (
    rawPath === '~' ||
    rawPath.startsWith('~/') ||
    (process.platform === 'win32' && rawPath.startsWith('~\\'))
  ) {
    const home = homeDir ?? os.homedir();
    if (!home || !path.isAbsolute(home)) {
      taggedError('BAD_REQUEST', 'home directory is unavailable');
    }
    expanded = rawPath === '~' ? home : path.join(home, rawPath.slice(2));
  }
  if (!path.isAbsolute(expanded)) {
    taggedError('BAD_REQUEST', `absPath must be absolute: ${rawPath}`);
  }
  return path.resolve(expanded);
}

async function resolveAllowedAbsPath(
  rawPath: string,
  opts?: AbsFilePolicyOptions,
): Promise<{ absPath: string; realPath: string }> {
  const blocklist = resolveBlocklist(opts);
  const absPath = expandAndNormalizeAbsPath(rawPath, opts?.homeDir);
  if (!isPathAllowedAgainst(absPath, blocklist)) {
    taggedError('FORBIDDEN', 'path is not allowed');
  }

  let realBase: string | undefined;
  if (opts?.baseDir !== undefined) {
    if (
      typeof opts.baseDir !== 'string' ||
      opts.baseDir.length === 0 ||
      opts.baseDir.includes('\0') ||
      !path.isAbsolute(opts.baseDir)
    ) {
      taggedError('BAD_REQUEST', 'param "baseDir" must be an absolute path');
    }
    const baseLexical = path.resolve(opts.baseDir);
    if (!isPathAllowedAgainst(baseLexical, blocklist)) {
      taggedError('FORBIDDEN', 'baseDir is not allowed');
    }
    realBase = await fs.realpath(baseLexical);
    if (!isPathAllowedAgainst(realBase, blocklist)) {
      taggedError('FORBIDDEN', 'baseDir is not allowed');
    }
  }

  const realPath = await fs.realpath(absPath);
  if (!isPathAllowedAgainst(realPath, blocklist)) {
    taggedError('FORBIDDEN', 'path is not allowed');
  }
  if (realBase !== undefined && !isInsideRealDir(realPath, realBase)) {
    taggedError('FORBIDDEN', 'path escapes baseDir');
  }
  return { absPath, realPath };
}

export async function statAbsPath(
  rawPath: string,
  opts?: AbsFilePolicyOptions & { directoryArchive?: boolean },
): Promise<AbsFileStat> {
  const { absPath, realPath } = await resolveAllowedAbsPath(rawPath, opts);
  const st = await fs.stat(realPath);
  if (!st.isFile() && !st.isDirectory()) {
    taggedError('FORBIDDEN', 'unsupported file type');
  }
  if (opts?.directoryArchive) {
    const blocklist = resolveBlocklist(opts);
    if (!st.isDirectory() || !isDirectoryArchiveAllowed(absPath, blocklist) ||
        !isDirectoryArchiveAllowed(realPath, blocklist)) {
      taggedError('FORBIDDEN', 'directory archive is not allowed');
    }
  }
  return {
    absPath,
    type: st.isDirectory() ? 'directory' : 'file',
    size: st.isDirectory() ? 0 : st.size,
    mtimeMs: st.mtimeMs,
    ...(opts?.directoryArchive ? { archiveRoot: realPath } : {}),
  };
}

export async function readAbsFileChunk(
  rawPath: string,
  offset: number,
  length: number,
  opts?: AbsFilePolicyOptions & { maxBytes?: number },
): Promise<FileChunkResult> {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    taggedError('BAD_REQUEST', `bad offset: ${offset}`);
  }
  if (typeof length !== 'number' || !Number.isFinite(length) || length < 0) {
    taggedError('BAD_REQUEST', `bad length: ${length}`);
  }
  if (
    opts?.maxBytes !== undefined &&
    (!Number.isSafeInteger(opts.maxBytes) || opts.maxBytes <= 0)
  ) {
    taggedError('BAD_REQUEST', 'maxBytes must be a positive integer');
  }
  const len = Math.max(0, Math.min(Math.floor(length), FILE_CHUNK_MAX_LENGTH));
  const { realPath } = await resolveAllowedAbsPath(rawPath, opts);

  const before = await fs.lstat(realPath);
  if (!before.isFile()) {
    throw new Error(before.isDirectory() ? 'is a directory' : 'not a regular file');
  }

  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    taggedError('FORBIDDEN', 'verified absolute file reads are unavailable on this host');
  }
  const noFollowFlag = process.platform === 'darwin' ? DARWIN_O_NOFOLLOW_ANY : constants.O_NOFOLLOW;
  const openFlags = constants.O_RDONLY | constants.O_NONBLOCK | noFollowFlag;
  const handle = await fs.open(realPath, openFlags).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ELOOP') taggedError('FORBIDDEN', 'file path changed before opening');
    throw error;
  });
  try {
    if (process.platform === 'linux') {
      const openedPath = await fs.readlink(`/proc/self/fd/${handle.fd}`).catch(() => null);
      if (openedPath !== realPath) {
        taggedError('FORBIDDEN', 'opened file path could not be verified');
      }
    }
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new Error(st.isDirectory() ? 'is a directory' : 'not a regular file');
    }
    if (opts?.maxBytes !== undefined && st.size > opts.maxBytes) {
      throw new Error(`FILE_TOO_LARGE: ${st.size} > ${opts.maxBytes}`);
    }
    const readLen = Math.max(0, Math.min(len, st.size - offset));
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
