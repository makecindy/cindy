import path from 'node:path';

import { describe, it, expect, vi } from 'vitest';

vi.mock('electron-store', () => ({ default: class {} }));

import type { GitHeadInfo } from '../git-context/headReader';
import {
  collectTouchedDirs,
  extractDirCandidate,
  extractLeadingCdDir,
  findLiveLinkedWorktree,
  posixDriveToWin32,
  resolveSessionGitDir,
  resolveWorkerInheritedDirectory,
  type ResolveSessionGitDirDeps,
} from '../git-context/sessionDirResolver';

function toolUse(toolName: string, input: Record<string, unknown>): string {
  return JSON.stringify({ toolUseId: 'x', toolName, input });
}

const branchHead = (branch: string): GitHeadInfo => ({ kind: 'branch', branch, shortSha: null });

describe('extractDirCandidate', () => {
  it('Codex exec:取绝对 cwd', () => {
    expect(
      extractDirCandidate(toolUse('exec', { command: 'git status', cwd: '/Users/x/wt-a' })),
    ).toBe('/Users/x/wt-a');
  });

  it('cc 编辑类:Edit/Write/MultiEdit/NotebookEdit 取 file_path 的 dirname', () => {
    for (const name of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']) {
      expect(extractDirCandidate(toolUse(name, { file_path: '/Users/x/wt-a/src/y.ts' }))).toBe(
        path.dirname('/Users/x/wt-a/src/y.ts'),
      );
    }
  });

  it('Read 不算「在此工作」→ null', () => {
    expect(extractDirCandidate(toolUse('Read', { file_path: '/Users/x/wt-a/src/y.ts' }))).toBeNull();
  });

  it('cwd 只认 toolName==="exec":非 exec 工具带 cwd 字段 → null', () => {
    expect(extractDirCandidate(toolUse('some_future_tool', { cwd: '/Users/x/wt-a' }))).toBeNull();
    expect(extractDirCandidate(toolUse('exec', { command: 'ls', cwd: '/Users/x/wt-a' }))).toBe(
      '/Users/x/wt-a',
    );
  });

  it('普通 Bash(无 cwd)→ null', () => {
    expect(extractDirCandidate(toolUse('Bash', { command: 'ls' }))).toBeNull();
  });

  it.each([
    'cd /Users/x/wt-a && git status',
    "cd '/Users/x/wt-a' && git diff",
    'cd -- "/Users/x/wt-a" && python edit.py',
  ])('Claude Bash reports a literal command directory: %s', (command) => {
    expect(extractDirCandidate(toolUse('Bash', { command }))).toBe('/Users/x/wt-a');
  });

  it('accepts quoted directory spaces without interpreting shell expressions', () => {
    expect(extractDirCandidate(toolUse('Bash', { command: "cd '/Users/x/code tree' && git status" })))
      .toBe('/Users/x/code tree');
    for (const command of [
      'cd "$HOME/wt-a" && git status',
      'cd /Users/$(whoami)/wt-a && git status',
      'cd ../wt-a && git status',
      'echo ok && cd /Users/x/wt-a && git status',
      'cd /Users/x/wt-* && git status',
    ]) expect(extractDirCandidate(toolUse('Bash', { command }))).toBeNull();
  });

  it.each([
    'cd /repo/main && cd ../feature && git diff',
    'cd /repo/main && git status; cd /repo/feature && git diff',
    'cd /repo/main &&\ncd -- /repo/feature && git diff',
    'cd /repo/main && command cd /repo/feature && git diff',
    'cd /repo/main && pushd /repo/feature && git diff',
    'cd /repo/main && popd && git diff',
  ])('does not mistake the first directory for the final one: %s', (command) => {
    expect(extractDirCandidate(toolUse('Bash', { command }))).toBeNull();
  });

  it('相对路径不采纳(cwd / file_path 都要求绝对)→ null', () => {
    expect(extractDirCandidate(toolUse('exec', { command: 'ls', cwd: '../wt-a' }))).toBeNull();
    expect(extractDirCandidate(toolUse('Edit', { file_path: 'src/y.ts' }))).toBeNull();
  });

  it('脏 JSON / 缺 input → null', () => {
    expect(extractDirCandidate('not json')).toBeNull();
    expect(extractDirCandidate('{"toolName":"exec"}')).toBeNull();
  });

  it('远端 POSIX 遥测不按 Windows 控制端转换盘符路径', () => {
    expect(
      extractDirCandidate(toolUse('exec', { command: 'pwd', cwd: '/e/remote/repo' }), 'linux'),
    ).toBe('/e/remote/repo');
    expect(
      extractDirCandidate(toolUse('Edit', { file_path: '/e/remote/repo/src/a.ts' }), 'linux'),
    ).toBe('/e/remote/repo/src');
  });
});

