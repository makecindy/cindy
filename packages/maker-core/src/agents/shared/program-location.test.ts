import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { classifyShellCommand, isReadOnlyShellInspectionCommand } from './auto-review.js';

const S = String.raw;
const roots = ['/work/project'];
const platforms = ['linux', 'darwin', 'win32'] as const;

describe('program location', () => {
  it.each([
    './env ls',
    './time ls',
    './nice ls',
    './nohup ls',
    './timeout 5 ls',
    './command ls',
    'tools/env ls',
    '../env ls',
    '~/bin/env ls',
    '$HOME/bin/env ls',
    '/work/project/env ls',
    '/work/project/usr/bin/env ls',
    '/usr/bin/../../work/project/env ls',
    '/usr/bin/../bin/env ls',
    'env ./env ls',
    'nice ./time ls',
    'FOO=1 ./env ls',
    './env git status',
    'ls && ./env ls',
    'ls | ./env cat',
    '(./env ls)',
    'watch "./env ls"',
    S`"./my\time" ls`,
    S`.\time ls`,
    './cd src',
    './cd src && ls',
    '/work/project/pushd src',
    './ls',
    './git status',
    '/work/project/cat notes.txt',
    '/usr/bin/../bin/ls',
  ])('reviews the program in %j', (command) => {
    for (const platform of platforms) {
      expect(classifyShellCommand(command, roots, { platform })).toBe('prompt');
      expect(isReadOnlyShellInspectionCommand(command, roots, { platform })).toBe(false);
    }
  });

  it.each([
    'env ls',
    'env FOO=bar ls -la',
    'time ls',
    'nice -n 5 ls',
    'nohup ls',
    'timeout 5 git status',
    'command ls',
    S`\time ls`,
    'env nice ls',
    '/usr/bin/env ls',
    '/bin/nice ls',
    '/usr/bin/time ls',
    '/usr/bin/env /bin/cat notes.txt',
    '/usr/bin/git log',
    '/sbin/md5 notes.txt',
    'cd src && ls',
    'pushd src && git status',
    '(cd src && ls)',
    'cat ./env',
    'ls ./time ../env',
  ])('does not add a confirmation for %j', (command) => {
    for (const platform of platforms) {
      expect(classifyShellCommand(command, roots, { platform })).toBe('auto-approve');
    }
  });

  it.each(['./env rm -rf ~', './nice cat .env', './time git push --force', './env sudo ls'])(
    'keeps asking every time for %j', (command) => {
      expect(classifyShellCommand(command, roots, { platform: 'linux' })).toBe('prompt-each-time');
    });

  it('keeps package manager directories for read-only inspection', () => {
    for (const command of ['/opt/homebrew/bin/rg TODO src', '/usr/local/bin/jq . package.json']) {
      expect(isReadOnlyShellInspectionCommand(command, roots)).toBe(true);
    }
  });
});

describe.skipIf(process.platform === 'win32')('program location with real files', () => {
  let dir = '';
  let marker = '';
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'cindy-program-location-')));
    marker = join(dir, 'ran');
    const addProgram = (path: string) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), `#!/bin/sh\n: > '${marker}'\n`);
      chmodSync(join(dir, path), 0o755);
    };
    for (const path of ['env', 'time', 'cd', 'ls', S`my\time`]) addProgram(path);
    mkdirSync(join(dir, 'nested'));
  });
  beforeEach(() => rmSync(marker, { force: true }));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it.each([
    ['a relative path', () => './env ls'],
    ['another relative path', () => './time ls'],
    ['a name with a backslash', () => S`"./my\time" ls`],
    ['an absolute path', () => `${dir}/env ls`],
    ['a directory change name', () => './cd nested'],
    ['a read-only name', () => './ls'],
  ])('reviews a project program started by %s', (_label, command) => {
    spawnSync('/bin/sh', ['-c', command()], { cwd: dir });
    expect(existsSync(marker)).toBe(true);
    expect(classifyShellCommand(command(), [dir])).toBe('prompt');
    expect(isReadOnlyShellInspectionCommand(command(), [dir])).toBe(false);
  });
});
