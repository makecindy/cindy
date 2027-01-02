import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

import {
  applyWorktreeIncludeFile,
  copyWorktreeIncludeFiles,
  listChangedWorktreeIncludeFiles,
  parseWorktreeIncludePatterns,
  _internal,
} from '../worktree/includePatternsEngine';

const { globToRegex, listAllFiles, gitignoreMatcher } = _internal;

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

describe('parseWorktreeIncludePatterns', () => {
  it('returns empty for empty / whitespace input', () => {
    expect(parseWorktreeIncludePatterns('')).toEqual([]);
    expect(parseWorktreeIncludePatterns('   \n  \n')).toEqual([]);
  });

  it('skips # comments and blank lines', () => {
    const content = `# top comment
.env

# group 2
.env.local
  # indented comment
  .vscode/settings.json
`;
    const out = parseWorktreeIncludePatterns(content);
    expect(out).toEqual(['.env', '.env.local', '.vscode/settings.json']);
  });

  it('dedupes repeated patterns', () => {
    const content = '.env\n.env\n.env.local\n.env\n';
    expect(parseWorktreeIncludePatterns(content)).toEqual(['.env', '.env.local']);
  });

  it('preserves glob patterns verbatim', () => {
    const content = '*.env\n**/secrets/*.json\nbuild/**\n';
    expect(parseWorktreeIncludePatterns(content)).toEqual([
      '*.env',
      '**/secrets/*.json',
      'build/**',
    ]);
  });
});

describe('globToRegex', () => {
  it('* matches single segment, not /', () => {
    const re = globToRegex('*.env');
    expect(re.test('.env')).toBe(true);
    expect(re.test('foo.env')).toBe(true);
    expect(re.test('sub/.env')).toBe(false);
  });

  it('** matches across slashes', () => {
    const re = globToRegex('**/secrets.json');
    expect(re.test('secrets.json')).toBe(true);
    expect(re.test('a/secrets.json')).toBe(true);
    expect(re.test('a/b/c/secrets.json')).toBe(true);
  });

  it('? matches single char (not /)', () => {
    const re = globToRegex('a?c');
    expect(re.test('abc')).toBe(true);
    expect(re.test('axc')).toBe(true);
    expect(re.test('a/c')).toBe(false);
    expect(re.test('abbc')).toBe(false);
  });

  it('escapes regex meta characters in literal segments', () => {
    const re = globToRegex('a.b+c');
    expect(re.test('a.b+c')).toBe(true);
    expect(re.test('aXb+c')).toBe(false);
  });

  it('build/** matches everything under build/', () => {
    const re = globToRegex('build/**');
    expect(re.test('build/')).toBe(true);
    expect(re.test('build/foo')).toBe(true);
    expect(re.test('build/foo/bar.js')).toBe(true);
    expect(re.test('source/build/foo')).toBe(false);
  });
});

describe('gitignoreMatcher (.worktreeinclude)', () => {
  it('matches a slash-less pattern at any depth', () => {
    const matches = gitignoreMatcher(['.env']);
    expect(matches('.env')).toBe(true);
    expect(matches('apps/web/.env')).toBe(true);
    expect(matches('.env.local')).toBe(false);
  });

  it('anchors patterns that contain a slash to the repo root', () => {
    expect(gitignoreMatcher(['/.env'])('apps/.env')).toBe(false);
    expect(gitignoreMatcher(['/.env'])('.env')).toBe(true);
    const matches = gitignoreMatcher(['config/*.json']);
    expect(matches('config/local.json')).toBe(true);
    expect(matches('apps/config/local.json')).toBe(false);
  });

  it('selects every file under a matched directory', () => {
    const dirOnly = gitignoreMatcher(['.vscode/']);
    expect(dirOnly('.vscode/settings.json')).toBe(true);
    expect(dirOnly('apps/.vscode/a/b.json')).toBe(true);
    expect(dirOnly('.vscode')).toBe(false);
    expect(gitignoreMatcher(['secrets'])('secrets/key.pem')).toBe(true);
  });

  it('lets a later negation override an earlier match', () => {
    const matches = gitignoreMatcher(['.env*', '!.env.example']);
    expect(matches('.env.local')).toBe(true);
    expect(matches('.env.example')).toBe(false);
    expect(gitignoreMatcher(['!.env.example', '.env*'])('.env.example')).toBe(true);
  });

  it('treats a lone /** as everything under the repo root', () => {
    const matches = gitignoreMatcher(['/**', '!*.log']);
    expect(matches('.env')).toBe(true);
    expect(matches('apps/web/.env')).toBe(true);
    expect(matches('apps/debug.log')).toBe(false);
  });

  it('only lets a whole-segment ** cross directories', () => {
    const embedded = gitignoreMatcher(['secret**.json']);
    expect(embedded('secret-a.json')).toBe(true);
    expect(embedded('apps/secret-a.json')).toBe(true);
    expect(embedded('secret/private/key.json')).toBe(false);
    const middle = gitignoreMatcher(['a/**/b.txt']);
    expect(middle('a/b.txt')).toBe(true);
    expect(middle('a/x/y/b.txt')).toBe(true);
    expect(middle('c/a/b.txt')).toBe(false);
    const leading = gitignoreMatcher(['**/local/*.json']);
    expect(leading('local/a.json')).toBe(true);
    expect(leading('apps/web/local/a.json')).toBe(true);
    expect(leading('apps/web/local/x/a.json')).toBe(false);
  });

  it('selects only directory contents for a trailing /**', () => {
    const matches = gitignoreMatcher(['config/**']);
    expect(matches('config/local.json')).toBe(true);
    expect(matches('config/a/b.json')).toBe(true);
    expect(matches('config')).toBe(false);
    expect(matches('apps/config/local.json')).toBe(false);
  });
});