describe('extractLeadingCdDir with Windows drive paths', () => {
  it.each([
    ['double quotes', 'cd "C:\\work\\repo" && git status', 'C:\\work\\repo'],
    ['single quotes', "cd 'C:\\work\\repo' && git status", 'C:\\work\\repo'],
    ['spaces after --', 'cd -- "D:\\code tree\\repo" && git status', 'D:\\code tree\\repo'],
    ['escaped separators', 'cd "C:\\\\work\\\\repo" && git status', 'C:\\work\\repo'],
    ['mixed separators', 'cd "C:\\work/repo" && git status', 'C:\\work\\repo'],
  ])('win32 accepts a quoted path: %s', (_name, command, expected) => {
    expect(extractLeadingCdDir(command, 'win32')).toBe(expected);
    expect(extractDirCandidate(toolUse('Bash', { command }), 'win32')).toBe(expected);
  });

  it('win32 returns the same form as an equivalent Git Bash path', () => {
    expect(extractLeadingCdDir('cd "C:\\work\\repo" && git status', 'win32'))
      .toBe(extractLeadingCdDir('cd /c/work/repo && git status', 'win32'));
  });

  it.each([
    ['unquoted', 'cd C:\\work\\repo && git status'],
    ['UNC in double quotes', 'cd "\\\\server\\share\\repo" && git status'],
    ['UNC in single quotes', "cd '\\\\server\\share\\repo' && git status"],
    ['drive-relative', 'cd "C:repo\\src" && git status'],
    ['rooted without a drive', 'cd "\\work\\repo" && git status'],
    ['escaped closing quote', 'cd "C:\\work\\repo\\" && git status'],
    ['variable', 'cd "C:\\work\\$NAME" && git status'],
    ['command substitution', 'cd "C:\\work\\`whoami`" && git status'],
    ['glob', 'cd "C:\\work\\repo*" && git status'],
    ['later directory switch', 'cd "C:\\work\\repo" && cd ../other && git status'],
  ])('win32 still rejects: %s', (_name, command) => {
    expect(extractLeadingCdDir(command, 'win32')).toBeNull();
  });

  it.each(['linux', 'darwin'] as const)('%s still rejects backslashes', (platform) => {
    expect(extractLeadingCdDir('cd "C:\\work\\repo" && git status', platform)).toBeNull();
    expect(extractLeadingCdDir("cd 'C:\\work\\repo' && git status", platform)).toBeNull();
    expect(extractLeadingCdDir('cd "/work/re\\po" && git status', platform)).toBeNull();
  });
});

