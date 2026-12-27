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