describe('applyWorktreeIncludeFile', () => {
  let tmpRoot: string;
  let baseRepo: string;
  let worktreePath: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-include-apply-'));
    baseRepo = path.join(tmpRoot, 'repo');
    worktreePath = path.join(tmpRoot, 'worktree');
    fs.mkdirSync(path.join(baseRepo, 'apps', 'web'), { recursive: true });
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(baseRepo, '.env'), 'ROOT=1\n');
    fs.writeFileSync(path.join(baseRepo, 'apps', 'web', '.env'), 'WEB=1\n');
    fs.writeFileSync(path.join(baseRepo, 'local.json'), '{}');
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const copied = async () =>
    (await applyWorktreeIncludeFile(baseRepo, worktreePath))
      .filter((r) => r.status === 'copied')
      .map((r) => r.relpath)
      .sort();

  it('reads Claude Code .worktreeinclude with .gitignore semantics', async () => {
    fs.writeFileSync(path.join(baseRepo, '.worktreeinclude'), '.env\n');

    await expect(copied()).resolves.toEqual(['.env', 'apps/web/.env']);
    expect(fs.readFileSync(path.join(worktreePath, 'apps', 'web', '.env'), 'utf8')).toBe('WEB=1\n');
  });

  it('keeps repeated .worktreeinclude rules so a later rule re-includes a file', async () => {
    fs.writeFileSync(path.join(baseRepo, '.worktreeinclude'), '/.env\n!/.env\n/.env\n');

    await expect(copied()).resolves.toEqual(['.env']);
  });

  it('keeps .xdtworktreeinclude root-relative and merges both files', async () => {
    fs.writeFileSync(path.join(baseRepo, '.xdtworktreeinclude'), '.env\n');
    await expect(copied()).resolves.toEqual(['.env']);

    fs.writeFileSync(path.join(baseRepo, '.worktreeinclude'), 'local.json\n');
    await expect(copied()).resolves.toEqual(['.env', 'local.json']);
  });

  it('does not write through a symlinked directory that leads outside the worktree', async () => {
    const outside = path.join(tmpRoot, 'outside');
    fs.mkdirSync(outside);
    fs.mkdirSync(path.join(baseRepo, 'config'));
    fs.writeFileSync(path.join(baseRepo, 'config', 'local.env'), 'SECRET=1\n');
    fs.symlinkSync(outside, path.join(worktreePath, 'config'), 'junction');
    fs.writeFileSync(path.join(baseRepo, '.worktreeinclude'), 'config/**\n');

    await expect(applyWorktreeIncludeFile(baseRepo, worktreePath)).resolves.toEqual([
      { relpath: 'config/local.env', status: 'skipped-outside' },
    ]);
    expect(fs.existsSync(path.join(outside, 'local.env'))).toBe(false);
  });

  it('reports files changed under .worktreeinclude rules as dirty', async () => {
    fs.writeFileSync(path.join(baseRepo, '.worktreeinclude'), '.env\n');
    await applyWorktreeIncludeFile(baseRepo, worktreePath);
    fs.writeFileSync(path.join(worktreePath, 'apps', 'web', '.env'), 'WEB=2\n');

    await expect(listChangedWorktreeIncludeFiles(baseRepo, worktreePath)).resolves.toEqual([
      { relpath: 'apps/web/.env', reason: 'content-differs' },
    ]);
  });
});

describe('listAllFiles', () => {
  let tmpRoot: string;

  beforeAll(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-list-'));
    fs.writeFileSync(path.join(tmpRoot, '.env'), 'A=1');
    fs.writeFileSync(path.join(tmpRoot, 'README.md'), '# hi');
    fs.mkdirSync(path.join(tmpRoot, 'src'));
    fs.writeFileSync(path.join(tmpRoot, 'src', 'index.ts'), 'export {};');
    fs.mkdirSync(path.join(tmpRoot, 'node_modules', 'foo'), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'node_modules', 'foo', 'pkg.json'), '{}');
    fs.mkdirSync(path.join(tmpRoot, '.git', 'objects'), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, '.git', 'HEAD'), 'ref: refs/heads/main');
    fs.mkdirSync(path.join(tmpRoot, '.xdt-worktrees', 'leaf'), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, '.xdt-worktrees', 'leaf', 'x.txt'), 'x');
    fs.mkdirSync(path.join(tmpRoot, '.cindy-worktrees', 'leaf'), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, '.cindy-worktrees', 'leaf', 'x.txt'), 'x');
  });

  afterAll(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('returns top-level + subdir files, with / separators', () => {
    const all = listAllFiles(tmpRoot);
    expect(all).toContain('.env');
    expect(all).toContain('README.md');
    expect(all).toContain('src/index.ts');
  });

  it('skips top-level node_modules / .git / current and legacy worktree subtrees', () => {
    const all = listAllFiles(tmpRoot);
    expect(all.find((f) => f.startsWith('node_modules/'))).toBeUndefined();
    expect(all.find((f) => f.startsWith('.git/'))).toBeUndefined();
    expect(all.find((f) => f.startsWith('.xdt-worktrees/'))).toBeUndefined();
    expect(all.find((f) => f.startsWith('.cindy-worktrees/'))).toBeUndefined();
  });
});