describe('posixDriveToWin32', () => {
  it('win32:POSIX 盘符路径转原生 Win32(/e/AIWork/x → E:\\AIWork\\x)', () => {
    expect(posixDriveToWin32('/e/AIWork/xdt-maker/src', 'win32')).toBe('E:\\AIWork\\xdt-maker\\src');
    expect(posixDriveToWin32('/c/Users/me', 'win32')).toBe('C:\\Users\\me');
  });

  it('win32:已是 Win32 路径 / 非盘符 POSIX 路径不动', () => {
    expect(posixDriveToWin32('E:\\AIWork\\x', 'win32')).toBe('E:\\AIWork\\x');
    expect(posixDriveToWin32('/Users/x/wt', 'win32')).toBe('/Users/x/wt');
  });

  it('非 win32:no-op(Mac/Linux POSIX 路径原样)', () => {
    expect(posixDriveToWin32('/e/AIWork/x', 'darwin')).toBe('/e/AIWork/x');
    expect(posixDriveToWin32('/Users/x/wt', 'linux')).toBe('/Users/x/wt');
  });
});

describe('resolveSessionGitDir', () => {
  const FALLBACKS = { fallbackWorktreePath: '/Users/x/app-wt', fallbackWorkingDir: '/Users/x/main' };

  function deps(opts: {
    contents: string[];
    gitDirs: Record<string, string>;
    linkedWorktrees?: string[];
  }): ResolveSessionGitDirDeps {
    return {
      recentToolUseContents: async () => opts.contents,
      probeGitDir: async (dir) =>
        opts.gitDirs[dir] !== undefined ? branchHead(opts.gitDirs[dir]) : null,
      isLinkedWorktree: async (dir) => opts.linkedWorktrees?.includes(dir) ?? false,
    };
  }

  it('uses a Bash-only linked checkout instead of the unchanged task directory', async () => {
    const res = await resolveSessionGitDir(
      { sessionId: 's', fallbackWorktreePath: null, fallbackWorkingDir: '/Users/x/main' },
      deps({
        contents: [toolUse('Bash', { command: 'cd /Users/x/wt-a && git status --short' })],
        gitDirs: { '/Users/x/main': 'main', '/Users/x/wt-a': 'integration' },
      }),
    );
    expect(res).toMatchObject({ workdir: path.resolve('/Users/x/wt-a'), source: 'telemetry', head: branchHead('integration') });
  });

  it('uses the newly selected worktree instead of a valid but stale tool directory', async () => {
    const res = await resolveSessionGitDir(
      { sessionId: 's', fallbackWorktreePath: null, fallbackWorkingDir: '/Users/x/wt-b' },
      deps({
        contents: [toolUse('exec', { command: 'git status', cwd: '/Users/x/wt-a' })],
        gitDirs: { '/Users/x/wt-a': 'fix/old', '/Users/x/wt-b': 'fix/new' },
        linkedWorktrees: ['/Users/x/wt-b'],
      }),
    );
    expect(res).toEqual({
      workdir: path.resolve('/Users/x/wt-b'),
      head: branchHead('fix/new'),
      source: 'worktree',
    });
  });

  it('trusts the selected linked worktree before any tool reports a directory', async () => {
    const res = await resolveSessionGitDir(
      { sessionId: 's', fallbackWorktreePath: null, fallbackWorkingDir: '/Users/x/wt-b' },
      deps({
        contents: [toolUse('Bash', { command: 'git status' })],
        gitDirs: { '/Users/x/wt-b': 'fix/new' },
        linkedWorktrees: ['/Users/x/wt-b'],
      }),
    );
    expect(res).toEqual({
      workdir: path.resolve('/Users/x/wt-b'),
      head: branchHead('fix/new'),
      source: 'worktree',
    });
  });

  it('keeps the app-managed worktree binding when earlier tool-use still points to another checkout', async () => {
    const res = await resolveSessionGitDir(
      { sessionId: 's', fallbackWorktreePath: '/Users/x/app-wt', fallbackWorkingDir: '/Users/x/main' },
      deps({
        contents: [toolUse('exec', { command: 'git status', cwd: '/Users/x/wt-a' })],
        gitDirs: { '/Users/x/wt-a': 'fix/old', '/Users/x/app-wt': 'fix/current' },
        linkedWorktrees: ['/Users/x/app-wt'],
      }),
    );
    expect(res).toEqual({
      workdir: path.resolve('/Users/x/app-wt'),
      head: branchHead('fix/current'),
      source: 'worktree',
    });
  });

  it('ignores a recycled worktree path even when Git can read an ancestor HEAD', async () => {
    const res = await resolveSessionGitDir(
      { sessionId: 's', fallbackWorktreePath: '/Users/x/recycled', fallbackWorkingDir: '/Users/x/main' },
      deps({
        contents: [toolUse('exec', { command: 'git status', cwd: '/Users/x/current' })],
        gitDirs: { '/Users/x/recycled': 'main', '/Users/x/current': 'fix/current' },
        linkedWorktrees: [],
      }),
    );
    expect(res).toMatchObject({ workdir: path.resolve('/Users/x/current'), source: 'telemetry' });
  });

  it('keeps telemetry first for Worker inheritance after the lead enters another checkout', async () => {
    const res = await resolveSessionGitDir(
      { sessionId: 's', fallbackWorktreePath: null, fallbackWorkingDir: '/Users/x/wt-a', preferSelectedWorktree: false },
      deps({
        contents: [toolUse('exec', { command: 'git status', cwd: '/Users/x/wt-b' })],
        gitDirs: { '/Users/x/wt-a': 'fix/recorded', '/Users/x/wt-b': 'fix/current' },
        linkedWorktrees: ['/Users/x/wt-a'],
      }),
    );
    expect(res).toMatchObject({ workdir: path.resolve('/Users/x/wt-b'), source: 'telemetry' });
  });

  it('遥测命中:最近一条候选目录是 git → source=telemetry', async () => {
    const res = await resolveSessionGitDir(
      { sessionId: 's', ...FALLBACKS },
      deps({
        contents: [
          toolUse('exec', { command: 'git status', cwd: '/Users/x/wt-a' }),
          toolUse('exec', { command: 'sed', cwd: '/Users/x/main' }),
        ],
        gitDirs: { '/Users/x/wt-a': 'fix/a', '/Users/x/main': 'main' },
      }),
    );
    expect(res).toEqual({
      workdir: path.resolve('/Users/x/wt-a'),
      head: branchHead('fix/a'),
      source: 'telemetry',
    });
  });

  it('跳过无候选消息(Read)找到最近的编辑目录', async () => {
    const res = await resolveSessionGitDir(
      { sessionId: 's', ...FALLBACKS },
      deps({
        contents: [
          toolUse('Read', { file_path: '/Users/x/wt-a/z.ts' }),
          toolUse('Edit', { file_path: '/Users/x/wt-b/src/y.ts' }),
        ],
        gitDirs: { '/Users/x/wt-b/src': 'feat/b' },
      }),
    );
    expect(res.source).toBe('telemetry');
    expect(res.workdir).toBe(path.resolve('/Users/x/wt-b/src'));
  });

  it('最近候选目录已删(probe null)→ 不往回翻,落 worktree 兜底', async () => {
    const res = await resolveSessionGitDir(
      { sessionId: 's', ...FALLBACKS },
      deps({
        contents: [
          toolUse('exec', { command: 'x', cwd: '/Users/x/wt-gone' }),
          toolUse('exec', { command: 'x', cwd: '/Users/x/main' }),
        ],
        gitDirs: { '/Users/x/main': 'main', '/Users/x/app-wt': 'feat/app' },
        linkedWorktrees: ['/Users/x/app-wt'],
      }),
    );
    expect(res).toEqual({
      workdir: path.resolve('/Users/x/app-wt'),
      head: branchHead('feat/app'),
      source: 'worktree',
    });
  });

  it('无遥测候选 → worktree 兜底', async () => {
    const res = await resolveSessionGitDir(
      { sessionId: 's', ...FALLBACKS },
      deps({
        contents: [toolUse('Read', { file_path: '/Users/x/wt-a/z.ts' })],
        gitDirs: { '/Users/x/app-wt': 'feat/app', '/Users/x/main': 'main' },
        linkedWorktrees: ['/Users/x/app-wt'],
      }),
    );
    expect(res.source).toBe('worktree');
    expect(res.workdir).toBe(path.resolve('/Users/x/app-wt'));
  });

  it('无遥测、无 worktree → working_dir 兜底(低信任)', async () => {
    const res = await resolveSessionGitDir(
      { sessionId: 's', fallbackWorktreePath: null, fallbackWorkingDir: '/Users/x/main' },
      deps({ contents: [], gitDirs: { '/Users/x/main': 'main' } }),
    );
    expect(res).toEqual({
      workdir: path.resolve('/Users/x/main'),
      head: branchHead('main'),
      source: 'workingDir',
    });
  });

  it('全都不可解析 → 空态', async () => {
    const res = await resolveSessionGitDir(
      { sessionId: 's', fallbackWorktreePath: null, fallbackWorkingDir: null },
      deps({ contents: [], gitDirs: {} }),
    );
    expect(res).toEqual({ workdir: null, head: null, source: null });
  });
});

