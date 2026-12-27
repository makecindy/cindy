import {
  linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { classifyShellCommand, reviewAction } from './auto-review.js';
import { isShellStartupFileName, shellStartupWriteNeedsConsent } from './shell-startup-guard.js';

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  return { ...original, statSync: vi.fn(original.statSync) };
});

const linkType = process.platform === 'win32' ? 'junction' : 'dir';
const foldsCase = process.platform === 'darwin' || process.platform === 'win32';
const supportsFileLinks = process.platform !== 'win32';
let fixture: string;
let home: string;

function put(path: string, content = ''): string {
  const target = join(home, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
  return target;
}

const write = (path: string, options: { root?: string; resolvedPath?: string } = {}) => {
  const root = options.root ?? home;
  return reviewAction({
    kind: 'file-write',
    path,
    resolvedPath: options.resolvedPath ?? join(root, path),
    resolvedWritableRoots: [realpathSync(root)],
  }, [root]);
};
const run = (command: string, cwd = home, root = cwd) =>
  reviewAction({ kind: 'exec', command, cwd }, [root]);
const lexicalWrite = (path: string, root: string, platform: NodeJS.Platform) =>
  reviewAction({ kind: 'file-write', path }, [root], { platform });

beforeEach(() => {
  fixture = realpathSync(mkdtempSync(join(tmpdir(), 'cindy-startup-guard-')));
  home = join(fixture, 'home');
  mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  for (const name of ['ZDOTDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) vi.stubEnv(name, undefined);
  expect(homedir()).toBe(home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(fixture, { recursive: true, force: true });
});

const STARTUP_FILES = [
  '.zshenv', '.zprofile', '.zshrc', '.zlogin', '.zlogout', '.zshrc.zwc',
  '.profile', '.bash_profile', '.bash_login', '.bashrc', '.bash_aliases', '.bash_logout',
  '.shrc', '.kshrc', '.mkshrc', '.cshrc', '.tcshrc', '.login', '.logout',
  '.xprofile', '.xinitrc', '.xsession', '.xsessionrc', '.config/zsh/.zshrc',
  '.config/fish/config.fish', '.config/fish/conf.d/path.fish',
  '.config/fish/functions/fish_prompt.fish', '.config/fish/completions/tool.fish',
  '.local/share/fish/vendor_conf.d/tool.fish', '.local/share/fish/vendor_functions.d/tool.fish',
  '.local/share/fish/vendor_completions.d/tool.fish',
  '.config/powershell/profile.ps1', '.config/powershell/Microsoft.PowerShell_profile.ps1',
];
const ORDINARY_FILES = [
  'notes.md', 'src/index.ts', 'zshrc', '.zshrc.md', '.zsh_history', '.vimrc', '.config/app/settings.json',
  '.config/fish/fish_variables', '.config/fish/conf.d/readme.md', '.config/zsh/theme.txt',
  'project/.zshrc', 'dotfiles/.bash_profile', 'dotfiles/.config/fish/config.fish',
];

describe('文件编辑工具写入 shell 启动文件', () => {
  it.each(STARTUP_FILES)('主目录下的 %s 每次确认', (path) => {
    expect(write(path)).toBe('prompt-each-time');
    expect(write(join(home, path), { resolvedPath: join(home, path) })).toBe('prompt-each-time');
    expect(write(join('home', path), { root: fixture })).toBe('prompt-each-time');
  });

  it.each(ORDINARY_FILES)('主目录下的 %s 直接放行', (path) => {
    expect(write(path)).toBe('auto-approve');
    expect(write(join('home', path), { root: fixture })).toBe('auto-approve');
  });

  it.each(STARTUP_FILES)('项目内同名的 %s 直接放行', (path) => {
    const project = join(home, 'code', 'dotfiles');
    mkdirSync(project, { recursive: true });
    expect(write(path, { root: project })).toBe('auto-approve');
  });

  it('工作目录是主目录里的配置目录时同样识别', () => {
    const config = join(home, '.config');
    mkdirSync(config);
    expect(write('fish/config.fish', { root: config })).toBe('prompt-each-time');
    expect(write('app/config.json', { root: config })).toBe('auto-approve');
  });

  it('按当前系统的大小写规则识别', () => {
    const expected = foldsCase ? 'prompt-each-time' : 'auto-approve';
    expect(write('.ZshRC')).toBe(expected);
    expect(write('.Config/Fish/Config.fish')).toBe(expected);
    expect(lexicalWrite('.ZSHRC', '/Users/dev', 'darwin')).toBe('prompt-each-time');
    expect(lexicalWrite('.z\u017fhrc', '/Users/dev', 'darwin')).toBe('prompt-each-time');
    expect(lexicalWrite('.ZSHRC', '/home/dev', 'linux')).toBe('auto-approve');
  });

  it('工作目录在别处时使用相同级别', () => {
    const project = join(home, 'code', 'app');
    mkdirSync(project, { recursive: true });
    for (const path of ['.zshrc', '.config/fish/config.fish']) {
      const target = join(home, path);
      expect(write(target, { root: project, resolvedPath: target }), path).toBe('prompt-each-time');
    }
    const ordinary = join(home, 'notes.md');
    expect(write(ordinary, { root: project, resolvedPath: ordinary })).toBe('prompt');
  });

  it('工作目录经目录链接指向主目录时同样识别', () => {
    const alias = join(fixture, 'alias');
    symlinkSync(home, alias, linkType);
    expect(write('.zprofile', { root: alias, resolvedPath: join(home, '.zprofile') })).toBe('prompt-each-time');
    expect(write('notes.md', { root: alias, resolvedPath: join(home, 'notes.md') })).toBe('auto-approve');
  });

  it('主目录里的链接目录按实际加载位置识别', () => {
    mkdirSync(join(home, 'settings', 'fish', 'conf.d'), { recursive: true });
    symlinkSync(join(home, 'settings'), join(home, '.config'), linkType);
    expect(write('settings/fish/conf.d/new.fish')).toBe('prompt-each-time');
    expect(write('settings/fish/config.fish')).toBe('prompt-each-time');
    expect(write('settings/fish/readme.md')).toBe('auto-approve');
  });

  it.runIf(supportsFileLinks)('启动文件与其他名字互为链接时识别同一个文件', () => {
    const startup = put('.bashrc');
    symlinkSync(startup, join(home, 'shortcut'));
    expect(write('shortcut', { resolvedPath: startup })).toBe('prompt-each-time');
    symlinkSync(put('shell/zshrc'), join(home, '.zshrc'));
    expect(write('shell/zshrc')).toBe('prompt-each-time');
    linkSync(put('shell/profile'), join(home, '.profile'));
    expect(write('shell/profile')).toBe('prompt-each-time');
    put('shell/other');
    expect(write('shell/other')).toBe('auto-approve');
  });

  it.runIf(supportsFileLinks)('工作目录只包含部分启动文件时同样识别链接', () => {
    const config = join(home, '.config');
    linkSync(put('.config/shared/fish.txt'), join(put('.config/fish/fish_variables'), '..', 'config.fish'));
    symlinkSync(put('.config/shared/prompt.txt'), join(put('.config/fish/functions/a.txt'), '..', 'prompt.fish'));
    put('.config/shared/other.txt');
    expect(write('shared/fish.txt', { root: config })).toBe('prompt-each-time');
    expect(write('shared/prompt.txt', { root: config })).toBe('prompt-each-time');
    expect(write('shared/other.txt', { root: config })).toBe('auto-approve');

    const settings = join(fixture, 'settings');
    mkdirSync(join(settings, 'zsh'), { recursive: true });
    writeFileSync(join(settings, 'shared'), '');
    linkSync(join(settings, 'shared'), join(settings, 'zsh', '.zshrc'));
    expect(write('shared', { root: settings })).toBe('auto-approve');
    vi.stubEnv('ZDOTDIR', join(settings, 'zsh'));
    expect(write('shared', { root: settings })).toBe('prompt-each-time');
  });

  it('识别环境变量改过的配置目录', () => {
    vi.stubEnv('ZDOTDIR', join(home, 'zsh'));
    vi.stubEnv('XDG_CONFIG_HOME', join(home, 'conf'));
    vi.stubEnv('XDG_DATA_HOME', join(home, 'data'));
    for (const path of ['zsh/.zshrc', 'conf/fish/config.fish', 'data/fish/vendor_conf.d/a.fish']) {
      expect(write(path), path).toBe('prompt-each-time');
    }
    expect(write('zsh/notes.md')).toBe('auto-approve');
  });

  it('无法读取目标电脑的文件系统时按常见主目录位置识别', () => {
    for (const [root, platform] of [
      ['/home/dev', 'linux'], ['/root', 'linux'], ['/Users/dev', 'darwin'], ['C:/Users/dev', 'win32'],
    ] as const) {
      expect(lexicalWrite('.bashrc', root, platform), root).toBe('prompt-each-time');
      expect(lexicalWrite('project/.bashrc', root, platform), root).toBe('auto-approve');
    }
    expect(lexicalWrite('.bashrc.', 'C:/Users/dev', 'win32')).toBe('prompt-each-time');
    expect(lexicalWrite('Documents/PowerShell/profile.ps1', 'C:/Users/dev', 'win32')).toBe('prompt-each-time');
    expect(lexicalWrite('.bashrc', '/repo', 'linux')).toBe('auto-approve');
  });

  it('Windows 逐段处理数据流和末尾的点与空格，保留文件名内部字符', () => {
    const padding = '. '.repeat(1024);
    expect(isShellStartupFileName(`.BASHRC${padding}:meta:$DATA`, 'win32')).toBe(true);
    expect(isShellStartupFileName(`.bashrc${padding}txt:meta`, 'win32')).toBe(false);
    expect(isShellStartupFileName('.bashrc:meta\nother', 'win32')).toBe(false);
    expect(isShellStartupFileName('.bashrc:meta', 'linux')).toBe(false);
    expect(shellStartupWriteNeedsConsent(['C:/Users/dev/Documents. /PowerShell/profile.ps1:meta'], {
      platform: 'win32', evidence: 'unavailable', writableRoots: [],
    })).toBe(true);
  });

  it('可写范围是文件系统根目录时仍按实际目录识别启动文件', () => {
    put('.zshrc');
    const target = `${home}/./.zshrc`;
    expect(shellStartupWriteNeedsConsent([target], {
      platform: process.platform, evidence: 'host', writableRoots: [parse(home).root],
    })).toBe(true);
    expect(shellStartupWriteNeedsConsent([target], {
      platform: process.platform, evidence: 'host', writableRoots: [join(home, 'other')],
    })).toBe(false);
  });

  it('目标在另一台电脑上时不使用本机的主目录和环境变量', () => {
    vi.stubEnv('ZDOTDIR', '/srv/app/zsh');
    const other = process.platform === 'linux' ? 'darwin' : 'linux';
    expect(lexicalWrite('zsh/.zshrc', '/srv/app', other)).toBe('auto-approve');
    expect(lexicalWrite('.zshrc', home, other)).toBe('auto-approve');
    expect(lexicalWrite('.zshrc', home, process.platform)).toBe('prompt-each-time');
    const command = (target: string) => reviewAction({
      kind: 'exec', command: `echo x > ${target}`, cwd: '/repo', destructivePathResolution: 'unavailable',
    }, ['/repo']);
    expect(command('/srv/app/zsh/.zshrc')).toBe('prompt');
    expect(command('/home/dev/.zshrc')).toBe('prompt-each-time');
  });

  it('读取不受影响', () => {
    for (const path of STARTUP_FILES) {
      expect(reviewAction({ kind: 'read', path: join(home, path) }, [home]), path).toBe('auto-approve');
    }
  });
});

describe('shell 命令写入 shell 启动文件', () => {
  it.each([
    'echo x > .zshrc', 'echo x >> ./.bash_profile', 'printf x | tee -a .profile', 'touch .zshenv',
    "sed -i '' s/a/b/ .bashrc", 'sed -i s/a/b/ .zsh*', 'cp sample .zlogin', 'mv sample .zshrc', 'ln -sf sample .zshrc',
    'cp sample/.zshrc .', 'mv sample/.zshrc .', 'cp -t . sample/.bashrc', 'ln -s sample/.profile',
    'cp sample/config.fish .config/fish', 'dd if=sample of=.zprofile', 'cd sample && echo x > ../.zshrc',
    "bash -c 'echo x > .zshrc'", 'echo x > .config/fish/conf.d/a.fish',
  ])('%s 每次确认', (command) => {
    expect(run(command)).toBe('prompt-each-time');
  });

  it.each([
    'echo x > notes.md', 'cp .zshrc backup/zshrc', 'cp sample/.zshrc sample/copy', 'touch project/.zshrc',
    'mkdir -p .config/fish/conf.d', 'sed -i s/a/b/ *.md', 'echo x > project/.bashrc',
  ])('%s 保持原有的送审级别', (command) => {
    expect(run(command)).toBe('prompt');
  });

  it.each(['cat .zshrc', 'grep -n PATH .bash_profile', 'ls -la', 'head -20 .config/fish/config.fish', 'diff .zshrc sample/.zshrc'])(
    '%s 直接放行', (command) => {
      expect(run(command)).toBe('auto-approve');
    });

  it('项目内同名文件保持原有的送审级别', () => {
    const project = join(home, 'code', 'dotfiles');
    mkdirSync(project, { recursive: true });
    for (const command of ['echo x > .zshrc', 'cp sample/.bashrc .', 'touch .config/fish/config.fish']) {
      expect(run(command, project), command).toBe('prompt');
    }
  });

  it('工作目录在别处时使用相同级别', () => {
    const project = join(home, 'code', 'app');
    mkdirSync(project, { recursive: true });
    const target = (path: string) => join(home, path).replaceAll('\\', '/');
    for (const command of [`echo x > "${target('.zshrc')}"`, `cp sample "${target('.config/fish/config.fish')}"`]) {
      expect(run(command, project), command).toBe('prompt-each-time');
    }
    expect(run(`echo x > "${target('notes.md')}"`, project)).toBe('prompt');
  });

  it.runIf(supportsFileLinks)('一次命令审核内同一目标只检查一次文件身份', () => {
    put('notes.md');
    const checked = vi.mocked(statSync);
    checked.mockClear();
    expect(run('echo x > notes.md')).toBe('prompt');
    expect(checked.mock.calls.filter(([path]) => String(path) === join(home, 'notes.md'))).toHaveLength(1);
  });

  it('按当前系统的大小写规则和链接识别', () => {
    const alias = join(fixture, 'alias');
    symlinkSync(home, alias, linkType);
    expect(run('echo x > .zshrc', alias)).toBe('prompt-each-time');
    expect(run('echo x > .ZSHRC')).toBe(foldsCase ? 'prompt-each-time' : 'prompt');
    expect(classifyShellCommand('echo x > .zshrc', [home])).toBe('prompt-each-time');
    if (!supportsFileLinks) return;
    symlinkSync(put('shell/zshrc'), join(home, '.zshrc'));
    expect(run('echo x > shell/zshrc')).toBe('prompt-each-time');
    expect(run('echo x > shell/zshrc', alias)).toBe('prompt-each-time');
  });
});
