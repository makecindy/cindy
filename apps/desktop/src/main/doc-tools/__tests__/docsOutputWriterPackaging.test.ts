import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import { createDocsOutputWriter, type DocsOutputWriterChildLike } from '../docsOutputWriterCore.js';

const desktopRoot = path.resolve(__dirname, '../../../..');

describe('docs output writer packaging', () => {
  it('ships the cwd-bound utility entry and forks that packaged file', () => {
    const forge = readFileSync(path.join(desktopRoot, 'forge.config.ts'), 'utf8');
    const controller = readFileSync(
      path.join(desktopRoot, 'src/main/doc-tools/docsOutputWriter.ts'),
      'utf8',
    );
    expect(forge).toContain("entry: 'src/main/doc-tools/docsOutputWriterUtilityProcess.ts'");
    expect(controller).toContain("path.join(__dirname, 'docsOutputWriterUtilityProcess.js')");
    expect(controller).toContain('cwd: rootDir');
    expect(controller).toContain('createDocsOutputWriter');
  });

  it('verifies grant currency before posting write requests and rejects symlinked outside parents', async () => {
    const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docs-writer-core-')));
    const workDir = path.join(tmp, 'work');
    const outsideDir = path.join(tmp, 'outside');
    await fs.mkdir(workDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    try {
      let posted = 0;
      let grantCurrent = true;
      const writeDocsOutput = createDocsOutputWriter((): DocsOutputWriterChildLike => {
        const emitter = new EventEmitter();
        queueMicrotask(() => {
          grantCurrent = false;
          emitter.emit('message', { type: 'ready' });
        });
        return {
          postMessage() {
            posted += 1;
          },
          on(event, listener) {
            emitter.on(event, listener);
          },
          kill() {
            emitter.emit('exit', 0);
            return true;
          },
          stderr: null,
        };
      });

      await expect(
        writeDocsOutput({
          root: workDir,
          path: path.join(workDir, 'out.bin'),
          data: new Uint8Array([1, 2, 3]),
          overwrite: false,
          isCurrent: () => grantCurrent,
        }),
      ).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' });
      expect(posted).toBe(0);

      await expect(
        writeDocsOutput({
          root: workDir,
          path: path.join(outsideDir, 'out.bin'),
          data: new Uint8Array([1, 2, 3]),
          overwrite: false,
          authorizedOutsideWorkdir: false,
        }),
      ).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' });

      const symlinkParent = path.join(tmp, 'outside-link');
      await fs.symlink(outsideDir, symlinkParent);
      await expect(
        writeDocsOutput({
          root: workDir,
          path: path.join(symlinkParent, 'out.bin'),
          data: new Uint8Array([1, 2, 3]),
          overwrite: false,
          authorizedOutsideWorkdir: true,
        }),
      ).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' });
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('waits for the writer child to exit after kill before resolving and ignores late abort or error', async () => {
    const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docs-writer-exit-')));
    try {
      const emitter = new EventEmitter();
      let killed = false;
      let resolveKill!: () => void;
      const killCalled = new Promise<void>((resolve) => {
        resolveKill = resolve;
      });
      const writeDocsOutput = createDocsOutputWriter((): DocsOutputWriterChildLike => {
        queueMicrotask(() => {
          emitter.emit('message', { type: 'ready' });
        });
        return {
          postMessage() {
            queueMicrotask(() => {
              emitter.emit('message', { ok: true });
            });
          },
          on(event, listener) {
            emitter.on(event, listener);
          },
          kill() {
            killed = true;
            resolveKill();
            return true;
          },
          stderr: null,
        };
      });

      const controller = new AbortController();
      let settled = false;
      const pending = writeDocsOutput({
        root: tmp,
        path: path.join(tmp, 'out.bin'),
        data: new Uint8Array([1, 2, 3]),
        overwrite: false,
        signal: controller.signal,
      }).finally(() => {
        settled = true;
      });

      await killCalled;
      await Promise.resolve();
      await Promise.resolve();
      expect(killed).toBe(true);
      expect(settled).toBe(false);

      controller.abort(new Error('late abort'));
      emitter.emit('error', new Error('late error'));
      await Promise.resolve();
      expect(settled).toBe(false);

      emitter.emit('exit', 1);
      await expect(pending).resolves.toBeUndefined();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('resolves with success at the exit-wait ceiling when the writer child never exits', async () => {
    const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docs-writer-ceiling-')));
    vi.useFakeTimers();
    try {
      const emitter = new EventEmitter();
      let resolveKill!: () => void;
      const killCalled = new Promise<void>((resolve) => {
        resolveKill = resolve;
      });
      const writeDocsOutput = createDocsOutputWriter((): DocsOutputWriterChildLike => {
        queueMicrotask(() => {
          emitter.emit('message', { type: 'ready' });
        });
        return {
          postMessage() {
            queueMicrotask(() => {
              emitter.emit('message', { ok: true });
            });
          },
          on(event, listener) {
            emitter.on(event, listener);
          },
          kill() {
            resolveKill();
            return true;
          },
          stderr: null,
        };
      });

      let settled = false;
      const pending = writeDocsOutput({
        root: tmp,
        path: path.join(tmp, 'out.bin'),
        data: new Uint8Array([1, 2, 3]),
        overwrite: false,
      }).finally(() => {
        settled = true;
      });

      await killCalled;
      await vi.advanceTimersByTimeAsync(1_999);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('settles immediately without waiting when exit arrives first, error fires without exit, or kill throws', async () => {
    const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docs-writer-edge-')));
    vi.useFakeTimers();
    try {
      let exitFirstKillCalls = 0;
      const exitFirstWriter = createDocsOutputWriter((): DocsOutputWriterChildLike => {
        const emitter = new EventEmitter();
        queueMicrotask(() => {
          emitter.emit('exit', 1);
        });
        return {
          postMessage() {},
          on(event, listener) {
            emitter.on(event, listener);
          },
          kill() {
            exitFirstKillCalls += 1;
            return true;
          },
          stderr: null,
        };
      });
      await expect(
        exitFirstWriter({
          root: tmp,
          path: path.join(tmp, 'exit-first.bin'),
          data: new Uint8Array([1]),
          overwrite: false,
        }),
      ).rejects.toThrow('文档落盘隔离进程异常退出(1)');
      expect(exitFirstKillCalls).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      const errorOnlyWriter = createDocsOutputWriter((): DocsOutputWriterChildLike => {
        const emitter = new EventEmitter();
        queueMicrotask(() => {
          emitter.emit('error', new Error('spawn failed'));
        });
        return {
          postMessage() {},
          on(event, listener) {
            emitter.on(event, listener);
          },
          kill() {
            return true;
          },
          stderr: null,
        };
      });
      await expect(
        errorOnlyWriter({
          root: tmp,
          path: path.join(tmp, 'error-only.bin'),
          data: new Uint8Array([1]),
          overwrite: false,
        }),
      ).rejects.toThrow('spawn failed');
      expect(vi.getTimerCount()).toBe(0);

      const killThrowsWriter = createDocsOutputWriter((): DocsOutputWriterChildLike => {
        const emitter = new EventEmitter();
        queueMicrotask(() => {
          emitter.emit('message', { type: 'ready' });
        });
        return {
          postMessage() {
            queueMicrotask(() => {
              emitter.emit('message', { ok: true });
            });
          },
          on(event, listener) {
            emitter.on(event, listener);
          },
          kill() {
            throw new Error('ESRCH');
          },
          stderr: null,
        };
      });
      await expect(
        killThrowsWriter({
          root: tmp,
          path: path.join(tmp, 'kill-throws.bin'),
          data: new Uint8Array([1]),
          overwrite: false,
        }),
      ).resolves.toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
