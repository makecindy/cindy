import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';

const fixture = vi.hoisted(() => ({
  existing: new Set<string>(),
  files: new Set<string>(),
  statErrors: new Map<string, string>(),
  links: new Map<string, string>(),
  statCalls: [] as string[],
}));

vi.mock('node:fs', () => {
  return {
    existsSync: (p: string) => fixture.existing.has(p),
    statSync: (p: string) => {
      fixture.statCalls.push(p);
      const code = fixture.statErrors.get(p);
      if (code) throw Object.assign(new Error(code), { code });
      if (fixture.files.has(p)) return { isFile: () => true } as { isFile: () => boolean };
      return { isFile: () => false } as { isFile: () => boolean };
    },
    readlinkSync: (p: string) => {
      const target = fixture.links.get(p);
      if (!target) throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' });
      return target;
    },
  };
});

import {
  __resetShellProbeCacheForTesting,
  findGitBashExecutableOnWindows,
  probeAvailableShells,
  resolveAutoDetectShell,
  resolveShellById,
  resolveShellForCreate,
} from '../shellResolver';

const ORIGINAL_PLATFORM = process.platform;

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

function setExistingFiles(paths: string[]): void {
  fixture.existing.clear();
  fixture.files.clear();
  for (const p of paths) {
    fixture.existing.add(p);
    fixture.files.add(p);
  }
}

const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  __resetShellProbeCacheForTesting();
  for (const k of Object.keys(process.env)) delete process.env[k];
});

afterEach(() => {
  setPlatform(ORIGINAL_PLATFORM);
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, ORIGINAL_ENV);
  setExistingFiles([]);
  fixture.statErrors.clear();
  fixture.links.clear();
  fixture.statCalls.length = 0;
});

describe('resolveAutoDetectShell — macOS', () => {
  beforeEach(() => setPlatform('darwin'));

  it('$SHELL = /bin/zsh 时 auto 命中 zsh', () => {
    process.env.SHELL = '/bin/zsh';
    setExistingFiles(['/bin/zsh', '/bin/bash', '/bin/sh']);
    expect(resolveAutoDetectShell()).toEqual({
      id: 'zsh',
      command: '/bin/zsh',
      args: [],
      displayName: 'zsh',
    });
  });

  it('$SHELL 缺失但 /bin/zsh 存在 → fallback 到 /bin/zsh', () => {
    setExistingFiles(['/bin/zsh', '/bin/bash', '/bin/sh']);
    expect(resolveAutoDetectShell()).toMatchObject({ id: 'zsh', command: '/bin/zsh' });
  });

  it('$SHELL 指向不存在的二进制 → fallback 链', () => {
    process.env.SHELL = '/opt/homebrew/bin/zsh';
    setExistingFiles(['/bin/bash', '/bin/sh']);
    expect(resolveAutoDetectShell()).toMatchObject({ id: 'bash', command: '/bin/bash' });
  });

  it('全都没有只剩 /bin/sh', () => {
    setExistingFiles(['/bin/sh']);
    expect(resolveAutoDetectShell()).toMatchObject({ id: 'sh', command: '/bin/sh' });
  });

  it('$SHELL 是 /opt/homebrew/bin/fish 且存在', () => {
    process.env.SHELL = '/opt/homebrew/bin/fish';
    setExistingFiles(['/opt/homebrew/bin/fish']);
    expect(resolveAutoDetectShell()).toMatchObject({
      id: 'fish',
      command: '/opt/homebrew/bin/fish',
      displayName: 'fish',
    });
  });
});

describe('resolveAutoDetectShell — Linux', () => {
  beforeEach(() => setPlatform('linux'));

  it('$SHELL = /bin/bash', () => {
    process.env.SHELL = '/bin/bash';
    setExistingFiles(['/bin/bash', '/bin/sh']);
    expect(resolveAutoDetectShell()).toMatchObject({ id: 'bash', command: '/bin/bash' });
  });
});