describe('listChangedWorktreeIncludeFiles', () => {
  let tmpRoot: string;
  let baseRepo: string;
  let worktreePath: string;

  beforeAll(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-include-dirty-'));
    baseRepo = path.join(tmpRoot, 'repo');
    worktreePath = path.join(tmpRoot, 'repo', '.cindy-worktrees', 'leaf');
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(baseRepo, '.xdtworktreeinclude'), '.env\n');
    fs.writeFileSync(path.join(baseRepo, '.env'), 'A=1\n');
  });

  afterAll(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('returns empty when included local files match the base copy', async () => {
    fs.writeFileSync(path.join(worktreePath, '.env'), 'A=1\n');

    await expect(listChangedWorktreeIncludeFiles(baseRepo, worktreePath)).resolves.toEqual([]);
  });

  it('reports included local files changed inside the worktree', async () => {
    fs.writeFileSync(path.join(worktreePath, '.env'), 'A=2\n');

    await expect(listChangedWorktreeIncludeFiles(baseRepo, worktreePath)).resolves.toEqual([
      { relpath: '.env', reason: 'content-differs' },
    ]);
  });

  it('reports worktree-only include files missing from base (dest-only)', async () => {
    fs.writeFileSync(path.join(baseRepo, '.xdtworktreeinclude'), '.env\nsecret.txt\n');
    fs.writeFileSync(path.join(worktreePath, '.env'), 'A=1\n');
    fs.writeFileSync(path.join(worktreePath, 'secret.txt'), 'token\n');
    try {
      await expect(listChangedWorktreeIncludeFiles(baseRepo, worktreePath)).resolves.toEqual([
        { relpath: 'secret.txt', reason: 'dest-only' },
      ]);
    } finally {
      fs.rmSync(path.join(worktreePath, 'secret.txt'), { force: true });
      fs.writeFileSync(path.join(baseRepo, '.xdtworktreeinclude'), '.env\n');
    }
  });

  it('does not report a worktree-only file that is tracked on the worktree branch', async () => {
    const gitRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-include-tracked-'));
    const repo = path.join(gitRoot, 'repo');
    const worktree = path.join(gitRoot, 'worktree');
    fs.mkdirSync(repo, { recursive: true });
    try {
      git(repo, 'init');
      git(repo, 'config', 'user.name', 'XDMaker Test');
      git(repo, 'config', 'user.email', 'test@xdmaker.local');
      fs.writeFileSync(path.join(repo, '.xdtworktreeinclude'), 'branch-only.txt\n');
      git(repo, 'add', '.xdtworktreeinclude');
      git(repo, 'commit', '-m', 'init');
      git(repo, 'worktree', 'add', '-b', 'feature', worktree);
      fs.writeFileSync(path.join(worktree, 'branch-only.txt'), 'committed\n');
      git(worktree, 'add', 'branch-only.txt');
      git(worktree, 'commit', '-m', 'add branch-only include file');

      await expect(listChangedWorktreeIncludeFiles(repo, worktree)).resolves.toEqual([]);
    } finally {
      fs.rmSync(gitRoot, { recursive: true, force: true });
    }
  });
});

describe('include files tracked on the worktree branch', () => {
  it('neither overwrites nor reports a file the target branch already tracks', async () => {
    const gitRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-include-branch-'));
    const repo = path.join(gitRoot, 'repo');
    const worktree = path.join(gitRoot, 'worktree');
    fs.mkdirSync(repo, { recursive: true });
    try {
      git(repo, 'init');
      git(repo, 'config', 'user.name', 'XDMaker Test');
      git(repo, 'config', 'user.email', 'test@xdmaker.local');
      fs.writeFileSync(path.join(repo, '.worktreeinclude'), 'local.json\n');
      git(repo, 'add', '.worktreeinclude');
      git(repo, 'commit', '-m', 'init');
      git(repo, 'branch', 'feature');
      git(repo, 'worktree', 'add', worktree, 'feature');
      fs.writeFileSync(path.join(worktree, 'local.json'), '{"branch":true}');
      git(worktree, 'add', 'local.json');
      git(worktree, 'commit', '-m', 'track local.json on feature');
      fs.writeFileSync(path.join(repo, 'local.json'), '{"base":true}');

      await expect(applyWorktreeIncludeFile(repo, worktree)).resolves.toEqual([
        { relpath: 'local.json', status: 'skipped-tracked' },
      ]);
      expect(fs.readFileSync(path.join(worktree, 'local.json'), 'utf8')).toBe('{"branch":true}');
      await expect(listChangedWorktreeIncludeFiles(repo, worktree)).resolves.toEqual([]);
    } finally {
      fs.rmSync(gitRoot, { recursive: true, force: true });
    }
  });
});

