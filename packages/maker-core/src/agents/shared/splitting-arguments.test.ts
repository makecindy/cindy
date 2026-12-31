import { describe, expect, it } from 'vitest';

import { classifyShellCommand, isReadOnlyShellInspectionCommand } from './auto-review.js';
import {
  argumentsBeforeInputs,
  isCommandWithWriteOrRunOptions,
  readonlyCommandsWithReviewOptions,
} from './readonly-command-options.js';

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
  ['jq .', 'data.json'],
  ['yq .', 'data.yml'],
  ['base64', 'in.txt'],
  ['file', 'in.txt'],
  ['date -r', 'in.txt'],
  ['hostname', 'a'],
  ['diff a', 'b'],
  ['df -h', 'src'],
  ['wc -l', 'in.txt'],
  ['du -sh', 'src'],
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

describe('控制语法后的命令前置赋值', () => {
  it.each([
    '(LC_ALL=$LANG sort in.txt)', '! LC_ALL=$LANG sort in.txt', '{ LC_ALL=$LANG sort in.txt',
    'then LC_ALL=$LANG sort in.txt', 'do LC_ALL=$LANG sort in.txt', '! (LC_ALL=$LANG sort -- $f)',
    '( A="x y" LC_ALL=$LANG sort "$f" )',
  ])('%s 只排除命令前面的赋值', (command) => {
    expect(classifyShellCommand(command, roots, opts)).toBe('auto-approve');
    expect(isReadOnlyShellInspectionCommand(command, roots, opts)).toBe(true);
  });

  it('完整命令组与使用常量赋值时的判断一致', () => {
    const command = '{ LC_ALL=$LANG sort in.txt; }';
    const literal = '{ LC_ALL=C sort in.txt; }';
    expect(classifyShellCommand(command, roots, opts)).toBe(classifyShellCommand(literal, roots, opts));
    expect(isReadOnlyShellInspectionCommand(command, roots, opts)).toBe(isReadOnlyShellInspectionCommand(literal, roots, opts));
  });

  it.each([
    '(sort $f)', '! sort $f', '(LC_ALL=x sort $f)', '! LC_ALL=$LANG sort $f', '(sort A=$LANG in.txt)',
    'time LC_ALL=$LANG sort in.txt', 'env LC_ALL=$LANG sort in.txt', '(PATH=$LANG sort in.txt)', '! LD_PRELOAD=$LANG sort in.txt',
  ])('%s 仍审核参数展开和敏感赋值', (command) => {
    expect(classifyShellCommand(command, roots, opts)).toBe('prompt');
    expect(isReadOnlyShellInspectionCommand(command, roots, opts)).toBe(false);
  });
});

