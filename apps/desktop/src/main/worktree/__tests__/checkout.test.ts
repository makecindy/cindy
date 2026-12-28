import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createCheckoutService } from '../checkout';
import { hasDirtySubmodule } from '../checkoutCore';
import { GitExecError } from '../gitExec';
import { DEFAULT_GIT_MAX_BUFFER, GIT_LISTING_MAX_BUFFER } from '../gitOutputLimits';

const mocks = vi.hoisted(() => ({
  gitExec: vi.fn(),
  fetchCheckoutSource: vi.fn(),
  withBranchMutation: vi.fn(async (_repo: string, fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../gitExec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../gitExec')>();
  return {
    ...actual,
    gitExec: mocks.gitExec,
  };
});

vi.mock('../branchSync', () => ({
  fetchCheckoutSource: mocks.fetchCheckoutSource,
  withBranchMutation: mocks.withBranchMutation,
}));

let root: string;
let seq = 0;

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-checkout-unit-')));
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function makeRepoDir() {
  const repo = path.join(root, `repo-${++seq}`);
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  return repo;
}

function stubBasicGit(
  repo: string,
  overrides: {
    porcelain?: string;
    onCall?: (args: readonly string[], opts?: { timeoutMs?: number }) => { stdout: string } | Promise<{ stdout: string }> | undefined;
  } = {},
) {
  const gitDir = path.join(repo, '.git');
  mocks.gitExec.mockImplementation(async (args: readonly string[], _cwd?: string, opts?: { timeoutMs?: number }) => {
    const custom = overrides.onCall?.(args, opts);
    if (custom !== undefined) return custom;
    if (args[0] === 'rev-parse' && args.includes('--show-toplevel')) {
      expect(args).toEqual(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir']);
      return { stdout: [repo, gitDir, gitDir, ''].join('\n'), stderr: '' };
    }
    if (args[0] === 'rev-parse' && args[1] === '--absolute-git-dir') return { stdout: `${gitDir}\n`, stderr: '' };
    if (args[0] === 'rev-parse' && args[1] === '--verify') return { stdout: 'deadbeef\n', stderr: '' };
    if (args[0] === 'check-ref-format') return { stdout: '', stderr: '' };
    if (args[0] === 'symbolic-ref') return { stdout: 'main\n', stderr: '' };
    if (args[0] === 'worktree' && args[1] === 'list')
      return { stdout: `worktree ${repo}\0HEAD deadbeef\0branch refs/heads/main\0\0`, stderr: '' };
    if (args[0] === 'status') return { stdout: overrides.porcelain ?? '', stderr: '' };
    if (args[0] === 'diff' && args[1] === '--cached') return { stdout: '', stderr: '' };
    if (args[0] === 'diff' && args[1] === '--name-only') return { stdout: '', stderr: '' };
    if (args[0] === '--literal-pathspecs') return { stdout: '', stderr: '' };
    if (args[0] === 'read-tree') return { stdout: '', stderr: '' };
    if (args[0] === 'ls-files') return { stdout: '', stderr: '' };
    if (args[0] === 'stash' && args[1] === 'list') return { stdout: '', stderr: '' };
    if (args[0] === 'stash' && args[1] === 'create') return { stdout: 'abc123\n', stderr: '' };
    if (args[0] === 'switch') return { stdout: '', stderr: '' };
    return { stdout: '', stderr: '' };
  });
}

it('accepts a porcelain-v2 status listing larger than the default git output cap', async () => {
  const repo = makeRepoDir();
  const entry = '1 .M N... 100644 100644 100644 e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 file.txt\n';
  const largePorcelain = entry.repeat(160_000);
  expect(Buffer.byteLength(largePorcelain)).toBeGreaterThan(DEFAULT_GIT_MAX_BUFFER);
  const exec = vi.fn(async (args: readonly string[], _cwd: string, opts: { maxBuffer?: number }) => {
    if (Buffer.byteLength(largePorcelain) > (opts.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER)) {
      throw new GitExecError({
        args,
        exitCode: null,
        stdout: '',
        stderr: 'Git output exceeded maxBuffer',
        cause: Object.assign(new Error('maxBuffer'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }),
      });
    }
    return { stdout: largePorcelain };
  });
  await expect(hasDirtySubmodule(repo, exec, { timeoutMs: 25_000, extraEnv: {} })).resolves.toBe(false);
  expect(exec.mock.calls[0]?.[2]?.maxBuffer).toBe(GIT_LISTING_MAX_BUFFER);
});

it('uses wider 25s scan timeout for full-tree scans and no read timeout for stash create', async () => {
  const repo = makeRepoDir();
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
  stubBasicGit(repo, {
    porcelain: ' M a.txt\0',
    onCall: (args) => {
      if (args[0] === 'ls-files') return { stdout: 'ignored-dir/\0' };
      return undefined;
    },
  });

  const service = createCheckoutService(async () => []);
  const status = await service.status(repo, 'feature');
  await service.switch(repo, 'feature', status.current, status.fingerprint, 'carry');

  const timeoutFor = (cmd: string, second?: string) =>
    mocks.gitExec.mock.calls.find(
      ([args]) => args[0] === cmd && (second === undefined || args[1] === second),
    )?.[2]?.timeoutMs;

  expect(timeoutFor('status')).toBe(25_000);
  expect(timeoutFor('diff', '--cached')).toBe(25_000);
  expect(timeoutFor('read-tree')).toBe(25_000);
  expect(timeoutFor('ls-files')).toBe(25_000);
  expect(timeoutFor('diff', '--name-only')).toBe(25_000);
  expect(timeoutFor('rev-parse')).toBe(5_000);
  expect(timeoutFor('stash', 'create')).toBeUndefined();
});

it('propagates read-tree and ls-files timeouts instead of masking them as conflict or git error', async () => {
  const repo = makeRepoDir();
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
  const service = createCheckoutService(async () => []);

  stubBasicGit(repo, {
    porcelain: ' M a.txt\0',
    onCall: (args) => {
      if (args[0] === 'read-tree') {
        throw new GitExecError({ args, exitCode: null, stdout: '', stderr: '', timedOut: true });
      }
      return undefined;
    },
  });
  await expect(service.status(repo, 'feature')).rejects.toMatchObject({ timedOut: true });

  stubBasicGit(repo, {
    porcelain: '',
    onCall: (args) => {
      if (args[0] === 'ls-files') {
        throw new GitExecError({ args, exitCode: null, stdout: '', stderr: '', timedOut: true });
      }
      return undefined;
    },
  });
  await expect(service.status(repo, 'feature')).rejects.toMatchObject({ timedOut: true });
});

it('falls back from content streaming to lstat metadata when dirty count or byte budget is exceeded', async () => {
  const repo = makeRepoDir();
  const files = ['f1.bin', 'f2.bin', 'f3.bin'];
  for (const name of files) fs.writeFileSync(path.join(repo, name), 'initial-content\n');
  stubBasicGit(repo, { porcelain: files.map((f) => ` M ${f}\0`).join('') });

  const streamSpy = vi.spyOn(fs, 'createReadStream');

  const exact = createCheckoutService(async () => [], {
    fingerprintContentFileLimit: 3,
    fingerprintContentByteBudget: 1024,
  });
  const s1 = await exact.status(repo);
  expect(streamSpy).toHaveBeenCalledTimes(3);
  const f1Path = path.join(repo, 'f1.bin');
  fs.writeFileSync(f1Path, 'initial-content\n');
  const bumped = new Date(Date.now() + 5_000);
  fs.utimesSync(f1Path, bumped, bumped);
  const s2 = await exact.status(repo);
  expect(s2.fingerprint).toBe(s1.fingerprint);

  streamSpy.mockClear();
  const cappedByCount = createCheckoutService(async () => [], {
    fingerprintContentFileLimit: 2,
    fingerprintContentByteBudget: 1024,
  });
  const m1 = await cappedByCount.status(repo);
  const m2 = await cappedByCount.status(repo);
  expect(streamSpy).not.toHaveBeenCalled();
  expect(m2.fingerprint).toBe(m1.fingerprint);
  fs.writeFileSync(f1Path, 'modified-content-longer\n');
  const m3 = await cappedByCount.status(repo);
  expect(streamSpy).not.toHaveBeenCalled();
  expect(m3.fingerprint).not.toBe(m1.fingerprint);

  streamSpy.mockClear();
  const cappedByBytes = createCheckoutService(async () => [], {
    fingerprintContentFileLimit: 10,
    fingerprintContentByteBudget: 20,
  });
  await cappedByBytes.status(repo);
  expect(streamSpy).toHaveBeenCalledTimes(1);
  expect(streamSpy.mock.calls[0]?.[0]).toBe(path.join(repo, 'f2.bin'));
  expect(streamSpy.mock.calls[0]?.[1]).toEqual({ start: 0, end: 20 });
});

it('caps actual bytes read and falls back to fresh lstat when a file grows between lstat and streaming', async () => {
  const repo = makeRepoDir();
  const growing = path.join(repo, 'growing.log');
  const trailing = path.join(repo, 'small.txt');
  fs.writeFileSync(growing, 'tiny');
  fs.writeFileSync(trailing, 'ok');
  stubBasicGit(repo, { porcelain: ' M growing.log\0 M small.txt\0' });

  const realCreateReadStream = fs.createReadStream.bind(fs);
  let bytesActuallyRead = 0;
  let grewOnce = false;
  const streamSpy = vi.spyOn(fs, 'createReadStream').mockImplementation((filePath, opts) => {
    if (!grewOnce && filePath === growing) {
      grewOnce = true;
      fs.writeFileSync(growing, 'x'.repeat(4096));
    }
    const stream = realCreateReadStream(filePath, opts);
    stream.on('data', (chunk) => {
      bytesActuallyRead += Buffer.byteLength(chunk);
    });
    return stream;
  });

  const service = createCheckoutService(async () => [], {
    fingerprintContentFileLimit: 10,
    fingerprintContentByteBudget: 20,
  });
  const s1 = await service.status(repo);
  expect(streamSpy).toHaveBeenCalledTimes(1);
  expect(streamSpy.mock.calls[0]?.[0]).toBe(growing);
  expect(bytesActuallyRead).toBeLessThanOrEqual(21);

  streamSpy.mockClear();
  const s2 = await service.status(repo);
  expect(streamSpy).toHaveBeenCalledTimes(1);
  expect(streamSpy.mock.calls[0]?.[0]).toBe(trailing);
  fs.appendFileSync(growing, 'more');
  const s3 = await service.status(repo);
  expect(s3.fingerprint).not.toBe(s2.fingerprint);
  expect(s1.fingerprint).not.toBe(s3.fingerprint);
});

it('coalesces concurrent external status scans for the same repo and target without caching settled reads', async () => {
  const repo = makeRepoDir();
  let releaseStatus!: () => void;
  let statusCalls = 0;
  stubBasicGit(repo, {
    onCall: (args) => {
      if (args[0] === 'status') {
        statusCalls++;
        if (statusCalls === 1) {
          return new Promise<{ stdout: string }>((resolve) => {
            releaseStatus = () => resolve({ stdout: '' });
          });
        }
        return { stdout: '' };
      }
      return undefined;
    },
  });

  const service = createCheckoutService(async () => []);
  const first = service.status(repo);
  const second = service.status(repo);
  const targeted = service.status(repo, 'feature');

  await vi.waitFor(() => expect(statusCalls).toBe(2));
  releaseStatus();
  const [r1, r2, r3] = await Promise.all([first, second, targeted]);
  expect(r1).toEqual(r2);
  expect(r3.current).toBe('main');
  expect(statusCalls).toBe(2);
  expect(mocks.gitExec.mock.calls.filter(([args]) => args.includes('--show-toplevel'))).toHaveLength(2);

  await service.status(repo);
  expect(statusCalls).toBe(3);
});

it('does not restore linked counts from a status read superseded by checkout', async () => {
  const repo = makeRepoDir();
  const linked = path.join(repo, 'linked');
  fs.mkdirSync(linked);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let scans = 0;
  stubBasicGit(repo, {
    onCall(args) {
      if (args[0] === 'worktree') {
        return { stdout: 'worktree ' + linked + '\0HEAD abcd\0branch refs/heads/topic\0\0' };
      }
      if (args[0] !== 'status' || !args.includes('--untracked-files=normal')) return;
      if (++scans === 1) {
        entered.resolve();
        return release.promise.then(() => ({ stdout: '' }));
      }
      return { stdout: ' M file.ts\0' };
    },
  });
  const service = createCheckoutService(async () => []);
  const previous = service.status(repo);
  await entered.promise;
  try {
    const result = await service.switch(repo, 'feature', 'older', '', 'carry');
    expect(result.blocked).toBe('changed');
  } finally {
    release.resolve();
  }
  await previous;
  expect((await service.status(repo)).linkedWorktrees?.[0].dirtyFiles).toBe(1);
  expect(scans).toBe(2);
});

it('populates linkedWorktrees with managed flag, dirtyFiles count, and external worktree sessions on menu status refresh', async () => {
  const repo = makeRepoDir();
  const managedWt = path.join(repo, '.cindy-worktrees', 'feat-pay');
  const externalWt = path.join(root, `external-wt-${++seq}`);
  fs.mkdirSync(managedWt, { recursive: true });
  fs.mkdirSync(externalWt, { recursive: true });

  const porcelainList = [
    `worktree ${repo}\0HEAD aaaa\0branch refs/heads/main\0`,
    `worktree ${managedWt}\0HEAD bbbb\0branch refs/heads/feat/pay\0`,
    `worktree ${externalWt}\0HEAD cccc\0branch refs/heads/feat/ext\0`,
    '',
  ].join('\0');

  mocks.gitExec.mockImplementation(async (args: readonly string[], cwd?: string) => {
    const gitDir = path.join(repo, '.git');
    if (args[0] === 'rev-parse' && args.includes('--show-toplevel')) {
      expect(args).toEqual(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir']);
      return { stdout: [repo, gitDir, gitDir, ''].join('\n'), stderr: '' };
    }
    if (args[0] === 'rev-parse' && args[1] === '--absolute-git-dir') return { stdout: `${gitDir}\n`, stderr: '' };
    if (args[0] === 'symbolic-ref') return { stdout: 'main\n', stderr: '' };
    if (args[0] === 'worktree' && args[1] === 'list') return { stdout: porcelainList, stderr: '' };
    if (args[0] === 'status') {
      if (cwd === managedWt) return { stdout: ' M pay.ts\0?? draft.ts\0', stderr: '' };
      if (cwd === externalWt) return { stdout: '', stderr: '' };
      return { stdout: '', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  });

  const service = createCheckoutService(async () => [
    { id: 's-ext', name: 'External task', running: true, workDir: externalWt },
  ]);

  const status = await service.status(repo);
  expect(status.occupied).toEqual(['feat/pay', 'feat/ext']);
  expect(status.linkedWorktrees).toEqual([
    {
      branch: 'feat/pay',
      path: managedWt,
      managed: true,
      dirtyFiles: 2,
      sessions: [],
    },
    {
      branch: 'feat/ext',
      path: externalWt,
      managed: false,
      dirtyFiles: 0,
      sessions: [{ id: 's-ext', name: 'External task', running: true }],
    },
  ]);

  const repeated = await service.status(repo);
  expect(repeated.linkedWorktrees).toEqual(status.linkedWorktrees);
  const calls = (dir: string) => mocks.gitExec.mock.calls.filter(([args, cwd]) => args[0] === 'status' && cwd === dir);
  expect(calls(managedWt)).toHaveLength(1);
  expect(calls(repo)).toHaveLength(2);
  const targeted = await service.status(repo, 'feat/pay');
  expect(targeted.linkedWorktrees?.every((wt) => wt.dirtyFiles === undefined)).toBe(true);
});

it('disables fsmonitor and trips consecutive timeout circuit on linked worktree dirty probes without disabling main checkout fsmonitor', async () => {
  const repo = makeRepoDir();
  const linkedDirs = Array.from({ length: 12 }, (_, index) => {
    const dir = path.join(repo, '.cindy-worktrees', `linked-${String(index).padStart(2, '0')}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  });

  const porcelainList = [
    `worktree ${repo}\0HEAD aaaa\0branch refs/heads/main\0`,
    ...linkedDirs.map((dir, index) => `worktree ${dir}\0HEAD bbbb\0branch refs/heads/feat/linked-${index}\0`),
    '',
  ].join('\0');

  let mainStatusOpts: { disableFsMonitor?: boolean } | undefined;
  const linkedStatusCalls: Array<{ cwd?: string; opts?: { disableFsMonitor?: boolean } }> = [];

  mocks.gitExec.mockImplementation(async (args: readonly string[], cwd?: string, opts?: { disableFsMonitor?: boolean }) => {
    const gitDir = path.join(repo, '.git');
    if (args[0] === 'rev-parse' && args.includes('--show-toplevel')) {
      expect(args).toEqual(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir']);
      return { stdout: [repo, gitDir, gitDir, ''].join('\n'), stderr: '' };
    }
    if (args[0] === 'rev-parse' && args[1] === '--absolute-git-dir') return { stdout: `${gitDir}\n`, stderr: '' };
    if (args[0] === 'symbolic-ref') return { stdout: 'main\n', stderr: '' };
    if (args[0] === 'worktree' && args[1] === 'list') return { stdout: porcelainList, stderr: '' };
    if (args[0] === 'status') {
      if (cwd === repo) {
        mainStatusOpts = opts;
        return { stdout: '', stderr: '' };
      }
      linkedStatusCalls.push({ cwd, opts });
      await Promise.resolve();
      throw new GitExecError({ args, exitCode: null, stdout: '', stderr: 'timed out after 1500ms', timedOut: true });
    }
    return { stdout: '', stderr: '' };
  });

  const service = createCheckoutService(async () => []);
  const status = await service.status(repo);

  expect(mainStatusOpts?.disableFsMonitor).toBeUndefined();
  expect(linkedStatusCalls.length).toBeLessThanOrEqual(4);
  expect(linkedStatusCalls.every((call) => call.opts?.disableFsMonitor === true)).toBe(true);
  expect(status.linkedWorktrees).toHaveLength(12);
  const calls = linkedStatusCalls.length;
  expect(calls).toBeGreaterThan(0);
  await service.status(repo);
  expect(linkedStatusCalls).toHaveLength(calls);
  vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 6_000);
  await service.status(repo);
  expect(linkedStatusCalls.length).toBeGreaterThan(calls);
  expect(status.linkedWorktrees?.every((wt) => wt.dirtyFiles === undefined)).toBe(true);
});
