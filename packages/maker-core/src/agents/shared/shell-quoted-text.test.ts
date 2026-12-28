import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  classifyShellCommand,
  findCatastrophicDeleteTarget,
  isReadOnlyShellInspectionCommand,
  shellCommandReadsCredentials,
} from './auto-review.js';

const S = String.raw;
const roots = ['/work/project'];
const homeDir = '/home/tester';
const deleteReason = (command: string) =>
  findCatastrophicDeleteTarget(command, roots, { homeDir, platform: 'linux' })?.reason;
const sharedCredentialRead = (command: string) => shellCommandReadsCredentials(command, roots, {
  gitContentRead: () => false,
  gitConfigRead: () => false,
});

describe('shell quoted text', () => {
  it.each([
    S`cat $'.env'`,
    S`cat .e$'nv'`,
    S`cat $".env"`,
    S`head -n 1 $'.env'`,
    S`cat < $'.env'`,
    S`$'cat' .env`,
    S`echo ok; cat $'.env'`,
  ])('checks the real file name in %s', (command) => {
    expect(classifyShellCommand(command, roots)).toBe('prompt-each-time');
    expect(isReadOnlyShellInspectionCommand(command, roots)).toBe(false);
    expect(shellCommandReadsCredentials(command, roots)).toBe(true);
  });

  it.each([
    S`rm -rf $'/home/tester'`,
    S`rm -rf $"/home/tester"`,
    S`$'rm' $'-rf' ~`,
    S`bash -c $'rm -rf ~'`,
    S`bash -c $'echo ok\nrm -rf ~'`,
    S`bash -c $'rm -rf \'/home/tester\''`,
    S`bash -c "rm -rf $'/home/tester'"`,
    S`echo "$(rm -rf $'/home/tester')"`,
  ])('checks the real delete target in %s', (command) => {
    expect(deleteReason(command)).toBe('home-dir');
  });

  const nestedShell: readonly ((next: string) => string)[] = [
    (next) => S`sh -c "echo \\'; ${next} #'"`,
    (next) => S`sh -c "echo \\\"; ${next} #\""`,
    (next) => S`sh -c "sh -c \"echo \\\\'; ${next} #'\""`,
    (next) => S`sh -c $'echo \\\'; ${next} #\''`,
  ];

  it.each(nestedShell)('checks every command passed to a nested shell (%#)', (build) => {
    expect(deleteReason(build('rm -rf ~'))).toBe('home-dir');
    expect(classifyShellCommand(build('rm -rf ~'), roots)).toBe('prompt-each-time');
    expect(sharedCredentialRead(build('cat .env'))).toBe(true);
  });

  it.each([
    S`cat $'notes\x2etxt'`,
    S`cat $'notes\056txt'`,
    S`cat $'notes\u002etxt'`,
    S`cat $'notes\cAtxt'`,
    S`cat $'notes\.txt'`,
  ])('reviews text it cannot read in %s', (command) => {
    expect(classifyShellCommand(command, roots)).toBe('prompt-each-time');
    expect(isReadOnlyShellInspectionCommand(command, roots)).toBe(false);
    expect(sharedCredentialRead(command)).toBe(true);
  });

  it.each([
    S`echo $'\x41'`,
    S`printf $'\033[0m'`,
    S`grep $'\x1b' notes.txt`,
    S`echo ok; echo $'\101'`,
  ])('sends %s to review without asking every time', (command) => {
    expect(classifyShellCommand(command, roots)).toBe('prompt');
    expect(isReadOnlyShellInspectionCommand(command, roots)).toBe(false);
  });

  it.each([
    S`rm -rf $'\x2fhome'`,
    S`rm $'\x2drf' build`,
    S`$'\x72m' -rf build`,
    S`bash -c $'\x72m -rf build'`,
    S`find . $'\x2ddelete'`,
    S`echo $'\x2fhome' | xargs rm -rf`,
  ])('confirms a possible delete it cannot read in %s', (command) => {
    expect(deleteReason(command)).toBe('unreadable-text');
  });

  it.each([
    S`grep $'\t' a.txt`,
    S`grep "a\"b" a.txt`,
    S`grep "\\.ts" a.txt`,
    S`echo $'a\nb'`,
    S`echo $'it\'s'`,
    S`echo $'a\\b' $'\e[0m'`,
    S`echo $"hello"`,
    S`cut -d $'\t' -f1 a.tsv | sort | uniq -c`,
    S`sort -t $'\t' -k 2 a.tsv`,
    S`grep -n "sh -c \"x\"" a.txt`,
    S`cat task.sh | grep "\$HOME"`,
    S`ls "it's \"here\""`,
  ])('does not add a confirmation for %s', (command) => {
    expect(classifyShellCommand(command, roots)).toBe('auto-approve');
    expect(deleteReason(command)).toBeUndefined();
    expect(sharedCredentialRead(command)).toBe(false);
  });

  it.each([
    S`printf $'a\nb'`,
    S`sh -c "echo \"a; b\""`,
    S`bash -c $'echo a\necho b'`,
    S`git commit -m $'title\n\nbody'`,
    S`awk -F$'\t' '{print $1}' a.tsv`,
    S`rm -rf $'build output'`,
    S`echo $'\033[31mred\033[0m'`,
    S`awk -F$'\x01' '{print $1}' a.tsv`,
  ])('does not treat %s as a protected delete', (command) => {
    expect(deleteReason(command)).toBeUndefined();
  });

  describe.skipIf(process.platform === 'win32')('installed shells', () => {
    let dir = '';
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), 'cindy-quoted-text-'));
      writeFileSync(join(dir, 'sample'), 'sample text');
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    const shells = ['bash', 'zsh'].filter((shell) => existsSync(`/bin/${shell}`));
    it.each(shells)('%s reads the same text', (shell) => {
      const run = (command: string) =>
        spawnSync(`/bin/${shell}`, ['-c', command], { cwd: dir, encoding: 'utf8' }).stdout;
      expect(run(S`cat $'sample'`)).toBe('sample text');
      expect(run(S`cat sam$'ple'`)).toBe('sample text');
      expect(run(S`printf %s $'\n\t\r\a\b\e\E\f\v\\\'\"\?\x27'`)).toBe('\n\t\r\x07\b\x1b\x1b\f\v\\\'"?\'');
      for (const [index, build] of nestedShell.entries()) {
        const marker = join(dir, `marker-${index}`);
        run(build(`touch marker-${index}`));
        expect(existsSync(marker), String(index)).toBe(true);
      }
    });
  });
});