describe('findLiveLinkedWorktree', () => {
  it('skips the latest main checkout and keeps an older live linked worktree', async () => {
    const res = await findLiveLinkedWorktree('s', {
      recentToolUseContents: async () => [
        toolUse('exec', { command: 'git status', cwd: '/Users/x/main' }),
        toolUse('exec', { command: 'git status', cwd: '/Users/x/wt-a' }),
      ],
      resolveLinkedWorktreeRoot: async (dir) =>
        dir === path.resolve('/Users/x/wt-a') ? path.resolve('/Users/x/wt-a') : null,
      probeGitDir: async (dir) =>
        dir === path.resolve('/Users/x/wt-a') ? branchHead('feat/a') : branchHead('main'),
    });
    expect(res).toEqual({
      workdir: path.resolve('/Users/x/wt-a'),
      branch: 'feat/a',
    });
  });

  it('canonicalizes a nested telemetry cwd to the worktree root', async () => {
    const res = await findLiveLinkedWorktree('s', {
      recentToolUseContents: async () => [
        toolUse('exec', { command: 'git status', cwd: '/Users/x/wt-a/src' }),
      ],
      resolveLinkedWorktreeRoot: async (dir) =>
        dir === path.resolve('/Users/x/wt-a/src') ? path.resolve('/Users/x/wt-a') : null,
      probeGitDir: async (dir) =>
        dir === path.resolve('/Users/x/wt-a') ? branchHead('feat/a') : null,
    });
    expect(res).toEqual({
      workdir: path.resolve('/Users/x/wt-a'),
      branch: 'feat/a',
    });
  });

  it('refuses a canonical root that sits outside the authorized account', async () => {
    const probed: string[] = [];
    const res = await findLiveLinkedWorktree('s', {
      recentToolUseContents: async () => [
        toolUse('exec', { command: 'git status', cwd: '/Users/x/wt-outside' }),
        toolUse('exec', { command: 'git status', cwd: '/Users/x/wt-a' }),
      ],
      authorizeDir: async (dir) => dir !== path.resolve('/Users/x/wt-outside'),
      resolveLinkedWorktreeRoot: async (dir) => dir,
      probeGitDir: async (dir) => {
        probed.push(dir);
        return branchHead('feat/a');
      },
    });
    expect(res).toEqual({ workdir: path.resolve('/Users/x/wt-a'), branch: 'feat/a' });
    expect(probed).toEqual([path.resolve('/Users/x/wt-a')]);
  });

  it('looks past many recent checkout dirs to find an older live worktree', async () => {
    const recent = Array.from({ length: 21 }, (_, i) =>
      toolUse('exec', { command: 'git status', cwd: `/Users/x/main/pkg-${i}` }),
    );
    const res = await findLiveLinkedWorktree('s', {
      recentToolUseContents: async () => [
        ...recent,
        toolUse('exec', { command: 'git status', cwd: '/Users/x/wt-a' }),
      ],
      resolveLinkedWorktreeRoot: async (dir) =>
        dir === path.resolve('/Users/x/wt-a') ? path.resolve('/Users/x/wt-a') : null,
      probeGitDir: async (dir) =>
        dir === path.resolve('/Users/x/wt-a') ? branchHead('feat/a') : branchHead('main'),
    });
    expect(res).toEqual({
      workdir: path.resolve('/Users/x/wt-a'),
      branch: 'feat/a',
    });
  });

  it('stops walking candidates once the caller cancels', async () => {
    const controller = new AbortController();
    const visited: string[] = [];
    await expect(findLiveLinkedWorktree('s', {
      recentToolUseContents: async () => [
        toolUse('exec', { command: 'git status', cwd: '/Users/x/wt-a' }),
        toolUse('exec', { command: 'git status', cwd: '/Users/x/wt-b' }),
        toolUse('exec', { command: 'git status', cwd: '/Users/x/wt-c' }),
      ],
      resolveLinkedWorktreeRoot: async (dir) => {
        visited.push(dir);
        controller.abort();
        return null;
      },
      probeGitDir: async (dir) => {
        visited.push(dir);
        return null;
      },
      signal: controller.signal,
    })).rejects.toThrow();
    expect(visited).toEqual([path.resolve('/Users/x/wt-a')]);
  });

  it('clears the candidate when every telemetry worktree is gone', async () => {
    const res = await findLiveLinkedWorktree('s', {
      recentToolUseContents: async () => [
        toolUse('exec', { command: 'git status', cwd: '/Users/x/wt-gone' }),
      ],
      resolveLinkedWorktreeRoot: async () => null,
      probeGitDir: async () => null,
    });
    expect(res).toBeNull();
  });
});

