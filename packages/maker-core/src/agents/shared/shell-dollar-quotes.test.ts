import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  classifyShellCommand,
  commandExecutableNames,
  findCatastrophicDeleteTarget,
  isReadOnlyShellInspectionCommand,
  shellCommandReadsCredentials,
} from './auto-review.js';
import { parseShellInputRedirections } from './shell-input-redirections.js';

const roots = ['/work/project'];
const homeDir = '/home/tester';

const readsAsSeparateCommand: readonly [string, (next: string) => string, readonly string[]][] = [
  ['escaped apostrophe', (next) => `echo $'\\''; ${next} #'`, ['bash', 'zsh']],
  ['escaped apostrophes around the command', (next) => `echo $'it\\'s'; ${next}; echo $'it\\'s'`, ['bash', 'zsh']],
  ['escaped backslash before the closing quote', (next) => `echo $'\\\\'; ${next} #'`, ['bash', 'zsh', 'dash']],
  ['escaped backslash then escaped apostrophe', (next) => `echo $'\\\\\\''; ${next} #'`, ['bash', 'zsh']],
  ['quote attached to a word', (next) => `echo a$'\\''; ${next} #'`, ['bash', 'zsh']],
  ['process id before the quote', (next) => `echo $$$'\\''; ${next} #'`, ['bash', 'zsh']],
  ['dollar sign inside double quotes', (next) => `echo "$'\\'"; ${next} #'"`, ['bash', 'zsh', 'dash']],
  ['escaped dollar sign', (next) => `echo \\$'\\'; ${next} #'`, ['bash', 'zsh', 'dash']],
  ['shell without dollar quotes', (next) => `echo $'\\'; ${next} #'`, ['dash']],
  ['process id then a plain quote', (next) => `echo $$'\\'; ${next} #'`, ['bash', 'dash']],
  ['process id then a dollar quote', (next) => `echo $$'\\''; ${next} #'`, ['zsh']],
];

const staysOneArgument: readonly string[] = [
  `echo $'\\n'`,
  `echo $'\\t'`,
  `echo $'a\\nb\\tc'`,
  `echo $'\\\\'`,
  `echo $'it\\'s'`,
  `echo $'\\'quoted\\''`,
  `grep $'\\t' notes.txt`,
  `grep $'it\\'s' notes.txt`,
  `grep 'end$'\\''s' notes.txt`,
  `echo $'one\\ntwo'; wc -l notes.txt`,
  `echo $'a; b | c'`,
];

describe('shell dollar quote command splitting', () => {
  describe.each(readsAsSeparateCommand)('%s', (_name, build) => {
    it('reviews the following command on its own', () => {
      expect(classifyShellCommand(build('sh task.sh'), roots)).toBe('prompt');
      expect(isReadOnlyShellInspectionCommand(build('sh task.sh'), roots)).toBe(false);
    });

    it('applies file read checks to the following command', () => {
      expect(classifyShellCommand(build('cat .env'), roots)).toBe('prompt-each-time');
      expect(shellCommandReadsCredentials(build('cat .env'), roots)).toBe(true);
      expect(shellCommandReadsCredentials(build('cat < .env'), roots)).toBe(true);
    });

    it('applies path checks to the following command', () => {
      expect(findCatastrophicDeleteTarget(build('rm -rf ~'), roots, { homeDir, platform: 'linux' })?.reason)
        .toBe('home-dir');
      expect(findCatastrophicDeleteTarget(`sh -c "${build('rm -rf ~').replace(/"/g, '\\"')}"`, roots, {
        homeDir, platform: 'linux',
      })?.reason).toBe('home-dir');
    });
  });

  it.each(staysOneArgument)('does not add a confirmation for %s', (command) => {
    expect(classifyShellCommand(command, roots)).toBe('auto-approve');
  });

  it('checks output redirection after an escaped apostrophe', () => {
    expect(classifyShellCommand(`echo $'\\'' > out.txt #'`, roots)).toBe('prompt');
  });

  it.each([
    `echo "$(echo $'\\''; rm -rf ~)"`,
    `echo $'\\'' $(rm -rf ~) #'`,
    `echo $'\\''; { rm -rf ~; } #'`,
  ])('checks command substitutions and groups next to dollar quotes', (command) => {
    expect(findCatastrophicDeleteTarget(command, roots, { homeDir, platform: 'linux' })?.reason).toBe('home-dir');
  });

  it('checks the PowerShell reading on Windows', () => {
    expect(classifyShellCommand(`echo $'\\'; sh task.sh #'`, ['C:/work'], { platform: 'win32' })).toBe('prompt');
  });

  it('lists every command separated by shell quote rules', () => {
    expect(commandExecutableNames(`echo $'\\''; wc -l notes.txt #'`)).toEqual(['echo', 'wc']);
  });

  it('continues input redirection scanning after a dollar quote', () => {
    expect(parseShellInputRedirections(`echo $'\\''; cat < notes.txt #'`).targets).toEqual(['notes.txt']);
    expect(parseShellInputRedirections(`echo $'\\' < notes.txt'`).targets).toEqual([]);
    expect(parseShellInputRedirections(`cat < $'\\'' < notes.txt`)).toMatchObject({
      targets: ['notes.txt'],
      hasUnresolvedTarget: true,
    });
  });
});

describe.skipIf(process.platform === 'win32')('shell dollar quote behavior', () => {
  let dir = '';
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'cindy-dollar-quotes-')); });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const shells = ['bash', 'zsh', 'dash'].filter((shell) => existsSync(`/bin/${shell}`));
  it.each(shells)('matches the installed %s', (shell) => {
    for (const [name, build, runsIn] of readsAsSeparateCommand) {
      const marker = join(dir, 'marker');
      rmSync(marker, { force: true });
      spawnSync(`/bin/${shell}`, ['-c', build('touch marker')], { cwd: dir, stdio: 'ignore' });
      expect(existsSync(marker), name).toBe(runsIn.includes(shell));
    }
  });
});
