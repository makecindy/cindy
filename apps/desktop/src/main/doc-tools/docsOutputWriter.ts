import { promises as fs, type BigIntStats } from 'node:fs';
import path from 'node:path';

// eslint-disable-next-line no-restricted-imports -- final writes need a one-shot cwd-bound process, not a database worker.
import { utilityProcess } from 'electron';

import {
  DocsPathError,
  type WriteDocsOutputFn,
} from '@cindy/mcps';

import {
  relativeOutputParentPath,
  relativePathSegments,
  type DocsOutputWriteRequest,
  type DocsOutputWriteResult,
} from './docsOutputWriterProtocol.js';

interface DocsOutputWriterChildLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): void;
  on(event: 'exit', listener: (code: number) => void): void;
  on(event: 'error', listener: (error: unknown) => void): void;
  kill(): boolean;
  stderr?: NodeJS.ReadableStream | null;
}

function isInside(parent: string, candidate: string): boolean {
  if (parent === candidate) return true;
  const relative = path.relative(parent, candidate);
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function sameDirPath(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

async function resolveCanonicalParentInsideRealRoot(
  realRoot: string,
  rootStat: BigIntStats,
  lexicalParentRelative: string,
): Promise<{
  parentRelativePath: string;
  expectedParent: DocsOutputWriteRequest['expectedParent'];
}> {
  if (lexicalParentRelative === '' || lexicalParentRelative === '.') {
    return {
      parentRelativePath: '',
      expectedParent: {
        realPath: realRoot,
        dev: rootStat.dev,
        ino: rootStat.ino,
      },
    };
  }
  const segments = relativePathSegments(lexicalParentRelative);
  if (segments.some((segment) => segment === '.' || segment === '..' || segment.includes('\0'))) {
    throw new DocsPathError(
      'PATH_NOT_ALLOWED',
      `输出目录相对路径不合法: ${lexicalParentRelative}`,
      '请改用任务工作目录内的普通目录。',
    );
  }
  let lastExistingReal = realRoot;
  let lastExistingStat = rootStat;
  let existingCount = 0;

  for (let i = 0; i < segments.length; i += 1) {
    const candidate = path.join(lastExistingReal, segments[i]!);
    let stat: BigIntStats;
    try {
      stat = await fs.lstat(candidate, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        break;
      }
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new DocsPathError(
        'PATH_NOT_ALLOWED',
        `输出目录包含符号链接或非目录成员: ${candidate}`,
        '请改用任务工作目录内的普通目录。',
      );
    }
    const realCandidate = await fs.realpath(candidate);
    if (
      !isInside(realRoot, realCandidate) ||
      !isInside(lastExistingReal, realCandidate) ||
      !sameDirPath(path.dirname(realCandidate), lastExistingReal)
    ) {
      throw new DocsPathError(
        'PATH_NOT_ALLOWED',
        `输出目录不在任务工作目录内: ${realCandidate}`,
        '请改用任务工作目录内的输出路径。',
      );
    }
    const realStat = await fs.lstat(realCandidate, { bigint: true });
    if (
      !realStat.isDirectory() ||
      realStat.isSymbolicLink() ||
      realStat.dev !== stat.dev ||
      realStat.ino !== stat.ino
    ) {
      throw new DocsPathError(
        'PATH_NOT_ALLOWED',
        `输出目录不是可用的真实目录: ${realCandidate}`,
        '请改用任务工作目录内的普通目录。',
      );
    }
    lastExistingReal = realCandidate;
    lastExistingStat = realStat;
    existingCount = i + 1;
  }

  const existingRelative = path.relative(realRoot, lastExistingReal);
  if (existingRelative.startsWith('..') || path.isAbsolute(existingRelative)) {
    throw new DocsPathError(
      'PATH_NOT_ALLOWED',
      `输出目录不在任务工作目录内: ${lastExistingReal}`,
      '请改用任务工作目录内的输出路径。',
    );
  }

  if (existingCount === segments.length) {
    return {
      parentRelativePath: existingRelative,
      expectedParent: {
        realPath: lastExistingReal,
        dev: lastExistingStat.dev,
        ino: lastExistingStat.ino,
      },
    };
  }

  const missingSegments = segments.slice(existingCount);
  const parentRelativePath =
    existingRelative.length > 0
      ? path.join(existingRelative, ...missingSegments)
      : path.join(...missingSegments);
  return {
    parentRelativePath,
    expectedParent: null,
  };
}

function forkDocsOutputWriter(rootDir: string): DocsOutputWriterChildLike {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'PATH',
    'SystemRoot',
    'WINDIR',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LANG',
    'LC_ALL',
  ] as const) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return utilityProcess.fork(path.join(__dirname, 'docsOutputWriterUtilityProcess.js'), [], {
    cwd: rootDir,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
    serviceName: 'cindy-docs-output-writer',
  });
}

