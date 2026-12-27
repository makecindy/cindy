import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { isSafeAutomaticRebase } from '../rebaseSafety';

function repository() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-rebase-'));
  const file = (name: string) => path.join(cwd, name);
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Cindy Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgSign=false', ...args,
  ], {
    cwd, encoding: 'utf8', stdio: 'pipe',
    env: { ...process.env, GIT_CONFIG_GLOBAL: file('empty-gitconfig'), GIT_CONFIG_NOSYSTEM: '1' },
  });
  const add = (name: string, content: string) => {
    fs.writeFileSync(file(name), content);
    git('add', '-f', '--', name);
  };
  return { cwd, git, file, add };
}

it.for([
  { name: 'tracked lowercase sibling', tracked: 'config.json', incoming: 'Config.json', safe: false },
  { name: 'tracked uppercase sibling', tracked: 'Config.json', incoming: 'config.json', safe: false },
  { name: 'tracked sibling and differently cased rule', tracked: 'config.json', incoming: 'Config.json', pattern: 'config.json', safe: false },
  { name: 'case-sensitive index', tracked: 'config.json', incoming: 'Config.json', safe: false, exact: true },
  { name: 'only the incoming path is tracked locally', incoming: 'config.json', safe: true, localAdd: true },
  { name: 'tracked path with ignored case variant', incoming: 'config.json', other: 'Config.json', localAdd: true, exact: true, safe: false },
  { name: 'ignore pattern differs in case', incoming: 'Config.json', safe: false, pattern: 'config.json' },
  { name: 'untracked file at the exact incoming path', incoming: 'Config.json', pattern: '*.tmp', safe: false },
  { name: 'ignored symlink', incoming: 'config.json', safe: false, link: true },
  { name: 'only the other spelling exists on disk', incoming: 'config.json', safe: true, other: 'Config.json' },
])('automatic rebase with $name', async (scenario, { skip }) => {
  const { cwd, git, file, add } = repository();
  const { tracked, incoming, safe, exact, localAdd, pattern, link, other } = scenario;
  try {
    if (tracked || other) {
      fs.writeFileSync(file('case-probe'), '');
      if (fs.existsSync(file('CASE-PROBE'))) skip('requires a case-sensitive filesystem');
      fs.unlinkSync(file('case-probe'));
    }
    git('init', '-q', '-b', 'local');
    git('config', 'core.ignorecase', 'false');
    add('.gitignore', (pattern ?? other ?? incoming) + '\n');
    if (tracked) add(tracked, 'tracked');
    git('commit', '-qm', 'base');
    git('switch', '-qc', 'upstream');
    add(incoming, 'upstream');
    git('commit', '-qm', 'upstream addition');
    git('switch', '-q', 'local');
    add('local.txt', 'local change');
    if (localAdd) add(incoming, 'upstream');
    git('commit', '-qm', 'local change');
    const ignoreCase = String(!exact);
    git('config', 'core.ignorecase', ignoreCase);
    const local = file(other ?? incoming);
    if (link) {
      fs.writeFileSync(file('target'), 'private');
      try {
        fs.symlinkSync('target', local, 'file');
      } catch (error) {
        if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') skip('requires permission to create symlinks');
        throw error;
      }
    } else if (!localAdd || other) {
      fs.writeFileSync(local, 'private');
    }
    const head = git('rev-parse', 'HEAD');
    const allowed = await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => git(...args));
    expect(allowed).toBe(safe);
    expect(git('config', '--local', 'core.ignorecase').trim()).toBe(ignoreCase);
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(fs.readFileSync(local, 'utf8')).toBe(localAdd && !other ? 'upstream' : 'private');
    if (tracked) expect(fs.readFileSync(file(tracked), 'utf8')).toBe('tracked');
    if (link) expect(fs.lstatSync(local).isSymbolicLink()).toBe(true);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it.for(['fifo', 'socket'].flatMap(kind =>
  ['target', 'ancestor', 'child'].flatMap(position =>
    [false, true].map(ignored => ({ kind, position, ignored }))),
))('blocks a $kind at the $position of a rebase replacement (ignored: $ignored)', async ({ kind, position, ignored }, { skip }) => {
  if (process.platform === 'win32') skip('requires POSIX mkfifo and filesystem Unix sockets');
  const { cwd, git, file, add } = repository();
  const node = position === 'child' ? 'a/node' : 'a';
  const server = kind === 'socket' ? createServer() : undefined;
  try {
    git('init', '-q', '-b', 'local');
    add('.gitignore', ignored ? `/${node}\n` : '*.unused\n');
    git('commit', '-qm', 'base');
    git('switch', '-qc', 'upstream');
    if (position === 'ancestor') fs.mkdirSync(file('a'));
    add(position === 'ancestor' ? 'a/file' : 'a', 'upstream');
    git('commit', '-qm', 'upstream addition');
    git('switch', '-q', 'local');
    add('local.txt', 'local change');
    git('commit', '-qm', 'local change');
    if (position === 'child') fs.mkdirSync(file('a'));
    if (server) {
      server.listen(file(node));
      await once(server, 'listening');
    } else {
      execFileSync('mkfifo', [file(node)]);
    }
    const head = git('rev-parse', 'HEAD');
    const allowed = await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => git(...args));
    expect(allowed).toBe(false);
    expect(git('rev-parse', 'HEAD')).toBe(head);
    const stat = fs.lstatSync(file(node));
    expect(server ? stat.isSocket() : stat.isFIFO()).toBe(true);
  } finally {
    if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it.for([
  { name: 'Git metadata without HEAD', entry: '.git/objects/aa/object', safe: false },
  { name: 'nested Git metadata', entry: 'a/b/.git/config', safe: false },
  { name: 'a Git pointer file', entry: '.git', safe: false },
  { name: 'only empty directories', entry: 'a/b/', safe: true },
  { name: 'only tracked files', entry: 'a/kept.txt', tracked: true, safe: true },
].flatMap(scenario => [false, true].map(ignored => ({ ...scenario, ignored }))))(
  'automatic rebase replacing a directory with $name (ignored: $ignored)',
  async ({ entry, tracked, safe, ignored }) => {
    const { cwd, git, file, add } = repository();
    const local = 'target/' + entry;
    const create = () => fs.mkdirSync(file(entry.endsWith('/') ? local : path.posix.dirname(local)), { recursive: true });
    try {
      git('init', '-q', '-b', 'local');
      add('.gitignore', (ignored ? 'target' : 'unrelated') + '\n');
      if (tracked) {
        create();
        add(local, 'private');
      }
      git('commit', '-qm', 'base');
      git('switch', '-qc', 'upstream');
      if (tracked) git('rm', '-rq', 'target');
      add('target', 'upstream');
      git('commit', '-qm', 'upstream addition');
      git('switch', '-q', 'local');
      add('local.txt', 'local change');
      git('commit', '-qm', 'local change');
      if (!tracked) {
        create();
        if (!entry.endsWith('/')) fs.writeFileSync(file(local), 'private');
      }
      const allowed = await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => git(...args));
      expect(allowed).toBe(safe);
      if (allowed) {
        git('rebase', '--no-autostash', 'upstream');
        expect(fs.readFileSync(file('target'), 'utf8')).toBe('upstream');
      } else {
        expect(fs.readFileSync(file(local), 'utf8')).toBe('private');
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  },
);

it.runIf(process.platform === 'win32').for([
  { incoming: 'target', metadata: '.git' },
  { incoming: 'target/nested', metadata: 'nested/.git' },
])(
  'automatic rebase keeps Git metadata behind a junction when upstream adds $incoming',
  async ({ incoming, metadata }) => {
    const { cwd, git, file, add } = repository();
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-rebase-external-'));
    const kept = path.join(external, metadata, 'objects', 'aa', 'object');
    try {
      git('init', '-q', '-b', 'local');
      add('.gitignore', 'unrelated\n');
      git('commit', '-qm', 'base');
      git('switch', '-qc', 'upstream');
      fs.mkdirSync(path.dirname(file(incoming)), { recursive: true });
      add(incoming, 'upstream');
      git('commit', '-qm', 'upstream addition');
      git('switch', '-q', 'local');
      add('local.txt', 'local change');
      git('commit', '-qm', 'local change');
      fs.mkdirSync(path.dirname(kept), { recursive: true });
      fs.writeFileSync(kept, 'private');
      fs.symlinkSync(external, file('target'), 'junction');
      const allowed = await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => git(...args));
      if (allowed) git('rebase', '--no-autostash', 'upstream');
      expect(fs.existsSync(kept)).toBe(true);
      expect(allowed).toBe(false);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(external, { recursive: true, force: true });
    }
  },
);

it.for([
  { name: 'an edit to a file changed upstream', remote: 'config.json', safe: false },
  { name: 'an edit neither side can reach', safe: false },
  { name: 'an unedited file changed upstream', remote: 'config.json', disk: 'base\n', safe: true },
  { name: 'an unedited file with CRLF line endings', remote: 'config.json', disk: 'base\r\n', safe: true },
  { name: 'a file missing from disk', remote: 'config.json', disk: null, safe: true },
].flatMap(scenario => ['assume-unchanged', 'skip-worktree'].map(flag => ({ ...scenario, flag }))))(
  'automatic rebase with $flag hiding $name',
  async ({ remote, disk, safe, flag }) => {
    const { cwd, git, file, add } = repository();
    try {
      git('init', '-q', '-b', 'local');
      git('config', 'core.autocrlf', 'false');
      add('.gitignore', 'config.json\n');
      add('config.json', 'base\n');
      git('commit', '-qm', 'base');
      git('switch', '-qc', 'upstream');
      add(remote ?? 'remote.txt', 'changed\n');
      git('commit', '-qm', 'upstream change');
      git('switch', '-q', 'local');
      add('local.txt', 'changed\n');
      git('commit', '-qm', 'local change');
      git('update-index', `--${flag}`, 'config.json');
      if (disk === null) fs.unlinkSync(file('config.json'));
      else fs.writeFileSync(file('config.json'), disk ?? 'private\n');
      expect(git('status', '--porcelain')).toBe('');
      const allowed = await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => git(...args));
      expect(allowed).toBe(safe || flag === 'skip-worktree');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  },
);

it.for([
  { name: 'its directory replaced by a file', replaced: 'conf/app', safe: false },
  { name: 'a higher directory replaced by a file', replaced: 'conf', safe: false },
  { name: 'its directory deleted', removed: 'conf/app', safe: true },
  { name: 'every directory above it deleted', removed: 'conf', safe: true },
])('automatic rebase with an assume-unchanged file and $name', async ({ replaced, removed, safe }) => {
  const { cwd, git, file, add } = repository();
  try {
    git('init', '-q', '-b', 'local');
    add('.gitignore', 'conf\n');
    fs.mkdirSync(file('conf/app'), { recursive: true });
    add('conf/app/config.json', 'base\n');
    git('commit', '-qm', 'base');
    git('switch', '-qc', 'upstream');
    add('remote.txt', 'changed\n');
    git('commit', '-qm', 'upstream change');
    git('switch', '-q', 'local');
    add('local.txt', 'changed\n');
    git('commit', '-qm', 'local change');
    git('update-index', '--assume-unchanged', 'conf/app/config.json');
    fs.rmSync(file((replaced ?? removed)!), { recursive: true });
    if (replaced) fs.writeFileSync(file(replaced), 'private\n');
    expect(git('status', '--porcelain')).toBe('');
    const allowed = await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => git(...args));
    expect(allowed).toBe(safe);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it('stops automatic rebase when an edited assume-unchanged file has a non-UTF-8 name', async ({ skip }) => {
  const { cwd, git, file, add } = repository();
  try {
    const name = Buffer.from([0xc5, 0xe4, 0xd6, 0xc3]);
    const location = Buffer.concat([Buffer.from(file('') + path.sep), name]);
    try {
      fs.writeFileSync(location, 'base\n');
    } catch {
      skip('requires a filesystem that accepts non-UTF-8 file names');
    }
    if (!fs.readdirSync(cwd, { encoding: 'buffer' }).some(entry => entry.equals(name))) {
      skip('requires a filesystem that keeps non-UTF-8 file names');
    }
    git('init', '-q', '-b', 'local');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('switch', '-qc', 'upstream');
    add('remote.txt', 'changed\n');
    git('commit', '-qm', 'upstream change');
    git('switch', '-q', 'local');
    add('local.txt', 'changed\n');
    git('commit', '-qm', 'local change');
    execFileSync('git', ['update-index', '--assume-unchanged', '-z', '--stdin'], { cwd, input: name });
    fs.writeFileSync(location, 'private\n');
    expect(git('status', '--porcelain')).toBe('');
    const allowed = await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => git(...args));
    expect(allowed).toBe(false);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
