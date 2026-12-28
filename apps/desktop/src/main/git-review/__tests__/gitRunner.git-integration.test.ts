import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GitRunError, runGit, runGitBuffer } from '../gitRunner';

vi.setConfig({ testTimeout: process.platform === 'win32' ? 60_000 : 30_000 });

const largeInput = 'x'.repeat(4 * 1024 * 1024);
const uncaught = vi.fn();
let cwd: string;

beforeEach(async () => {
  cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-git-runner-stdin-'));
  uncaught.mockReset();
  process.on('uncaughtException', uncaught);
});

afterEach(async () => {
  process.off('uncaughtException', uncaught);
  await fs.rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

describe.each([
  ['text', runGit],
  ['buffer', runGitBuffer],
] as const)('%s output when git exits before reading its input', (_name, run) => {
  it('reports the exit code and message from git', async () => {
    const error = await run(['apply', '--no-such-option', '-'], { cwd, stdin: largeInput }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(GitRunError);
    expect(error).toMatchObject({ exitCode: 129, stderr: expect.stringContaining('no-such-option') });
    expect(uncaught).not.toHaveBeenCalled();
  });

  it('succeeds when git succeeds', async () => {
    const result = await run(['--version'], { cwd, stdin: largeInput });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain('git version');
    expect(uncaught).not.toHaveBeenCalled();
  });
});