function parseResult(value: unknown): DocsOutputWriteResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const result = value as Partial<DocsOutputWriteResult>;
  if (result.ok === true) return { ok: true };
  if (
    result.ok === false &&
    (result.errorCode === 'FILE_EXISTS' ||
      result.errorCode === 'PATH_NOT_ALLOWED' ||
      result.errorCode === 'ATOMIC_PUBLISH_UNSUPPORTED' ||
      result.errorCode === 'INTERNAL') &&
    typeof result.message === 'string'
  ) {
    return result as DocsOutputWriteResult;
  }
  return null;
}

function throwResultError(
  result: Exclude<DocsOutputWriteResult, { ok: true }>,
  abs: string,
): never {
  if (result.errorCode === 'FILE_EXISTS') {
    throw new DocsPathError(
      'FILE_EXISTS',
      result.message,
      '同名文件已存在。确认要覆盖就再调一次并传 overwrite: true,否则换一个文件名。',
    );
  }
  if (result.errorCode === 'PATH_NOT_ALLOWED') {
    throw new DocsPathError(
      'PATH_NOT_ALLOWED',
      result.message,
      `输出路径 "${abs}" 在最终落盘时不再属于本任务工作目录，已停止写入。请检查目录后重试。`,
    );
  }
  if (result.errorCode === 'ATOMIC_PUBLISH_UNSUPPORTED') {
    throw new DocsPathError(
      'ATOMIC_PUBLISH_UNSUPPORTED',
      result.message,
      '请换到支持硬链接的本地工作目录；如确认允许覆盖同名文件，可显式传 overwrite:true 后重试。',
    );
  }
  throw new Error(result.message);
}

function assertDocsOutputGrantCurrent(input: { isCurrent?: () => boolean }): void {
  if (input.isCurrent?.() === false) {
    throw new DocsPathError(
      'PATH_NOT_ALLOWED',
      '任务权限已变化，这次越界路径授权已失效。',
      '请用当前任务权限重试。',
    );
  }
}

export const writeDocsOutput: WriteDocsOutputFn = async (input) => {
  assertDocsOutputGrantCurrent(input);
  const parentDir = path.dirname(input.path);
  const lexicalParent = path.resolve(parentDir);
  const parentRelativePath = relativeOutputParentPath(input.root, lexicalParent);
  if (parentRelativePath === null) {
    if (!input.authorizedOutsideWorkdir) {
      throw new DocsPathError(
        'PATH_NOT_ALLOWED',
        `输出目录不在任务工作目录内: ${lexicalParent}`,
        '请改用任务工作目录内的输出路径。',
      );
    }
    await fs.mkdir(lexicalParent, { recursive: true });
    const grantedParent = await fs.lstat(lexicalParent, { bigint: true });
    if (!grantedParent.isDirectory() || grantedParent.isSymbolicLink()) {
      throw new DocsPathError(
        'PATH_NOT_ALLOWED',
        `授权后的输出目录不再是普通目录: ${lexicalParent}`,
        '请改用任务工作目录内的输出路径，或确认外部目录在授权后没有被替换。',
      );
    }
    const realParent = await fs.realpath(lexicalParent);
    return writeDocsOutput({
      ...input,
      path: path.join(realParent, path.basename(input.path)),
      root: realParent,
      authorizedOutsideWorkdir: false,
    });
  }
  const realRoot = await fs.realpath(input.root);
  const rootStat = await fs.lstat(realRoot, { bigint: true });
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new DocsPathError(
      'PATH_NOT_ALLOWED',
      `任务工作目录不是可用的真实目录: ${realRoot}`,
      '请改用任务工作目录内的输出路径。',
    );
  }
  const resolvedParent = await resolveCanonicalParentInsideRealRoot(
    realRoot,
    rootStat,
    parentRelativePath,
  );

  const request: DocsOutputWriteRequest = {
    expectedRoot: {
      realPath: realRoot,
      dev: rootStat.dev,
      ino: rootStat.ino,
    },
    expectedParent: resolvedParent.expectedParent,
    parentRelativePath: resolvedParent.parentRelativePath,
    targetName: path.basename(input.path),
    data: new Uint8Array(input.data),
    overwrite: input.overwrite,
  };
  const child = forkDocsOutputWriter(realRoot);

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let ready = false;
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < 8_000) stderr += String(chunk).slice(0, 8_000 - stderr.length);
    });
    const finish = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
      }
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => finish(new Error('文档落盘隔离进程超时')), 60_000);
    timer.unref?.();

    child.on('message', (message) => {
      if (
        !ready &&
        message &&
        typeof message === 'object' &&
        (message as { type?: unknown }).type === 'ready'
      ) {
        ready = true;
        void (async () => {
          try {
            assertDocsOutputGrantCurrent(input);
            child.postMessage({ type: 'write', request });
          } catch (error) {
            finish(error);
          }
        })();
        return;
      }
      const result = parseResult(message);
      if (!result) return;
      if (result.ok) finish();
      else {
        try {
          throwResultError(result, input.path);
        } catch (error) {
          finish(error);
        }
      }
    });
    child.on('error', (error) => finish(error));
    child.on('exit', (code) => {
      if (!settled) {
        finish(new Error(stderr.trim() || `文档落盘隔离进程异常退出(${String(code)})`));
      }
    });
  });
};
