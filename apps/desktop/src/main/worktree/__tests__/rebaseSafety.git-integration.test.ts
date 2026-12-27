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
