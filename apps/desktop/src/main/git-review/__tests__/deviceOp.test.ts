import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const readReviewDataMock = vi.fn();
const readReviewSummaryMock = vi.fn();
const readReviewCommitsMock = vi.fn();
const readReviewCommitDiffMock = vi.fn();
const readReviewBranchDiffMock = vi.fn();
const readReviewFileDiffMock = vi.fn();
const readReviewImagePreviewMock = vi.fn();
const readReviewMarkdownPreviewMock = vi.fn();
const withSessionReviewExecutionMock = vi.hoisted(() => vi.fn());
const turnStore = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn() }));
vi.mock('../../turn-change-set/store.js', () => ({
  listTurnChangeSets: turnStore.list,
  getTurnChangeSets: turnStore.get,
  TURN_CHANGE_SET_DETAIL_ID_LIMIT: 16,
}));

vi.mock('electron', () => ({
  app: { once: vi.fn() },
  ipcMain: { handle: vi.fn() },
  shell: { openPath: vi.fn() },
}));

vi.mock('../sshReviewBackend.js', () => ({
  withSessionReviewExecution: withSessionReviewExecutionMock,
}));

vi.mock('../ipc.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../ipc.js')>();
  return {
    ...actual,
    readReviewData: (...args: unknown[]) => readReviewDataMock(...args),
    readReviewSummary: (...args: unknown[]) => readReviewSummaryMock(...args),
    readReviewCommits: (...args: unknown[]) => readReviewCommitsMock(...args),
    readReviewCommitDiff: (...args: unknown[]) => readReviewCommitDiffMock(...args),
    readReviewBranchDiff: (...args: unknown[]) => readReviewBranchDiffMock(...args),
    readReviewFileDiff: (...args: unknown[]) => readReviewFileDiffMock(...args),
    readReviewImagePreview: (...args: unknown[]) => readReviewImagePreviewMock(...args),
    readReviewMarkdownPreview: (...args: unknown[]) => readReviewMarkdownPreviewMock(...args),
  };
});

import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import type { SharedTaskPeerCapture } from '../../device-link/sharedTaskDispatch.js';
import { panelReadDeps } from '../ipc.js';
import type { FileStatus, GitReviewDeps, ReviewScope, ReviewStatus } from '../types.js';
import { __gitReviewDeviceOpTesting } from '../device-op.js';

const { handleRemoteOp, GIT_REVIEW_MAX_JSON_BYTES } = __gitReviewDeviceOpTesting;

beforeEach(() => {
  vi.clearAllMocks();
  withSessionReviewExecutionMock.mockImplementation(
    (_sessionId: string, task: () => Promise<unknown>) => task(),
  );
});

