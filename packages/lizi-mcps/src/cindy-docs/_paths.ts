import { constants as fsConstants, promises as fs, type BigIntStats } from 'node:fs';
import path from 'node:path';

import { resolveLiziMcpSessionContext, getLiziMcpSessionContext } from '../session-context.js';
import {
  authorizeSessionPathOutsideWorkdir,
  resolveCanonicalSessionPath,
} from '../session-path-auth.js';
import { PathBoundaryError, resolvePathInsideRoot } from '../shared/assertInsidePath.js';
import type { DocsMcpSessionCtx, WriteDocsOutputFn } from './types.js';

export type PreparedDocsPath = {
  abs: string;
  authorizedOutsideWorkdir: boolean;
  isCurrent?: () => boolean;
};

export function assertDocsGrantCurrent(isCurrent?: () => boolean): void {
  if (isCurrent?.() === false) {
    throw new DocsPathError(
      'PATH_NOT_ALLOWED',
      '任务权限已变化，这次越界路径授权已失效。',
      '请用当前任务权限重试。',
    );
  }
}

export function docsReadOptions(prepared: PreparedDocsPath): {
  allowOutsideRoot?: boolean;
  isCurrent?: () => boolean;
} {
  return {
    allowOutsideRoot: prepared.authorizedOutsideWorkdir,
    ...(prepared.isCurrent ? { isCurrent: prepared.isCurrent } : {}),
  };
}

export async function commitDocsOutput(
  writeDocsOutput: WriteDocsOutputFn,
  root: string,
  prepared: PreparedDocsPath,
  data: Uint8Array,
  overwrite: boolean,
): Promise<void> {
  assertDocsGrantCurrent(prepared.isCurrent);
  await writeDocsOutput({
    root,
    path: prepared.abs,
    data,
    overwrite,
    authorizedOutsideWorkdir: prepared.authorizedOutsideWorkdir,
    ...(prepared.isCurrent ? { isCurrent: prepared.isCurrent } : {}),
  });
}

export class DocsPathError extends Error {
  constructor(
    readonly code:
      | 'NO_SESSION_CONTEXT'
      | 'REMOTE_SESSION_UNSUPPORTED'
      | 'PATH_NOT_ALLOWED'
      | 'FILE_EXISTS'
      | 'ATOMIC_PUBLISH_UNSUPPORTED'
      | 'INVALID_EXTENSION'
      | 'NOT_A_FILE'
      | 'SHEET_NOT_FOUND'
      | 'FILE_TOO_LARGE'
      | 'UNSUPPORTED_ENCODING'
      | 'READ_TIMEOUT',
    message: string,
    readonly hint: string,
  ) {
    super(message);
    this.name = 'DocsPathError';
  }
}

export function resolveSessionRoot(sessionCtx: DocsMcpSessionCtx): string {
  const ctx = resolveLiziMcpSessionContext(sessionCtx);
  if (ctx.remoteHostId) {
    throw new DocsPathError(
      'REMOTE_SESSION_UNSUPPORTED',
      `远程会话(${ctx.remoteHostId})的工作目录不在本机`,
      '文档工具只能在本机会话里生成文件。请在本地会话中重试,或让用户把内容带回本机后再生成。',
    );
  }
  const root = typeof ctx.workingDir === 'string' ? ctx.workingDir : '';
  if (root.trim().length === 0) {
    throw new DocsPathError(
      'NO_SESSION_CONTEXT',
      '当前调用无法确认所属会话的工作目录',
      '本次调用没有绑定会话工作目录,无法确定文件该落在哪里。请在一个已打开工作目录的任务里重试。',
    );
  }
  return root;
}

function toPathError(err: unknown, inputPath: string, hint?: string): never {
  if (err instanceof PathBoundaryError) {
    throw new DocsPathError(
      'PATH_NOT_ALLOWED',
      err.message,
      hint
        ?? `路径 "${inputPath}" 不在本任务的工作目录内。请改用工作目录内的相对路径(例如 documents/report.pdf)。`,
    );
  }
  throw err;
}

async function resolveDocsPath(
  root: string,
  inputPath: string,
  operation: 'read' | 'write',
  sessionCtx?: DocsMcpSessionCtx,
  toolName = 'cindy-docs',
): Promise<PreparedDocsPath> {
  try {
    return {
      abs: await resolvePathInsideRoot(root, inputPath),
      authorizedOutsideWorkdir: false,
    };
  } catch (err) {
    if (!(err instanceof PathBoundaryError)) throw err;
    const ctx = sessionCtx
      ? resolveLiziMcpSessionContext(sessionCtx)
      : getLiziMcpSessionContext();
    const abs = await resolveCanonicalSessionPath(root, inputPath);
    const auth = await authorizeSessionPathOutsideWorkdir({
      sessionId: ctx?.sessionId,
      sessionInstanceId: ctx?.sessionInstanceId,
      workingDir: root,
      remoteHostId: ctx?.remoteHostId,
      path: abs,
      toolName,
      operation,
    });
    if (!auth.allowed) toPathError(err, inputPath, auth.reason);
    if (auth.isCurrent?.() === false) {
      toPathError(err, inputPath, '任务权限已变化，这次越界路径授权已失效。请用当前任务权限重试。');
    }
    return {
      abs,
      authorizedOutsideWorkdir: true,
      ...(auth.isCurrent ? { isCurrent: auth.isCurrent } : {}),
    };
  }
}

