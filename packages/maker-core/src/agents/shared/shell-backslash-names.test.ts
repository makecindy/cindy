import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  classifyShellCommand,
  findCatastrophicDeleteTarget,
  isReadOnlyShellInspectionCommand,
  shellCommandReadsCredentials,
} from './auto-review.js';
import { posixBackslashReadings } from './shell-backslash-readings.js';

const S = String.raw;
const roots = ['/work/project'];
const windowsRoots = ['C:\\work'];
const linux = { platform: 'linux' } as const;
const windows = { platform: 'win32' } as const;
const homeDir = '/home/tester';

const sameWords: readonly [string, string][] = [
  [S`my\tool a b`, 'mytool a b'],
  [S`\ls \-la`, 'ls -la'],
  [S`cat a\ b/no\tes.txt`, S`cat a\ b/notes.txt`],
  ['cat no\\\ntes.txt', 'cat notes.txt'],
  ['cat "no\\\ntes.txt"', 'cat "notes.txt"'],
  [S`cat 'a\b' "a\b" a\b`, S`cat 'a\b' "a\b" ab`],
  [S`echo $'it\'s' a\b`, S`echo $'it\'s' ab`],
  [S`echo $$'a' b\c`, S`echo $$'a' bc`],
  [S`echo a\ #b\c`, S`echo a\ #bc`],
  ["ls # it's\nca\\t notes.txt", "ls # it's\ncat notes.txt"],
];

const unchanged: readonly string[] = [
  'ls -la',
  S`cat a\ b`,
  S`find . \( -name \*.ts -o -name \*.js \)`,
  S`find . -name a -exec wc -l {} \;`,
  S`grep 'a\.b' notes.txt`,
  S`grep "a\.b" notes.txt`,
  S`echo \$HOME \"a\" a\\b`,
  S`ls # a\b`,
];

const ordinaryCommands: readonly string[] = [
  S`\ls`,
  S`\ls -la a\ b`,
  S`cat a\ b.txt`,
  S`cat docs/My\ Notes/a\(1\).txt`,
  S`/usr/bin/\ls`,
  S`cat a\_b.txt`,
  S`grep foo\.bar notes.txt`,
  S`grep "foo\.bar" notes.txt`,
  S`grep 'a\|b' notes.txt`,
  S`find . \( -name a -o -name b \)`,
  S`find . -name \*.ts`,
  'ls -l \\\n  src',
  S`cd a\ b && \ls`,
];

const ordinaryWindowsCommands: readonly string[] = [
  S`cat C:\work\notes.txt`,
  S`cat "C:\work\my notes.txt"`,
  S`cat src\main.ts`,
  S`cat .\src\main.ts`,
  S`cd C:\work\src && ls`,
  S`cd src\app && ls`,
  S`git -C C:\work status`,
  S`git log src\main.ts`,
  'whoami.exe',
];

describe('shell backslash readings', () => {
  it.each(sameWords)('reads %j the way a POSIX shell does', (command, reading) => {
    expect(posixBackslashReadings(command)).toEqual([command, reading]);
    expect(posixBackslashReadings(reading)).toEqual([reading]);
  });

  it.each(unchanged)('keeps a single reading for %j', (command) => {
    expect(posixBackslashReadings(command)).toEqual([command]);
  });

  it('keeps drive paths as paths only when asked to', () => {
    const command = S`cat C:\work\a.txt --file=D:\b.txt src\c.txt`;
    expect(posixBackslashReadings(command, { drivePaths: true }))
      .toEqual([command, 'cat C:/work/a.txt --file=D:/b.txt srcc.txt']);
    expect(posixBackslashReadings(command)).toEqual([command, 'cat C:worka.txt --file=D:b.txt srcc.txt']);
  });
});

