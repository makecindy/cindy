import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { isIncompleteCheckoutWorktreeDirty } from '../dirty';
import { DEFAULT_GIT_MAX_BUFFER } from '../gitOutputLimits';
import { createReadOnlyGitBudget, readOnlyStatusArgs, ReadOnlyGitUnavailableError } from '../readOnlyGit';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const TRACKED_ENTRIES = 240_000;
let root: string;
let sequence = 0;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-readonly-large-index-'));
  fs.writeFileSync(path.join(root, 'gitconfig'), '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
});

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function git(repo: string, args: string[], input?: string): string {
  return execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    input,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function largeIndexRepo(extraEntries: string[] = []): string {
  const repo = path.join(root, `repo-${++sequence}`);
  fs.mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  const blob = git(repo, ['hash-object', '-w', '--stdin'], 'tracked\n').trim();
  const lines: string[] = [];
  for (let i = 0; i < TRACKED_ENTRIES; i++) {
    const group = String(Math.floor(i / 1000)).padStart(4, '0');
    lines.push(`100644 ${blob}\tsrc/generated/module-${group}/component-file-${String(i).padStart(7, '0')}.ts`);
  }
  git(repo, ['update-index', '--index-info'], [...lines, ...extraEntries].join('\n') + '\n');
  expect(Buffer.byteLength(git(repo, ['ls-files', '-z', '--stage']))).toBeGreaterThan(DEFAULT_GIT_MAX_BUFFER);
  return repo;
}

function commitIndex(repo: string): void {
  const tree = git(repo, ['write-tree']).trim();
  const commit = git(repo, [
    '-c', 'user.name=Cindy Test', '-c', 'user.email=test@example.invalid',
    'commit-tree', tree, '-m', 'large index',
  ]).trim();
  git(repo, ['update-ref', 'HEAD', commit]);
}

it('builds read-only status arguments when the staged listing exceeds the default Git output limit', async () => {
  const repo = largeIndexRepo();

  await expect(readOnlyStatusArgs(repo, createReadOnlyGitBudget())).resolves.toEqual(['status', '--ignore-submodules=dirty']);
});

it('still rejects a populated submodule listed after the default Git output limit', async () => {
  const repo = largeIndexRepo([`160000 ${'1'.repeat(40)}\tzz-vendor/sub`]);
  fs.mkdirSync(path.join(repo, 'zz-vendor', 'sub', '.git'), { recursive: true });

  const result = readOnlyStatusArgs(repo, createReadOnlyGitBudget());

  await expect(result).rejects.toBeInstanceOf(ReadOnlyGitUnavailableError);
  await expect(result).rejects.toMatchObject({ reason: 'a populated submodule may run its own filters' });
});

it('treats a large incomplete checkout with only missing tracked files as clean', async () => {
  const repo = largeIndexRepo();
  commitIndex(repo);

  await expect(isIncompleteCheckoutWorktreeDirty(repo, () => undefined)).resolves.toBe(false);
}, 60_000);

it('keeps a large incomplete checkout with a user edit as dirty', async () => {
  const repo = largeIndexRepo();
  commitIndex(repo);
  fs.writeFileSync(path.join(repo, 'notes.txt'), 'user edit\n');

  await expect(isIncompleteCheckoutWorktreeDirty(repo, () => undefined)).resolves.toBe(true);
}, 60_000);