describe('选项结束之后的参数', () => {
  it.each([
    'sort --', 'sort -r --', 'sort -k 2 --', 'sort -k2 --', 'sort --key=2 --', 'sort in.txt --', "sort -t ' ' --",
    'rg --', 'rg foo --', "rg -n 'a$' --", 'rg -e foo --', 'rg -t ts foo --', 'ag foo --', 'ag -C 2 foo --',
    'tree --', 'tree -L 2 --', 'file --', 'file -b --', 'base64 --', 'base64 -d --', 'sed -n -- 1,5p', 'sed -n 1,5p --',
    'timeout 5 sort --', 'flock lock.txt sort --', 'watch -x sort --', 'LC_ALL=$LANG sort --', 'env -- sort --',
  ])('%s 后面只会当作输入,保持直接放行', (command) => {
    for (const operand of ['$FILE', '$FILE $OTHER', '"$@"', '${FILE}', 'src/$FILE', '{a,-x}', '$FILE 2>/dev/null', '$FILE | head -5']) {
      expect(classifyShellCommand(`${command} ${operand}`, roots, opts), operand).toBe('auto-approve');
      expect(classifyShellCommand(`(pwd && ${command} ${operand})`, roots, opts), operand).toBe('auto-approve');
    }
  });

  it.each([
    'uniq --', 'uniq -f 1 --', 'find --', 'find . -name --', 'date --', 'ps --', 'yq . --', 'curl -s --', 'gh pr view --',
    'sort -k --', 'sort -t --', 'sort --key --', 'sort -rk --', 'rg -e --', 'rg -g --', 'rg foo -A --', 'ag -G --',
    'tree -L --', 'tree -P --', 'file -m --', 'base64 -i --', 'base64 -di --', 'base64 -w --',
    'sort $OTHER --', 'sort "$OTHER" --', 'sort -k $OTHER --', 'sort $HOME --', 'sort * --', 'sort {a,b} --', 'sort $OTHER -- --',
    'sort -k 2>/dev/null --', 'sort -k <<<x --', "sort $'a' --", 'sort --$OTHER', 'sort --"$OTHER"', 'sort "-- "', 'sort \\ --',
    'git log --decorate-refs --', 'git log --grep --', 'git log -S --', 'git log -n --', 'git log --unknown --', 'git --namespace -- log',
    'git log "$OTHER" --', 'git remote --', 'git reflog --', 'git branch --list --', 'git tag -l --', 'git cat-file -p --',
    'env -- sort', 'env -u sort -- sort', 'flock -- lock.txt sort', 'timeout $OTHER sort --', 'watch sort --', 'watch -- sort',
    "watch 'sort' --", 'sed -n --', 'sed -nE --', 'awk -l x', 'awk --include x',
  ])('%s 不能确定后面都是输入时送审', (command) => {
    for (const operand of ['$FILE', '$FILE $OTHER']) {
      expect(classifyShellCommand(`${command} ${operand}`, roots, opts), operand).not.toBe('auto-approve');
      expect(isReadOnlyShellInspectionCommand(`${command} ${operand}`, roots, opts), operand).toBe(false);
    }
  });

  it('包装命令交给 shell 的文字里同样适用', () => {
    expect(classifyShellCommand("watch 'sort -- $FILE'", roots, opts)).toBe('auto-approve');
    expect(classifyShellCommand('flock lock.txt -c "sort -- \\$FILE"', roots, opts)).toBe('auto-approve');
    for (const command of ['watch "sort -- $FILE"', 'watch sort -- "$FILE"', "watch 'sort -k -- $FILE'", "watch 'uniq -- $FILE'"]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt');
    }
  });

  it('交给 shell 的文字含多条命令时逐条判断', () => {
    for (const text of ['sort -- $FILE | head -5', 'sort -- $FILE; sort -r -- $FILE', 'ls && sort "$FILE"', 'sort a.txt; ls $FILE']) {
      const literal = text.replaceAll('$FILE', 'a.txt');
      expect(classifyShellCommand(`watch '${text}'`, roots, opts), text).toBe(classifyShellCommand(`watch '${literal}'`, roots, opts));
    }
    for (const text of ['sort -- $FILE; uniq $FILE', 'ls; sort $FILE', 'cat a.txt | uniq $FILE', 'sort $FILE; sort -- $FILE', 'ls; env sort $FILE']) {
      expect(classifyShellCommand(`watch '${text}'`, roots, opts), text).toBe('prompt');
    }
  });

  it('交给 shell 的文字含 heredoc 时正文不当成命令，后续真实命令仍正常判断', () => {
    for (const command of [
      "watch 'cat <<EOF\nsort $FILE\nEOF\nls'",
      'watch \'cat <<EOF\nwatch sort "$FILE"\nEOF\nsort "$SAFE"\'',
      "watch 'sort <<EOF\n$FILE\nEOF'",
      'flock /dev/null -c \'cat <<EOF\n# heading\nEOF\nsort "$FILE"\'',
      'watch "cat <<\'EOF\'\nit\'s\nEOF\nls"',
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('auto-approve');
    }
    for (const command of [
      "watch 'cat <<EOF\nhello\nEOF\nsort $FILE'",
      "watch 'sort <<EOF\n$FILE\nEOF\nsort $REAL'",
      "watch 'sort $BAD <<EOF\na\nEOF'",
      'flock /dev/null -c "cat <<EOF\nit\'s\nEOF\nsort \\$FILE"',
      'watch \'cat <<EOF\nhello\nEOF\nwatch sort "$FILE"\'',
      "watch 'cat <<EOF\n$(pwd)\nEOF\nls'",
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt');
    }
    for (const command of [
      "watch 'cat <<EOF\nhello'",
      "watch 'sort <<EOF'",
      "watch 'cat <<EOF\n$(rm -rf /)\nEOF\nls'",
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt-each-time');
    }
  });

  it('引号里的文字不算前面变量名的一部分', () => {
    for (const command of ['sort "$HOME"$X', 'sort f$H"OME"', 'sort $H""OME', 'sort $H\\OME', "sort $H'OME'", 'sort $H\\\n"OME"', 'sort {a,\\\n"-r"}']) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt');
    }
    for (const command of ['sort $HOME"$FILE"', "sort $HOME'/a b'", 'sort $HO\\\nME/a.txt', 'sort a"$FILE"']) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('auto-approve');
    }
  });

  it('命令替换仍按里面的命令审核', () => {
    for (const command of ['sort -- $(ls)', 'sort -- `ls`', 'git log -- $(git ls-files)', 'sort -- ${FILE:-a}', 'sort -- "$(ls)"']) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt');
      expect(isReadOnlyShellInspectionCommand(command, roots, opts), command).toBe(false);
    }
    for (const command of ['sort -- $(sudo id)', 'sort -- `sudo id`', "awk '{print}' $(sudo id)"]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt-each-time');
    }
  });

  it.each(['sed -n -- $p in.txt', 'sed -- $p in.txt', 'sed -n -- 1,$p in.txt'])('%s 的脚本参数仍需审核', (command) => {
    expect(classifyShellCommand(command, roots, opts)).toBe('prompt');
    expect(isReadOnlyShellInspectionCommand(command, roots, opts)).toBe(false);
    const args = command.split(' ').slice(1);
    expect(argumentsBeforeInputs('sed', args)).toBe(args.indexOf('in.txt'));
  });

  it.each(['sed -n 1p -- $f', 'sed -n -- 1p $f'])('%s 只展开输入文件时保持放行', (command) => {
    expect(classifyShellCommand(command, roots, opts)).toBe('auto-approve');
    expect(isReadOnlyShellInspectionCommand(command, roots, opts)).toBe(true);
  });

  it('awk 的脚本之后不再解析选项', () => {
    for (const command of [
      "awk '{print $1}' $FILE", "awk -F, '{print $1}' $FILE", "awk -F ',' -v n=1 '{print n}' $FILE", "awk -- '{print}' $FILE",
    ]) {
      expect(isReadOnlyShellInspectionCommand(command, roots, opts), command).toBe(true);
    }
    for (const command of [
      'awk $FILE', "awk $FILE '{print}'", "awk -v n=$FILE '{print n}' a.txt", "awk -F $FILE '{print}' a.txt", "awk -v \"n=$FILE\" '{print}' $FILE",
      "awk -v '{print}' $FILE",
    ]) {
      expect(isReadOnlyShellInspectionCommand(command, roots, opts), command).toBe(false);
    }
  });
});