describe('resolveAutoDetectShell — Windows', () => {
  beforeEach(() => setPlatform('win32'));

  it('PATH 里有 pwsh.exe 优先', () => {
    process.env.PATH = 'C:\\Program Files\\PowerShell\\7';
    process.env.PATHEXT = '.EXE;.CMD';
    process.env.COMSPEC = 'C:\\Windows\\System32\\cmd.exe';
    setExistingFiles(['C:\\Program Files\\PowerShell\\7\\pwsh.exe']);
    expect(resolveAutoDetectShell()).toMatchObject({
      id: 'pwsh',
      displayName: 'PowerShell',
    });
  });

  it('没 pwsh 但有 powershell.exe', () => {
    process.env.PATH = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0';
    process.env.PATHEXT = '.EXE';
    setExistingFiles(['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe']);
    expect(resolveAutoDetectShell()).toMatchObject({
      id: 'powershell',
      displayName: 'Windows PowerShell',
    });
  });

  it('两者都没 fallback COMSPEC', () => {
    process.env.PATH = 'C:\\Windows';
    process.env.PATHEXT = '.EXE';
    process.env.COMSPEC = 'C:\\Windows\\System32\\cmd.exe';
    setExistingFiles([]);
    expect(resolveAutoDetectShell()).toMatchObject({
      id: 'cmd',
      command: 'C:\\Windows\\System32\\cmd.exe',
    });
  });

  it('COMSPEC 也没 → 兜底裸 cmd.exe', () => {
    process.env.PATH = '';
    setExistingFiles([]);
    expect(resolveAutoDetectShell()).toMatchObject({ id: 'cmd', command: 'cmd.exe' });
  });
});

describe('Windows Store PowerShell execution aliases', () => {
  const localAppData = path.win32.join('C:\\Users', 'test', 'AppData', 'Local');
  const windowsApps = path.win32.join(localAppData, 'Microsoft', 'WindowsApps');
  const target = path.win32.join(
    'C:\\Program Files',
    'WindowsApps',
    'Microsoft.PowerShell_7.6.7.0_x64__8wekyb3d8bbwe',
    'pwsh.exe',
  );
  const msi = path.win32.join('C:\\Program Files', 'PowerShell', '7', 'pwsh.exe');

  beforeEach(() => {
    setPlatform('win32');
    process.env.LOCALAPPDATA = localAppData;
    process.env.PATH = windowsApps;
    process.env.COMSPEC = path.win32.join('C:\\Windows', 'System32', 'cmd.exe');
  });

  it.each([
    { directory: windowsApps, code: 'UNKNOWN', exists: false },
    { directory: windowsApps, code: 'EACCES', exists: false },
    {
      directory: path.win32.join(windowsApps, 'Microsoft.PowerShell_8wekyb3d8bbwe'),
      code: 'EPERM',
      exists: true,
    },
  ])(
    'lists a valid alias for explicit selection when stat fails with $code (exists=$exists)',
    ({ directory, code, exists }) => {
      const alias = path.win32.join(directory, 'pwsh.exe');
      process.env.PATH = directory;
      setExistingFiles([target]);
      if (exists) fixture.existing.add(alias);
      fixture.statErrors.set(alias, code);
      fixture.links.set(alias, target);

      expect(probeAvailableShells()).toContainEqual({
        id: 'pwsh',
        command: alias,
        displayName: 'PowerShell',
        isAutoDetectTarget: false,
      });
      expect(resolveShellById('pwsh')).toMatchObject({ id: 'pwsh', command: alias });
      expect(resolveShellForCreate('pwsh')).toMatchObject({ id: 'pwsh', command: alias });
      expect(resolveShellForCreate('auto')).toMatchObject({
        id: 'cmd',
        command: process.env.COMSPEC,
      });
    },
  );

  it('offers the verified user alias when the GUI process lacks WindowsApps in PATH', () => {
    process.env.PATH = '';
    const alias = path.win32.join(windowsApps, 'pwsh.exe');
    setExistingFiles([target]);
    fixture.links.set(alias, target);
    expect(probeAvailableShells()).toContainEqual(expect.objectContaining({
      id: 'pwsh', command: alias, isAutoDetectTarget: false,
    }));
    expect(resolveShellForCreate('pwsh').command).toBe(alias);
    expect(resolveShellForCreate(null).id).toBe('cmd');
  });

  it('keeps Windows PowerShell as the auto target when Store PowerShell is available', () => {
    const alias = path.win32.join(windowsApps, 'pwsh.exe');
    const powershell = path.win32.join(
      'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe',
    );
    process.env.PATH = `${windowsApps};${path.win32.dirname(powershell)}`;
    setExistingFiles([target, powershell]);
    fixture.statErrors.set(alias, 'EACCES');
    fixture.links.set(alias, target);

    expect(probeAvailableShells().find((shell) => shell.isAutoDetectTarget)?.id).toBe('powershell');
    expect(resolveShellForCreate('pwsh').command).toBe(alias);
    expect(resolveShellForCreate('auto')).toMatchObject({ id: 'powershell', command: powershell });
  });

  it.each([
    'missing alias',
    'missing target',
    'directory target',
    'denied target',
    'ordinary denied file',
    'outside WindowsApps',
  ])('rejects %s and keeps the terminal fallback', (scenario) => {
    const directory = scenario === 'outside WindowsApps' ? localAppData : windowsApps;
    const alias = path.win32.join(directory, 'pwsh.exe');
    process.env.PATH = directory;
    setExistingFiles([target]);
    fixture.statErrors.set(alias, scenario === 'missing alias' ? 'ENOENT' : 'EACCES');
    if (scenario !== 'missing alias' && scenario !== 'ordinary denied file')
      fixture.links.set(alias, target);
    if (scenario === 'missing target') {
      fixture.files.delete(target);
      fixture.statErrors.set(target, 'ENOENT');
    }
    if (scenario === 'directory target') fixture.files.delete(target);
    if (scenario === 'denied target') fixture.statErrors.set(target, 'EACCES');

    expect(probeAvailableShells().map((shell) => shell.id)).toEqual(['cmd']);
    expect(resolveShellById('pwsh')).toBeNull();
    expect(resolveShellForCreate('pwsh')).toMatchObject({
      id: 'cmd',
      command: process.env.COMSPEC,
    });
  });

  it('prefers an ordinary MSI executable over an alias regardless of PATH order', () => {
    const alias = path.win32.join(windowsApps, 'pwsh.exe');
    setExistingFiles([msi, target]);
    fixture.statErrors.set(alias, 'EACCES');
    fixture.links.set(alias, target);
    process.env.PATH = `${path.win32.dirname(msi)};${windowsApps}`;
    expect(resolveShellForCreate('pwsh').command).toBe(msi);

    process.env.PATH = `${windowsApps};${path.win32.dirname(msi)}`;
    expect(resolveShellForCreate('pwsh').command).toBe(msi);
    expect(probeAvailableShells().find((shell) => shell.id === 'pwsh')?.command).toBe(msi);
    expect(resolveShellForCreate('auto').command).toBe(msi);
    fixture.statErrors.set(target, 'ENOENT');
    expect(resolveShellForCreate('pwsh').command).toBe(msi);
  });

  it('uses the first valid alias in PATH when no ordinary executable is available', () => {
    const alias = path.win32.join(windowsApps, 'pwsh.exe');
    const packageDir = path.win32.join(windowsApps, 'Microsoft.PowerShell_8wekyb3d8bbwe');
    const packageAlias = path.win32.join(packageDir, 'pwsh.exe');
    process.env.PATH = `${windowsApps};${packageDir}`;
    setExistingFiles([target]);
    fixture.statErrors.set(alias, 'EACCES');
    fixture.statErrors.set(packageAlias, 'EACCES');
    fixture.links.set(alias, target);
    fixture.links.set(packageAlias, target);

    expect(resolveShellForCreate('pwsh').command).toBe(alias);
    fixture.links.delete(alias);
    expect(resolveShellForCreate('pwsh').command).toBe(packageAlias);
  });
});