describe('command names with backslashes', () => {
  it.each([
    S`my\cat notes.txt`,
    S`"my\cat" notes.txt`,
    S`'my\cat' notes.txt`,
    S`my\\cat notes.txt`,
    'my\\\ncat notes.txt',
    S`my\time ls`,
    S`my\cd src && ls`,
    S`ls && my\cat notes.txt`,
  ])('reviews the full name in %j', (command) => {
    for (const opts of [linux, windows, { platform: 'darwin' } as const]) {
      expect(classifyShellCommand(command, roots, opts)).toBe('prompt');
      expect(isReadOnlyShellInspectionCommand(command, roots, opts)).toBe(false);
    }
  });

  it.each(ordinaryCommands)('does not add a confirmation for %j', (command) => {
    expect(classifyShellCommand(command, roots, linux)).toBe('auto-approve');
    expect(isReadOnlyShellInspectionCommand(command, roots, linux)).toBe(true);
  });

  it.each(ordinaryWindowsCommands)('does not add a confirmation on Windows for %j', (command) => {
    expect(classifyShellCommand(command, windowsRoots, windows)).toBe('auto-approve');
  });

  it('reviews programs started through a Windows path', () => {
    expect(classifyShellCommand(S`.\whoami.exe`, windowsRoots, windows)).toBe('prompt');
    expect(classifyShellCommand(S`C:\tools\cat.exe notes.txt`, windowsRoots, windows)).toBe('prompt');
  });
});

describe('file names with backslashes', () => {
  it.each([
    S`cat .e\nv`,
    S`cat config/.e\nv`,
    S`cat a\ b/.\env.local`,
    S`ca\t .env`,
    S`ca\t .e\nv`,
    S`cat < .e\nv`,
    S`ls && cat .e\nv`,
    'cat .e\\\nnv',
    S`grep KEY .en\v`,
    S`cat C:\work\.env`,
    S`cat C:\work/../.e\nv`,
  ])('recognizes the protected file in %j', (command) => {
    for (const opts of [linux, windows]) {
      expect(classifyShellCommand(command, roots, opts)).toBe('prompt-each-time');
      expect(isReadOnlyShellInspectionCommand(command, roots, opts)).toBe(false);
      expect(shellCommandReadsCredentials(command, roots, opts)).toBe(true);
    }
  });

  it('keeps the Windows reading of protected paths', () => {
    expect(shellCommandReadsCredentials(S`cat config\.env`, windowsRoots, windows)).toBe(true);
    expect(shellCommandReadsCredentials(S`cat config\.env`, roots, linux)).toBe(true);
    expect(shellCommandReadsCredentials(S`cat C:\work\notes.txt`, windowsRoots, windows)).toBe(false);
  });
});

describe('path checks with backslashes in names', () => {
  it.each([S`r\m -rf ~`, S`rm \-rf ~`, S`sh -c 'r\m -rf ~'`, S`echo "$(r\m -rf ~)"`, S`\rm -rf ~`])(
    'resolves the target of %j', (command) => {
      expect(findCatastrophicDeleteTarget(command, roots, { homeDir, platform: 'linux' })?.reason).toBe('home-dir');
    });

  it('uses only the Windows reading for cmd and PowerShell', () => {
    const opts = { homeDir: 'C:\\Users\\tester', platform: 'win32' } as const;
    for (const shell of ['cmd', 'powershell'] as const) {
      expect(findCatastrophicDeleteTarget(S`r\m -rf ~`, windowsRoots, { ...opts, shell })).toBeNull();
      expect(findCatastrophicDeleteTarget(S`rd /s /q C:\Users\tester`, windowsRoots, { ...opts, shell })?.reason)
        .toBe('home-dir');
    }
    expect(findCatastrophicDeleteTarget(S`rm -rf C:\Users\tester`, windowsRoots, opts)?.reason).toBe('home-dir');
    expect(findCatastrophicDeleteTarget(S`rm -rf C:\work\build`, windowsRoots, opts)).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('shell backslash behavior', () => {
  let dir = '';
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'cindy-backslash-names-')); });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const printWords = 'show() { for word do printf "%s\\n" "$word"; done; }; ';
  const words = [
    S`no\tes a\ b/c\d 'a\b' "a\b" \-x a\\b \*`,
    'no\\\ntes "no\\\ntes"',
    S`a\ #b\c \$HOME \"q\"`,
  ];
  it.each(['bash', 'zsh', 'dash'].filter((shell) => existsSync(`/bin/${shell}`)))(
    'produces the same words as the installed %s', (shell) => {
      const run = (args: string) => spawnSync(
        `/bin/${shell}`, ['-c', `${printWords}show ${args}`], { cwd: dir, encoding: 'utf8' },
      ).stdout;
      for (const args of words) {
        const reading = posixBackslashReadings(args)[1]!;
        expect(run(args).length).toBeGreaterThan(0);
        expect(run(reading)).toBe(run(args));
      }
    });
});
