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
  { name: 'an edit to a file changed upstream', remote: 'config.json' },
  { name: 'an edit neither side can reach' },
  { name: 'a carriage return added to a binary', attributes: 'config.json -text', disk: 'base\r\n' },
  { name: 'a line ending Git would convert', attributes: 'config.json text eol=crlf', disk: 'base\r\n' },
  { name: 'an edit a filter would undo', attributes: 'config.json filter=hide' },
  { name: 'a file replaced by a link to the same bytes', link: 'disk', content: 'shared', disk: 'shared' },
  { name: 'a link replaced by a file with the same bytes', link: 'index', content: 'shared', disk: 'shared' },
  { name: 'a changed executable bit', disk: 'base\n', executable: true },
  { name: 'an unedited file', disk: 'base\n' },
  { name: 'a deleted file', disk: null },
  { name: 'an edit to a file local commits removed and restored', replayed: true },
].flatMap(scenario => ['assume-unchanged', 'skip-worktree', 'both'].map(flag => ({ ...scenario, flag }))))(
  'automatic rebase with $flag on $name',
  async ({ remote, attributes, content = 'base\n', disk = 'private\n', link, executable, replayed, flag }, { skip }) => {
    if (executable && process.platform === 'win32') skip('requires POSIX file modes');
    const { cwd, git, file, add } = repository();
    const linkTo = (target: string) => {
      try {
        fs.symlinkSync(target, file('config.json'), 'file');
      } catch (error) {
        if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') skip('requires permission to create symlinks');
        throw error;
      }
    };
    try {
      git('init', '-q', '-b', 'local');
      git('config', 'core.autocrlf', 'false');
      git('config', 'filter.hide.clean', 'echo base');
      add('.gitignore', 'config.json\n');
      if (attributes) add('.gitattributes', attributes + '\n');
      if (link === 'index') {
        linkTo(content);
        git('add', '-f', 'config.json');
      } else {
        add('config.json', content);
      }
      git('commit', '-qm', 'base');
      git('switch', '-qc', 'upstream');
      add(remote ?? 'remote.txt', 'changed\n');
      git('commit', '-qm', 'upstream change');
      git('switch', '-q', 'local');
      add('local.txt', 'changed\n');
      if (replayed) git('rm', '-q', '--cached', 'config.json');
      git('commit', '-qm', 'local change');
      if (replayed) {
        git('add', '-f', 'config.json');
        git('commit', '-qm', 'restore');
      }
      for (const mark of flag === 'both' ? ['assume-unchanged', 'skip-worktree'] : [flag]) git('update-index', `--${mark}`, 'config.json');
      fs.unlinkSync(file('config.json'));
      if (link === 'disk') linkTo(disk!);
      else if (disk !== null) fs.writeFileSync(file('config.json'), disk, { mode: executable ? 0o755 : 0o644 });
      expect(git('status', '--porcelain')).toBe('');
      const allowed = await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => git(...args));
      expect(allowed).toBe(flag !== 'assume-unchanged' && !replayed && !remote);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  },
);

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