describe('include files under a path the target branch tracks', () => {
  it('skips files beneath a tracked symlink before checkout has written it', async () => {
    const gitRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-include-link-'));
    const repo = path.join(gitRoot, 'repo');
    const worktree = path.join(gitRoot, 'worktree');
    fs.mkdirSync(repo, { recursive: true });
    try {
      git(repo, 'init');
      git(repo, 'config', 'user.name', 'XDMaker Test');
      git(repo, 'config', 'user.email', 'test@xdmaker.local');
      fs.writeFileSync(path.join(repo, '.worktreeinclude'), 'config/**\n');
      git(repo, 'add', '.worktreeinclude');
      git(repo, 'commit', '-m', 'init');
      const run = (args: string[], input?: string, env?: NodeJS.ProcessEnv): string =>
        execFileSync('git', args, { cwd: repo, input, env: { ...process.env, ...env } })
          .toString()
          .trim();
      const indexEnv = { GIT_INDEX_FILE: path.join(gitRoot, 'feature.index') };
      const blob = run(['hash-object', '-w', '--stdin'], '../outside');
      run(['read-tree', 'HEAD'], undefined, indexEnv);
      run(['update-index', '--add', '--cacheinfo', `120000,${blob},config`], undefined, indexEnv);
      const tree = run(['write-tree'], undefined, indexEnv);
      const commit = run(['commit-tree', tree, '-p', 'HEAD', '-m', 'track config as a symlink']);
      git(repo, 'branch', 'feature', commit);
      fs.mkdirSync(path.join(repo, 'config'));
      fs.writeFileSync(path.join(repo, 'config', 'local.env'), 'A=1\n');
      git(repo, 'worktree', 'add', '--no-checkout', worktree, 'feature');

      await expect(applyWorktreeIncludeFile(repo, worktree)).resolves.toEqual([
        { relpath: 'config/local.env', status: 'skipped-tracked' },
      ]);
      expect(fs.existsSync(path.join(worktree, 'config'))).toBe(false);
    } finally {
      fs.rmSync(gitRoot, { recursive: true, force: true });
    }
  });
});

describe('include files that are an ancestor of a path the target branch tracks', () => {
  it('skips a file whose name the target branch needs as a directory', async () => {
    const gitRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-include-ancestor-'));
    const repo = path.join(gitRoot, 'repo');
    const worktree = path.join(gitRoot, 'worktree');
    fs.mkdirSync(repo, { recursive: true });
    try {
      git(repo, 'init');
      git(repo, 'config', 'user.name', 'XDMaker Test');
      git(repo, 'config', 'user.email', 'test@xdmaker.local');
      fs.writeFileSync(path.join(repo, '.worktreeinclude'), '/config\n');
      git(repo, 'add', '.worktreeinclude');
      git(repo, 'commit', '-m', 'init');
      git(repo, 'branch', 'feature');
      git(repo, 'worktree', 'add', worktree, 'feature');
      fs.mkdirSync(path.join(worktree, 'config'));
      fs.writeFileSync(path.join(worktree, 'config', 'settings.json'), '{}');
      git(worktree, 'add', 'config/settings.json');
      git(worktree, 'commit', '-m', 'track config/settings.json');
      git(repo, 'worktree', 'remove', '--force', worktree);
      fs.writeFileSync(path.join(repo, 'config'), 'LOCAL=1\n');
      git(repo, 'worktree', 'add', '--no-checkout', worktree, 'feature');

      await expect(applyWorktreeIncludeFile(repo, worktree)).resolves.toEqual([
        { relpath: 'config', status: 'skipped-tracked' },
      ]);
      expect(fs.existsSync(path.join(worktree, 'config'))).toBe(false);
    } finally {
      fs.rmSync(gitRoot, { recursive: true, force: true });
    }
  });
});

describe('copyWorktreeIncludeFiles restore mode', () => {
  let tmpRoot: string;
  let baseRepo: string;
  let worktreePath: string;

  beforeAll(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-include-restore-'));
    baseRepo = path.join(tmpRoot, 'repo');
    worktreePath = path.join(tmpRoot, 'worktree');
    fs.mkdirSync(baseRepo, { recursive: true });
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(baseRepo, '.env'), 'BASE=1\n');
  });

  afterAll(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('preserves a file restored from a dirty snapshot instead of overwriting it', async () => {
    fs.writeFileSync(path.join(worktreePath, '.env'), 'SNAPSHOT=1\n');

    await expect(
      copyWorktreeIncludeFiles(baseRepo, worktreePath, ['.env'], {
        overwriteExisting: false,
      }),
    ).resolves.toEqual([{ relpath: '.env', status: 'skipped-existing' }]);
    expect(fs.readFileSync(path.join(worktreePath, '.env'), 'utf8')).toBe('SNAPSHOT=1\n');
  });
});

