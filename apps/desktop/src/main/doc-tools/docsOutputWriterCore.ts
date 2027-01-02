import { promises as fs } from 'node:fs';
import path from 'node:path';

import {
  DocsPathError,
  type WriteDocsOutputFn,
} from '@cindy/mcps';

import {
  relativeOutputParentPath,
  type DocsOutputWriteRequest,
  type DocsOutputWriteResult,
} from './docsOutputWriterProtocol.js';

export interface DocsOutputWriterChildLike {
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

function assertDocsOutputGrantCurrent(input: { isCurrent?: () => boolean; signal?: AbortSignal }): void {
  if (input.signal?.aborted) {
    throw input.signal.reason instanceof Error
      ? input.signal.reason
      : new DocsPathError('PATH_NOT_ALLOWED', '文档落盘已中止。', '请稍后重试。');
  }
  if (input.isCurrent?.() === false) {
    throw new DocsPathError(
      'PATH_NOT_ALLOWED',
      '任务权限已变化，这次越界路径授权已失效。',
      '请用当前任务权限重试。',
    );
  }
}

const CHILD_EXIT_WAIT_MS = 2_000;

export function createDocsOutputWriter(
  forkWriter: (rootDir: string) => DocsOutputWriterChildLike,
): WriteDocsOutputFn {
  const writeDocsOutput: WriteDocsOutputFn = async (input) => {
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
      assertDocsOutputGrantCurrent(input);
      await fs.mkdir(lexicalParent, { recursive: true });
      assertDocsOutputGrantCurrent(input);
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
    let expectedParent: DocsOutputWriteRequest['expectedParent'] = null;
    try {
      const realParent = await fs.realpath(parentDir);
      if (!isInside(realRoot, realParent)) {
        throw new DocsPathError(
          'PATH_NOT_ALLOWED',
          `输出目录不在任务工作目录内: ${realParent}`,
          '请改用任务工作目录内的输出路径。',
        );
      }
      const parentStat = await fs.lstat(realParent, { bigint: true });
      if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
        throw new DocsPathError(
          'PATH_NOT_ALLOWED',
          `输出目录不是可用的真实目录: ${realParent}`,
          '请改用任务工作目录内的普通目录。',
        );
      }
      expectedParent = { realPath: realParent, dev: parentStat.dev, ino: parentStat.ino };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    }

    assertDocsOutputGrantCurrent(input);
    const request: DocsOutputWriteRequest = {
      expectedRoot: {
        realPath: realRoot,
        dev: rootStat.dev,
        ino: rootStat.ino,
      },
      expectedParent,
      parentRelativePath,
      targetName: path.basename(input.path),
      data: new Uint8Array(input.data),
      overwrite: input.overwrite,
    };
    const child = forkWriter(realRoot);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let completed = false;
      let exited = false;
      let ready = false;
      let stderr = '';
      let exitTimer: ReturnType<typeof setTimeout> | undefined;
      let onExit: (() => void) | undefined;
      child.stderr?.on('data', (chunk: Buffer | string) => {
        if (stderr.length < 8_000) stderr += String(chunk).slice(0, 8_000 - stderr.length);
      });
      const onAbort = () => {
        const reason = input.signal?.reason;
        finish({
          ok: false,
          error:
            reason instanceof Error
              ? reason
              : new DocsPathError('PATH_NOT_ALLOWED', '文档落盘已中止。', '请稍后重试。'),
        });
      };
      const finish = (
        outcome: { ok: true } | { ok: false; error: unknown },
        waitForExit = true,
      ): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        input.signal?.removeEventListener('abort', onAbort);
        const complete = (): void => {
          if (completed) return;
          completed = true;
          if (exitTimer !== undefined) {
            clearTimeout(exitTimer);
            exitTimer = undefined;
          }
          onExit = undefined;
          if (outcome.ok) resolve();
          else reject(outcome.error);
        };
        let killOk = false;
        if (!exited) {
          try {
            killOk = child.kill() !== false;
          } catch {
            killOk = false;
          }
        }
        if (!waitForExit || exited || !killOk) {
          complete();
          return;
        }
        onExit = complete;
        exitTimer = setTimeout(complete, CHILD_EXIT_WAIT_MS);
        exitTimer.unref?.();
      };
      const timer = setTimeout(
        () => finish({ ok: false, error: new Error('文档落盘隔离进程超时') }),
        60_000,
      );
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
              finish({ ok: false, error });
            }
          })();
          return;
        }
        const result = parseResult(message);
        if (!result) return;
        if (result.ok) finish({ ok: true });
        else {
          try {
            throwResultError(result, input.path);
          } catch (error) {
            finish({ ok: false, error });
          }
        }
      });
      child.on('error', (error) => finish({ ok: false, error }, false));
      child.on('exit', (code) => {
        exited = true;
        if (onExit) {
          onExit();
          return;
        }
        if (!settled) {
          finish(
            {
              ok: false,
              error: new Error(stderr.trim() || `文档落盘隔离进程异常退出(${String(code)})`),
            },
            false,
          );
        }
      });

      if (input.signal) {
        if (input.signal.aborted) {
          onAbort();
          return;
        }
        input.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  };
  return writeDocsOutput;
}
