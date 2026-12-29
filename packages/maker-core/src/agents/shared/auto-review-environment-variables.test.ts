import { describe, expect, it } from 'vitest';
import { classifyShellCommand, isReadOnlyShellInspectionCommand } from './auto-review.js';

const roots = ['/repo'];
const opts = { platform: 'darwin' as const };

const REVIEWED_VARIABLES = [
  'GIT_CONFIG_PARAMETERS', 'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_EXEC_PATH', 'GIT_TEST_FSMONITOR',
  'GIT_ASKPASS', 'SSH_ASKPASS',
  'HOME', 'XDG_CONFIG_HOME', 'HOMEDRIVE', 'HOMEPATH', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'AppData', 'LocalAppData',
  'RIPGREP_CONFIG_PATH', 'CURL_HOME', 'GH_CONFIG_DIR',
  'LESS', 'LESSOPEN', 'LESSKEY', 'LESSKEYIN', 'LESSKEY_SYSTEM', 'LESSKEYIN_SYSTEM',
  'LESSKEY_CONTENT', 'LESSKEY_CONTENT_SYSTEM', 'MORE',
  'SHELL', 'ZDOTDIR', 'DEVELOPER_DIR', 'GCONV_PATH',
  'OPENSSL_CONF', 'OPENSSL_CONF_INCLUDE', 'OPENSSL_ENGINES', 'OPENSSL_MODULES',
  'MAGICK_HOME', 'MAGICK_CONFIGURE_PATH', 'MAGICK_CODER_MODULE_PATH', 'MAGICK_FILTER_MODULE_PATH',
  'PYTHONHOME', 'PYTHONUSERBASE', 'PYTHONPYCACHEPREFIX', 'PYTHONWARNINGS',
  'TCL_LIBRARY', 'TCLLIBPATH', 'TCL8_6_TM_PATH', 'DOTDIR',
];

const UNREVIEWED_ASSIGNMENTS = [
  'LANG=C', 'LC_ALL=C', 'TZ=UTC', 'NO_COLOR=1', 'TERM=dumb', 'CLICOLOR_FORCE=1', 'COLUMNS=200', 'FOO=bar',
  'GIT_OPTIONAL_LOCKS=0', 'GIT_TERMINAL_PROMPT=0', 'GIT_CONFIG_NOSYSTEM=1', 'GIT_LITERAL_PATHSPECS=1',
  'GIT_CEILING_DIRECTORIES=/repo', 'GIT_AUTHOR_NAME=x', 'LESSCHARSET=utf-8',
  'GH_FORCE_TTY=1', 'GH_PROMPT_DISABLED=1', 'GH_REPO=owner/repo', 'GH_HOST=github.example.com',
  'HTTPS_PROXY=http://proxy.example.com:8080', 'NO_PROXY=example.com',
  'JAVA_HOME=/opt/jdk', 'GOHOME=x', 'MY_GIT_DIR=x', 'GIT_DIRECTORY=x',
];