describe('includePatternsEngine directory pruning and streaming comparison', () => {
  it('prunes unrelated subdirectories for anchored glob and gitignore rules', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-include-prune-'));
    const repo = path.join(tmpRoot, 'repo');
    const wt = path.join(tmpRoot, 'wt');
    try {
      fs.mkdirSync(path.join(repo, 'config', 'nested'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'packages', 'app', 'node_modules', 'dep'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'apps', 'web', 'secrets'), { recursive: true });
      fs.mkdirSync(wt, { recursive: true });
      fs.writeFileSync(path.join(repo, '.env'), 'ROOT=1\n');
      fs.writeFileSync(path.join(repo, 'config', 'local.json'), '{"ok":true}\n');
      fs.writeFileSync(path.join(repo, 'config', 'nested', 'deep.json'), '{"skip":true}\n');
      fs.writeFileSync(path.join(repo, 'packages', 'app', 'node_modules', 'dep', 'a.js'), 'x');
      fs.writeFileSync(path.join(repo, 'apps', 'web', 'secrets', 'token.txt'), 'tok');
      fs.writeFileSync(path.join(repo, '.xdtworktreeinclude'), '.env\nconfig/*.json\n');
      fs.writeFileSync(path.join(repo, '.worktreeinclude'), 'apps/*/secrets/**\n');

      const visitedDirs: string[] = [];
      const originalReaddir = fs.promises.readdir.bind(fs.promises);
      const spy = vi.spyOn(fs.promises, 'readdir').mockImplementation(((target, opts) => {
        visitedDirs.push(path.relative(repo, String(target)).split(path.sep).join('/'));
        return originalReaddir(target, opts as never);
      }) as typeof fs.promises.readdir);
      try {
        const copied = (await applyWorktreeIncludeFile(repo, wt))
          .filter((r) => r.status === 'copied')
          .map((r) => r.relpath)
          .sort();
        expect(copied).toEqual(['.env', 'apps/web/secrets/token.txt', 'config/local.json']);
        expect(visitedDirs).not.toContain('packages');
        expect(visitedDirs).not.toContain('config/nested');
      } finally {
        spy.mockRestore();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('compares multi-chunk files accurately past 64 KiB boundaries without readFileSync', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-include-chunk-'));
    const repo = path.join(tmpRoot, 'repo');
    const wt = path.join(tmpRoot, 'wt');
    try {
      fs.mkdirSync(repo, { recursive: true });
      fs.mkdirSync(wt, { recursive: true });
      fs.writeFileSync(path.join(repo, '.xdtworktreeinclude'), 'large.bin\nempty.bin\nexact64k.bin\n');
      const payload = Buffer.alloc(160 * 1024, 0x61);
      const exact64k = Buffer.alloc(64 * 1024, 0x7a);
      fs.writeFileSync(path.join(repo, 'large.bin'), payload);
      fs.writeFileSync(path.join(repo, 'empty.bin'), Buffer.alloc(0));
      fs.writeFileSync(path.join(repo, 'exact64k.bin'), exact64k);
      await applyWorktreeIncludeFile(repo, wt);

      let maxReadLength = 0;
      let readCalls = 0;
      const origOpen = fs.promises.open.bind(fs.promises);
      const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
      const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (target, flags, mode) => {
        const handle = await origOpen(target, flags, mode);
        const origRead = handle.read.bind(handle);
        handle.read = ((...args: unknown[]) => {
          if (typeof args[2] === 'number') {
            maxReadLength = Math.max(maxReadLength, args[2]);
          }
          readCalls += 1;
          return (origRead as (...inner: unknown[]) => unknown)(...args);
        }) as typeof handle.read;
        return handle;
      });
      try {
        await expect(listChangedWorktreeIncludeFiles(repo, wt)).resolves.toEqual([]);
        expect(readFileSyncSpy).not.toHaveBeenCalled();
        expect(maxReadLength).toBeGreaterThan(0);
        expect(maxReadLength).toBeLessThanOrEqual(65_536);
        expect(readCalls).toBeGreaterThanOrEqual(6);
      } finally {
        openSpy.mockRestore();
        readFileSyncSpy.mockRestore();
      }

      const modified = Buffer.from(payload);
      modified[modified.length - 1] = 0x62;
      fs.writeFileSync(path.join(wt, 'large.bin'), modified);
      const modifiedExact = Buffer.from(exact64k);
      modifiedExact[modifiedExact.length - 1] = 0x79;
      fs.writeFileSync(path.join(wt, 'exact64k.bin'), modifiedExact);
      const dirty = await listChangedWorktreeIncludeFiles(repo, wt);
      expect(dirty.sort((a, b) => a.relpath.localeCompare(b.relpath))).toEqual([
        { relpath: 'exact64k.bin', reason: 'content-differs' },
        { relpath: 'large.bin', reason: 'content-differs' },
      ]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('handles short reads and closes the first handle when opening the second file fails', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-include-shortread-'));
    const repo = path.join(tmpRoot, 'repo');
    const wt = path.join(tmpRoot, 'wt');
    try {
      fs.mkdirSync(repo, { recursive: true });
      fs.mkdirSync(wt, { recursive: true });
      fs.writeFileSync(path.join(repo, '.xdtworktreeinclude'), 'short.bin\n');
      const data = Buffer.alloc(8 * 1024, 0x33);
      fs.writeFileSync(path.join(repo, 'short.bin'), data);
      fs.writeFileSync(path.join(wt, 'short.bin'), data);

      const origOpen = fs.promises.open.bind(fs.promises);
      let shortReadCalls = 0;
      const shortOpenSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (target, flags, mode) => {
        const handle = await origOpen(target, flags, mode);
        const origRead = handle.read.bind(handle);
        handle.read = ((buffer: Buffer, offset: number, length: number, position: number | null) => {
          shortReadCalls += 1;
          return origRead(buffer, offset, Math.min(length, 1_024), position);
        }) as typeof handle.read;
        return handle;
      });
      try {
        await expect(listChangedWorktreeIncludeFiles(repo, wt)).resolves.toEqual([]);
        expect(shortReadCalls).toBeGreaterThanOrEqual(16);

        const changed = Buffer.from(data);
        changed[7_000] = 0x44;
        fs.writeFileSync(path.join(wt, 'short.bin'), changed);
        await expect(listChangedWorktreeIncludeFiles(repo, wt)).resolves.toEqual([
          { relpath: 'short.bin', reason: 'content-differs' },
        ]);
      } finally {
        shortOpenSpy.mockRestore();
      }

      let openCount = 0;
      let firstCloseCalls = 0;
      const failSecondOpenSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (target, flags, mode) => {
        openCount += 1;
        if (openCount === 2) {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        }
        const handle = await origOpen(target, flags, mode);
        const origClose = handle.close.bind(handle);
        handle.close = (() => {
          firstCloseCalls += 1;
          return origClose();
        }) as typeof handle.close;
        return handle;
      });
      try {
        await expect(listChangedWorktreeIncludeFiles(repo, wt)).rejects.toThrow('permission denied');
        expect(firstCloseCalls).toBe(1);
      } finally {
        failSecondOpenSpy.mockRestore();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('does not over-prune non-whole-segment ** globs or complex gitignore rules', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-include-starstar-'));
    const repo = path.join(tmpRoot, 'repo');
    const wt = path.join(tmpRoot, 'wt');
    try {
      fs.mkdirSync(path.join(repo, 'ab'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'a', 'sub', 'xb'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'ax'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'root', 'ab'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'other'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'secrets', 'public'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'secrets', 'private'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'deep', 'nested'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'config', '{dev,prod}'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'envs', '[a]'), { recursive: true });
      fs.mkdirSync(wt, { recursive: true });

      fs.writeFileSync(path.join(repo, 'ab', 'c.txt'), 'ab\n');
      fs.writeFileSync(path.join(repo, 'a', 'sub', 'xb', 'c.txt'), 'sub\n');
      fs.writeFileSync(path.join(repo, 'ax', 'd.txt'), 'ax\n');
      fs.writeFileSync(path.join(repo, 'root', 'ab', 'e.txt'), 'root-ab\n');
      fs.writeFileSync(path.join(repo, 'other', 'skip.txt'), 'skip\n');
      fs.writeFileSync(path.join(repo, 'secrets', 'private', 'k.txt'), 'priv\n');
      fs.writeFileSync(path.join(repo, 'secrets', 'public', 'drop.txt'), 'drop\n');
      fs.writeFileSync(path.join(repo, 'secrets', 'public', 'keep.txt'), 'keep\n');
      fs.writeFileSync(path.join(repo, 'deep', 'nested', 'app.secret'), 'sec\n');
      fs.writeFileSync(path.join(repo, 'config', '{dev,prod}', 'app.env'), 'brace\n');
      fs.writeFileSync(path.join(repo, 'envs', '[a]', 'local.env'), 'bracket\n');

      const copiedGlob = (
        await copyWorktreeIncludeFiles(repo, wt, ['a/**b/c.txt', 'a/***/d.txt', 'root/a/**/**b/e.txt'])
      )
        .filter((r) => r.status === 'copied')
        .map((r) => r.relpath)
        .sort();
      expect(copiedGlob).toEqual(['a/sub/xb/c.txt', 'ab/c.txt', 'ax/d.txt', 'root/ab/e.txt']);

      const wt2 = path.join(tmpRoot, 'wt2');
      fs.mkdirSync(wt2, { recursive: true });
      fs.writeFileSync(
        path.join(repo, '.worktreeinclude'),
        [
          'secrets/**',
          '!secrets/public/**',
          'secrets/public/keep.txt',
          '*.secret',
          'config/{dev,prod}/app.env',
          'envs/[a]/local.env',
        ].join('\n') + '\n',
      );
      const copiedGitignore = (await applyWorktreeIncludeFile(repo, wt2))
        .filter((r) => r.status === 'copied')
        .map((r) => r.relpath)
        .sort();
      expect(copiedGitignore).toEqual([
        'config/{dev,prod}/app.env',
        'deep/nested/app.secret',
        'envs/[a]/local.env',
        'secrets/private/k.txt',
        'secrets/public/keep.txt',
      ]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rechecks assertWriteAllowed after async mkdir and lstat without copying revoked files', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-include-auth-file-'));
    const repo = path.join(tmpRoot, 'repo');
    const wt = path.join(tmpRoot, 'wt');
    try {
      fs.mkdirSync(path.join(repo, 'nested'), { recursive: true });
      fs.mkdirSync(wt, { recursive: true });
      fs.writeFileSync(path.join(repo, 'nested', 'first.env'), 'A=1\n');
      fs.writeFileSync(path.join(repo, 'nested', 'second.env'), 'B=2\n');

      let allowed = true;
      const origMkdir = fs.promises.mkdir.bind(fs.promises);
      const mkdirSpy = vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (...args) => {
        const res = await origMkdir(...args);
        allowed = false;
        return res;
      });
      const copySpy = vi.spyOn(fs.promises, 'copyFile');
      try {
        await expect(
          copyWorktreeIncludeFiles(repo, wt, ['nested/*.env'], {
            assertWriteAllowed: () => {
              if (!allowed) throw new Error('account switched');
            },
          }),
        ).rejects.toThrow('account switched');
        expect(copySpy).not.toHaveBeenCalled();
        expect(fs.existsSync(path.join(wt, 'nested', 'first.env'))).toBe(false);
        expect(fs.existsSync(path.join(wt, 'nested', 'second.env'))).toBe(false);
      } finally {
        mkdirSpy.mockRestore();
        copySpy.mockRestore();
      }

      const wt2 = path.join(tmpRoot, 'wt2');
      fs.mkdirSync(wt2, { recursive: true });
      let allowedAfterLstat = true;
      const destFirst = path.join(wt2, 'nested', 'first.env');
      const origLstat = fs.promises.lstat.bind(fs.promises);
      const lstatSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation(async (target, opts) => {
        if (String(target) === destFirst) {
          allowedAfterLstat = false;
        }
        return origLstat(target, opts as never);
      });
      const mkdirSpy2 = vi.spyOn(fs.promises, 'mkdir');
      try {
        await expect(
          copyWorktreeIncludeFiles(repo, wt2, ['nested/first.env'], {
            overwriteExisting: false,
            assertWriteAllowed: () => {
              if (!allowedAfterLstat) throw new Error('revoked during lstat');
            },
          }),
        ).rejects.toThrow('revoked during lstat');
        expect(mkdirSpy2).not.toHaveBeenCalled();
        expect(fs.existsSync(destFirst)).toBe(false);
      } finally {
        lstatSpy.mockRestore();
        mkdirSpy2.mockRestore();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rechecks assertWriteAllowed after async readlink and unlink for symlink entries', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-include-auth-link-'));
    const repo = path.join(tmpRoot, 'repo');
    const wt = path.join(tmpRoot, 'wt');
    try {
      fs.mkdirSync(path.join(repo, 'links'), { recursive: true });
      fs.mkdirSync(path.join(wt, 'links'), { recursive: true });
      const srcLink = path.join(repo, 'links', 'current.env');
      const destLink = path.join(wt, 'links', 'current.env');
      fs.writeFileSync(path.join(repo, 'links', 'target.env'), 'SECRET=1\n');
      fs.writeFileSync(destLink, 'PREEXISTING=1\n');

      let realSymlink = true;
      try {
        fs.symlinkSync('target.env', srcLink);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
        realSymlink = false;
        fs.writeFileSync(srcLink, 'placeholder\n');
      }

      const mockSymlinkLstatIfNeeded = () => {
        if (realSymlink) return undefined;
        const origLstat = fs.promises.lstat.bind(fs.promises);
        return vi.spyOn(fs.promises, 'lstat').mockImplementation(async (target, opts) => {
          const stat = await origLstat(target, opts as never);
          if (String(target) === srcLink) {
            return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
              isSymbolicLink: () => true,
              isFile: () => false,
            });
          }
          return stat;
        });
      };

      const lstatSpy1 = mockSymlinkLstatIfNeeded();
      const origReadlink = fs.promises.readlink.bind(fs.promises);
      let allowedAfterReadlink = true;
      const readlinkSpy = vi.spyOn(fs.promises, 'readlink').mockImplementation(async (target, opts) => {
        const res = realSymlink ? await origReadlink(target, opts as never) : 'target.env';
        allowedAfterReadlink = false;
        return res as never;
      });
      const unlinkSpy = vi.spyOn(fs.promises, 'unlink');
      const symlinkSpy = vi.spyOn(fs.promises, 'symlink');
      try {
        await expect(
          copyWorktreeIncludeFiles(repo, wt, ['links/current.env'], {
            assertWriteAllowed: () => {
              if (!allowedAfterReadlink) throw new Error('revoked during readlink');
            },
          }),
        ).rejects.toThrow('revoked during readlink');
        expect(unlinkSpy).not.toHaveBeenCalled();
        expect(symlinkSpy).not.toHaveBeenCalled();
        expect(fs.readFileSync(destLink, 'utf8')).toBe('PREEXISTING=1\n');
      } finally {
        lstatSpy1?.mockRestore();
        readlinkSpy.mockRestore();
        unlinkSpy.mockRestore();
        symlinkSpy.mockRestore();
      }

      const lstatSpy2 = mockSymlinkLstatIfNeeded();
      const readlinkSpy2 = realSymlink
        ? undefined
        : vi.spyOn(fs.promises, 'readlink').mockResolvedValue('target.env' as never);
      const origUnlink = fs.promises.unlink.bind(fs.promises);
      let allowedAfterUnlink = true;
      const unlinkSpy2 = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (target) => {
        await origUnlink(target);
        allowedAfterUnlink = false;
      });
      const symlinkSpy2 = vi.spyOn(fs.promises, 'symlink');
      try {
        await expect(
          copyWorktreeIncludeFiles(repo, wt, ['links/current.env'], {
            assertWriteAllowed: () => {
              if (!allowedAfterUnlink) throw new Error('revoked during unlink');
            },
          }),
        ).rejects.toThrow('revoked during unlink');
        expect(symlinkSpy2).not.toHaveBeenCalled();
        expect(fs.existsSync(destLink)).toBe(false);
      } finally {
        lstatSpy2?.mockRestore();
        readlinkSpy2?.mockRestore();
        unlinkSpy2.mockRestore();
        symlinkSpy2.mockRestore();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('preserves files created concurrently during async mkdir when overwriteExisting is false', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-include-no-clobber-'));
    const repo = path.join(tmpRoot, 'repo');
    const wt = path.join(tmpRoot, 'wt');
    try {
      fs.mkdirSync(path.join(repo, 'nested'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'links'), { recursive: true });
      fs.mkdirSync(wt, { recursive: true });
      fs.writeFileSync(path.join(repo, 'nested', 'app.env'), 'FROM_BASE=1\n');
      fs.writeFileSync(path.join(repo, 'links', 'target.env'), 'TARGET=1\n');
      const srcLink = path.join(repo, 'links', 'current.env');
      let realSymlink = true;
      try {
        fs.symlinkSync('target.env', srcLink);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
        realSymlink = false;
        fs.writeFileSync(srcLink, 'placeholder\n');
      }

      const destFile = path.join(wt, 'nested', 'app.env');
      const origMkdir = fs.promises.mkdir.bind(fs.promises);
      const mkdirSpy1 = vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (...args) => {
        const res = await origMkdir(...args);
        fs.writeFileSync(destFile, 'PROTECTED_FILE=1\n');
        return res;
      });
      try {
        await expect(
          copyWorktreeIncludeFiles(repo, wt, ['nested/app.env'], { overwriteExisting: false }),
        ).resolves.toEqual([{ relpath: 'nested/app.env', status: 'skipped-existing' }]);
        expect(fs.readFileSync(destFile, 'utf8')).toBe('PROTECTED_FILE=1\n');
      } finally {
        mkdirSpy1.mockRestore();
      }

      const destLink = path.join(wt, 'links', 'current.env');
      const lstatSpy = realSymlink
        ? undefined
        : (() => {
            const origLstat = fs.promises.lstat.bind(fs.promises);
            return vi.spyOn(fs.promises, 'lstat').mockImplementation(async (target, opts) => {
              const stat = await origLstat(target, opts as never);
              if (String(target) === srcLink) {
                return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
                  isSymbolicLink: () => true,
                  isFile: () => false,
                });
              }
              return stat;
            });
          })();
      const readlinkSpy = realSymlink
        ? undefined
        : vi.spyOn(fs.promises, 'readlink').mockResolvedValue('target.env' as never);
      const mkdirSpy2 = vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (...args) => {
        const res = await origMkdir(...args);
        fs.writeFileSync(destLink, 'PROTECTED_LINK=1\n');
        return res;
      });
      const unlinkSpy = vi.spyOn(fs.promises, 'unlink');
      try {
        await expect(
          copyWorktreeIncludeFiles(repo, wt, ['links/current.env'], { overwriteExisting: false }),
        ).resolves.toEqual([{ relpath: 'links/current.env', status: 'skipped-existing' }]);
        expect(unlinkSpy).not.toHaveBeenCalled();
        expect(fs.readFileSync(destLink, 'utf8')).toBe('PROTECTED_LINK=1\n');
      } finally {
        lstatSpy?.mockRestore();
        readlinkSpy?.mockRestore();
        mkdirSpy2.mockRestore();
        unlinkSpy.mockRestore();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('copies and diffs included files when the destination root is the filesystem root', async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-include-fs-root-')));
    const baseRepo = path.join(tmpRoot, 'repo');
    const destSubdir = path.join(tmpRoot, 'dest');
    const fsRoot = path.parse(destSubdir).root;
    const targetFile = path.join(destSubdir, 'app.env');
    const rel = path.relative(fsRoot, targetFile).split(path.sep).join('/');
    try {
      fs.mkdirSync(path.dirname(path.join(baseRepo, rel)), { recursive: true });
      fs.mkdirSync(destSubdir, { recursive: true });
      fs.writeFileSync(path.join(baseRepo, rel), 'ROOT_OK=1\n');
      fs.writeFileSync(path.join(baseRepo, '.xdtworktreeinclude'), `${rel}\n`);

      await expect(copyWorktreeIncludeFiles(baseRepo, fsRoot, [rel])).resolves.toEqual([
        { relpath: rel, status: 'copied' },
      ]);
      expect(fs.readFileSync(targetFile, 'utf8')).toBe('ROOT_OK=1\n');
      await expect(listChangedWorktreeIncludeFiles(baseRepo, fsRoot)).resolves.toEqual([]);

      fs.writeFileSync(targetFile, 'ROOT_OK=2\n');
      await expect(listChangedWorktreeIncludeFiles(baseRepo, fsRoot)).resolves.toEqual([
        { relpath: rel, reason: 'content-differs' },
      ]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('non-ASCII tracked files via git ls-files -z', () => {
  it('protects non-ASCII tracked files in the base index and avoids false dest-only entries', async () => {
    const gitRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-include-nonascii-'));
    const repo = path.join(gitRoot, 'repo');
    const worktree = path.join(gitRoot, 'worktree');
    fs.mkdirSync(repo, { recursive: true });
    try {
      git(repo, 'init');
      git(repo, 'config', 'user.name', 'XDMaker Test');
      git(repo, 'config', 'user.email', 'test@xdmaker.local');
      fs.writeFileSync(path.join(repo, '.worktreeinclude'), '说明.txt\n配置.txt\n');
      git(repo, 'add', '.worktreeinclude');
      git(repo, 'commit', '-m', 'init');
      git(repo, 'worktree', 'add', '-b', 'feature', worktree);
      fs.writeFileSync(path.join(worktree, '说明.txt'), 'BRANCH_CN\n');
      git(worktree, 'add', '说明.txt');
      git(worktree, 'commit', '-m', 'track non-ascii file on branch');
      fs.writeFileSync(path.join(repo, '配置.txt'), 'BASE_STAGED_CN\n');
      git(repo, 'add', '配置.txt');

      await expect(applyWorktreeIncludeFile(repo, worktree)).resolves.toEqual([
        { relpath: '配置.txt', status: 'skipped-tracked' },
      ]);
      expect(fs.existsSync(path.join(worktree, '配置.txt'))).toBe(false);
      await expect(listChangedWorktreeIncludeFiles(repo, worktree)).resolves.toEqual([]);
    } finally {
      fs.rmSync(gitRoot, { recursive: true, force: true });
    }
  });
});