describe('resolveShellById', () => {
  it('macOS 选 pwsh → null（跨平台 id 不允许）', () => {
    setPlatform('darwin');
    setExistingFiles(['/bin/zsh']);
    expect(resolveShellById('pwsh')).toBeNull();
  });

  it('Windows 选 zsh → null', () => {
    setPlatform('win32');
    process.env.PATH = '';
    expect(resolveShellById('zsh')).toBeNull();
  });

  it('macOS 选 fish 但没装 → null', () => {
    setPlatform('darwin');
    process.env.PATH = '/usr/bin:/usr/local/bin';
    setExistingFiles([]);
    expect(resolveShellById('fish')).toBeNull();
  });

  it('Windows Git Bash 探测命中 Program Files\\Git\\bin\\bash.exe', () => {
    setPlatform('win32');
    process.env.PATH = '';
    process.env.PATHEXT = '.EXE';
    process.env.ProgramFiles = 'C:\\Program Files';
    setExistingFiles(['C:\\Program Files\\Git\\bin\\bash.exe']);
    expect(resolveShellById('gitbash')).toMatchObject({
      id: 'gitbash',
      command: 'C:\\Program Files\\Git\\bin\\bash.exe',
      args: ['--login', '-i'],
      displayName: 'Git Bash',
    });
  });

  it('Windows Git Bash 探测命中每用户默认路径 %LOCALAPPDATA%\\Programs\\Git\\bin\\bash.exe', () => {
    setPlatform('win32');
    process.env.PATH = '';
    process.env.PATHEXT = '.EXE';
    process.env.LOCALAPPDATA = 'C:\\Users\\alice\\AppData\\Local';
    const perUser = 'C:\\Users\\alice\\AppData\\Local\\Programs\\Git\\bin\\bash.exe';
    const legacy = 'C:\\Users\\alice\\AppData\\Local\\Git\\bin\\bash.exe';
    setExistingFiles([perUser, legacy]);
    expect(resolveShellById('gitbash')).toMatchObject({
      id: 'gitbash',
      command: perUser,
      args: ['--login', '-i'],
      displayName: 'Git Bash',
    });
    expect(findGitBashExecutableOnWindows()).toBe(perUser);
  });

  it('Windows Git Bash 兼容 LocalAppData\\Git\\bin\\bash.exe 旧布局', () => {
    setPlatform('win32');
    process.env.PATH = '';
    process.env.PATHEXT = '.EXE';
    process.env.LocalAppData = 'C:\\Users\\alice\\AppData\\Local';
    const legacy = 'C:\\Users\\alice\\AppData\\Local\\Git\\bin\\bash.exe';
    setExistingFiles([legacy]);
    expect(resolveShellById('gitbash')?.command).toBe(legacy);
  });

  it.each([
    'clangarm64',
    'ucrt64',
    'clang64',
    'mingw64',
  ])('Windows MSYS2 %s 子系统中的 git.exe 解析出 usr\\bin\\bash.exe', (subsystem) => {
    setPlatform('win32');
    process.env.PATH = `C:\\msys64\\${subsystem}\\bin`;
    process.env.PATHEXT = '.EXE';
    const gitExe = `C:\\msys64\\${subsystem}\\bin\\git.exe`;
    const usrBash = 'C:\\msys64\\usr\\bin\\bash.exe';
    setExistingFiles([gitExe, usrBash]);
    expect(resolveShellById('gitbash')).toMatchObject({
      id: 'gitbash',
      command: usrBash,
      args: ['--login', '-i'],
      displayName: 'Git Bash',
    });
    expect(findGitBashExecutableOnWindows()).toBe(usrBash);
  });

  it('Windows ARM64 Git for Windows clangarm64\\bin\\git.exe 优先解析根目录 bin\\bash.exe', () => {
    setPlatform('win32');
    process.env.PATH = '"C:\\Program Files\\Git\\clangarm64\\bin"';
    process.env.PATHEXT = '.EXE';
    const gitExe = 'C:\\Program Files\\Git\\clangarm64\\bin\\git.exe';
    const rootBinBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
    const usrBinBash = 'C:\\Program Files\\Git\\usr\\bin\\bash.exe';
    setExistingFiles([gitExe, rootBinBash, usrBinBash]);
    expect(resolveShellById('gitbash')?.command).toBe(rootBinBash);
    expect(findGitBashExecutableOnWindows()).toBe(rootBinBash);
  });

  it('PATH 中前置 shim 无 bash.exe 时继续探测后续 MSYS2 clangarm64 git.exe', () => {
    setPlatform('win32');
    process.env.PATH = 'C:\\Users\\alice\\scoop\\shims;C:\\msys64\\clangarm64\\bin';
    process.env.PATHEXT = '.EXE';
    setExistingFiles([
      'C:\\Users\\alice\\scoop\\shims\\git.exe',
      'C:\\msys64\\clangarm64\\bin\\git.exe',
      'C:\\msys64\\usr\\bin\\bash.exe',
    ]);
    expect(findGitBashExecutableOnWindows()).toBe('C:\\msys64\\usr\\bin\\bash.exe');
  });

  it('findGitBashExecutableOnWindows 在仅 PATH 含 git-bash.exe 时解析 CLI bash.exe', () => {
    setPlatform('win32');
    process.env.PATH = 'D:\\PortableGit';
    process.env.PATHEXT = '.EXE';
    setExistingFiles([
      'D:\\PortableGit\\git-bash.exe',
      'D:\\PortableGit\\bin\\bash.exe',
    ]);
    expect(resolveShellById('gitbash')?.command).toBe('D:\\PortableGit\\git-bash.exe');
    expect(findGitBashExecutableOnWindows()).toBe('D:\\PortableGit\\bin\\bash.exe');
  });

  it('findGitBashExecutableOnWindows 命中首个可用 git.exe 后立即停止扫描后续 PATH 目录', () => {
    setPlatform('win32');
    process.env.PATH = 'C:\\Program Files\\Git\\cmd;Z:\\slow-drive\\bin';
    process.env.PATHEXT = '.EXE';
    setExistingFiles([
      'C:\\Program Files\\Git\\cmd\\git.exe',
      'C:\\Program Files\\Git\\bin\\bash.exe',
    ]);
    expect(findGitBashExecutableOnWindows()).toBe('C:\\Program Files\\Git\\bin\\bash.exe');
    expect(fixture.statCalls).toEqual(['C:\\Program Files\\Git\\cmd\\git.exe']);
  });

  it('findGitBashExecutableOnWindows 单趟命中 git-bash.exe 即停、跳过 UNC 与重复 PATH 项', () => {
    setPlatform('win32');
    process.env.PATH = '\\\\offline-server\\share\\bin;C:\\Tools;c:\\tools\\;D:\\PortableGit;Z:\\slow-drive\\bin';
    process.env.PATHEXT = '.EXE';
    setExistingFiles([
      'D:\\PortableGit\\git-bash.exe',
      'D:\\PortableGit\\bin\\bash.exe',
    ]);
    expect(findGitBashExecutableOnWindows()).toBe('D:\\PortableGit\\bin\\bash.exe');
    expect(fixture.statCalls).toEqual([
      'C:\\Tools\\git.exe',
      'C:\\Tools\\git-bash.exe',
      'D:\\PortableGit\\git.exe',
      'D:\\PortableGit\\git-bash.exe',
    ]);
  });
});

