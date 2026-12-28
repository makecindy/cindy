import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  classifyShellCommand,
  findCatastrophicDeleteTarget,
  isReadOnlyShellInspectionCommand,
  shellCommandReadsCredentials,
} from './auto-review.js';
import * as autoReview from './auto-review.js';
import { findLinkedReads } from './linked-reads.js';
import { alternateDollarQuoteReadings } from './shell-input-redirections.js';

vi.mock('./auto-review.js', { spy: true });

const S = String.raw;
const roots = ['/work/project'];
const homeDir = '/home/tester';
const deleteReason = (command: string) =>
  findCatastrophicDeleteTarget(command, roots, { homeDir, platform: 'linux' })?.reason;
const sharedCredentialRead = (command: string) => shellCommandReadsCredentials(command, roots, {
  gitContentRead: () => false,
  gitConfigRead: () => false,
});

const nest = (command: string, levels: number): string => (levels === 0
  ? command
  : nest(`sh -c "${command.replace(/[\\"$`]/g, S`\$&`)}"`, levels - 1));

describe('shell quoted text', () => {
  it('uses one review limit for every reading of a command', () => {
    const command = S`cat 'a\b' $'c d'`;
    const review = (remaining: number) => {
      const budget = { remaining };
      return {
        verdict: classifyShellCommand(command, roots, { budget: { ...budget } }),
        readOnly: isReadOnlyShellInspectionCommand(command, roots, { budget: { ...budget } }),
        credentials: shellCommandReadsCredentials(command, roots, { budget: { ...budget } }),
      };
    };
    expect(review(1_000_000)).toEqual({ verdict: 'auto-approve', readOnly: true, credentials: false });
    expect(review(10)).toEqual({ verdict: 'prompt-each-time', readOnly: false, credentials: true });
    expect(review(60)).toEqual({ verdict: 'prompt-each-time', readOnly: false, credentials: true });
  });

  it('keeps ordinary nested commands within the review limit', () => {
    for (const levels of [0, 1, 2, 3, 4, 5]) {
      const command = nest(S`echo \"a\"; ls 'b c'`, levels);
      const budget = { remaining: 2_000_000 };
      classifyShellCommand(command, roots, { budget });
      expect(budget.remaining).toBeGreaterThan(2_000_000 - 400 * command.length);
      expect(deleteReason(command)).toBeUndefined();
    }
  });

  it('stops a protected delete check that reaches the review limit', () => {
    expect(deleteReason(nest(S`echo \"a\"`, 10))).toBeUndefined();
    expect(deleteReason(nest(S`echo \"a\"`, 17))).toBe('review-limit');
  });

  it.each([
    ['option letters', `printf '\\n' sh -${'c'.repeat(400_000)}-`],
    ['path separators', `printf '\\n' ${'/'.repeat(400_000)}x`],
    ['digits', `echo $'\\n' ${'1'.repeat(400_000)}`],
  ])('checks a long run of %s in one pass', (_kind, command) => {
    const check = () => deleteReason(command) ?? 'none';
    expect(runInNewContext('check()', { check }, { timeout: 15_000 })).toBe('none');
  }, 60_000);

  it('reports an unconfirmed read when the review limit is reached', () => {
    const find = () => findLinkedReads({ kind: 'exec', command: S`cat $'a b'` }, {
      cwd: tmpdir(), workspaceRoots: [tmpdir()], platform: process.platform, resolution: 'host',
    });
    expect(find()).toEqual([]);
    vi.mocked(autoReview.expansionBudget).mockReturnValueOnce({ remaining: 5 });
    expect(find()).toEqual([{ resolvedPath: tmpdir() }]);
  });

  it('reads adjacent quoted pieces without rereading the text before them', () => {
    const pieces = `echo ${`"a"'b'`.repeat(2_000)}`;
    const endsWith = String.prototype.endsWith;
    let inspected = 0;
    const spy = vi.spyOn(String.prototype, 'endsWith').mockImplementation(function (this: string, ...args) {
      inspected += this.length;
      return endsWith.apply(this, args);
    });
    try {
      expect(deleteReason(pieces)).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    expect(inspected).toBeLessThan(20 * pieces.length);
  });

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

  it.each([
    'echo a\\ #; ',
    'echo a\\\t#; ',
    'echo a\\\n#; ',
    'echo a\\ \\\n#; ',
    'echo a\\;#; ',
    'echo a\\\\\\ #; ',
    'echo a\r#; ',
    "echo 'a '#; ",
  ])('reads quoted text after a hash inside a word in %j', (prefix) => {
    expect(alternateDollarQuoteReadings(`${prefix}cat $'.env'`)).toContain(`${prefix}cat '.env'`);
  });

  it.each([
    '# ',
    'ls # ',
    'ls;# ',
    'ls\t# ',
    '(ls) # ',
    'ls a\\\\ # ',
    'ls \\\n# ',
  ])('skips the comment in %j', (prefix) => {
    expect(alternateDollarQuoteReadings(`${prefix}it's $'a'\ncat $'.env'`)).toContain(`${prefix}it's $'a'\ncat '.env'`);
  });

  const nestedShell: readonly ((next: string) => string)[] = [
    (next) => S`sh -c "echo \\'; ${next} #'"`,
    (next) => S`sh -c "echo \\\"; ${next} #\""`,
    (next) => S`sh -c "sh -c \"echo \\\\'; ${next} #'\""`,
    (next) => S`env FOO=1 bash --norc -ec "echo \\'; ${next} #'"`,
    (next) => S`find . -maxdepth 0 -exec sh -c "echo \\'; ${next} #'" \;`,
    (next) => S`grep "\\.ssh" sample; sh -c "echo \\'; ${next} #'"`,
    (next) => S`echo 'sh -c "echo \\'; sh -c "echo \\'; ${next} #'"`,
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
    S`grep "\\.ssh" notes.txt`,
    S`grep "bash \"\\.env\"" notes.txt`,
    S`grep bash -c "a\"b" notes.txt`,
    S`grep -E "(zsh|bash)\\.env" notes.txt`,
    S`rg "\\.ssh" docs`,
    S`rg -n "\\.sh$" scripts`,
    S`rg "sh -c \"cat \\.env\"" docs`,
    S`rg "git \"push\" \\+main" build.sh`,
    S`cat notes.txt | grep "\\.bashrc"`,
  ])('does not add a confirmation for %s', (command) => {
    expect(classifyShellCommand(command, roots)).toBe('auto-approve');
    expect(deleteReason(command)).toBeUndefined();
    expect(sharedCredentialRead(command)).toBe(false);
  });

  it.each([
    S`echo $'hello\nrm -rf /tmp/build'`,
    S`printf $'%s\nrm -rf /tmp/build\n' ok`,
    S`grep $'hello\nrm -rf /tmp/build' notes.txt`,
    S`ls; echo $'hello\nrm -rf /tmp/build'`,
  ])('does not ask every time for printed or searched text in %s', (command) => {
    expect(classifyShellCommand(command, roots)).not.toBe('prompt-each-time');
  });

  it.each([
    S`echo $'hello\nrm -rf /tmp/build' | sh`,
    S`{ echo $'hello\nrm -rf /tmp/build'; } | sh`,
    S`bash -c $'hello\nrm -rf /tmp/build'`,
    S`bash -c "bash -c $'hello\nrm -rf /tmp/build'"`,
    S`echo ok; bash -c $'hello\nrm -rf /tmp/build'`,
    S`echo $'hello\nrm -rf /tmp/build' > task.sh`,
    S`./echo $'hello\nrm -rf /tmp/build'`,
  ])('still asks every time when the text can run in %s', (command) => {
    expect(classifyShellCommand(command, roots)).toBe('prompt-each-time');
  });

  it('checks many shell names without rescanning the rest of the command', () => {
    const names = 'sh '.repeat(4_000);
    const tokens = vi.spyOn(Array.prototype, 'slice');
    try {
      expect(deleteReason(S`printenv '\n' ${names}`)).toBeUndefined();
      expect(tokens.mock.calls.length).toBeLessThan(2_000);
    } finally {
      tokens.mockRestore();
    }
    expect(deleteReason(S`env -u X ${names} sh -c "echo \\'; rm -rf ~ #'"`)).toBe('home-dir');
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
