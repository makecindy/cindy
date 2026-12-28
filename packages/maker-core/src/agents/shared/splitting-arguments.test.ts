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