it.skipIf(process.platform !== 'linux')('stops rebase for a non-UTF-8 skip-worktree path deleted upstream in a sparse checkout', async () => {
  const { cwd, git, file, add } = repository();
  try {
    const name = Buffer.concat([Buffer.from('private-'), Buffer.from([0xff]), Buffer.from('.conf')]);
    const location = Buffer.concat([Buffer.from(file('') + path.sep), name]);
    git('init', '-q', '-b', 'local');
    fs.writeFileSync(location, 'shared\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('switch', '-qc', 'upstream');
    git('rm', '--', 'private-*');
    add('other.txt', 'upstream\n');
    git('commit', '-qm', 'delete private config');
    git('switch', '-q', 'local');
    add('local.txt', 'local\n');
    git('commit', '-qm', 'local change');
    git('config', 'core.sparseCheckout', 'true');
    git('config', 'sparse.expectFilesOutsideOfPatterns', 'true');
    fs.writeFileSync(file('.git/info/sparse-checkout'), '/*\n!/private-*\n');
    git('read-tree', '-mu', 'HEAD');
    expect(fs.existsSync(location)).toBe(false);
    execFileSync('git', ['update-index', '--skip-worktree', '-z', '--stdin'], {
      cwd, input: Buffer.concat([name, Buffer.from([0])]),
    });
    fs.writeFileSync(location, 'private\n');
    expect(git('ls-files', '-v', '-z')).toContain('S private-\uFFFD.conf\0');

    const allowed = await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => git(...args));

    expect(allowed).toBe(false);
    expect(fs.readFileSync(location, 'utf8')).toBe('private\n');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it.for([
  { name: 'an undecodable incoming name', reported: 'incoming-\uFFFD.txt', allowed: false },
  { name: 'a decodable Chinese incoming name', reported: '配置说明.txt', allowed: true },
])('decides automatic rebase for $name', async ({ reported, allowed }) => {
  const { cwd, git, file, add } = repository();
  try {
    git('init', '-q', '-b', 'local');
    add('base.txt', 'base\n');
    git('commit', '-qm', 'base');
    git('switch', '-qc', 'upstream');
    add('配置说明.txt', 'upstream\n');
    git('commit', '-qm', 'upstream addition');
    git('switch', '-q', 'local');
    add('local.txt', 'local\n');
    git('commit', '-qm', 'local change');
    const result = await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => {
      const output = git(...args);
      return args.includes('--diff-filter=AT') ? output.replaceAll('配置说明.txt', reported) : output;
    });
    expect(result).toBe(allowed);
    expect(fs.existsSync(file('配置说明.txt'))).toBe(false);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== 'linux')('stops rebase when upstream adds the non-UTF-8 name of an ignored local file', async () => {
  const { cwd, git, file, add } = repository();
  try {
    const name = Buffer.concat([Buffer.from('private-'), Buffer.from([0xff]), Buffer.from('.conf')]);
    const location = Buffer.concat([Buffer.from(file('') + path.sep), name]);
    git('init', '-q', '-b', 'local');
    add('.gitignore', 'private-*\n');
    git('commit', '-qm', 'base');
    git('switch', '-qc', 'upstream');
    fs.writeFileSync(location, 'upstream\n');
    git('add', '-f', '--', 'private-*');
    git('commit', '-qm', 'upstream addition');
    git('switch', '-q', 'local');
    add('local.txt', 'local\n');
    git('commit', '-qm', 'local change');
    expect(fs.existsSync(location)).toBe(false);
    fs.writeFileSync(location, 'private\n');

    const allowed = await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => git(...args));

    expect(allowed).toBe(false);
    expect(fs.readFileSync(location, 'utf8')).toBe('private\n');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

async function syncAndCheck(repo: ReturnType<typeof repository>, kept: string, blocked = true) {
  const { cwd, git, file } = repo;
  const allowed = await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => git(...args));
  if (allowed) {
    try {
      git('rebase', '--no-autostash', 'upstream');
    } catch {
      git('rebase', '--abort');
    }
  }
  expect(fs.existsSync(file(kept)) && fs.readFileSync(file(kept), 'utf8')).toBe('private');
  expect(allowed).toBe(!blocked);
}

function writeFile(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

type ReplayCase = {
  name: string; added: string; disk: string; pattern: string;
  renamed?: string; rule?: 'upstream' | 'info' | 'global'; forked?: boolean;
};

it.for<ReplayCase>([
  { name: 'a rule in the fork-point .gitignore', added: 'secret', disk: 'secret', pattern: '/secret' },
  { name: 'a rule added upstream', added: 'secret', disk: 'secret', pattern: '/secret', rule: 'upstream' },
  { name: 'a rule in info/exclude', added: '.env', disk: '.env', pattern: '.env', rule: 'info' },
  { name: 'a rule in core.excludesFile', added: 'secret', disk: 'secret', pattern: '/secret', rule: 'global' },
  { name: 'a file in a subdirectory', added: 'conf/secret', disk: 'conf/secret', pattern: '/conf/' },
  { name: 'a file renamed before removal', added: 'first', renamed: 'second', disk: 'second', pattern: '/second' },
  { name: 'a directory replayed over a file', added: 'a/file', disk: 'a', pattern: '/a' },
  { name: 'a file replayed over a directory', added: 'a', disk: 'a/secret', pattern: 'a/' },
  { name: 'a file replayed over Git metadata', added: 'a', disk: 'a/.git/objects/aa/object', pattern: 'unrelated' },
  { name: 'a file replayed over nested Git metadata', added: 'a', disk: 'a/b/.git/config', pattern: 'a' },
  { name: 'a file modified before removal, already deleted upstream', added: 'secret', disk: 'secret', pattern: '/secret', forked: true },
  { name: 'a name with spaces and non-ASCII text', added: 'my 密钥', disk: 'my 密钥', pattern: 'my*' },
])('keeps local content where a local commit is replayed: $name', async ({ added, disk, pattern, renamed, rule, forked }) => {
  const repo = repository();
  const { cwd, git, file } = repo;
  const write = (name: string, content: string) => {
    writeFile(file(name), content);
    git('add', '-f', '--', name);
  };
  try {
    git('init', '-q', '-b', 'local');
    write('.gitignore', rule ? '*.unused\n' : `${pattern}\n`);
    if (forked) write(added, 'base');
    git('commit', '-qm', 'base');
    git('switch', '-qc', 'upstream');
    if (rule === 'upstream') write('.gitignore', `${pattern}\n`);
    if (forked) git('rm', '-q', '--', added);
    write('upstream.txt', 'upstream');
    git('commit', '-qm', 'upstream');
    git('switch', '-q', 'local');
    write(added, 'committed');
    git('commit', '-qm', 'local write');
    if (renamed) {
      git('mv', '--', added, renamed);
      git('commit', '-qm', 'local rename');
    }
    git('rm', '-qr', '--', renamed ?? added);
    git('commit', '-qm', 'local removal');
    if (rule === 'info') fs.writeFileSync(file('.git/info/exclude'), `${pattern}\n`);
    if (rule === 'global') {
      fs.writeFileSync(file('.git/global-ignore'), `${pattern}\n`);
      git('config', 'core.excludesFile', file('.git/global-ignore'));
    }
    writeFile(file(disk), 'private');
    await syncAndCheck(repo, disk);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it.for([
  { name: 'upstream replaces it with a file', upstream: 'sub', kept: 'sub/secret', blocked: true },
  { name: 'upstream replaces it with a directory', upstream: 'sub/secret', kept: 'sub/secret', blocked: true },
  { name: 'it replaced a file committed locally', local: 'sub', kept: 'sub/secret', blocked: true },
  { name: 'only its commit changes locally', kept: 'sub/secret', blocked: false },
])('automatic rebase with an ignored file in a submodule when $name', async ({ upstream, local, kept, blocked }) => {
  const repo = repository();
  const { cwd, git, file } = repo;
  const write = (name: string, content: string) => {
    writeFile(file(name), content);
    git('add', '-f', '--', name);
  };
  const submodule = (message: string) => {
    if (!fs.existsSync(file('sub/.git'))) git('init', '-q', 'sub');
    git('-C', 'sub', 'commit', '-q', '--allow-empty', '-m', message);
    git('add', '-f', 'sub');
    git('commit', '-qm', message);
  };
  try {
    git('init', '-q', '-b', 'local');
    write('.gitignore', 'secret\n');
    git('commit', '-qm', 'base');
    if (!local) submodule('add submodule');
    git('switch', '-qc', 'upstream');
    if (upstream) {
      git('rm', '-q', '--cached', 'sub');
      fs.renameSync(file('sub'), file('.git/moved'));
      write(upstream, 'upstream');
    }
    write('upstream.txt', 'upstream');
    git('commit', '-qm', 'upstream');
    if (upstream) fs.rmSync(file('sub'), { recursive: true });
    git('switch', '-qf', 'local');
    if (upstream) {
      fs.rmSync(file('sub'), { recursive: true, force: true });
      fs.renameSync(file('.git/moved'), file('sub'));
    }
    if (local) {
      write(local, 'committed');
      git('commit', '-qm', 'local file');
      git('rm', '-q', '--', local);
      git('commit', '-qm', 'local removal');
      submodule('add submodule');
    } else if (!upstream) {
      submodule('update submodule');
    } else {
      write('local.txt', 'local');
      git('commit', '-qm', 'local');
    }
    fs.writeFileSync(file(kept), 'private');
    await syncAndCheck(repo, kept, blocked);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it.for([
  { name: 'ASCII case', committed: '.env', disk: '.ENV' },
  { name: 'non-ASCII case', committed: 'É.env', disk: 'é.env' },
  { name: 'non-ASCII directory case', committed: 'É/a.env', disk: 'é/a.env' },
].flatMap(names => ['upstream', 'local'].map(writer => ({ ...names, writer }))))(
  'keeps an ignored file that differs only in $name from a path written by $writer',
  async ({ committed, disk, writer }) => {
    const repo = repository();
    const { cwd, git, file } = repo;
    const write = (name: string, content: string) => {
      writeFile(file(name), content);
      git('add', '-f', '--', name);
    };
    try {
      git('init', '-q', '-b', 'local');
      write('.gitignore', '*.env\n');
      git('commit', '-qm', 'base');
      git('switch', '-qc', 'upstream');
      write(writer === 'upstream' ? committed : 'upstream.txt', 'upstream');
      git('commit', '-qm', 'upstream');
      git('switch', '-q', 'local');
      write(writer === 'local' ? committed : 'local.txt', 'committed');
      git('commit', '-qm', 'local write');
      if (writer === 'local') {
        git('rm', '-q', '--', committed);
        git('commit', '-qm', 'local removal');
      }
      writeFile(file(disk), 'private');
      await syncAndCheck(repo, disk, fs.existsSync(file(committed)));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  },
);

it.for([
  { name: 'file', tracked: '.env', disk: '.ENV' },
  { name: 'directory in an empty submodule', tracked: 'SUB/secret', disk: 'sub/secret', submodule: 'sub' },
])('keeps an ignored file when another spelling of its $name is tracked', async ({ tracked, disk, submodule }, { skip }) => {
  const repo = repository();
  const { cwd, git, file } = repo;
  const write = (name: string, content: string) => {
    writeFile(file(name), content);
    git('add', '-f', '--', name);
  };
  try {
    fs.writeFileSync(file('case-probe'), '');
    if (fs.existsSync(file('CASE-PROBE'))) skip('requires a case-sensitive filesystem');
    fs.unlinkSync(file('case-probe'));
    git('init', '-q', '-b', 'local');
    write('.gitignore', '.ENV\nsecret\n');
    write(tracked, 'tracked');
    git('commit', '-qm', 'base');
    if (submodule) {
      git('update-index', '--add', '--cacheinfo', `160000,${git('rev-parse', 'HEAD').trim()},${submodule}`);
      git('commit', '-qm', 'add submodule');
    }
    git('switch', '-qc', 'upstream');
    if (submodule) git('rm', '-q', '--cached', submodule);
    write(submodule ?? 'upstream.txt', 'upstream');
    git('commit', '-qm', 'upstream');
    git('switch', '-qf', 'local');
    write(submodule ? 'local.txt' : disk, 'committed');
    git('commit', '-qm', 'local write');
    if (!submodule) {
      git('rm', '-q', '--', disk);
      git('commit', '-qm', 'local removal');
    }
    writeFile(file(disk), 'private');
    await syncAndCheck(repo, disk);
    expect(fs.readFileSync(file(tracked), 'utf8')).toBe('tracked');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

type Step = { put?: string[]; rm?: string[]; link?: string; sub?: string };

it.for<{ name: string; base?: Step; upstream?: Step; local?: Step[] }>([
  { name: 'nothing is left where a local file was removed', local: [{ put: ['a.env'] }, { rm: ['a.env'] }] },
  { name: 'a removed file is tracked again', local: [{ put: ['a.env'] }, { rm: ['a.env'] }, { put: ['a.env'] }] },
  { name: 'a removed file is tracked again in another case', local: [{ put: ['a.env'] }, { rm: ['a.env'] }, { put: ['A.env'] }] },
  { name: 'a local file becomes a directory', local: [{ put: ['a'] }, { rm: ['a'] }, { put: ['a/b', 'a/c'] }] },
  { name: 'both sides add the same non-ASCII file', upstream: { put: ['密钥.env'] }, local: [{ put: ['密钥.env'] }] },
  { name: 'upstream changes only the case of a name', base: { put: ['Readme'] }, upstream: { rm: ['Readme'], put: ['README'] } },
  { name: 'upstream turns a tracked file into a symlink', base: { put: ['a'] }, upstream: { link: 'a' } },
  { name: 'upstream replaces an empty submodule directory', base: { sub: 'sub' }, upstream: { rm: ['sub'], put: ['sub'] } },
])('keeps syncing when $name', async ({ base, upstream, local }) => {
  const { cwd, git, file } = repository();
  const step = ({ put = [], rm = [], link, sub }: Step) => {
    for (const name of rm) git('rm', '-q', '--', name);
    for (const name of put) {
      writeFile(file(name), 'same');
      git('add', '-f', '--', name);
    }
    const blob = git('rev-parse', 'HEAD:.gitignore').trim();
    if (link) git('update-index', '--cacheinfo', `120000,${blob},${link}`);
    if (sub) git('update-index', '--add', '--cacheinfo', `160000,${git('rev-parse', 'HEAD').trim()},${sub}`);
    git('commit', '-q', '--allow-empty', '-m', 'step');
    git('reset', '-q', '--hard');
  };
  try {
    git('init', '-q', '-b', 'local');
    git('config', 'core.symlinks', 'false');
    fs.writeFileSync(file('.gitignore'), '*.env\n');
    git('add', '.gitignore');
    git('commit', '-qm', 'base');
    if (base) step(base);
    git('switch', '-qc', 'upstream');
    step({ ...upstream, put: ['upstream.txt', ...(upstream?.put ?? [])] });
    git('switch', '-q', 'local');
    for (const change of local ?? [{ put: ['local.txt'] }]) step(change);
    if (base?.sub) fs.mkdirSync(file(base.sub), { recursive: true });
    expect(git('status', '--porcelain')).toBe('');
    const tree = git('merge-tree', '--write-tree', 'HEAD', 'upstream').trim();
    expect(await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => git(...args))).toBe(true);
    git('rebase', '--no-autostash', 'upstream');
    expect(git('rev-parse', 'HEAD^{tree}').trim()).toBe(tree);
    expect(git('status', '--porcelain')).toBe('');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it('keeps rebasing hundreds of ordinary local commits with one extra history read', async () => {
  const { cwd, git, file } = repository();
  try {
    git('init', '-q', '-b', 'local');
    const from = 'refs/heads/local';
    const identity = 'Cindy Test <test@example.invalid> 1700000000 +0000';
    const commit = (ref: string, changes: string, header = '', parent = '') =>
      `commit ${ref}\n${header}committer ${identity}\ndata 0\n${parent}${changes}\n`;
    const put = (name: string, content: string) => `M 100644 inline "${name}"\ndata ${content.length}\n${content}\n`;
    let stream = commit(from, put('Readme.md', 'readme') + put('old.txt', 'old') + put('.gitignore', '*.env\n'), 'mark :1\n');
    stream += commit('refs/heads/upstream', put('upstream.txt', 'upstream'), '', 'from :1\n');
    stream += commit(from, 'R "Readme.md" "README.md"\nR "old.txt" "文档/new.txt"\n');
    for (let index = 0; index < 300; index++) {
      stream += commit(from, put(`added/${index}`, 'kept') + put('scratch', String(index)));
      stream += commit(from, 'D "scratch"\n');
      if (index < 250) stream += commit(from, `D "added/${index}"\n`) + commit(from, put(`added/${index}`, 'again'));
    }
    execFileSync('git', ['-c', 'core.ignorecase=false', 'fast-import', '--quiet'], { cwd, input: stream });
    git('reset', '-q', '--hard');
    writeFile(file('own.env'), 'private');
    const calls: string[] = [];
    expect(await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => {
      calls.push(args.find(arg => !arg.startsWith('-') && !arg.includes('='))!);
      return git(...args);
    })).toBe(true);
    expect(calls.filter(call => call === 'log')).toHaveLength(1);
    expect(calls.length).toBeLessThanOrEqual(9);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it('blocks automatic rebase when the local history cannot be read', async () => {
  const { cwd, git, add } = repository();
  try {
    git('init', '-q', '-b', 'local');
    add('base.txt', 'base');
    git('commit', '-qm', 'base');
    git('branch', 'upstream');
    expect(await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => {
      if (args[0] === 'log') throw new Error('log failed');
      return git(...args);
    })).toBe(false);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it.for([
  { name: 'local commits rewrite a filtered file', attribute: 'filter=private', incoming: false, history: true, safe: false },
  { name: 'upstream changes the filtered file', attribute: 'filter=private', incoming: true, history: false, safe: false },
  { name: 'neither side touches the filtered file', attribute: 'filter=private', incoming: false, history: false, safe: true },
  { name: 'the filter attribute is unset', attribute: '-filter', incoming: true, history: false, safe: true },
])('automatic rebase when $name', async ({ attribute, incoming, history, safe }) => {
  const { cwd, git, file, add } = repository();
  try {
    git('init', '-q', '-b', 'local');
    git('config', 'core.autocrlf', 'false');
    git('config', 'filter.private.clean', "sed '/^secret=/d'");
    add('.gitattributes', `private.conf ${attribute}\n`);
    add('private.conf', 'earlier\n');
    git('commit', '-qm', 'base');
    git('switch', '-qc', 'upstream');
    if (incoming) add('private.conf', 'canonical\n');
    else add('upstream.txt', 'upstream\n');
    git('commit', '-qm', 'upstream');
    git('switch', '-q', 'local');
    if (history) {
      add('private.conf', 'temporary\n');
      git('commit', '-qm', 'temporary');
      add('private.conf', 'earlier\n');
      git('commit', '-qm', 'restore');
    }
    const content = attribute === 'filter=private' ? 'earlier\nsecret=local-only\n' : 'earlier\n';
    add('private.conf', content);
    add('local.txt', 'local\n');
    git('commit', '-qm', 'local');
    expect(git('status', '--porcelain')).toBe('');
    expect(await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => git(...args))).toBe(safe);
    expect(fs.readFileSync(file('private.conf'), 'utf8')).toBe(content);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it.for(['GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS'])(
  'finds an ignored linked directory when %s is inherited', async (variable, { skip }) => {
    const { cwd, git, file, add } = repository();
    const inherited = process.env[variable];
    try {
      git('init', '-q', '-b', 'local');
      add('.gitignore', '/config\n/private\n');
      git('commit', '-qm', 'base');
      git('switch', '-qc', 'upstream');
      fs.mkdirSync(file('config'));
      add('config/app.json', 'upstream');
      git('commit', '-qm', 'upstream');
      git('switch', '-q', 'local');
      add('local.txt', 'local');
      git('commit', '-qm', 'local');
      fs.mkdirSync(file('private'));
      fs.writeFileSync(file('private/app.json'), 'private');
      try {
        fs.symlinkSync(file('private'), file('config'), 'junction');
      } catch (error) {
        if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') skip('requires permission to create links');
        throw error;
      }
      process.env[variable] = '1';
      expect(await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => git(...args))).toBe(false);
      expect(fs.lstatSync(file('config')).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(file('config/app.json'), 'utf8')).toBe('private');
    } finally {
      if (inherited === undefined) delete process.env[variable];
      else process.env[variable] = inherited;
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

const standardLfs = { clean: 'git-lfs clean -- %f', process: 'git-lfs filter-process' };

it.for([
  { name: 'standard Git LFS', config: standardLfs, safe: true },
  { name: 'standard Git LFS without a process filter', config: { clean: standardLfs.clean }, safe: true },
  { name: 'another clean command', config: { ...standardLfs, clean: "sed '/^secret=/d'" }, safe: false },
  { name: 'another process command', config: { ...standardLfs, process: 'other-tool filter-process' }, safe: false },
  { name: 'the skip-smudge process command', config: { ...standardLfs, process: 'git-lfs filter-process --skip' }, safe: false },
  { name: 'only a process command', config: { process: standardLfs.process }, safe: false },
  { name: 'an LFS extension', config: standardLfs, extension: 'lfs.extension.strip.clean', safe: false },
  { name: 'no LFS configuration', config: {}, safe: false },
  { name: 'a failing configuration query', config: standardLfs, queryFails: true, safe: false },
])('automatic rebase of an LFS file with $name', async ({ config, extension, queryFails, safe }) => {
  const { cwd, git, file, add } = repository();
  try {
    git('init', '-q', '-b', 'local');
    git('config', 'core.autocrlf', 'false');
    add('.gitattributes', 'private.conf filter=lfs\n');
    add('private.conf', 'original\n');
    git('commit', '-qm', 'base');
    git('switch', '-qc', 'upstream');
    add('private.conf', 'upstream\n');
    git('commit', '-qm', 'upstream');
    git('switch', '-q', 'local');
    add('local.txt', 'local\n');
    git('commit', '-qm', 'local');
    for (const [key, value] of Object.entries(config)) git('config', `filter.lfs.${key}`, value);
    if (extension) git('config', extension, 'other-tool clean');
    const queries: string[][] = [];
    expect(await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => {
      if (args[0] === 'config') {
        queries.push(args);
        if (queryFails) throw new Error('config failed');
      }
      return git(...args);
    })).toBe(safe);
    expect(queries).toHaveLength(1);
    expect(fs.readFileSync(file('private.conf'), 'utf8')).toBe('original\n');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it('does not read the LFS configuration when no LFS file is rewritten', async () => {
  const { cwd, git, add } = repository();
  try {
    git('init', '-q', '-b', 'local');
    add('.gitattributes', 'private.conf filter=lfs\n');
    add('private.conf', 'original\n');
    git('commit', '-qm', 'base');
    git('switch', '-qc', 'upstream');
    add('upstream.txt', 'upstream\n');
    git('commit', '-qm', 'upstream');
    git('switch', '-q', 'local');
    add('local.txt', 'local\n');
    git('commit', '-qm', 'local');
    expect(await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => {
      expect(args[0]).not.toBe('config');
      return git(...args);
    })).toBe(true);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it('keeps local lines that a redefined LFS clean filter hides from status', async () => {
  const { cwd, git, file, add } = repository();
  try {
    git('init', '-q', '-b', 'local');
    git('config', 'core.autocrlf', 'false');
    git('config', 'filter.lfs.clean', "sed '/^secret=/d'");
    add('.gitattributes', 'private.conf filter=lfs\n');
    add('private.conf', 'original\n');
    git('commit', '-qm', 'base');
    git('switch', '-qc', 'upstream');
    add('private.conf', 'upstream\n');
    git('commit', '-qm', 'upstream');
    git('switch', '-q', 'local');
    add('local.txt', 'local\n');
    git('commit', '-qm', 'local');
    add('private.conf', 'original\nsecret=keep\n');
    expect(git('status', '--porcelain')).toBe('');
    expect(await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => git(...args))).toBe(false);
    expect(fs.readFileSync(file('private.conf'), 'utf8')).toBe('original\nsecret=keep\n');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it.for([
  { name: 'GIT_CONFIG', variable: 'GIT_CONFIG' },
  { name: 'a mixed-case GIT_CONFIG name', variable: 'Git_Config' },
  { name: 'an empty GIT_CONFIG', variable: 'GIT_CONFIG', empty: true },
])('keeps local lines when $name redirects only the configuration query', async ({ variable, empty }) => {
  const { cwd, git, file, add } = repository();
  const inherited = process.env[variable];
  try {
    git('init', '-q', '-b', 'local');
    git('config', 'core.autocrlf', 'false');
    git('config', 'filter.lfs.clean', "sed '/^secret=/d'");
    add('.gitattributes', 'private.conf filter=lfs\n');
    add('private.conf', 'original\n');
    git('commit', '-qm', 'base');
    git('switch', '-qc', 'upstream');
    add('private.conf', 'upstream\n');
    git('commit', '-qm', 'upstream');
    git('switch', '-q', 'local');
    add('local.txt', 'local\n');
    git('commit', '-qm', 'local');
    const alternate = file('.git/alternate.cfg');
    git('config', '--file', alternate, 'filter.lfs.clean', 'git-lfs clean -- %f');
    process.env[variable] = empty ? '' : alternate;
    add('private.conf', 'original\nsecret=keep\n');
    expect(git('status', '--porcelain')).toBe('');
    const allowed = await isSafeAutomaticRebase(cwd, 'HEAD', 'upstream', async (...args) => git(...args));
    if (allowed) git('rebase', 'upstream');
    expect(fs.readFileSync(file('private.conf'), 'utf8')).toBe('original\nsecret=keep\n');
    expect(allowed).toBe(false);
  } finally {
    if (inherited === undefined) delete process.env[variable];
    else process.env[variable] = inherited;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
