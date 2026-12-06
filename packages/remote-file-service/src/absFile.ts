/**
 * absFile.ts — SSH 远端只读绝对路径访问(chat workdir 外文件 / 媒体 / HTML 预览 / `~/` 解析)。
 * ---------------------------------------------------------------------------
 * 侧边栏文件浏览器的列目录、编辑、新建、重命名、删除、搜索与 watch 仍严格经
 * `@cindy/file-browser-core` 锁在会话 workdir 内；本模块只提供聊天流只读预览/
 * 下载所需的 `statAbsPath` 与 `readAbsFileChunk`，安全边界与本机桌面 / Device Link
 * (`mediaFetch.ts`) 对齐：
 *   1. 只读，不提供任何列目录或写操作；
 *   2. 复用 `@cindy/file-browser-core` 同一份敏感目录/凭据黑名单
 *      (`getSensitiveMediaBlocklist` / `isPathAllowedAgainst`)，realpath 前后双重校验；
 *   3. 对实际打开的文件执行平台路径校验，无法校验时不读取字节，仅允许普通文件；
 *   4. 可选 `baseDir` 约束（HTML 同目录预览）：目标与基目录各自 realpath 后验证包含关系。
 */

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
  /** 规范化后的绝对路径（已展开 `~` 并归一 `.` / `..`）。 */
  absPath: string;
  type: 'file' | 'directory';
  size: number;
  mtimeMs: number;
  archiveRoot?: string;
}

export interface AbsFilePolicyOptions {
  /** 可选基目录约束（HTML 同目录资源预览）；目标 realpath 必须落在此目录 realpath 内。 */
  baseDir?: string;
  /** 单测注入，避免读取真实宿主 home；生产默认 `os.homedir()`。 */
  homeDir?: string;
  /** 单测注入；生产默认复用 `getSensitiveMediaBlocklist()`。 */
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

/** 只读 stat 任意允许的绝对路径（支持 `~/` 展开与可选 `baseDir` 同目录限制）。 */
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

/** 只读分片读取任意允许的普通文件（与 readFileChunk 同分片协议，额外支持 baseDir / maxBytes）。 */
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

  // Reject non-regular files (directories, FIFOs, sockets, device nodes) BEFORE
  // opening, and also pass O_NONBLOCK so a TOCTOU swap to a FIFO cannot block open().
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
