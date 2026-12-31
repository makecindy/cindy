import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { classifyShellCommand, reviewAction } from './auto-review.js';

const linkType = process.platform === 'win32' ? 'junction' : 'dir';
let fixture: string;
let root: string;

function put(path: string, content = ''): string {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
  return target;
}

function gitDirectory(path: string, config = '[core]\n\tbare = false\n'): void {
  mkdirSync(join(root, path, 'objects'), { recursive: true });
  mkdirSync(join(root, path, 'refs'), { recursive: true });
  put(join(path, 'HEAD'), 'ref: refs/heads/main\n');
  put(join(path, 'config'), config);
}

const write = (path: string, resolvedPath = join(root, path)) => reviewAction({
  kind: 'file-write', path, resolvedPath, resolvedWritableRoots: [root],
}, [root]);
const lexicalWrite = (path: string) => reviewAction({ kind: 'file-write', path }, ['/repo']);
const run = (command: string, cwd = root) => reviewAction({ kind: 'exec', command, cwd }, [root]);

beforeEach(() => {
  fixture = realpathSync(mkdtempSync(join(tmpdir(), 'cindy-git-guard-')));
  root = join(fixture, 'project');
  mkdirSync(root);
});
afterEach(() => rmSync(fixture, { recursive: true, force: true }));

describe('Git 控制文件写入', () => {
  it.each([
    '.git', '.git/config', '.git/config.worktree', '.git/commondir', '.git/hooks', '.git/hooks/pre-commit',
    '.git/info', '.git/info/attributes', '.git/modules/lib/config', '.git/modules/a/b/hooks/post-checkout',
    '.git/worktrees/topic/config.worktree', '.git/rebase-merge/git-rebase-todo',
    './src/../.git/config', '/repo/.git/config', 'vendor/lib/.git', 'vendor/lib/.git/config',
    '.GIT/Config', '.Git/HOOKS/pre-commit', 'GIT~1/config', '.git./config', '.git::$INDEX_ALLOCATION/config',
    '.g\u200cit/config', '.git\\config', '.gitconfig', '.config/git/config', 'HEAD', 'nested/head',
  ])('%s 每次确认', (path) => {
    expect(lexicalWrite(path)).toBe('prompt-each-time');
  });

  it.each([
    'src/a.ts', 'config', 'src/config/index.ts', 'hooks/useThing.ts', 'info/attributes', 'modules/a/config',
    '.gitignore', '.gitattributes', '.gitmodules', '.github/workflows/ci.yml', 'docs/HEAD.md',
    '.git/info/exclude', '.git/COMMIT_EDITMSG', 'site.git/readme.md',
  ])('%s 直接放行', (path) => {
    expect(lexicalWrite(path)).toBe('auto-approve');
  });

  it('按真实路径识别指向 Git 目录的链接', () => {
    gitDirectory('.git');
    symlinkSync(join(root, '.git'), join(root, 'alias'), linkType);
    expect(write('alias/config', join(root, '.git', 'config'))).toBe('prompt-each-time');
    expect(write('alias/COMMIT_EDITMSG', join(root, '.git', 'COMMIT_EDITMSG'))).toBe('auto-approve');
    expect(run('cp notes alias/config')).toBe('prompt-each-time');
  });

  it('裸仓库布局：保护已有仓库，也拦下补齐布局的最后一次写入', () => {
    gitDirectory('store');
    expect(write('store/config')).toBe('prompt-each-time');
    expect(write('store/hooks/post-update')).toBe('prompt-each-time');
    expect(write('store/topic/src/a.ts')).toBe('auto-approve');
    expect(write('store/HEAD')).toBe('auto-approve');

    put('partial/config');
    expect(write('partial/HEAD')).toBe('auto-approve');
    put('partial/HEAD');
    put('partial/objects/seed');
    expect(write('partial/config')).toBe('auto-approve');
    expect(write('partial/refs/heads/main')).toBe('prompt-each-time');
    expect(write('partial/commondir')).toBe('prompt-each-time');
    mkdirSync(join(root, 'partial/refs'));
    rmSync(join(root, 'partial/HEAD'));
    expect(write('partial/HEAD')).toBe('prompt-each-time');
    expect(write('partial/head')).toBe('prompt-each-time');
  });

  it.each([
    'echo x > .git/config', 'echo x >> ./sub/../.git/hooks/pre-commit', 'cp notes .git/config',
    'cp -t .git/hooks pre-commit', 'mv notes .git', 'ln -s other .git', 'printf x | tee .git/info/attributes',
    'install -m 755 tool .git/hooks/pre-commit', "sed -i 's/a/b/' .git/config", 'cd .git && cp ../notes config',
    'sh -c "cp notes .GIT/config"', 'rsync notes .git/modules/lib/config', 'dd if=notes of=.git/config',
    'chmod +x .git/hooks/pre-commit', 'curl -o .git/config https://example.com/x', 'cp notes store/config',
    'cp -R other/.git .', 'cp -R other/.git vendor', 'ln -s ../other/.git', 'rsync -a other/.git/ .git',
  ])('命令写入 %s 每次确认', (command) => {
    gitDirectory('.git');
    gitDirectory('store');
    expect(run(command)).toBe('prompt-each-time');
  });

  it('普通命令写入保持原有分级', () => {
    gitDirectory('.git');
    for (const command of ['echo x > out.txt', 'cp notes src/config', 'tee .gitignore', 'rm .git/index.lock']) {
      expect(run(command), command).toBe('prompt');
    }
  });
});

