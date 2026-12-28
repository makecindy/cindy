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
  gitApplyCeilingDirectories,
  probeCwdRelativeToGitRoot,
  resetCodexTurnDiffRebaseDiagnosticsForTest,
} from '../codexTurnDiffRebaseCore';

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
    expect(gitApplyCeilingDirectories(missingDir)).toBe(path.dirname(path.resolve(missingDir)));
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it('logs a single throttled diagnostic with controlled code on unexpected realpath failure while falling back', async () => {
    if (process.platform === 'win32') return;
    const repo = path.join(root, 'repo');
    await fs.mkdir(path.join(repo, '.git'), { recursive: true });
    const loopA = path.join(repo, 'loop-a');
    const loopB = path.join(repo, 'loop-b');
    await fs.symlink(loopB, loopA);
    await fs.symlink(loopA, loopB);

    expect(probeCwdRelativeToGitRoot(loopA)).toEqual({ relative: 'loop-a', failed: true });
    expect(findCwdRelativeToGitRoot(loopA)).toBe('loop-a');
    expect(gitApplyCeilingDirectories(loopA)).toBe(path.resolve(repo));

    expect(mocks.warn).toHaveBeenCalledTimes(1);
    expect(mocks.warn).toHaveBeenCalledWith(
      'turn change-set path resolution degraded',
      expect.objectContaining({
        operation: 'codex_turn_diff.realpath',
        code: 'ELOOP',
        path: expect.any(String),
      }),
    );
  });

  it('logs a throttled diagnostic and marks probe failed when inspecting .git hits an unexpected error', async () => {
    if (process.platform === 'win32') return;
    const repo = path.join(root, 'broken-git-marker');
    const subdir = path.join(repo, 'packages', 'app');
    await fs.mkdir(subdir, { recursive: true });
    const dotGit = path.join(repo, '.git');
    const dotGitLoop = path.join(repo, '.git-loop');
    await fs.symlink(dotGitLoop, dotGit);
    await fs.symlink(dotGit, dotGitLoop);

    expect(probeCwdRelativeToGitRoot(subdir)).toEqual({ relative: null, failed: true });
    expect(probeCwdRelativeToGitRoot(subdir)).toEqual({ relative: null, failed: true });

    expect(mocks.warn).toHaveBeenCalledTimes(1);
    expect(mocks.warn).toHaveBeenCalledWith(
      'turn change-set path resolution degraded',
      expect.objectContaining({
        operation: 'codex_turn_diff.stat_git_marker',
        code: 'ELOOP',
        path: expect.any(String),
      }),
    );
  });
});
