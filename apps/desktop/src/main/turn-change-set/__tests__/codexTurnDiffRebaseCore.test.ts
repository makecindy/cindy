import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  warn: vi.fn(),
}));

vi.mock('../../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logger.js')>();
  return {
    ...actual,
    createLogger: () => ({
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: mocks.warn,
      error: vi.fn(),
      fatal: vi.fn(),
    }),
  };
});

import {
  findCwdRelativeToGitRoot,
  probeCwdRelativeToGitRoot,
  resetCodexTurnDiffRebaseDiagnosticsForTest,
  resolveGitApplyCeilingDirectories,
} from '../codexTurnDiffRebaseCore';

function errnoError(code: string): NodeJS.ErrnoException {
  const error = new Error(`simulated ${code}`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

describe('codexTurnDiffRebaseCore diagnostics', () => {
  let root = '';

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-codex-rebase-diag-'));
    resetCodexTurnDiffRebaseDiagnosticsForTest();
    mocks.warn.mockReset();
  });

  afterEach(async () => {
    resetCodexTurnDiffRebaseDiagnosticsForTest();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('exempts expected ENOENT when falling back to lexical paths', () => {
    const missingDir = path.join(root, 'does-not-exist', 'nested');
    expect(probeCwdRelativeToGitRoot(missingDir)).toEqual({ relative: null, failed: false });
    expect(findCwdRelativeToGitRoot(missingDir)).toBeNull();
    expect(resolveGitApplyCeilingDirectories(missingDir)).toEqual({
      ok: true,
      value: path.dirname(path.resolve(missingDir)),
    });
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it.each(['EACCES', 'EIO', 'ELOOP'] as const)(
    'logs a single throttled diagnostic with controlled code %s on unexpected realpath failure and refuses unsafe ceiling',
    async (code) => {
      const repo = path.join(root, `repo-${code}`);
      const subdir = path.join(repo, 'packages', 'app');
      await fs.mkdir(path.join(repo, '.git'), { recursive: true });
      await fs.mkdir(subdir, { recursive: true });
      const fsOps = {
        realpathSyncNative: () => {
          throw errnoError(code);
        },
        statSync: (targetPath: string) => {
          if (targetPath === path.join(path.resolve(subdir), '.git')) {
            throw errnoError(code);
          }
          if (targetPath === path.join(path.resolve(repo), '.git')) {
            return { isDirectory: () => true, isFile: () => false };
          }
          throw errnoError('ENOENT');
        },
      };

      expect(probeCwdRelativeToGitRoot(subdir, fsOps)).toEqual({ relative: 'packages/app', failed: true });
      expect(findCwdRelativeToGitRoot(subdir, fsOps)).toBe('packages/app');
      expect(resolveGitApplyCeilingDirectories(subdir, fsOps)).toEqual({
        ok: false,
        reason: 'realpath-failed',
      });

      expect(mocks.warn).toHaveBeenCalledTimes(1);
      expect(mocks.warn).toHaveBeenCalledWith(
        'turn change-set path resolution degraded',
        expect.objectContaining({
          operation: 'codex_turn_diff.realpath',
          code,
          path: expect.any(String),
        }),
      );
    },
  );

  it('refuses ceiling construction when lexical or physical parent contains path.delimiter', () => {
    const delimiterParent = path.join(root, `repo${path.delimiter}x`);
    const delimiterSubdir = path.join(delimiterParent, 'app');
    const resolvedDelimiterSubdir = path.resolve(delimiterSubdir);
    expect(
      resolveGitApplyCeilingDirectories(delimiterSubdir, {
        realpathSyncNative: () => resolvedDelimiterSubdir,
      }),
    ).toEqual({ ok: false, reason: 'delimiter-in-parent' });

    const safeAlias = path.join(root, 'alias');
    expect(
      resolveGitApplyCeilingDirectories(safeAlias, {
        realpathSyncNative: () => resolvedDelimiterSubdir,
      }),
    ).toEqual({ ok: false, reason: 'delimiter-in-parent' });

    expect(
      resolveGitApplyCeilingDirectories(delimiterSubdir, {
        realpathSyncNative: () => path.resolve(safeAlias),
      }),
    ).toEqual({ ok: false, reason: 'delimiter-in-parent' });

    const fsRoot = path.parse(path.resolve(root)).root;
    expect(
      resolveGitApplyCeilingDirectories(fsRoot, {
        realpathSyncNative: () => fsRoot,
      }),
    ).toEqual({ ok: true, value: undefined });

    expect(resolveGitApplyCeilingDirectories('')).toEqual({ ok: false, reason: 'invalid-cwd' });
  });

  it('logs a throttled diagnostic and marks probe failed when inspecting .git hits an unexpected error', async () => {
    const repo = path.join(root, 'broken-git-marker');
    const subdir = path.join(repo, 'packages', 'app');
    await fs.mkdir(subdir, { recursive: true });
    const resolvedRepo = path.resolve(repo);
    const resolvedSubdir = path.resolve(subdir);
    const fsOps = {
      realpathSyncNative: () => resolvedSubdir,
      statSync: (targetPath: string) => {
        if (targetPath === path.join(resolvedRepo, '.git')) {
          throw errnoError('EACCES');
        }
        throw errnoError('ENOENT');
      },
    };

    expect(probeCwdRelativeToGitRoot(subdir, fsOps)).toEqual({ relative: null, failed: true });
    expect(probeCwdRelativeToGitRoot(subdir, fsOps)).toEqual({ relative: null, failed: true });

    expect(mocks.warn).toHaveBeenCalledTimes(1);
    expect(mocks.warn).toHaveBeenCalledWith(
      'turn change-set path resolution degraded',
      expect.objectContaining({
        operation: 'codex_turn_diff.stat_git_marker',
        code: 'EACCES',
        path: expect.any(String),
      }),
    );
  });
});
