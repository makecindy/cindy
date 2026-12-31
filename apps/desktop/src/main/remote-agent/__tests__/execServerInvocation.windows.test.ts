import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const GIT_BASH = vi.hoisted(() => ({ file: 'C:\\Program Files\\Git\\bin\\bash.exe', dialect: 'bash' }));

vi.mock('node:path', async (importOriginal) => {
  const { win32 } = await importOriginal<typeof import('node:path')>();
  return { ...win32, default: win32 };
});
vi.mock('../executor/shell', () => ({ resolveExecutorShell: () => GIT_BASH }));

import { execServerInvocation } from '../controller/execServerInvocation';

describe('exec-server start command on Windows', () => {
  const PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
  const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const CMD = 'C:\\Windows\\System32\\cmd.exe';

  const invoke = (argv: string[]) => execServerInvocation({ argv, arg0: null }, 'C:\\work\\app', 'C:\\work\\app');

  beforeEach(() => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    vi.stubEnv('ProgramFiles', 'C:\\Program Files');
    vi.stubEnv('ComSpec', CMD);
    vi.stubEnv('PATH', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('reads the command run by the shells of this computer', () => {
    for (const [argv, shell] of [
      [[PWSH, '-Command', 'dir'], 'powershell'],
      [[PWSH, '-NoProfile', '-Command', 'dir'], 'powershell'],
      [[POWERSHELL, '-NoLogo', '-NoProfile', '-Command', 'dir'], 'powershell'],
      [[POWERSHELL.toLowerCase(), '-NoProfile', '-Command', 'dir'], 'powershell'],
      [[CMD, '/c', 'dir'], 'cmd'],
      [[CMD, '/d', '/s', '/c', 'dir'], 'cmd'],
      [[GIT_BASH.file, '-lc', 'dir'], 'posix'],
    ] as const) expect(invoke([...argv])).toEqual({ command: 'dir', shell });
  });

  it('keeps the program and every argument of other starts, with the command they contain', () => {
    for (const [argv, command, shell, nested] of [
      [['C:\\work\\app\\pwsh.exe', '-Command', 'dir'], "'C:\\work\\app\\pwsh.exe' -Command dir", 'powershell', 'dir'],
      [['.\\cmd.exe', '/c', 'dir'], "'C:\\work\\app\\cmd.exe' /c dir", 'cmd', 'dir'],
      [[PWSH, '-File', 'a.ps1', '-Command', 'dir'], `'${PWSH}' -File a.ps1 -Command dir`, 'powershell', 'dir'],
      [[PWSH, '-Command', '-'], `'${PWSH}' -Command -`, 'powershell', '-'],
      [[CMD, '/k', 'dir'], `'${CMD}' /k dir`, 'cmd', 'dir'],
      [[CMD, '/c', 'dir', 'a b'], `'${CMD}' /c dir 'a b'`, 'cmd', "dir 'a b'"],
      [['cmd.exe', '//d', '//c', 'dir'], 'cmd.exe //d //c dir', 'cmd', 'dir'],
    ] as const) {
      expect(invoke([...argv])).toEqual({ command, shell: 'posix', program: 'unverified', nested: { commands: [nested], shell } });
    }
    expect(invoke([PWSH, '-File', 'a.ps1'])).toEqual({ command: `'${PWSH}' -File a.ps1`, shell: 'posix', program: 'unverified' });
    expect(invoke(['C:\\work\\app\\tool.exe', 'x']))
      .toEqual({ command: "'C:\\work\\app\\tool.exe' x", shell: 'posix', program: 'unfamiliar' });
    expect(invoke(['C:\\Windows\\System32\\where.exe', 'x']))
      .toEqual({ command: "'C:\\Windows\\System32\\where.exe' x", shell: 'posix' });
  });
});