describe('collectTouchedDirs', () => {
  const client = path.resolve('/work/client/.cindy-worktrees/fix');
  const server = path.resolve('/work/server');
  const piRepo = path.resolve('/work/pi-repo');
  const row = (createdAt: number, toolName: string, input: Record<string, unknown>) => ({
    createdAt,
    content: JSON.stringify({ toolName, input }),
  });

  it('separates edited directories from command-only ones across Codex, Claude and Pi', () => {
    const dirs = collectTouchedDirs([
      row(60, 'exec', { cwd: server }),
      row(50, 'file_change', { changes: [{ path: path.join(client, 'src', 'panel.tsx') }, { path: 'relative.ts' }] }),
      row(40, 'edit', { path: path.join(piRepo, 'price.ts'), edits: [] }),
      row(35, 'write', { path: 'relative-to-task.ts', content: '' }),
      row(30, 'bash', { command: 'cd /work/server && git status' }),
      row(20, 'Edit', { file_path: path.join(server, 'limits.ts') }),
      row(10, 'Read', { file_path: path.join(piRepo, 'ignored.ts') }),
    ]);
    expect(dirs).toEqual([
      { dir: server, edited: true, firstSeenAt: 20 },
      { dir: path.join(client, 'src'), edited: true, firstSeenAt: 50 },
      { dir: piRepo, edited: true, firstSeenAt: 40 },
    ]);
  });

  it('records Pi bash and Codex exec directories as command-only', () => {
    const piShellDir = '/work/pi-repo';
    expect(collectTouchedDirs([
      row(2, 'bash', { command: `cd '${piShellDir}' && ls`, timeout: 30 }),
      row(1, 'exec', { cwd: server }),
    ])).toEqual([
      { dir: path.resolve(piShellDir), edited: false, firstSeenAt: 2 },
      { dir: server, edited: false, firstSeenAt: 1 },
    ]);
  });
});