describe('here-string 操作数不参与命令行参数展开检查', () => {
  it.each([
    'sort <<< $TEXT',
    'sed -n 1p <<< $TEXT',
    'base64 <<< $TEXT',
    'rg foo <<< $TEXT',
    'sort <<<$TEXT',
    'sort in.txt<<<$TEXT',
    'sort 0<<< $TEXT',
    'sort -r <<< ${TEXT}',
    'sort <<< "$@"',
    'sort <<< $@',
    'sort <<< a$TEXT',
    'sort <<< "a b"$TEXT',
    'sort <<< $TEXT 2>/dev/null',
    'sort <<< $TEXT <<< $OTHER',
    'sort -- $FILE <<< $TEXT',
    'LC_ALL=$LANG sort <<< $TEXT',
    '(sort <<< $TEXT)',
    '! sort <<< $TEXT',
    '(LC_ALL=$LANG sort <<< $TEXT)',
    'sort <<< $TEXT | head -5',
  ])('%s 只把展开作为标准输入,保持放行', (command) => {
    expect(classifyShellCommand(command, roots, opts)).toBe('auto-approve');
    expect(isReadOnlyShellInspectionCommand(command, roots, opts)).toBe(true);
  });

  it.each([
    "watch 'sort <<< $TEXT'",
    'watch "sort <<< \\$TEXT"',
    "flock lock.txt -c 'sort <<< $TEXT'",
    'flock lock.txt -c "sort <<< \\$TEXT"',
  ])('%s 包装命令里的 here-string 保持放行', (command) => {
    expect(classifyShellCommand(command, roots, opts)).toBe('auto-approve');
  });

  it.each([
    'sort <<< $TEXT $FILE',
    'sort <<<$TEXT $FILE',
    'sort <<< "$TEXT" $FILE',
    'sort <<< "a b" $FILE',
    "sort <<< 'a b' $FILE",
    "sort <<< 'a\\' $FILE",
    'sort <<< "a\\\\" $FILE',
    "sort <<< $'a\\'' $FILE",
    "sort <<< $$'a\\' $FILE",
    'sort <<< "" $FILE',
    'sort <<< $TEXT {a,-x}',
    'sort $FD<<< $TEXT',
    'sed -n $SCRIPT <<< $TEXT',
    'sed -n -- $SCRIPT <<< $TEXT',
    "sort '<<<' $FILE",
    'sort "<<<" $FILE',
    "sort $'<<<' $FILE",
    'sort \\<<< $FILE',
    'sort <\\<< $FILE',
    'sort <<\\< $FILE',
    "sort $$'<<<' $FILE",
    'sort <<<< $FILE',
    'sort << $FILE',
    'sort <<- $FILE',
    'sort <<< "unclosed $FILE',
    "sort <<< 'unclosed $FILE",
    "sort <<< $'unclosed\\' $FILE",
    'sort <<< $(pwd)',
    'sort <<< "$(pwd)"',
    'sort <<< `pwd`',
    'sort <<< "`pwd`"',
    'sort <<< ${TEXT:-x}',
    'sort <<< "${TEXT:-x}"',
    'sort <<< ${TEXT:=x}',
    'sort <<< <(pwd)',
    'sort <<< $TEXT -o out.txt',
    'sort <<< $TEXT > out.txt',
    'uniq <<< $TEXT',
    'sort <<< {a,-o}',
    'sort <<< $TEXT-o',
  ])('%s 含其他参数展开、命令替换或非常规写法时仍送审', (command) => {
    expect(classifyShellCommand(command, roots, opts)).not.toBe('auto-approve');
    expect(isReadOnlyShellInspectionCommand(command, roots, opts)).toBe(false);
  });

  it('here-string 内高危命令替换与包装命令里的其他展开保持从严', () => {
    for (const command of ['sort <<< $(sudo id)', 'sort <<< "$(sudo id)"']) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt-each-time');
    }
    for (const command of [
      "watch 'sort <<< $TEXT $FILE'",
      "watch 'sort <<< $(pwd)'",
      'watch "sort <<< $TEXT"',
      'flock lock.txt -c "sort <<< $TEXT"',
      'watch sort \'<<<\' "$FILE"',
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt');
    }
  });
});

