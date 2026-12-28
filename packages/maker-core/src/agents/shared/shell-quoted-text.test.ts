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
    S`env -C bash grep -c "\\.ssh" notes.txt`,
    S`env --chdir sh rg -c "\\.ssh" .`,
    S`env -i -u zsh grep -c "\\.ssh" notes.txt`,
    S`nice -n 5 env -C bash grep -c "\\.ssh" notes.txt`,
    S`timeout -k 1 5 env -C bash grep -c "\\.ssh" notes.txt`,
    S`nohup env -C bash grep -c "\\.ssh" notes.txt`,
    S`flock bash grep -c "\\.ssh" notes.txt`,
    S`exec -a bash grep -c "\\.ssh" notes.txt`,
  ])('allows searches when a wrapper operand is named like a shell in %s', (command) => {
    expect(classifyShellCommand(command, roots, { platform: 'linux' })).toBe('auto-approve');
  });

  it.each([
    S`sudo -u bash grep -c "\\.ssh" notes.txt`,
    S`xargs -I bash grep -c "\\.ssh" notes.txt`,
    S`xargs -a bash grep -c "\\.ssh" notes.txt`,
    S`time -o bash grep -c "\\.ssh" notes.txt`,
    S`env -C bash git -c core.pager=cat log --grep "\\.ssh"`,
  ])('reads the searched text the same way as without quotes to undo in %s', (command) => {
    expect(classifyShellCommand(command, roots, { platform: 'linux' }))
      .toBe(classifyShellCommand(command.replace(S`\\.ssh`, 'notes'), roots, { platform: 'linux' }));
  });

  it.each([
    S`printf %s bash -c "echo \\'; rm -rf ~ #'"`,
    S`timeout 5 grep bash -c "echo \\'; rm -rf ~ #'"`,
    S`find bash -name "echo \\'; rm -rf ~ #'" -exec grep -c x {} \;`,
    S`find sh -cmin 5 -name "echo \\'; rm -rf ~ #'"`,
  ])('does not treat arguments as a nested shell in %s', (command) => {
    expect(deleteReason(command)).toBeUndefined();
  });

  it.each([
    S`find notes.txt -exec grep -e "\\.ssh" --label sh -c {} \;`,
    S`find notes.txt -execdir grep -e "\\.ssh" --label sh -c {} \;`,
    S`find notes.txt -ok grep -e "\\.ssh" --label sh -c {} \;`,
    S`find notes.txt -exec grep -e "\\.ssh" --label sh -c {} \; -exec grep -e "x" notes.txt \;`,
  ])('does not treat find search arguments as a nested shell in %s', (command) => {
    expect(classifyShellCommand(command, roots)).toBe('prompt');
  });

  it('does not upgrade a non-recursive rm target after --', () => {
    const command = S`rm -- $'file\x20name'`;
    expect(findCatastrophicDeleteTarget(command, roots, { homeDir, platform: 'linux' })).toBeNull();
    expect(classifyShellCommand(command, roots)).not.toBe('prompt-each-time');
  });

  it.each([
    S`rm $'\x2dr' -- file`,
    S`rm $'\x2drecursive' file`,
    S`rm -rf -- $'file\x20name'`,
  ])('keeps an unreadable recursive rm protected in %s', (command) => {
    expect(deleteReason(command)).toBe('unreadable-text');
  });

  it.each([
    S`find notes.txt -exec cat .env \;`,
    S`find notes.txt -exec cat ~/.ssh/id_rsa \;`,
    S`find notes.txt -exec git config --list \;`,
    S`find notes.txt -exec grep -r foo . \;`,
  ])('detects credentials read directly by find exec action in %s', (command) => {
    expect(sharedCredentialRead(command)).toBe(true);
  });

  it.each([
    S`find notes.txt -exec grep -e "\\.ssh" {} \; -exec sh -c 'true' \;`,
    S`env -C dir find notes.txt -exec grep -e "\\.ssh" {} \; -exec sh -c 'true' \;`,
  ])('keeps non-shell find search actions intact alongside a shell action in %s', (command) => {
    expect(classifyShellCommand(command, roots)).toBe('prompt');
  });

  it.each([
    S`find notes.txt -exec grep -e "\\.ssh" {} \; -exec sh -c 'cat .env' \;`,
    S`find notes.txt -exec grep -e "\\.ssh" {} \; -exec sh -c "cat \".env\"" \;`,
    S`find notes.txt -exec grep -e "\\.ssh" {} \; -exec sh -c "echo \\'; cat .env #'" \;`,
    S`find notes.txt -exec grep -e "\\.ssh" {} \; -exec sh -c "echo \\'; git config --list #'" \;`,
  ])('still catches credential reads inside a find shell action in %s', (command) => {
    expect(sharedCredentialRead(command)).toBe(true);
  });

  it.each([
    S`find notes.txt -exec sh -c "rm -rf \"~\"" \;`,
    S`find notes.txt -exec grep -e "\\.ssh" {} \; -exec sh -c "echo \\'; rm -rf ~ #'" \;`,
    S`env -C dir find notes.txt -exec grep -e "\\.ssh" {} \; -exec sh -c "echo \\'; rm -rf ~ #'" \;`,
    S`find notes.txt -exec grep -e "\\.ssh" {} \; -exec sh -c "echo \\'; rm -rf ~ #'"`,
  ])('still expands escaped quotes inside a find shell action delete in %s', (command) => {
    expect(deleteReason(command)).toBe('home-dir');
    expect(classifyShellCommand(command, roots)).toBe('prompt-each-time');
  });

  it.each([
    S`find . -exec sh -c 'rm -rf ~' \;`,
    S`find . -exec env bash -c 'rm -rf ~' \;`,
    S`find . -exec sudo sh -c 'rm -rf ~' \;`,
    S`find . -exec /home/tester/sh -c 'rm -rf ~' \;`,
    S`find . -exec busybox sh -c 'rm -rf ~' \;`,
    S`find . -exec xargs sh -c 'rm -rf ~' \;`,
    S`find . -exec timeout 5 bash -c 'rm -rf ~' \;`,
    S`find . -exec grep -e x {} \; -exec sh -c 'rm -rf ~' \;`,
    S`find . -exec find . -exec sh -c 'rm -rf ~' \; \;`,
    S`find . -okdir sh -c 'rm -rf ~' +`,
    S`find . -exec sh -c 'rm -rf ~' +`,
    S`find . -exec sh -c 'rm -rf ~'`,
  ])('keeps dangerous find exec commands protected in %s', (command) => {
    expect(classifyShellCommand(command, roots)).not.toBe('auto-approve');
  });

  it.each([
    S`find . -exec echo hi "$S" -exec rm -rf ~ \;`,
    S`find . -exec echo hi "$S" -exec grep x {} "$S" -okdir rm -rf ~ \;`,
    S`find . -exec echo hi -exec rm -rf ~ \;`,
  ])('checks every action when an earlier find action has no clear end in %s', (command) => {
    expect(deleteReason(command)).toBeDefined();
    expect(classifyShellCommand(command, roots)).toBe('prompt-each-time');
  });

  it.each([
    S`find . -name '-exec' -exec rm -rf -- '-exec' /home/tester/Documents ';'`,
    S`find . -name '-okdir' -okdir rm -rf -- '-exec' /home/tester/Documents ';'`,
    S`find . -name '-exec' -exec sh -c "rm -rf -- '-exec' \"/home/tester/Documents\"" ';'`,
  ])('preserves full argv past flag-shaped operands in %s', (command) => {
    expect(deleteReason(command)).toBe('home-critical-subdir');
    expect(classifyShellCommand(command, roots)).toBe('prompt-each-time');
  });

  it.each([
    S`find . -name '-exec' -exec git config --file '-exec' --list ';'`,
    S`find . -name '-exec' -exec grep -r -- '-exec' . ';'`,
  ])('preserves full credential argv past flag-shaped operands in %s', (command) => {
    expect(sharedCredentialRead(command)).toBe(true);
  });

  it('scans a long sequence of find actions in one pass', () => {
    const command = `find . ${Array.from({ length: 40_000 }, () => '-exec grep -e x {} \\;').join(' ')}`;
    const check = () => classifyShellCommand(command, roots);
    expect(runInNewContext('check()', { check }, { timeout: 15_000 })).toBe('prompt');
    const withShell = `find . ${Array.from({ length: 2_000 }, () => '-exec grep -e x {} \\;').join(' ')} -exec sh -c "rm -rf \\"~\\"" \\;`;
    const checkWithShell = () => deleteReason(withShell);
    expect(runInNewContext('checkWithShell()', { checkWithShell }, { timeout: 15_000 })).toBe('home-dir');
    const repeatedFlags = `find . ${Array.from({ length: 3_000 }, () => '-exec echo').join(' ')} ';'`;
    const checkRepeated = () => deleteReason(repeatedFlags);
    expect(runInNewContext('checkRepeated()', { checkRepeated }, { timeout: 15_000 })).toBe('review-limit');
  });

  it.each([
    'env -C dir', 'env -C bash', 'env -u sh', 'env A=bash', 'env -i', 'timeout 5', 'timeout -s KILL 5', 'timeout --foreground 5',
    'nohup', 'nice -n 5', 'nice -5', 'ionice -c 3', 'stdbuf -oL', 'sudo -u bash', 'sudo -n', 'doas -u bash',
    'flock bash', 'flock -n lock', 'taskset 1', 'taskset -c 1', 'exec -a grep', 'time -p', 'time -o grep', 'busybox', 'command -p',
    'env nice timeout 5 nohup', 'find bash -exec', 'find . -exec nice',
    'find . -exec grep -c bash {} \\; -exec',
  ])('checks a nested shell started through %s', (wrapper) => {
    expect(deleteReason(S`${wrapper} sh -c "echo \\'; rm -rf ~ #'"`)).toBe('home-dir');
  });

  it.each([
    'env --unknown grep', 'env -S grep', 'nice --unknown grep', 'setsid --unknown grep', 'flock --wait 5 grep',
    'sudo --unknown grep', 'watch --unknown grep', 'xargs --unknown grep', 'xargs -I grep grep', 'nsenter -t 1 -F grep',
    'setpriv --ptracer grep', 'script -c true grep', 'xargs', 'xargs -I dir', 'xargs -n 1 env -C dir',
  ])('keeps the nested reading after %s', (prefix) => {
    const command = S`${prefix} bash -c "echo \\'; cat notes.txt #'"`;
    const budget = { remaining: 1_000_000 };
    const plain = { remaining: 1_000_000 };
    shellCommandReadsCredentials(command, roots, { budget });
    shellCommandReadsCredentials(command.replace('bash', 'dir'), roots, { budget: plain });
    expect(budget.remaining).toBeLessThan(plain.remaining);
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
    S`bash -c -- $'\x72m -rf ~'`,
    S`bash -c -e $'\x72m -rf ~'`,
    S`bash $'\x2dc' 'rm -rf ~'`,
    S`bash $'\x2fscript.sh'`,
    S`bash -s $'\x41'`,
    S`bash -c 'rm -rf "$1"' _ $'\x2fhome'`,
    S`bash -c 'rm -rf "$0"' $'\x2fhome'`,
    S`bash -c 'eval "$@"' _ $'\x72m'`,
    S`bash -c 'source helper.sh' _ $'\x2fhome'`,
    S`bash -c '. helper.sh' _ $'\x2fhome'`,
    S`fish -c true -c $'\x72m -rf ~'`,
    S`find . $'\x2ddelete'`,
    S`echo $'\x2fhome' | xargs rm -rf`,
  ])('confirms a possible delete it cannot read in %s', (command) => {
    expect(deleteReason(command)).toBe('unreadable-text');
  });

  it('does not treat unused shell positional data as a protected delete', () => {
    expect(deleteReason(S`bash -c true _ $'\x41'`)).toBeUndefined();
    expect(deleteReason(S`bash -lc 'echo ok' _ $'\x41'`)).toBeUndefined();
    expect(deleteReason(S`sh -c -- true _ $'\x41'`)).toBeUndefined();
    expect(deleteReason(S`bash -c 'rm -rf ~' _ $'\x41'`)).toBe('home-dir');
  });

  it('does not treat an unreadable cd target as a deletion', () => {
    expect(deleteReason(S`cd $'c\x20d'`)).toBeUndefined();
    expect(deleteReason(S`cd $'c\x20d' && pwd`)).toBeUndefined();
    expect(classifyShellCommand(S`cd $'c\x20d' && pwd`, roots)).toBe('prompt');
    for (const command of [
      S`cd $'c\x20d' && rm -rf *`,
      S`cd $'c\x20d'; rm -rf *`,
      S`cd $'c\x20d'
rm -rf *`,
      S`(cd $'c\x20d'; rm -rf *)`,
    ]) {
      expect(classifyShellCommand(command, roots)).toBe('prompt-each-time');
    }
  });

  it.each([
    S`find . -name $'file\x2a'`,
    S`find . -iname $'file\x2a'`,
    S`find . -path $'*/file\x2a'`,
  ])('does not treat an unreadable find pattern as a deletion: %s', (command) => {
    expect(deleteReason(command)).toBeUndefined();
  });

  it('does not treat unreadable grep patterns as credential files', () => {
    expect(sharedCredentialRead(S`grep -e $'\x1b' notes.txt`)).toBe(false);
    expect(sharedCredentialRead(S`rg --regexp $'\x1b' notes.txt`)).toBe(false);
    expect(sharedCredentialRead(S`grep x $'\x2eenv'`)).toBe(true);
    expect(sharedCredentialRead(S`grep -f $'\x2eenv' notes.txt`)).toBe(true);
    expect(sharedCredentialRead(S`cat $'\x2eenv'`)).toBe(true);
  });

  it('does not treat an unreadable xargs delimiter as a deletion', () => {
    expect(deleteReason(S`xargs -d $'\x1f' printf '%s\\n'`)).toBeUndefined();
    for (const command of [
      S`xargs -d $'\x1f' rm -rf`,
      S`xargs $'\x72m' -rf`,
      S`xargs -d $'\x1f' sh -c 'rm -rf ~'`,
    ]) {
      expect(classifyShellCommand(command, roots)).not.toBe('auto-approve');
    }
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

  it('bounds xargs replacement analysis with many shell-named arguments', () => {
    const names = 'sh '.repeat(8_000);
    const withoutPlaceholder = S`printf row | xargs -I '{}' printf '%s\n' ${names}-c`;
    const withPlaceholder = S`printf row | xargs -I '{}' printf '%s\n' ${names}-c '{}'`;
    const slices = vi.spyOn(Array.prototype, 'slice');
    try {
      const checkWithout = () => deleteReason(withoutPlaceholder);
      expect(runInNewContext('checkWithout()', { checkWithout }, { timeout: 2_000 })).toBeUndefined();
      const checkWith = () => deleteReason(withPlaceholder);
      expect(runInNewContext('checkWith()', { checkWith }, { timeout: 2_000 })).toBeUndefined();
      expect(slices.mock.calls.length).toBeLessThan(2_000);
    } finally {
      slices.mockRestore();
    }
    expect(classifyShellCommand(S`printf dir | xargs -I '{}' sh -c "echo \\'; rm -rf ~ #'"`, roots)).toBe('prompt-each-time');
    expect(classifyShellCommand(S`printf sh | xargs -I '{}' '{}' -c "echo \\'; rm -rf ~ #'"`, roots)).toBe('prompt-each-time');
  });

  it('bounds comparisons across many xargs replacement options', () => {
    const smallRepeated = S`printf row | xargs ${'-I XYZ '.repeat(500)}printf '%s\n' sh -c ${'q '.repeat(500)}`;
    const smallDistinct = S`printf row | xargs ${Array.from({ length: 500 }, (_unused, index) => `-I P${index}`).join(' ')} printf '%s\n' sh -c ${'q '.repeat(500)}`;
    const includes = vi.spyOn(String.prototype, 'includes');
    try {
      expect(deleteReason(smallRepeated)).toBeUndefined();
      expect(deleteReason(smallDistinct)).toBeUndefined();
      expect(includes.mock.calls.length).toBeLessThan(10_000);
    } finally {
      includes.mockRestore();
    }

    const repeatedFlags = '-I XYZ '.repeat(14_000);
    const operands = 'q '.repeat(14_000);
    const repeatedCommand = S`printf row | xargs ${repeatedFlags}printf '%s\n' sh -c ${operands}`;
    const checkRepeated = () => deleteReason(repeatedCommand);
    expect(runInNewContext('checkRepeated()', { checkRepeated }, { timeout: 2_000 })).toBeUndefined();

    const distinctFlags = Array.from({ length: 14_000 }, (_unused, index) => `-I P${index}`).join(' ');
    const distinctCommand = S`printf row | xargs ${distinctFlags} printf '%s\n' sh -c ${operands}`;
    const checkDistinct = () => deleteReason(distinctCommand);
    expect(runInNewContext('checkDistinct()', { checkDistinct }, { timeout: 2_000 })).toBeUndefined();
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