describe('补全需要审核的环境变量', () => {
  it.each(REVIEWED_VARIABLES)('%s 在各种赋值写法下都送审', (name) => {
    for (const command of [
      `${name}=x ls`,
      `${name}='x y' ls`,
      `LANG=C ${name}=x ls`,
      `env ${name}=x ls`,
      `env LANG=C "${name}=x" ls`,
      `command env ${name}=x ls`,
      `(${name}=x ls)`,
      `( ${name}=x ls )`,
      `{ ${name}=x ls; }`,
      `pwd && ${name}=x ls`,
      `pwd;${name}=x ls`,
      `pwd\n${name}=x ls`,
      `export ${name}=x; ls`,
      `(export ${name}=x && ls)`,
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt');
      expect(isReadOnlyShellInspectionCommand(command, roots, opts), command).toBe(false);
    }
  });

  it.each(['HOME', 'SHELL', 'GIT_DIR', 'LESS', 'PYTHONHOME', 'FOO'])('%s 的值带引号时不影响同一命令里其他内容的判断', (name) => {
    for (const value of ["'rg '", '"grep "', "' -m '", '" --body "', "'x'"]) {
      const quote = value[0]!;
      for (const command of [
        `${name}=${value} sudo id # ${quote}`,
        `env ${name}=${value} sudo id # ${quote}`,
        `LANG=C ${name}=${value} sudo id # ${quote}`,
      ]) {
        expect(classifyShellCommand(command, roots, opts), command).toBe('prompt-each-time');
      }
    }
  });

  it.each(['PATH', 'GIT_PAGER'])('引号文本里出现 %s 的赋值字样时不影响后面命令的判断', (name) => {
    for (const command of [
      `echo --body " ${name}='x"; sudo id # ' "`,
      `echo -m ' ${name}="x'; sudo id # " '`,
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt-each-time');
    }
  });

  it.each(['HOME', 'GIT_DIR', 'LESS', 'PATH'])('引号文本里出现 %s 的赋值字样时仍能识别后面真正的赋值', (name) => {
    for (const command of [
      `echo --body " ${name}='x"; ${name}=x ls # ' "`,
      `echo --body " ${name}='x"; env LANG=C ${name}=x ls # ' "`,
      `echo --body " ${name}='x"; (${name}=x ls) # ' "`,
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt');
      expect(isReadOnlyShellInspectionCommand(command, roots, opts), command).toBe(false);
    }
  });

  it('列出全部环境变量的命令带有赋值时仍每次确认', () => {
    for (const command of ['env HOME=x', 'env PATH=x', 'HOME=x env', 'HOME=x printenv', 'GIT_DIR=x ls && env FOO=x']) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt-each-time');
    }
  });

  it.each(UNREVIEWED_ASSIGNMENTS)('%s 仍可直接放行', (assignment) => {
    for (const command of [
      `${assignment} ls`,
      `${assignment} git status`,
      `env ${assignment} ls`,
      `(${assignment} ls)`,
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('auto-approve');
    }
  });

  it('只读取变量或搜索变量名时不送审', () => {
    for (const command of [
      'echo $HOME',
      'echo "$SHELL"',
      'ls "$HOME/project"',
      'rg "HOME=" src',
      "grep -n 'GIT_DIR=' src/a.sh",
      'rg GIT_DIR src',
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('auto-approve');
    }
  });
});

const EXPANDABLE_VALUES = ['$BAR', '${BAR}', '${BAR%?}', '$@', '$(id)', '`id`', '{a,b}', '{1..3}', '*', 'x?', '[ab]'];

describe('包装命令自身的参数里有待展开内容时送审', () => {
  it.each(EXPANDABLE_VALUES)('env 等包装命令的参数含 %s 时送审', (value) => {
    for (const command of [
      `env FOO=${value} ls`,
      `env FOO=x${value} git status`,
      `env -u ${value} ls`,
      `env -C ${value} ls`,
      `LANG=C env FOO=${value} ls`,
      `command env FOO=${value} ls`,
      `(env FOO=${value} ls)`,
      `pwd && env FOO=${value} ls`,
      `nice -n${value} ls`,
      `timeout -s ${value} 5 ls`,
      `stdbuf -o ${value} ls`,
      `exec -a ${value} ls`,
      `caffeinate -t ${value} ls`,
      `watch -n ${value} ls`,
      `watch "env FOO=${value} ls"`,
      `watch "FOO=${value} ls"`,
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt');
      expect(isReadOnlyShellInspectionCommand(command, roots, opts), command).toBe(false);
    }
  });

  it('参数固定的包装命令仍可直接放行', () => {
    for (const command of [
      'env FOO=1 ls',
      "env FOO='x y' ls",
      'env -i LANG=C ls',
      'env -u FOO git status',
      'command ls',
      'nohup ls',
      'nice -n 10 ls',
      'timeout -s KILL 5 git status',
      'stdbuf -oL ls',
      'watch -n 1 "ls -l"',
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('auto-approve');
    }
  });

  it('被包装的命令自身的参数和直接赋值里引用变量时仍可直接放行', () => {
    for (const command of [
      'env LANG=C ls "$HOME/project"',
      'env LANG=C ls $BAR',
      'command ls *.ts',
      'time ls {a,b}',
      'timeout 5 rg "a{1,3}" src',
      'nice -n 10 cat "$BAR"',
      'watch "ls $BAR"',
      'FOO=$BAR ls',
      'FOO="${BAR}" git status',
      'FOO=* ls',
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('auto-approve');
    }
  });

  it('以文本传入的命令内容按里面的命令判断', () => {
    for (const command of [
      "watch 'ls $BAR'",
      "watch -n 1 'ls *.ts'",
      "flock /tmp/l -c 'ls $BAR'",
      "flock /tmp/l 'ls $BAR'",
      "sg staff -c 'ls $BAR'",
      "script -q -c 'ls -l' /dev/null",
      "script -q -c'ls -l' /dev/null",
      "script -q --command='ls -l' /dev/null",
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('auto-approve');
    }
    for (const run of [
      (content: string) => `watch '${content}'`,
      (content: string) => `flock /tmp/l -c '${content}'`,
      (content: string) => `sg staff -c '${content}'`,
      (content: string) => `script -q -c '${content}' /dev/null`,
      (content: string) => `script -q --command='${content}' /dev/null`,
    ]) {
      expect(classifyShellCommand(run('npm publish'), roots, opts), run('npm publish')).toBe('prompt');
      expect(classifyShellCommand(run('env FOO=$BAR ls'), roots, opts), run('env FOO=$BAR ls')).toBe('prompt');
      expect(classifyShellCommand(run('sudo id'), roots, opts), run('sudo id')).toBe('prompt-each-time');
    }
    for (const content of ['npm publish', 'env FOO=$BAR ls', 'sudo id']) {
      const command = `script -q -c'${content}' /dev/null`;
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt');
    }
  });

  it.each(["-c 'ls $BAR'", "-c'ls $BAR'", "--command='ls $BAR'", '-c $BAR'])('script %s 含待展开内容时送审', (option) => {
    expect(classifyShellCommand(`script -q ${option} /dev/null`, roots, opts)).toBe('prompt');
  });
});