describe('git-review device-op', () => {
  it('reads historical snapshots from the host without running current-workspace Git', async () => {
    turnStore.list.mockResolvedValue([{ id: 'set' }]);
    turnStore.get.mockResolvedValue([{ id: 'set', diffs: [{ rawPatch: 'exact' }] }]);
    expect(await handleRemoteOp({ op: 'turn-list', payload: { sessionId: 's1' } }))
      .toEqual({ ok: true, result: [{ id: 'set' }] });
    expect(await handleRemoteOp({ op: 'turn-get', payload: { sessionId: 's1', ids: ['set'] } }))
      .toEqual({ ok: true, result: [{ id: 'set', diffs: [{ rawPatch: 'exact' }] }] });
    expect(turnStore.get).toHaveBeenCalledWith('s1', ['set']);
    expect(withSessionReviewExecutionMock).not.toHaveBeenCalled();
  });

  it.each([undefined, [''], [123], Array(17).fill('set')])('rejects invalid historical detail IDs (%#)', async (ids) => {
    await expect(handleRemoteOp({ op: 'turn-get', payload: { sessionId: 's1', ids } }))
      .rejects.toThrow('[INVALID_PARAMS]');
    expect(turnStore.get).not.toHaveBeenCalled();
  });
  it('rejects invalid args deterministically', async () => {
    expect(await handleRemoteOp(undefined as never)).toEqual({ ok: false, message: 'invalid remote-op args' });
    expect(await handleRemoteOp({ payload: {} } as never)).toEqual({ ok: false, message: 'invalid remote-op args' });
  });

  it('rejects unknown and write ops without dispatching (read-only contract)', async () => {
    for (const op of ['nope', 'stage-file', 'unstage-file', 'discard-file', 'stage-hunk', 'commit', 'push', 'open-file']) {
      expect(await handleRemoteOp({ op, payload: { sessionId: 's1' } })).toEqual({
        ok: false,
        message: `unknown op: ${op}`,
      });
    }
    expect(readReviewDataMock).not.toHaveBeenCalled();
    expect(readReviewFileDiffMock).not.toHaveBeenCalled();
  });

  it('routes get with parsed diff options', async () => {
    readReviewDataMock.mockResolvedValue({ scope: { sessionId: 's1' } });
    const res = await handleRemoteOp({ op: 'get', payload: { sessionId: 's1', ignoreWhitespace: true } });
    expect(readReviewDataMock).toHaveBeenCalledWith('s1', { ignoreWhitespace: true }, panelReadDeps);
    expect(res).toEqual({ ok: true, result: { scope: { sessionId: 's1' } } });
  });

  it('judges files below a linked folder by where the folder leads for guests', async ({ onTestFinished }) => {
    const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'guest-review-links-')));
    onTestFinished(() => fs.rm(base, { recursive: true, force: true }));
    const repoRoot = path.join(base, 'repo');
    for (const folder of ['repo/inner', 'outside']) {
      await fs.mkdir(path.join(base, folder), { recursive: true });
      await fs.writeFile(path.join(base, folder, 'note.txt'), 'text');
    }
    for (const [target, name] of [['outside', 'away'], ['repo/inner', 'inside']] as const) {
      await fs.symlink(path.join(base, target), path.join(repoRoot, name), process.platform === 'win32' ? 'junction' : 'dir');
    }
    const scope = { sessionId: 's1', repoRoot, workingDir: repoRoot, source: 'workingDir' } as ReviewScope;
    const changed = (name: string, more: Partial<FileStatus> = {}): FileStatus => ({
      path: name, oldPath: null, indexStatus: null, worktreeStatus: 'modified', isUntracked: false, isUnmerged: false,
      isSubmodule: false, sources: ['unstaged'], rawXY: '.M', ...more,
    });
    const untracked = { worktreeStatus: null, isUntracked: true, rawXY: '??' };
    const files = [changed('inner/note.txt'), changed('inside/note.txt', untracked), changed('away', untracked),
      changed('away/note.txt'), changed('away/new.txt', untracked), changed('away/gone.txt', { worktreeStatus: 'deleted' })];
    vi.spyOn(panelReadDeps, 'readStatus').mockImplementation(async () => ({ scope, files: [...files] }) as ReviewStatus);
    readReviewDataMock.mockImplementation((_id: string, _options: unknown, deps: GitReviewDeps) => deps.readStatus(scope));
    const guest = { author: { sharedTaskId: 'share', sessionId: 's1', memberId: 'member', accountId: 'guest', displayName: 'Guest' },
      isCurrent: () => true, authorize: () => true } as SharedTaskPeerCapture;
    const ask = async (op: string, more: object, sharedTask?: SharedTaskPeerCapture) => {
      const reply = await runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel: 'git-review:remote-op', sharedTask },
        () => handleRemoteOp({ op, payload: { sessionId: 's1', ...more } }));
      return (reply as { result: { files: FileStatus[]; diff: unknown } }).result;
    };
    expect((await ask('get', {})).files).toEqual(files);
    const seen = (await ask('get', {}, guest)).files.map(file => file.path);
    expect(seen).toEqual(['inner/note.txt', 'inside/note.txt', 'away/gone.txt']);
    for (const { path: name, isUntracked, worktreeStatus } of files) {
      const diff = { path: name, oldPath: null, source: 'unstaged', status: isUntracked ? 'untracked' : worktreeStatus };
      readReviewFileDiffMock.mockResolvedValue({ scope, diff });
      expect((await ask('file-diff', { source: 'unstaged', path: name }, guest)).diff, name).toEqual(seen.includes(name) ? diff : null);
    }
  });

  it('routes summary / commits / commit-diff / branch-diff / file-diff / previews', async () => {
    readReviewSummaryMock.mockResolvedValue({ dirty: false });
    readReviewCommitsMock.mockResolvedValue({ commits: [] });
    readReviewCommitDiffMock.mockResolvedValue({ diffs: [] });
    readReviewBranchDiffMock.mockResolvedValue({ diffs: [] });
    readReviewFileDiffMock.mockResolvedValue({ diff: null });

    await handleRemoteOp({ op: 'summary', payload: { sessionId: 's1' } });
    expect(readReviewSummaryMock).toHaveBeenCalledWith('s1');

    await handleRemoteOp({ op: 'commits', payload: { sessionId: 's1', baseRef: 'origin/main' } });
    expect(readReviewCommitsMock).toHaveBeenCalledWith('s1', 'origin/main');

    const oid = 'a'.repeat(40);
    await handleRemoteOp({ op: 'commit-diff', payload: { sessionId: 's1', oid } });
    expect(readReviewCommitDiffMock).toHaveBeenCalledWith('s1', oid, { ignoreWhitespace: false });

    await handleRemoteOp({ op: 'branch-diff', payload: { sessionId: 's1', baseRef: null } });
    expect(readReviewBranchDiffMock).toHaveBeenCalledWith('s1', null, { ignoreWhitespace: false });

    await handleRemoteOp({
      op: 'file-diff',
      payload: { sessionId: 's1', source: 'unstaged', path: 'src/a.ts' },
    });
    expect(readReviewFileDiffMock).toHaveBeenCalledWith('s1', expect.objectContaining({
      source: 'unstaged',
      path: 'src/a.ts',
    }));
  });

  it('surfaces [INVALID_PARAMS] from real payload validation (unsafe pathspec)', async () => {
    await expect(
      handleRemoteOp({ op: 'file-diff', payload: { sessionId: 's1', source: 'unstaged', path: '../evil' } }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    expect(readReviewFileDiffMock).not.toHaveBeenCalled();
  });

  it('summarizes untagged dispatch errors as structured {ok:false}', async () => {
    readReviewDataMock.mockRejectedValue(new Error('boom'));
    expect(await handleRemoteOp({ op: 'get', payload: { sessionId: 's1' } })).toEqual({ ok: false, message: 'boom' });
  });

  it('does not expose controlled-device SSH setup details', async () => {
    withSessionReviewExecutionMock.mockRejectedValue(
      new Error('[SSH_AUTH_FAILED] Identity file C:\\Users\\alice\\.ssh\\id_ed25519'),
    );

    expect(await handleRemoteOp({ op: 'get', payload: { sessionId: 's1' } })).toEqual({
      ok: false,
      message: 'SSH workspace review is unavailable on the controlled device',
    });
  });

  it('gzips large compressible results and round-trips through resultGz', async () => {
    const result = { diff: 'context line\n'.repeat(300_000) };
    readReviewDataMock.mockResolvedValue(result);
    const res = await handleRemoteOp({ op: 'get', payload: { sessionId: 's1' } });
    expect(res.ok).toBe(true);
    if (!('resultGz' in res)) throw new Error('expected resultGz encoding');
    expect(res.resultGz.length).toBeLessThanOrEqual(GIT_REVIEW_MAX_JSON_BYTES);
    const decoded = JSON.parse(gunzipSync(Buffer.from(res.resultGz, 'base64')).toString('utf8'));
    expect(decoded).toEqual(result);
  });

  it('returns structured OVERSIZE when even gzip cannot fit the frame budget', async () => {
    readReviewDataMock.mockResolvedValue({ blob: randomBytes(2_500_000).toString('base64') });
    expect(await handleRemoteOp({ op: 'get', payload: { sessionId: 's1' } })).toEqual({ ok: false, code: 'OVERSIZE' });
  });

  it('replaces raw whole-read errors for guests while preserving error codes, fixed messages, OVERSIZE, and owner errors', async () => {
    const guest = {
      author: { sharedTaskId: 'share', sessionId: 's1', memberId: 'member', accountId: 'guest', displayName: 'Guest' },
      isCurrent: () => true,
      authorize: () => true,
    } as SharedTaskPeerCapture;
    const call = (op: string, more: object, sharedTask?: SharedTaskPeerCapture) =>
      runDeviceLinkInvokeContext(
        { controllerDeviceId: 'peer', channel: 'git-review:remote-op', sharedTask },
        () => handleRemoteOp({ op, payload: { sessionId: 's1', ...more } }),
      );
    const outcome = (op: string, more: object, sharedTask?: SharedTaskPeerCapture) =>
      call(op, more, sharedTask).then(
        res => !res.ok && 'message' in res ? res.message : 'no error',
        (err: Error & { code?: string }) => {
          if (sharedTask) expect(err.message.startsWith(`[${err.code}] `)).toBe(true);
          return err.message;
        },
      );
    const reads = [['get', {}], ['file-diff', { source: 'unstaged', path: 'app.ts' }]] as const;

    for (const code of ['PRECONDITION_FAILED', 'INVALID_PARAMS', 'PERMISSION_DENIED', 'STALE_DIFF', 'NOT_FOUND']) {
      const raw = `[${code}] cannot open /Users/alice/private/note.txt`;
      withSessionReviewExecutionMock.mockRejectedValue(new Error(raw));
      for (const [op, more] of reads) {
        expect(await outcome(op, more)).toBe(raw);
        expect(await outcome(op, more, guest)).toBe(`[${code}] Git review could not be read`);
      }
    }

    withSessionReviewExecutionMock.mockRejectedValue(new Error('fatal: unable to read /Users/alice/.git/index'));
    for (const [op, more] of reads) {
      expect(await outcome(op, more)).toBe('fatal: unable to read /Users/alice/.git/index');
      expect(await outcome(op, more, guest)).toBe('[INTERNAL] Git review could not be read');
    }

    for (const fixed of [
      '[PERMISSION_DENIED] Shared review workspace unavailable',
      '[OWNER_CHANGED] Git request belongs to an inactive account',
    ]) {
      withSessionReviewExecutionMock.mockRejectedValue(new Error(fixed));
      for (const [op, more] of reads) {
        expect(await outcome(op, more, guest)).toBe(fixed);
      }
    }

    withSessionReviewExecutionMock.mockRejectedValue(
      new Error('[SSH_AUTH_FAILED] Identity file C:\\Users\\alice\\.ssh\\id_ed25519'),
    );
    expect(await call('get', {}, guest)).toEqual({
      ok: false,
      message: 'SSH workspace review is unavailable on the controlled device',
    });

    withSessionReviewExecutionMock.mockImplementation((_id: string, task: () => Promise<unknown>) => task());
    for (const more of [{ ignoreWhitespace: 1 }, { path: '' }, { path: '../out' }, { oldPath: 1 }, { oldPath: '../out' }]) {
      const payload = { source: 'unstaged', path: 'app.ts', ...more };
      const owner = await outcome('file-diff', payload);
      expect(owner).toMatch(/^\[INVALID_PARAMS\] (ignoreWhitespace|path|oldPath) /);
      expect(await outcome('file-diff', payload, guest)).toBe(owner);
    }

    readReviewDataMock.mockResolvedValue({ blob: randomBytes(2_500_000).toString('base64') });
    expect(await call('get', {}, guest)).toEqual({ ok: false, code: 'OVERSIZE' });
  });

  it('strips raw unrenderable diff errors for guests in staged and unstaged get responses including gzipped replies', async ({ onTestFinished }) => {
    const guest = {
      author: { sharedTaskId: 'share', sessionId: 's1', memberId: 'member', accountId: 'guest', displayName: 'Guest' },
      isCurrent: () => true,
      authorize: () => true,
    } as SharedTaskPeerCapture;
    const scope = { sessionId: 's1', repoRoot: null, workingDir: null, source: null } as ReviewScope;
    const rawDiff = (source: 'staged' | 'unstaged') => ({
      id: `${source}:app.ts`,
      source,
      path: 'app.ts',
      oldPath: null,
      status: 'modified',
      kind: 'unrenderable',
      size: null,
      additions: 0,
      deletions: 0,
      isBinary: false,
      isSubmodule: false,
      isTooLarge: false,
      mode: { old: null, new: null },
      index: { oldOid: null, newOid: null },
      rawHeader: '',
      rawPatch: '',
      hunks: [],
      error: `fatal: cannot open /Users/alice/${source}.txt`,
    });
    const filler = 'context line\n'.repeat(300_000);
    const readDiffsSpy = vi.spyOn(panelReadDeps, 'readDiffs').mockResolvedValue({
      staged: [rawDiff('staged')],
      unstaged: [rawDiff('unstaged'), { ...rawDiff('unstaged'), id: 'unstaged:big.ts', path: 'big.ts', kind: 'text', rawPatch: filler, error: null }],
    } as never);
    onTestFinished(() => readDiffsSpy.mockRestore());
    readReviewDataMock.mockImplementation(async (_id: string, _options: unknown, deps: GitReviewDeps) => ({
      scope,
      status: null,
      diffs: await deps.readDiffs(scope, { scope, files: [] } as unknown as ReviewStatus, {}),
    }));

    const decode = (reply: Awaited<ReturnType<typeof handleRemoteOp>>) => {
      expect(reply.ok).toBe(true);
      if (!reply.ok) throw new Error('expected ok');
      return 'resultGz' in reply
        ? JSON.parse(gunzipSync(Buffer.from(reply.resultGz, 'base64')).toString('utf8'))
        : reply.result;
    };

    const ownerData = decode(await handleRemoteOp({ op: 'get', payload: { sessionId: 's1' } }));
    expect(ownerData.diffs.staged[0].error).toBe('fatal: cannot open /Users/alice/staged.txt');
    expect(ownerData.diffs.unstaged[0].error).toBe('fatal: cannot open /Users/alice/unstaged.txt');

    const guestReply = await runDeviceLinkInvokeContext(
      { controllerDeviceId: 'peer', channel: 'git-review:remote-op', sharedTask: guest },
      () => handleRemoteOp({ op: 'get', payload: { sessionId: 's1' } }),
    );
    expect('resultGz' in guestReply).toBe(true);
    const guestData = decode(guestReply);
    expect(guestData.diffs.staged[0].error).toBeNull();
    expect(guestData.diffs.unstaged[0].error).toBeNull();
    expect(JSON.stringify(guestData)).not.toContain('/Users/alice/');
  });
});