function sameResolvedPath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function sameCaseVariantPath(left: string, right: string): boolean {
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
}

async function hasNoSymlinkFromDivergence(candidate: string, baseline: string): Promise<boolean> {
  const candAbs = path.resolve(candidate);
  const baseAbs = path.resolve(baseline);
  const candRoot = path.parse(candAbs).root;
  const baseRoot = path.parse(baseAbs).root;
  if (candRoot.toLowerCase() !== baseRoot.toLowerCase()) return false;
  const candParts = candAbs.slice(candRoot.length).split(path.sep).filter(Boolean);
  const baseParts = baseAbs.slice(baseRoot.length).split(path.sep).filter(Boolean);
  if (candParts.length !== baseParts.length) return false;
  let divergeIndex = candParts.length;
  for (let i = 0; i < candParts.length; i += 1) {
    if (candParts[i] !== baseParts[i]) {
      divergeIndex = i;
      break;
    }
  }
  let prefix = candRoot;
  for (let i = 0; i < candParts.length; i += 1) {
    prefix = path.join(prefix, candParts[i]!);
    if (i >= divergeIndex) {
      try {
        const st = await fs.lstat(prefix, { bigint: true });
        if (!st.isDirectory() || st.isSymbolicLink()) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

async function rebaseAbsoluteOutputPathInsideRealRoot(
  root: string,
  outPath: string,
): Promise<string> {
  if (!path.isAbsolute(outPath)) return outPath;
  const rootAbs = path.resolve(root);
  const targetAbs = path.resolve(outPath);
  if (isInsideRealRoot(rootAbs, targetAbs)) return outPath;
  let rootReal: string;
  let rootStat: BigIntStats;
  try {
    rootReal = await fs.realpath(rootAbs);
    rootStat = await fs.lstat(rootReal, { bigint: true });
  } catch {
    return outPath;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return outPath;

  const tailSegments: string[] = [path.basename(targetAbs)];
  let current = path.dirname(targetAbs);
  for (;;) {
    const matchesRootAbs = sameCaseVariantPath(current, rootAbs);
    const matchesRootReal = sameCaseVariantPath(current, rootReal);
    if (matchesRootAbs || matchesRootReal) {
      const noAddedSymlink =
        (matchesRootAbs && (await hasNoSymlinkFromDivergence(current, rootAbs))) ||
        (matchesRootReal && (await hasNoSymlinkFromDivergence(current, rootReal)));
      if (noAddedSymlink) {
        try {
          const stat = await fs.lstat(current, { bigint: true });
          if (stat.isDirectory() && !stat.isSymbolicLink() && sameFileIdentity(stat, rootStat)) {
            const realCurrent = await fs.realpath(current);
            if (sameResolvedPath(realCurrent, rootReal)) {
              return path.join(...tailSegments.reverse());
            }
          }
        } catch {
        }
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return outPath;
    tailSegments.push(path.basename(current));
    current = parent;
  }
}

export async function prepareOutputPath(
  root: string,
  outPath: string,
  overwrite: boolean,
  sessionCtx?: DocsMcpSessionCtx,
  toolName = 'cindy-docs',
): Promise<PreparedDocsPath> {
  const normalizedOutPath = await rebaseAbsoluteOutputPathInsideRealRoot(root, outPath);
  const prepared = await resolveDocsPath(root, normalizedOutPath, 'write', sessionCtx, toolName);
  const abs = prepared.abs;

  let exists = true;
  try {
    await fs.stat(abs);
  } catch {
    exists = false;
  }
  if (exists && !overwrite) {
    throw new DocsPathError(
      'FILE_EXISTS',
      `目标文件已存在: ${abs}`,
      '同名文件已存在。确认要覆盖就再调一次并传 overwrite: true,否则换一个文件名(建议加日期或版本后缀)。',
    );
  }

  return prepared;
}

export function assertOutputExtension(outPath: string, expectedExtension: string): void {
  const expected = expectedExtension.toLowerCase();
  const actual = path.extname(outPath).toLowerCase();
  if (actual === expected) return;
  throw new DocsPathError(
    'INVALID_EXTENSION',
    `输出文件必须使用 ${expected} 扩展名，当前是 "${actual || '(无扩展名)'}"`,
    `请把 outPath 改成以 ${expected} 结尾的文件名。`,
  );
}

export async function prepareInputPath(
  root: string,
  inPath: string,
  sessionCtx?: DocsMcpSessionCtx,
  toolName = 'cindy-docs',
): Promise<PreparedDocsPath> {
  const prepared = await resolveDocsPath(root, inPath, 'read', sessionCtx, toolName);
  const abs = prepared.abs;
  let isFile = false;
  try {
    const st = prepared.authorizedOutsideWorkdir
      ? await fs.lstat(abs)
      : await fs.stat(abs);
    isFile = st.isFile() && !st.isSymbolicLink();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    throw new DocsPathError(
      'NOT_A_FILE',
      `文件不存在或不是普通文件: ${abs}`,
      `找不到文件 "${inPath}"。先确认它在本任务的工作目录里,并检查文件名与扩展名。`,
    );
  }
  return prepared;
}

function sameFileIdentity(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.dev !== 0n &&
    a.ino !== 0n &&
    b.dev !== 0n &&
    b.ino !== 0n &&
    a.dev === b.dev &&
    a.ino === b.ino
  );
}

function sameFileVersion(a: BigIntStats, b: BigIntStats): boolean {
  return (
    sameFileIdentity(a, b) &&
    a.mode === b.mode &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function changedInputPath(abs: string): DocsPathError {
  return new DocsPathError(
    'PATH_NOT_ALLOWED',
    `输入文件在校验与读取之间发生变化: ${abs}`,
    '文件路径在读取时发生了变化，已为安全起见停止。请确认文件仍在本任务工作目录内后重试。',
  );
}

function isInsideRealRoot(realRoot: string, candidate: string): boolean {
  if (realRoot === candidate) return true;
  const relative = path.relative(realRoot, candidate);
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative);
}

async function verifyOpenedInputStillInsideRoot(
  realRoot: string,
  canonicalPath: string,
  openedStat: BigIntStats,
): Promise<void> {
  try {
    const rebound = await fs.realpath(canonicalPath);
    if (!isInsideRealRoot(realRoot, rebound)) throw changedInputPath(canonicalPath);
    const reboundStat = await fs.stat(rebound, { bigint: true });
    if (!sameFileIdentity(openedStat, reboundStat)) throw changedInputPath(canonicalPath);
  } catch (err) {
    if (err instanceof DocsPathError) throw err;
    if (err instanceof PathBoundaryError) toPathError(err, canonicalPath);
    throw changedInputPath(canonicalPath);
  }
}

export async function readInputFileWithinLimit(
  root: string,
  abs: string,
  maxBytes: number,
  tooLarge: (bytes: number) => DocsPathError,
  options?: { allowOutsideRoot?: boolean; isCurrent?: () => boolean },
): Promise<Buffer> {
  assertDocsGrantCurrent(options?.isCurrent);
  let canonicalPath: string;
  let realRoot: string;
  try {
    if (options?.allowOutsideRoot) {
      const listed = await fs.lstat(abs, { bigint: true });
      if (!listed.isFile() || listed.isSymbolicLink()) throw changedInputPath(abs);
      canonicalPath = abs;
      realRoot = abs;
    } else {
      [canonicalPath, realRoot] = await Promise.all([fs.realpath(abs), fs.realpath(root)]);
      if (!isInsideRealRoot(realRoot, canonicalPath)) {
        throw changedInputPath(abs);
      }
    }
  } catch (err) {
    if (err instanceof DocsPathError) throw err;
    if (err instanceof PathBoundaryError) toPathError(err, abs);
    throw changedInputPath(abs);
  }
  const expectedStat = await fs.stat(canonicalPath, { bigint: true });
  const handle = await fs.open(
    canonicalPath,
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || !sameFileIdentity(expectedStat, stat)) {
      throw changedInputPath(canonicalPath);
    }
    if (!options?.allowOutsideRoot) {
      await verifyOpenedInputStillInsideRoot(realRoot, canonicalPath, stat);
    }
    if (stat.size > BigInt(maxBytes)) throw tooLarge(Number(stat.size));
    const size = Number(stat.size);

    const data = Buffer.allocUnsafeSlow(size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }

    const probe = Buffer.allocUnsafe(1);
    const { bytesRead: extraBytes } = await handle.read(probe, 0, 1, offset);
    if (extraBytes > 0) throw tooLarge(Math.max(size + extraBytes, maxBytes + 1));
    const after = await handle.stat({ bigint: true });
    if (offset !== data.length || !sameFileVersion(stat, after)) {
      throw changedInputPath(canonicalPath);
    }
    if (!options?.allowOutsideRoot) {
      await verifyOpenedInputStillInsideRoot(realRoot, canonicalPath, after);
    }
    return data;
  } finally {
    await handle.close();
  }
}

export function describeOutput(
  root: string,
  abs: string,
  bytes: number,
): { path: string; relativePath: string; bytes: number } {
  const rel = path.relative(path.resolve(root), abs);
  const outside = rel.startsWith('..') || path.isAbsolute(rel);
  return {
    path: abs,
    relativePath: outside ? abs : (rel.length > 0 ? rel : path.basename(abs)),
    bytes,
  };
}