describe('Worker same-repository inheritance', () => {
  const recorded = {directory: '/repo', realDirectory: '/repo', checkoutRoot: '/repo', baseRepo: '/repo', commonDir: '/repo/.git',
    branch: 'main', exists: true, dirty: false, isWorktree: false};
  it('passes telemetry-first mode when the lead has moved from its selected checkout', async () => {
    const infer = vi.fn((input: Parameters<typeof resolveSessionGitDir>[0]) => resolveSessionGitDir(input,
      {
        recentToolUseContents: async () => [toolUse('exec', {command: 'git status', cwd: '/checkout-b'})],
        probeGitDir: async dir => dir === '/checkout-a' || dir === '/checkout-b' ? branchHead('feature') : null,
        isLinkedWorktree: async dir => dir === '/checkout-a',
      }));
    const result = await resolveWorkerInheritedDirectory({id: 'lead', workingDir: '/checkout-a'}, {
      infer,
      probe: async dir => ({...recorded, directory: dir, realDirectory: dir, checkoutRoot: dir,
        commonDir: '/repo/.git', exists: true, isWorktree: true}),
    });
    expect(infer).toHaveBeenCalledWith(expect.objectContaining({preferSelectedWorktree: false}));
    expect(result.directory).toBe(path.resolve('/checkout-b'));
  });
  it.each([
    ['linked checkout', '/repo/.git', true, '/checkout'],
    ['independent clone', '/clone/.git', true, '/repo'],
    ['nested repository', '/repo/nested/.git', true, '/repo'],
    ['deleted checkout', '/repo/.git', false, '/repo'],
    ['non-Git directory', null, true, '/repo'],
  ])('%s selects only a live directory with the same common-dir', async (_name, commonDir, exists, expected) => {
    const result = await resolveWorkerInheritedDirectory({id: 'lead', workingDir: '/repo'}, {
      infer: async () => ({workdir: '/checkout', head: branchHead('feature'), source: 'telemetry'}),
      probe: async directory => directory === '/repo' ? recorded : {...recorded, directory, realDirectory: directory, checkoutRoot: '/checkout', commonDir, exists, isWorktree: true},
    });
    expect(result.directory).toBe(expected);
  });
  it.each([
    ['/repo', '/repo/src', '/repo', true, '/repo'],
    ['/alias/repo', '/repo/src', '/repo', true, '/alias/repo'],
    ['/repo', '/checkout/src', '/checkout', true, '/checkout'],
    ['/repo/apps/web', '/checkout/src', '/checkout', true, '/checkout/apps/web'],
    ['/repo/apps/web', '/checkout/src', '/checkout', false, '/checkout'],
    ['/repo/apps/web', '/repo/lib', '/repo', true, '/repo/apps/web'],
  ])('keeps project scope from %s with telemetry %s (candidate checkout %s, matching subproject exists=%s)', async (rawDirectory, rawTelemetry, rawCheckoutRoot, subprojectExists, expected) => {
    const directory = path.resolve(rawDirectory);
    const telemetry = path.resolve(rawTelemetry);
    const checkoutRoot = path.resolve(rawCheckoutRoot);
    const original = {...recorded, directory, checkoutRoot: path.resolve('/repo'), realDirectory: path.resolve(rawDirectory.replace('/alias', ''))};
    const result = await resolveWorkerInheritedDirectory({id: 'lead', workingDir: directory}, {
      infer: async () => ({workdir: telemetry, head: branchHead('feature'), source: 'telemetry'}),
      probe: async dir => dir === directory ? original : {
        ...recorded, directory: dir, realDirectory: dir, checkoutRoot,
        exists: dir === path.resolve('/checkout/apps/web') ? subprojectExists : true,
        isWorktree: checkoutRoot === path.resolve('/checkout'),
      },
    });
    expect(result.directory).toBe(path.resolve(expected));
    if (checkoutRoot === path.resolve('/repo')) expect(result).toBe(original);
  });
  it('preserves the recorded directory without telemetry or a Git identity', async () => {
    const infer = vi.fn(async () => ({workdir: null, head: null, source: null} as const));
    const result = await resolveWorkerInheritedDirectory({id: 'lead', workingDir: '/repo'}, {
      infer, probe: async () => ({...recorded, commonDir: null}),
    });
    expect(result.directory).toBe('/repo');
  });
});