describe('引号内字面量与无害重定向位置不引起多余送审', () => {
  it.each([
    `flock /dev/null -c 'rg "#TODO" "./$DIR"'`,
    `watch 'rg "#TODO" "./$DIR"'`,
    `watch 'sed -n "s#a#b#" "./$FILE"'`,
    `flock /dev/null -c "rg '#TODO' './\\$DIR'"`,
    `watch 'sort \\# "$FILE"'`,
    `flock /dev/null -c 'rg -e "watch" -e "foo|bar" "./$DIR"'`,
    `watch 'rg -e "flock" -e "a;b" "./$DIR"'`,
    `flock /dev/null -c 'rg -e "watch" "./$DIR" | cat'`,
    'timeout 5 sort 2>/dev/null -- $FILE',
    "watch 'sort 2>/dev/null -- $FILE'",
  ])('%s 保持直接放行', (command) => {
    expect(classifyShellCommand(command, roots, opts)).toBe('auto-approve');
  });

  it.each([
    'sort 2>/dev/null -- $FILE',
    'sort 2> /dev/null -- $FILE',
    'sort 2>&1 -- $FILE',
    'sort -r 2>/dev/null -- $FILE',
    'sed -n 1p 2>/dev/null -- $f',
  ])('%s 的 -- 前无害重定向两处入口均放行', (command) => {
    expect(classifyShellCommand(command, roots, opts)).toBe('auto-approve');
    expect(isReadOnlyShellInspectionCommand(command, roots, opts)).toBe(true);
  });

  it.each([
    `watch 'rg "#TODO" $DIR'`,
    `watch 'rg "#TODO" "./$DIR" # comment'`,
    `watch 'sort "unclosed # $FILE'`,
    `watch 'sort "\\\\"# $FILE"'`,
    `watch 'sort \\\\# "$FILE"'`,
    `watch "sort \\"#$FILE\\""`,
    `watch 'sort "#$(pwd)"'`,
    "watch 'sort \"#a\nb\" \"$FILE\"'",
    `flock /dev/null -c 'rg -e "watch" -e "foo|bar" $DIR'`,
    `watch 'sort a.txt; timeout 5 watch sort "$FILE"'`,
    `watch 'sort a.txt; (LC_ALL=C flock lock.txt -c "sort $FILE")'`,
    `watch 'sort a.txt && sg staff sort "$FILE"'`,
    `watch 'sort a.txt | /usr/bin/watch sort "$FILE"'`,
    `watch 'sort a.txt; \\watch sort "$FILE"'`,
    `watch 'sort a.txt; env $X watch sort "$FILE"'`,
    'flock 2>/dev/null lock.txt sort -- $FILE',
    "watch 'sort -k 2>/dev/null -- $FILE'",
    'watch sort 2>/dev/null -- $FILE',
  ])('%s 含未引用注释、后续包装命令或危险写法时仍送审', (command) => {
    expect(classifyShellCommand(command, roots, opts)).toBe('prompt');
  });

  it.each([
    'sort -k 2> /dev/null -- $FILE',
    'sort 2>/dev/null -k -- $FILE',
    'sort 2>/tmp/out -- $FILE',
    'sort 2>/dev/null $OTHER -- $FILE',
    'sed -n 2>/dev/null -- $p in.txt',
    'sed 2>/dev/null -- $p in.txt',
    'awk 2>/dev/null $p in.txt',
    'uniq 2>/dev/null -- $FILE',
  ])('%s 含不安全选项或重定向时两处入口均送审', (command) => {
    expect(classifyShellCommand(command, roots, opts)).not.toBe('auto-approve');
    expect(isReadOnlyShellInspectionCommand(command, roots, opts)).toBe(false);
  });
});

