import { describe, expect, it } from 'vitest';

import { classifyShellCommand, isReadOnlyShellInspectionCommand } from './auto-review.js';

const roots = ['/repo'];
const opts = { cwd: '/repo', platform: 'darwin' as const };

const COMMANDS_WITH_REVIEWED_OPTIONS: readonly (readonly [command: string, operand: string])[] = [
  ['sort', 'in.txt'],
  ['sort -k', '2'],
  ['uniq -f', '1'],
  ['find', 'src'],
  ['find . -name', 'a'],
  ['rg foo', 'src'],
  ['rg -e', 'foo'],
  ['ag foo', 'src'],
  ['tree', 'src'],
  ['yq .', 'data.yml'],
  ['base64', 'in.txt'],
  ['file', 'in.txt'],
  ['date -r', 'in.txt'],
  ['ps -p', '1'],
  ['sed -n 1p', 'in.txt'],
  ['git log', 'HEAD'],
  ['git show', 'HEAD'],
  ['gh pr view', '1'],
  ['curl -s', 'https://example.com/a'],
];

const SPLITTING_TEXT = [
  '${IFS}x', '$IFS', '$FILE', '${FILE}', '$1', '$_', '$*', '$@', '"$@"', '$=FILE', '"$=FILE"', '$HOME$FILE',
  '${HOME}${FILE}', '$HOMEDIR',
];

function expectReviewed(command: string): void {
  expect(classifyShellCommand(command, roots, opts), command).not.toBe('auto-approve');
  expect(isReadOnlyShellInspectionCommand(command, roots, opts), command).toBe(false);
}

