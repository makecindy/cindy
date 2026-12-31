import { describe, it, expect } from 'vitest';

import { classifyError, sanitizeWorktreeErrorSummary, UNTRUSTED_REPOSITORY_HINT } from '../worktree/errorClassifier';

describe('classifyError', () => {
  it.each([
    { code: 'EEXIST', syscall: 'mkdir', path: '/repo/.cindy-worktrees' },
    { code: 'ENOTDIR', syscall: 'realpath', path: '/repo/.cindy-worktrees/first' },
  ])('describes an occupied managed directory on $syscall without exposing filesystem details', (cause) => {
    expect(classifyError({ cause })).toEqual({
      kind: 'unknown', message: '项目中的 .cindy-worktrees 已被占用，无法创建工作树目录',
    });
  });

  it('classifies git-not-installed via spawn ENOENT', () => {
    const err = classifyError({
      cause: { code: 'ENOENT', syscall: 'spawn git' },
    });
    expect(err.kind).toBe('git-not-installed');
    expect(err.message).toContain('git');
    expect(err.hint).toContain('安装');
  });

  it('classifies not-a-git-repo from stderr', () => {
    const err = classifyError({
      stderr: 'fatal: not a git repository (or any of the parent directories): .git',
    });
    expect(err.kind).toBe('not-a-git-repo');
  });

  it('classifies dubious-ownership when retry already failed', () => {
    const err = classifyError({
      stderr: "fatal: detected dubious ownership in repository at 'C:/Users/foo/repo'",
    });
    expect(err.kind).toBe('dubious-ownership');
    expect(err.hint).toBe(UNTRUSTED_REPOSITORY_HINT);
  });

  it('classifies dubious-ownership via safe.directory mention', () => {
    const err = classifyError({
      stderr: 'fatal: To add an exception use\nadd safe.directory C:/path',
    });
    expect(err.kind).toBe('dubious-ownership');
  });

  it('classifies git-crypt-locked', () => {
    const err = classifyError({
      stderr: 'unable to read git-crypt encrypted file',
    });
    expect(err.kind).toBe('git-crypt-locked');
  });

  it('classifies lfs-error from Smudge error', () => {
    const err = classifyError({
      stderr: 'Smudge error: Error downloading object from git-lfs',
    });
    expect(err.kind).toBe('lfs-error');
  });

  it('classifies permission-denied via EACCES errno', () => {
    const err = classifyError({
      cause: { code: 'EACCES' },
      stderr: '',
    });
    expect(err.kind).toBe('permission-denied');
  });

  it('classifies permission-denied via EBUSY (file locked)', () => {
    const err = classifyError({
      cause: { code: 'EBUSY' },
    });
    expect(err.kind).toBe('permission-denied');
  });

  it('classifies permission-denied via Windows "is being used by another process" stderr', () => {
    const err = classifyError({
      stderr: 'The process cannot access the file because it is being used by another process.',
    });
    expect(err.kind).toBe('permission-denied');
  });

  it.each([
    `error: unable to read sha1 file of private/report.txt (${'a'.repeat(40)})`,
    `warning: lazy fetching disabled; some objects may not be available\r\nerror: unable to read sha1 file of private/a b (${'b'.repeat(64)})\r\n`,
    `fatal: could not fetch ${'c'.repeat(40)} from promisor remote`,
  ])('explains an unreadable checkout object without exposing paths or object IDs (%#)', (stderr) => {
    expect(classifyError({ stderr })).toEqual({
      kind: 'unknown',
      message: 'Git 无法读取检出所需的对象，请先补全本地仓库再重试',
      hint: '如果使用了部分克隆，请确认目标分支的文件内容已下载到本地',
    });
  });

  it('does not infer missing objects from a lazy fetch warning alone', () => {
    const stderr = 'warning: lazy fetching disabled; some objects may not be available\nfatal: invalid reference';
    expect(classifyError({ stderr })).toEqual({
      kind: 'unknown',
      message: '操作失败',
      rawStderr: 'warning: lazy fetching disabled; some objects may not be available fatal: invalid reference',
    });
  });

  it('keeps a permission failure ahead of the missing checkout file hint', () => {
    const stderr = 'error: unable to read sha1 file of report.txt (' + 'a'.repeat(40) + ')\nPermission denied';
    expect(classifyError({ stderr }).kind).toBe('permission-denied');
  });

  it('keeps the permission error when access to a promisor remote is denied', () => {
    const stderr = `Permission denied (publickey).\nfatal: could not fetch ${'d'.repeat(40)} from promisor remote`;
    expect(classifyError({ stderr }).kind).toBe('permission-denied');
  });

  it('falls back to unknown with rawStderr when no rule matches', () => {
    const err = classifyError({
      stderr: 'some weird never-seen-before failure xyzzy',
    });
    expect(err.kind).toBe('unknown');
    expect(err.rawStderr).toContain('xyzzy');
    expect(err.hint).toBeUndefined();
  });

  it('order: not-a-git-repo wins over permission-denied when both keywords appear', () => {
    const err = classifyError({
      stderr: 'fatal: not a git repository — permission denied for fallback',
    });
    expect(err.kind).toBe('not-a-git-repo');
  });

  it('order: dubious-ownership wins over permission-denied', () => {
    const err = classifyError({
      stderr: "dubious ownership in repository at '/foo' — permission denied also mentioned",
    });
    expect(err.kind).toBe('dubious-ownership');
  });

  it('truncates very long stderr in unknown rawStderr', () => {
    const big = 'x'.repeat(10000);
    const err = classifyError({ stderr: big });
    expect(err.kind).toBe('unknown');
    expect(err.rawStderr!.length).toBeLessThanOrEqual(200);
  });

  it('classifies unreadable or missing git objects with a redacted summary and hint', () => {
    const err = classifyError({
      exitCode: 255,
      stderr: 'fatal: unable to read sha1 file of /Users/alice/repo/src/app.ts token=secret123',
    });
    expect(err.kind).toBe('unknown');
    expect(err.message).toContain('对象');
    expect(err.hint).toBeTruthy();
    expect(err.rawStderr).toContain('fatal: unable to read sha1 file');
    expect(err.rawStderr).not.toContain('/Users/alice/repo/src/app.ts');
    expect(err.rawStderr).not.toContain('secret123');
  });

  it('classifies missing object errors (bad object / missing blob)', () => {
    for (const stderr of ['fatal: bad object HEAD', 'error: missing blob 0123456789abcdef']) {
      const err = classifyError({ stderr });
      expect(err.kind).toBe('unknown');
      expect(err.message).toContain('对象');
      expect(err.hint).toBeTruthy();
      expect(err.rawStderr).toContain(stderr);
    }
  });

  it('classifies checkout timeouts via timedOut flag or stderr message', () => {
    const byFlag = classifyError({ timedOut: true, stderr: 'timed out after 120000ms; process tree terminated' });
    expect(byFlag.kind).toBe('unknown');
    expect(byFlag.message).toContain('超时');
    expect(byFlag.hint).toBeTruthy();
    expect(byFlag.rawStderr).toContain('timed out after 120000ms');

    const byDeadline = classifyError({ stderr: 'Git operation deadline exceeded' });
    expect(byDeadline.kind).toBe('unknown');
    expect(byDeadline.message).toContain('超时');
    expect(byDeadline.hint).toBeTruthy();
    expect(byDeadline.rawStderr).toContain('Git operation deadline exceeded');
  });

  it.each([
    '/private/Client Records/Payroll April.xlsx',
    '/secret.txt',
    'C:\\Client Records\\Payroll April.xlsx',
  ])('redacts the full local path in an object read failure', (localPath) => {
    const err = classifyError({ stderr: `fatal: unable to read sha1 file of ${localPath}` });

    expect(err.rawStderr).toBe('fatal: unable to read sha1 file of <path>');
  });

  it('redacts local paths, URL credentials, and truncates cause.message fallback in rawStderr', () => {
    const err = classifyError({
      stderr: 'fatal: fetch failed from https://alice:ghp_secret@example.com/org/repo.git at /Users/alice/repo',
    });
    expect(err.rawStderr).toBe('fatal: fetch failed from https://[REDACTED]@example.com/org/repo.git at <path>');
    expect(err.rawStderr).not.toContain('ghp_secret');
    expect(err.rawStderr).not.toContain('alice:ghp_secret');
    expect(err.rawStderr).not.toContain('/Users/alice/repo');

    const fromCause = classifyError({
      cause: new Error(`boom at /Users/alice/repo token=abc123 ${'y'.repeat(400)}`),
    });
    expect(fromCause.rawStderr!.length).toBeLessThanOrEqual(200);
    expect(fromCause.rawStderr).not.toContain('/Users/alice/repo');
    expect(fromCause.rawStderr).not.toContain('abc123');
  });

  it('preserves URLs, trailing error reasons, git refs, and multiline fatal lines while redacting paths', () => {
    expect(
      classifyError({
        stderr: "fatal: unable to access 'https://example.com/org/repo.git/': Could not resolve host: example.com",
      }).rawStderr,
    ).toBe("fatal: unable to access 'https://example.com/org/repo.git/': Could not resolve host: example.com");

    expect(
      classifyError({
        stderr: "Preparing worktree (new branch 'feature/foo/bar')\nfatal: unable to read sha1 file of app.ts",
      }).rawStderr,
    ).toBe("Preparing worktree (new branch 'feature/foo/bar') fatal: unable to read sha1 file of app.ts");

    expect(
      classifyError({
        stderr: 'fatal: unable to read sha1 file of /private/Client Records/Payroll April.xlsx\nfatal: checkout failed',
      }).rawStderr,
    ).toBe('fatal: unable to read sha1 file of <path> fatal: checkout failed');

    expect(
      classifyError({
        stderr: "fatal: cannot create directory at '/Users/alice/my repo/foo': Permission denied",
      }).kind,
    ).toBe('permission-denied');
    expect(
      sanitizeWorktreeErrorSummary("fatal: cannot create directory at '/Users/alice/my repo/foo': Permission denied"),
    ).toBe("fatal: cannot create directory at '<path>': Permission denied");

    expect(
      sanitizeWorktreeErrorSummary('fatal: unable to read sha1 file of /Users/alice/my repo/foo: No such file or directory'),
    ).toBe('fatal: unable to read sha1 file of <path>: No such file or directory');

    expect(
      sanitizeWorktreeErrorSummary("fatal: unable to access 'file:///Users/alice/my repo': Couldn't open file"),
    ).toBe("fatal: unable to access '<path>': Couldn't open file");

    expect(
      classifyError({
        stderr: 'fatal: bad object refs/heads/feature/my-branch',
      }).rawStderr,
    ).toBe('fatal: bad object refs/heads/feature/my-branch');
  });

  it('preserves built-in error hints through sanitizeWorktreeErrorSummary', () => {
    const hints = [
      classifyError({ cause: { code: 'ENOENT', syscall: 'spawn git' } }).hint,
      classifyError({ stderr: 'Smudge error: Error downloading object from git-lfs' }).hint,
      classifyError({ cause: { code: 'EACCES' }, stderr: '' }).hint,
    ];
    for (const hint of hints) {
      expect(hint).toBeTruthy();
      expect(sanitizeWorktreeErrorSummary(hint!)).toBe(hint);
    }
  });
});