describe('带写入或执行选项的只读命令覆盖检查', () => {
  it('READONLY_COMMAND_OPTIONS 中带 reviewLong 的命令均已纳入展开检查或显式豁免', () => {
    const exemptReasons: Readonly<Record<string, string>> = {};
    const uncovered = readonlyCommandsWithReviewOptions().filter((bin) =>
      !isCommandWithWriteOrRunOptions(bin) && !exemptReasons[bin]?.trim());
    expect(uncovered).toEqual([]);
  });

  it.each([
    'jq . $FILE',
    'jq $FILTER data.json',
    'jq -- $FILTER data.json',
    'hostname $HOST',
    'hostname -s $HOST',
    'hostname -- $HOST',
    'hostname {-s,newname}',
    'diff $A $B',
    'diff -u a $B',
    'diff -L -- $A $B',
    'df -h $DIR',
    'df -t -- $DIR',
    'wc -l $FILE',
    'du -sh $DIR',
    'du -d -- $DIR',
  ])('%s 含未加引号展开时送审且不判只读', (command) => {
    expect(classifyShellCommand(command, roots, opts)).toBe('prompt');
    expect(isReadOnlyShellInspectionCommand(command, roots, opts)).toBe(false);
  });

  it.each([
    'jq . "$FILE"',
    "jq -r '.a' \"$FILE\"",
    'hostname -s',
    'diff "$A" "$B"',
    'diff -- $A $B',
    'diff -u -- $A $B',
    'df -h "$DIR"',
    'df -h -- $DIR',
    'wc -l "$FILE"',
    'wc -l -- $FILE',
    'du -sh "$DIR"',
    'du -sh -- $DIR',
  ])('%s 加引号或选项结束后的输入参数保持放行', (command) => {
    expect(classifyShellCommand(command, roots, opts)).toBe('auto-approve');
    expect(isReadOnlyShellInspectionCommand(command, roots, opts)).toBe(true);
  });
});

describe('参数展开不会多出选项时保持直接放行', () => {
  it.each([
    'ls "$HOME/x"', 'cat "$FILE"', 'ls $HOME/x', 'grep foo $HOME/a.txt', 'cat $FILE', 'grep $PATTERN notes.txt',
    'head -20 $FILE', 'ls $DIR', 'echo $PATH', 'echo ${FILE}', 'stat $FILE', 'test -f $FILE',
    'md5 $FILE', 'md5sum $FILE', 'sha256sum $FILE', 'cksum $FILE', 'cmp $A $B', 'cut -f1 $FILE', 'nl $FILE', 'tac $FILE', 'column -t $FILE',
    'wc -l "$FILE"', 'du -sh "$DIR"', 'df -h "$DIR"', 'jq . "$FILE"', 'diff "$A" "$B"',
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