describe('参数展开后可能变成多个参数', () => {
  it.each(COMMANDS_WITH_REVIEWED_OPTIONS)('%s 的参数含未加引号的展开时送审', (command, operand) => {
    for (const text of SPLITTING_TEXT) {
      expectReviewed(`${command} ${operand}${text}`);
      expectReviewed(`pwd && ${command} ${operand}${text}`);
    }
    for (const text of ['$(pwd)', '`pwd`', '${FILE:-x}', '${FILE:+x}', '${FILE/a/b}']) {
      expectReviewed(`${command} ${operand}${text}`);
    }
  });

  it.each(COMMANDS_WITH_REVIEWED_OPTIONS)('%s 的参数由大括号展开出选项时送审', (command, operand) => {
    for (const words of [
      `{${operand},-x}`, `{-x,${operand}}`, `{${operand},"-x"}`, `{${operand},\\-x}`, `{${operand},-{x,y}}`,
      `{,a}{-x,b}`, `{,a}-x`, `""{${operand},-x}`, `{${operand},$'\\x2dx'}`, '{+..-}x', '{+../}x',
    ]) {
      expectReviewed(`${command} ${words}`);
    }
  });

  it('包装命令会再次解析的文字按未加引号处理', () => {
    for (const command of [
      "watch 'sort in.txt$FILE'",
      "watch sort 'in.txt$FILE'",
      "flock lock.txt -c 'sort in.txt$FILE'",
      "timeout 5 watch 'git log HEAD$FILE'",
      'timeout 5 sort in.txt$FILE',
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt');
    }
  });
});

const TEXT_WRAPPERS = ['watch', 'watch -n 5', 'flock lock.txt -c', 'flock lock.txt', 'sg staff -c', 'sg staff'];

describe('包装命令交给 shell 的整条文字', () => {
  it.each(TEXT_WRAPPERS)('%s 保留里层引号', (wrapper) => {
    for (const text of ['sort "./$FILE"', 'git log "$REF"', 'timeout 5 rg "a\\$" "$DIR"', 'sort {a,b}.txt', 'sort $HOME/in.txt']) {
      const escaped = text.replace(/["$\\]/g, '\\$&');
      for (const command of [
        `${wrapper} '${text}'`, `${wrapper} "${escaped}"`, `(${wrapper} '${text}')`, `( ${wrapper} "${escaped}" )`,
        `${wrapper} '${text}' && pwd`, `${wrapper} '${text}' | head -5`,
      ]) {
        expect(classifyShellCommand(command, roots, opts), command).toBe('auto-approve');
      }
    }
  });

  it.each([...TEXT_WRAPPERS, 'script -q /dev/null -c', 'script /dev/null --command'])('%s 的里层文字没有引号或来源不确定时送审', (wrapper) => {
    for (const text of [
      "'sort $FILE'", `'sort "a"$FILE'`, `'sort "$@"'`, "'sort {a,-x}'", '"sort $FILE"', '"sort \\$FILE"',
      `"sort '$FILE'"`, '"sort \\"$FILE\\""', '"sort \\"\\$FILE\\"$FILE"', '"sort \\\\$FILE"', '"sort "\\$FILE', `'sort "'$FILE'"'`, `'sort "'"$FILE"'"'`,
      `'watch sort "$FILE"'`, `'flock b.txt -c "sort $FILE"'`, `'sort "$FILE" #"'`,
    ]) {
      expect(classifyShellCommand(`${wrapper} ${text}`, roots, opts), text).toBe('prompt');
    }
  });

  it('分开传的参数由包装命令拼接时送审', () => {
    for (const command of [
      'watch sort "$FILE"', `watch sort '"$FILE"'`, 'watch -n 5 git log "$REF"', 'sg staff sort "$FILE"',
      'flock lock.txt watch sort "$FILE"', `env -u 'sort "$FILE"' watch sort "$FILE"`,
      `env -u 'sort "$FILE"' watch "sort $FILE"`, `flock 'sort "$FILE"' sort $FILE`,
      "script --command='sort $FILE' /dev/null",
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt');
    }
  });

  it.each([
    'watch -x', 'watch --exec', 'watch --exe', 'watch -tx', 'watch -xd', 'watch -d -x', 'watch -x -n 5', 'watch -n 5 -x',
    'watch -n1 -x', 'watch --interval=5 --exec', 'watch -x --', 'watch -xt -q 3', 'watch --diff --exec',
    'flock lock.txt', 'flock -n lock.txt', 'flock --close lock.txt', 'flock --clo lock.txt', 'flock -o lock.txt',
    'flock --conflict-exit-code 75 lock.txt', 'flock --conflict-exit-code=75 lock.txt', 'flock -E 75 lock.txt',
    'flock -E75 lock.txt', 'flock -nx --timeout 5 lock.txt', 'flock --fcntl lock.txt',
    'flock /var/lock/watch', 'flock lock.txt watch -x', 'timeout 5 watch -x', 'watch -x flock lock.txt', 'env -u watch',
  ])('%s 直接执行后面的参数,按外层引号判断', (wrapper) => {
    for (const command of ['sort "$FILE"', 'rg -c "$PATTERN" src', 'rg -x "$PATTERN" src', 'rg watch "$DIR"']) {
      expect(classifyShellCommand(`${wrapper} ${command}`, roots, opts), command).toBe('auto-approve');
    }
    expect(classifyShellCommand(`${wrapper} sort $FILE`, roots, opts)).toBe('prompt');
    expect(classifyShellCommand(`${wrapper} sort {a,-x}`, roots, opts)).toBe('prompt');
  });

  it.each([
    'watch', 'watch -t', 'watch -dx', 'watch -n1x', 'watch -n 5', 'watch --e', 'watch --ex=1 --unknown', 'watch -n -x',
    'watch -- ', 'flock lock.txt -c', 'flock lock.txt --command', 'flock lock.txt --command=x', 'flock lock.txt --comm',
    'flock --unknown lock.txt', 'flock -c lock.txt', 'flock -nc lock.txt', 'flock lock.txt watch',
    'watch -x watch', 'sg staff', 'sg staff -c', 'sg - staff', 'script /dev/null', 'script -q /dev/null',
  ])('%s 拼接后面的参数或无法确定时送审', (wrapper) => {
    for (const command of ['sort "$FILE"', 'rg -x "$PATTERN" src', 'rg -c "$PATTERN" src']) {
      expect(classifyShellCommand(`${wrapper} ${command}`, roots, opts), command).toBe('prompt');
    }
  });

  it('里层命令再包一层时按每层自己的选项判断', () => {
    for (const command of [
      `watch 'flock lock.txt sort "$FILE"'`, `watch 'rg watch "$DIR"'`, `flock /var/lock/watch -c 'sort "$FILE"'`,
      `flock --close lock.txt -c 'sort "$FILE"'`, `flock lock.txt --command 'sort "$FILE"'`,
      `sg - staff -c 'sort "$FILE"'`, `flock lock.txt -c 'sort "$FILE"' 2>/dev/null`, `watch 'watch -x sort "$FILE"'`,
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('auto-approve');
    }
    for (const command of [
      `watch 'watch sort "$FILE"'`, `watch 'sort a.txt; watch sort "$FILE"'`, `watch -x watch 'sort $FILE'`,
      `flock lock.txt watch 'sort $FILE'`, 'flock --fd 9 sort $FILE', "flock --fd 9 -c 'sort $FILE'",
      '(watch sort "$FILE")', '( watch sort "$FILE" )', '{ watch sort "$FILE"; }', "(watch 'sort $FILE')", 'LANG=C watch sort "$FILE"',
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt');
    }
  });
});

describe('参数展开不会多出选项时保持直接放行', () => {
  it.each([
    'ls "$HOME/x"', 'cat "$FILE"', 'ls $HOME/x', 'grep foo $HOME/a.txt', 'cat $FILE', 'grep $PATTERN notes.txt',
    'wc -l $FILE', 'head -20 $FILE', 'du -sh $DIR', 'ls $DIR', 'echo $PATH', 'echo ${FILE}', "jq . $FILE",
    'diff $A $B', 'stat $FILE', 'test -f $FILE',
    'sort "$FILE"', 'sort "${FILE}"', 'sort -k 2 "$DIR/in.txt"', 'find "$DIR" -name "[b]ook.ts"', 'rg foo "$DIR"/src',
    'rg "$PATTERN" src', 'git log "$REF"', 'sed -n 1,5p "$FILE"', 'gh pr view "$NUMBER"',
    'timeout 5 git log "$REF"', 'rg watch "$DIR"',
    'sort $HOME/in.txt', 'sort ${HOME}/in.txt', 'find $HOME/src -name a.ts', 'rg foo $HOME/src', 'find $TMPDIR -name a',
    'ps -o args= -p $PPID', 'ps -u $USER',
    "rg 'a$' src", 'rg "a$" src', "rg '$name' src", 'rg "\\$name" src', 'rg \\$name src', "sed -n '1,$p' in.txt",
    'sed -n "100,$p" in.txt', "rg 'a{1,-2}' src", "rg -e '{a,-b}' src",
    'rg foo src/{a,b}', 'rg foo {a,b}', 'find src/{a,b} -name a.ts', 'find {src,test-data} -name a.ts',
    'find {../a,../b} -name a.ts', 'sort {a,b}.txt', 'sort in{1..3}.txt', 'sort {1..3}.txt', 'git log {main,dev}',
    'LC_ALL=$LANG sort in.txt', 'sort in.txt 2>/dev/null',
  ])('%s', (command) => {
    expect(classifyShellCommand(command, roots, opts)).toBe('auto-approve');
  });
});