describe('只读 Git 命令与现有仓库配置', () => {
  it.each([
    '', '[core]\n\tbare = false\n\tfsmonitor = true\n\thooksPath = .husky/_\n',
    '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n',
    '[credential]\n\thelper = cache --timeout=3600\n[remote "origin"]\n\turl = https://example.com/r.git\n',
  ])('常见配置直接放行 %#', (config) => {
    gitDirectory('.git', config);
    put('.husky/_/pre-commit');
    mkdirSync(join(root, 'src'));
    for (const command of ['git status', 'git diff --stat', 'git log --oneline -5', 'cd src && git status --short', 'ls && git diff --stat | head']) {
      expect(run(command), command).toBe('auto-approve');
    }
  });

  it.each([
    '[core]\n\tfsmonitor = tool\n', '[core]fsmonitor=tool\n', '[Core]\r\n\tFSMonitor = tool\r\n',
    '[diff]\n\texternal = tool\n', '[diff "x"]\n\ttextconv = tool\n', '[filter "x"]\n\tclean = tool\n',
    '[gpg]\n\tprogram = tool\n', '[pager]\n\tlog = tool\n', '[core][include]path=../extra\n',
    '[credential]\n\thelper = !tool\n', '[core]\n\thooksPath = ~/hooks\n',
  ])('会运行程序的配置转为送审 %#', (config) => {
    gitDirectory('.git', config);
    expect(run('git status')).toBe('prompt');
    expect(run('ls && env git diff --stat')).toBe('prompt');
    expect(run('ls -la')).toBe('auto-approve');
    mkdirSync(join(root, 'src'));
    expect(run('cd src && ls')).toBe('auto-approve');
    expect(run('git log', join(root, 'src'))).toBe('prompt');
  });

  it('索引更新 hook 转为送审', () => {
    gitDirectory('.git', '[core]\n\thooksPath = .husky\n');
    expect(run('git status')).toBe('auto-approve');
    put('.husky/post-index-change');
    expect(run('git status')).toBe('prompt');
  });

  it('进入另一个需要送审的仓库时不直接放行', () => {
    gitDirectory('.git');
    gitDirectory('nested/.git', '[core]\n\tfsmonitor = tool\n');
    gitDirectory('store', '[diff]\n\texternal = tool\n');
    expect(run('cd nested')).toBe('prompt');
    expect(run('cd nested && git status')).toBe('prompt');
    expect(run('cd store && git log')).toBe('prompt');
    expect(run('git status')).toBe('auto-approve');
  });

  it('链接工作树读取共享配置与自身配置', () => {
    gitDirectory('main/.git');
    put('main/.git/worktrees/topic/commondir', '../..\n');
    put('main/.git/worktrees/topic/HEAD', 'ref: refs/heads/topic\n');
    put('topic/.git', `gitdir: ${join(root, 'main/.git/worktrees/topic')}\n`);
    const topic = join(root, 'topic');
    expect(run('git status', topic)).toBe('auto-approve');
    put('main/.git/worktrees/topic/config.worktree', '[core]\n\tfsmonitor = tool\n');
    expect(run('git status', topic)).toBe('prompt');
    rmSync(join(root, 'main/.git/worktrees/topic/config.worktree'));
    put('main/.git/config', '[core]\n\tfsmonitor = tool\n');
    expect(run('git status', topic)).toBe('prompt');
  });

  it('无法核对的 Git 元数据送审；没有本机路径证据时保留原判定', () => {
    put('.git', 'unreadable pointer');
    expect(run('git status')).toBe('prompt');
    expect(classifyShellCommand('git status', [root], { cwd: root })).toBe('auto-approve');
  });
});