describe('resolveShellForCreate', () => {
  it('pref 为 auto 走 auto-detect', () => {
    setPlatform('darwin');
    process.env.SHELL = '/bin/zsh';
    setExistingFiles(['/bin/zsh']);
    expect(resolveShellForCreate('auto')).toMatchObject({ id: 'zsh' });
  });

  it('pref 为 null 也走 auto-detect', () => {
    setPlatform('darwin');
    process.env.SHELL = '/bin/zsh';
    setExistingFiles(['/bin/zsh']);
    expect(resolveShellForCreate(null)).toMatchObject({ id: 'zsh' });
  });

  it('pref 是具体 id 但当前机器没装 → 回退 auto-detect', () => {
    setPlatform('darwin');
    process.env.SHELL = '/bin/zsh';
    setExistingFiles(['/bin/zsh']);
    expect(resolveShellForCreate('fish')).toMatchObject({ id: 'zsh' });
  });

  it('pref 是具体可用 id → 走它', () => {
    setPlatform('darwin');
    process.env.PATH = '/usr/bin:/bin';
    setExistingFiles(['/bin/bash']);
    expect(resolveShellForCreate('bash')).toMatchObject({ id: 'bash', command: '/bin/bash' });
  });
});

describe('probeAvailableShells', () => {
  it('macOS：列出装了的 shell + 标注 auto target', () => {
    setPlatform('darwin');
    process.env.SHELL = '/bin/zsh';
    setExistingFiles(['/bin/zsh', '/bin/bash', '/bin/sh']);
    const list = probeAvailableShells();
    expect(list.map((s) => s.id)).toEqual(['zsh', 'bash', 'sh']);
    expect(list.find((s) => s.id === 'zsh')?.isAutoDetectTarget).toBe(true);
    expect(list.find((s) => s.id === 'bash')?.isAutoDetectTarget).toBe(false);
  });

  it('memo：第二次调用不重新走 fs（改文件集合也不变结果）', () => {
    setPlatform('darwin');
    process.env.SHELL = '/bin/zsh';
    setExistingFiles(['/bin/zsh']);
    const first = probeAvailableShells();
    setExistingFiles(['/bin/zsh', '/bin/bash']);
    const second = probeAvailableShells();
    expect(second).toBe(first);
  });

  it('__resetShellProbeCacheForTesting 后重新探测', () => {
    setPlatform('darwin');
    process.env.SHELL = '/bin/zsh';
    setExistingFiles(['/bin/zsh']);
    probeAvailableShells();
    setExistingFiles(['/bin/zsh', '/bin/bash']);
    __resetShellProbeCacheForTesting();
    const list = probeAvailableShells();
    expect(list.map((s) => s.id)).toEqual(['zsh', 'bash']);
  });

  it('Windows：只列当前装了的子集', () => {
    setPlatform('win32');
    process.env.PATH = 'C:\\Windows\\System32';
    process.env.PATHEXT = '.EXE';
    process.env.COMSPEC = 'C:\\Windows\\System32\\cmd.exe';
    process.env.ProgramFiles = 'C:\\Program Files';
    setExistingFiles([
      'C:\\Windows\\System32\\powershell.exe',
      'C:\\Program Files\\Git\\bin\\bash.exe',
    ]);
    const list = probeAvailableShells();
    expect(list.map((s) => s.id).sort()).toEqual(['cmd', 'gitbash', 'powershell'].sort());
  });
});
