import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { taskGitStamp } from '../../../desktop/src/main/task-migration/taskGitCore.js';

const isolation = mkdtempSync(path.join(tmpdir(), 'task-git-fixture-'));
const hooks = path.join(isolation, 'hooks');
const config = path.join(isolation, 'config');
mkdirSync(hooks);
writeFileSync(config, '');
process.once('exit', () => rmSync(isolation, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid',
    '-c', 'core.hooksPath=' + hooks, '-c', 'commit.gpgSign=false', '-c', 'core.autocrlf=false',
    '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd, encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '1' } }).trimEnd();
}

export function setupLocalTaskGit(dir: string, restrictedHistory = false) {
  const write = (name: string, value: string) => writeFileSync(path.join(dir, name), value);
  git(dir, 'init', '--template=', '-b', 'local');
  write('tracked', 'base');
  write('removed', 'gone');
  git(dir, 'add', '--', 'tracked', 'removed');
  if (restrictedHistory) {
    write('.env', 'fixture');
    git(dir, 'add', '--', '.env');
  }
  git(dir, 'commit', '-m', 'base');
  if (restrictedHistory) unlinkSync(path.join(dir, '.env'));
  write('tracked', 'committed');
  git(dir, 'commit', '-am', 'local change');
  write('tracked', 'staged');
  git(dir, 'add', '--', 'tracked');
  write('tracked', 'modified');
  unlinkSync(path.join(dir, 'removed'));
  write('untracked', 'local');
}

export function checkTaskGit(source: string, target: string) {
  const head = git(source, 'rev-parse', 'HEAD');
  for (const dir of [source, target]) {
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head);
    assert.equal(git(dir, 'symbolic-ref', 'HEAD'), 'refs/heads/local');
    assert.equal(git(dir, 'show', 'HEAD~1:tracked'), 'base');
    assert.equal(git(dir, 'show', 'HEAD:tracked'), 'committed');
    assert.equal(git(dir, 'show', ':tracked'), 'staged');
    assert.equal(git(dir, 'remote'), '');
    const status = git(dir, '--no-optional-locks', 'status', '--porcelain').split('\n');
    for (const entry of [' D removed', 'MM tracked', '?? untracked']) assert.ok(status.includes(entry), status.join(','));
  }
}

export function prepareIndexRefresh(dir: string, name: 'note.md' | 'unchanged') {
  const file = path.join(dir, name);
  if (name === 'unchanged') writeFileSync(file, 'tracked and clean');
  git(dir, 'add', '--', name);
  git(dir, 'commit', '--amend', '--only', '-m', 'clean tracked file', '--', name);
  if (name === 'note.md') utimesSync(file, 1000000000, 1000000000);
}

export function refreshTaskIndex(dir: string, name: 'note.md' | 'unchanged') {
  const index = () => {
    const i = lstatSync(path.join(dir, '.git', 'index'), { bigint: true });
    return [i.ino, i.size, i.ctimeNs].join(':');
  };
  const logical = () => [git(dir, 'rev-parse', 'HEAD'), git(dir, 'ls-files', '--stage', '-z'),
    git(dir, '--no-optional-locks', 'status', '--porcelain')];
  const first = index();
  const old = logical();
  assert.ok(old[1].includes('\t' + name + '\0'));
  assert.equal(index(), first);
  const stamp = taskGitStamp(dir);
  const permissions = () => {
    const s = lstatSync(path.join(dir, '.git', 'index'), { bigint: true });
    return [s.uid, s.gid, s.mode].map(String);
  };
  const original = permissions();
  assert.equal(git(dir, 'status', '--porcelain'), old[2]);
  assert.deepEqual(permissions(), original);
  assert.deepEqual(logical(), old);
  assert.equal(git(dir, 'show', 'HEAD~1:tracked'), 'base');
  assert.notEqual(index(), first);
  assert.notEqual(taskGitStamp(dir), stamp);
}

export function replaceStagedEntry(dir: string, change: 'mode' | 'content') {
  const file = path.join(dir, '.git', 'index');
  const original = readFileSync(file);
  const blob = git(dir, 'rev-parse', change === 'mode' ? ':tracked' : 'HEAD:tracked');
  const mode = change === 'mode' ? '100755' : '100644';
  git(dir, 'update-index', '--cacheinfo', mode, blob, 'tracked');
  assert.equal(git(dir, 'ls-files', '--stage', 'tracked'), mode + ' ' + blob + ' 0\ttracked');
  return () => writeFileSync(file, original);
}

export function packTaskRefs(dir: string) {
  git(dir, 'branch', 'local2', 'HEAD~1');
  git(dir, 'tag', '-a', '-m', 'release', 'v1', 'HEAD~1');
  git(dir, 'pack-refs', '--all', '--prune');
}
