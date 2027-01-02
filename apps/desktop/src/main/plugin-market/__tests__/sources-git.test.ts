import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  classifyGitFailure,
  cloneMarketplace,
  fetchMarketplace,
  gitVersion,
  isGitVersionSupported,
  MarketGitError,
  type GitExecutor,
} from '../sources/git';
import { checkGitPreflight } from '../sources/preflight';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function destPath(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-market-git-'));
  roots.push(root);
  return path.join(root, 'clone');
}

function fakeExecutor(
  handler?: (args: readonly string[], cwd?: string) => { stdout?: string; stderr?: string },
): { executor: GitExecutor; calls: Array<{ args: readonly string[]; cwd?: string }> } {
  const calls: Array<{ args: readonly string[]; cwd?: string }> = [];
  const executor: GitExecutor = async (args, options) => {
    calls.push({ args, ...(options.cwd ? { cwd: options.cwd } : {}) });
    if (args[0] === 'clone') {
      fs.mkdirSync(String(args[args.length - 1]), { recursive: true });
    }
    const result = handler?.(args, options.cwd) ?? {};
    return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
  return { executor, calls };
}

describe('cloneMarketplace', () => {
  it('clones plainly without ref or sparse paths', async () => {
    const { executor, calls } = fakeExecutor((_args) => ({ stdout: 'abc123\n' }));
    const dest = destPath();
    const revision = await cloneMarketplace(
      { url: 'https://x.test/r.git', sparsePaths: [] },
      dest,
      executor,
    );
    expect(calls[0]?.args.slice(0, 1)).toEqual(['clone']);
    expect(calls[0]?.args).not.toContain('--filter=blob:none');
    expect(calls[0]?.args).not.toContain('--branch');
    expect(revision).toBe('abc123');
    expect(fs.existsSync(dest)).toBe(true);
  });

  it('checks out the requested ref after a plain clone', async () => {
    const { executor, calls } = fakeExecutor(() => ({ stdout: 'abc123\n' }));
    await cloneMarketplace(
      { url: 'https://x.test/r.git', ref: 'v1.2', sparsePaths: [] },
      destPath(),
      executor,
    );
    expect(calls[0]?.args).toEqual(expect.arrayContaining(['clone']));
    expect(calls[0]?.args).not.toContain('--branch');
    expect(calls[1]?.args).toEqual(['rev-parse', '--verify', '--quiet', 'v1.2^{commit}']);
    expect(calls[2]?.args).toEqual(['checkout', '--detach', 'abc123']);
  });

  it('uses blobless clone + sparse-checkout when sparse paths are given', async () => {
    const { executor, calls } = fakeExecutor(() => ({ stdout: 'abc123\n' }));
    await cloneMarketplace(
      { url: 'https://x.test/r.git', ref: 'main', sparsePaths: ['plugins/a', 'plugins/b'] },
      destPath(),
      executor,
    );
    expect(calls[0]?.args).toContain('--filter=blob:none');
    expect(calls[0]?.args).toContain('--no-checkout');
    expect(calls[1]?.args).toEqual(['sparse-checkout', 'set', '--', 'plugins/a', 'plugins/b']);
    expect(calls[2]?.args).toEqual(['rev-parse', '--verify', '--quiet', 'main^{commit}']);
    expect(calls[3]?.args).toEqual(['checkout', '--detach', 'abc123']);
  });

  it('resolves non-default remote branch short names via refs/remotes/origin when direct rev-parse misses', async () => {
    const { executor, calls } = fakeExecutor((args) => {
      if (args[0] === 'rev-parse' && args[3] === 'dev^{commit}') {
        throw new Error('unknown revision');
      }
      if (args[0] === 'rev-parse' && args[3] === 'refs/remotes/origin/dev^{commit}') {
        return { stdout: 'deadbeef\n' };
      }
      return { stdout: 'deadbeef\n' };
    });
    const revision = await cloneMarketplace(
      { url: 'https://x.test/r.git', ref: 'dev', sparsePaths: ['plugins/a'] },
      destPath(),
      executor,
    );
    expect(revision).toBe('deadbeef');
    expect(calls.map((call) => call.args)).toContainEqual([
      'rev-parse',
      '--verify',
      '--quiet',
      'refs/remotes/origin/dev^{commit}',
    ]);
    expect(calls.map((call) => call.args)).toContainEqual(['checkout', '--detach', 'deadbeef']);
  });

  it('does not fall back to origin/<ref> when detached checkout itself fails after direct resolution', async () => {
    const { executor, calls } = fakeExecutor((args) => {
      if (args[0] === 'checkout') {
        throw Object.assign(new Error('checkout failed'), { stderr: 'fatal: unable to read tree' });
      }
      return { stdout: 'abc123\n' };
    });
    await expect(
      cloneMarketplace({ url: 'https://x.test/r.git', ref: 'main', sparsePaths: [] }, destPath(), executor),
    ).rejects.toMatchObject({ code: 'MARKET_CLONE_FAILED' });
    expect(
      calls.some((call) => call.args[0] === 'rev-parse' && String(call.args[3]).startsWith('refs/remotes/origin/')),
    ).toBe(false);
  });

  it('checks out the default branch for sparse clones without an explicit ref', async () => {
    const { executor, calls } = fakeExecutor((args) =>
      args[0] === 'symbolic-ref' ? { stdout: 'origin/trunk\n' } : { stdout: 'abc123\n' },
    );
    await cloneMarketplace(
      { url: 'https://x.test/r.git', sparsePaths: ['plugins/a'] },
      destPath(),
      executor,
    );
    expect(calls.map((call) => call.args[0])).toContain('symbolic-ref');
    expect(calls.some((call) => call.args[0] === 'checkout' && call.args[1] === 'trunk')).toBe(true);
    expect(calls.some((call) => call.args[0] === 'checkout' && call.args[1] === 'HEAD')).toBe(false);
  });

  it('falls back to HEAD when the default branch cannot be resolved', async () => {
    const { executor, calls } = fakeExecutor((args) => {
      if (args[0] === 'symbolic-ref') throw new Error('no origin/HEAD');
      return { stdout: 'abc123\n' };
    });
    await cloneMarketplace(
      { url: 'https://x.test/r.git', sparsePaths: ['plugins/a'] },
      destPath(),
      executor,
    );
    expect(calls.some((call) => call.args[0] === 'checkout' && call.args[1] === 'HEAD')).toBe(true);
  });

  it('cleans the staging directory and classifies auth failures', async () => {
    const { executor } = fakeExecutor(() => {
      throw Object.assign(new Error('fatal: Authentication failed'), {
        stderr: 'fatal: Authentication failed',
      });
    });
    const dest = destPath();
    await expect(
      cloneMarketplace({ url: 'https://x.test/r.git', sparsePaths: [] }, dest, executor),
    ).rejects.toMatchObject({ code: 'MARKET_CLONE_AUTH_FAILED' });
    expect(fs.readdirSync(path.dirname(dest)).filter((n) => n.includes('staging'))).toEqual([]);
  });
});

describe('fetchMarketplace', () => {
  it('pulls fast-forward when no ref is pinned', async () => {
    const { executor, calls } = fakeExecutor(() => ({ stdout: 'def456\n' }));
    const dir = destPath();
    fs.mkdirSync(dir, { recursive: true });
    const revision = await fetchMarketplace(dir, undefined, executor);
    expect(calls.map((call) => call.args[0])).toEqual(['pull', 'rev-parse', 'rev-parse']);
    expect(calls[0]?.args).toContain('--ff-only');
    expect(calls[2]?.args).toEqual(['rev-parse', '--verify', '@{u}^{commit}']);
    expect(revision).toBe('def456');
  });

  it('fails when the checked-out HEAD is not the fetched target', async () => {
    const { executor } = fakeExecutor((args) => ({ stdout: args.includes('--verify') ? 'ancestor\n' : 'def456\n' }));
    const dir = destPath();
    fs.mkdirSync(dir, { recursive: true });
    await expect(fetchMarketplace(dir, undefined, executor)).rejects.toBeInstanceOf(MarketGitError);
    await expect(fetchMarketplace(dir, 'v1.2', executor)).rejects.toBeInstanceOf(MarketGitError);
  });

  it('resets to FETCH_HEAD when a ref is pinned', async () => {
    const { executor, calls } = fakeExecutor(() => ({ stdout: 'def456\n' }));
    const dir = destPath();
    fs.mkdirSync(dir, { recursive: true });
    await fetchMarketplace(dir, 'v1.2', executor);
    expect(calls.map((call) => call.args[0])).toEqual(['fetch', 'reset', 'rev-parse', 'rev-parse']);
    expect(calls[1]?.args).toEqual(['reset', '--hard', 'FETCH_HEAD']);
    expect(calls[3]?.args).toEqual(['rev-parse', '--verify', 'FETCH_HEAD^{commit}']);
  });
});

describe('git environment', () => {
  it('parses git versions and enforces the sparse-checkout floor', async () => {
    const { executor } = fakeExecutor(() => ({ stdout: 'git version 2.43.0\n' }));
    expect(await gitVersion(executor)).toEqual({ major: 2, minor: 43 });
    expect(isGitVersionSupported({ major: 2, minor: 25 })).toBe(true);
    expect(isGitVersionSupported({ major: 2, minor: 24 })).toBe(false);
    expect(isGitVersionSupported({ major: 3, minor: 0 })).toBe(true);
  });

  it('preflight fails closed when git cannot execute', async () => {
    const executor: GitExecutor = async () => {
      throw new Error('spawn git ENOENT');
    };
    expect(await checkGitPreflight(executor)).toEqual({ ok: false, version: null });
  });

  it('preflight reports versions below the floor', async () => {
    const { executor } = fakeExecutor(() => ({ stdout: 'git version 2.20.1\n' }));
    expect(await checkGitPreflight(executor)).toEqual({ ok: false, version: '2.20' });
  });
});

describe('classifyGitFailure', () => {
  it.each([
    'fatal: Authentication failed',
    'fatal: could not read Username for https://github.com: terminal prompts disabled',
    'ERROR: Repository not found.',
    'git@github.com: Permission denied (publickey).',
    'fatal: Could not read from remote repository.\nPlease make sure you have the correct access rights',
    "ERROR: The 'acme' organization has enabled or enforced SAML SSO.",
  ])('classifies %s as an auth failure', (message) => {
    expect(classifyGitFailure(new Error(message)).code).toBe('MARKET_CLONE_AUTH_FAILED');
  });

  it.each([
    'fatal: Remote branch main not found in upstream origin',
    "fatal: couldn't find remote ref v9.9",
  ])('classifies %s as a missing ref', (message) => {
    expect(classifyGitFailure(new Error(message)).code).toBe('MARKET_REF_NOT_FOUND');
  });

  it('classifies other failures as generic clone failures', () => {
    expect(classifyGitFailure(new Error('Could not resolve host')).code).toBe(
      'MARKET_CLONE_FAILED',
    );
  });

  it('redacts host paths and embedded credentials from the renderer-facing detail', () => {
    const stderr = [
      'Warning: Identity file /Users/alice/.ssh/id_market not accessible.',
      'error: cannot run C:\\Users\\alice\\AppData\\git-credential.exe',
      'hint: see ~/.gitconfig for details',
      'fatal: could not read Username for https://bob:s3cr3t@github.com',
      'error: chdir /home/alice failed',
      'warning: cannot write /tmp/agent-sock',
    ].join('\n');
    const detail = classifyGitFailure(Object.assign(new Error('boom'), { stderr })).message;

    expect(detail).not.toContain('alice');
    expect(detail).not.toContain('/Users/');
    expect(detail).not.toContain('C:\\Users');
    expect(detail).not.toContain('~/.gitconfig');
    expect(detail).not.toContain('s3cr3t');
    expect(detail).not.toContain('/home/');
    expect(detail).not.toContain('/tmp/');
    expect(detail).toContain('Identity file');
    expect(detail).toContain('could not read Username');
  });

  it('keeps the repository URL readable while redacting host paths', () => {
    const stderr = 'fatal: repository https://github.com/org/repo.git not found (/home/bob/.gitconfig)';
    const detail = classifyGitFailure(Object.assign(new Error('boom'), { stderr })).message;
    expect(detail).toContain('https://github.com/org/repo.git');
    expect(detail).not.toContain('/home/bob');
  });

  it('keeps the marketplace placeholder for known internal cache paths', () => {
    const stderr = 'fatal: destination path /tmp/cache/slot/incoming/job already exists';
    const detail = classifyGitFailure(
      Object.assign(new Error('boom'), { stderr }),
      ['/tmp/cache/slot/incoming/job'],
    ).message;
    expect(detail).toContain('<marketplace>');
  });

  it('masks single-segment userinfo token in URLs (insteadOf 重写场景)', () => {
    const stderr = "fatal: unable to access 'https://ghp_SUPERSECRET@github.com/o/r.git/'";
    const detail = classifyGitFailure(Object.assign(new Error('boom'), { stderr })).message;
    expect(detail).not.toContain('ghp_SUPERSECRET');
    expect(detail).toContain('***@');
    expect(detail).toContain('github.com/o/r.git');
  });

  it('strips control/bidi chars remote can echo into stderr', () => {
    const stderr = 'remote: denied ‮hctlibgtnetnoc‬\nfatal: unable to access repo';
    const detail = classifyGitFailure(Object.assign(new Error('boom'), { stderr })).message;
    expect(detail).not.toMatch(/[‪-‮⁦-⁩]/);
    expect(detail).toContain('\n');
  });
});
