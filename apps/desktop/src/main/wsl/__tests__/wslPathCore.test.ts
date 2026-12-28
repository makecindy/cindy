import { describe, expect, it } from 'vitest';

import {
  isSafePosixPath,
  isValidWslDistroName,
  isWithinPosixRoot,
  parseWslUncPath,
  toWslUncPath,
} from '../wslPathCore.js';

describe('wslPathCore', () => {
  it('parses wsl.localhost and wsl$ UNC paths with backslashes and forward slashes', () => {
    expect(parseWslUncPath('\\\\wsl.localhost\\Ubuntu\\home\\pc\\luna-health')).toEqual({
      distro: 'Ubuntu',
      posixPath: '/home/pc/luna-health',
      uncPrefix: '\\\\wsl.localhost\\Ubuntu',
      host: 'wsl.localhost',
    });

    expect(parseWslUncPath('//wsl.localhost/Ubuntu-22.04/home/pc/repo/')).toEqual({
      distro: 'Ubuntu-22.04',
      posixPath: '/home/pc/repo',
      uncPrefix: '\\\\wsl.localhost\\Ubuntu-22.04',
      host: 'wsl.localhost',
    });

    expect(parseWslUncPath('\\\\WSL$\\Debian_12\\var\\log')).toEqual({
      distro: 'Debian_12',
      posixPath: '/var/log',
      uncPrefix: '\\\\wsl$\\Debian_12',
      host: 'wsl$',
    });

    expect(parseWslUncPath('\\\\wsl.localhost\\Ubuntu')).toEqual({
      distro: 'Ubuntu',
      posixPath: '/',
      uncPrefix: '\\\\wsl.localhost\\Ubuntu',
      host: 'wsl.localhost',
    });

    expect(parseWslUncPath('\\\\wsl.localhost\\Ubuntu\\home\\pc\\测试 目录\\my app')).toEqual({
      distro: 'Ubuntu',
      posixPath: '/home/pc/测试 目录/my app',
      uncPrefix: '\\\\wsl.localhost\\Ubuntu',
      host: 'wsl.localhost',
    });
    expect(toWslUncPath('Ubuntu', '/home/pc/测试 目录/my app')).toBe(
      '\\\\wsl.localhost\\Ubuntu\\home\\pc\\测试 目录\\my app',
    );
  });

  it('rejects non-WSL UNC, device paths, ADS colons, traversal segments, and control characters', () => {
    const rejected = [
      '',
      'C:\\Users\\pc\\repo',
      '/home/pc/repo',
      '\\\\fileserver\\share\\repo',
      '//fileserver/share/repo',
      '\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\pc',
      '\\\\.\\pipe\\wsl',
      '\\\\wsl.localhost\\Ubuntu\\home\\pc\\..\\etc\\passwd',
      '\\\\wsl.localhost\\Ubuntu\\home\\.\\pc',
      '\\\\wsl.localhost\\Ubuntu\\home\\pc\\file.txt:Zone.Identifier',
      '\\\\wsl.localhost\\Ubuntu\\home\\pc\0evil',
      '\\\\wsl.localhost\\Ubuntu\\home\\pc\nevil',
      '\\\\wsl.localhost\\Ubuntu\\home\\pc\revil',
    ];
    for (const candidate of rejected) {
      expect(parseWslUncPath(candidate)).toBeNull();
    }
  });

  it('rejects invalid or option-injecting distro names', () => {
    expect(isValidWslDistroName('Ubuntu-22.04')).toBe(true);
    expect(isValidWslDistroName('Arch.Linux_1')).toBe(true);
    expect(isValidWslDistroName('-exec')).toBe(false);
    expect(isValidWslDistroName('--shutdown')).toBe(false);
    expect(isValidWslDistroName('Ubuntu 22')).toBe(false);
    expect(isValidWslDistroName('Ubuntu"bad')).toBe(false);
    expect(isValidWslDistroName('..')).toBe(false);
    expect(isValidWslDistroName('.')).toBe(false);
    expect(isValidWslDistroName('a'.repeat(129))).toBe(false);
    expect(parseWslUncPath('\\\\wsl.localhost\\-e\\home\\pc')).toBeNull();
    expect(parseWslUncPath('\\\\wsl.localhost\\Ubuntu 22\\home\\pc')).toBeNull();
  });

  it('converts POSIX paths back to WSL UNC paths and rejects unsafe inputs', () => {
    expect(toWslUncPath('Ubuntu', '/home/pc/luna-health')).toBe(
      '\\\\wsl.localhost\\Ubuntu\\home\\pc\\luna-health',
    );
    expect(toWslUncPath('Ubuntu', '/home/pc', 'wsl$')).toBe('\\\\wsl$\\Ubuntu\\home\\pc');
    expect(toWslUncPath('Ubuntu', '/')).toBe('\\\\wsl.localhost\\Ubuntu');
    expect(() => toWslUncPath('-bad', '/home/pc')).toThrow(/WSL_INVALID_DISTRO/);
    expect(() => toWslUncPath('Ubuntu', 'relative/path')).toThrow(/WSL_INVALID_PATH/);
    expect(() => toWslUncPath('Ubuntu', '/home/../etc')).toThrow(/WSL_INVALID_PATH/);
    expect(() => toWslUncPath('Ubuntu', '/home/a:b')).toThrow(/WSL_INVALID_PATH/);
  });

  it('enforces strict POSIX root containment', () => {
    expect(isSafePosixPath('/home/pc/repo')).toBe(true);
    expect(isSafePosixPath('/home/pc/../etc')).toBe(false);
    expect(isWithinPosixRoot('/home/pc/repo', '/home/pc/repo')).toBe(true);
    expect(isWithinPosixRoot('/home/pc/repo', '/home/pc/repo/.claude/skills')).toBe(true);
    expect(isWithinPosixRoot('/home/pc/repo', '/home/pc/repo-other')).toBe(false);
    expect(isWithinPosixRoot('/home/pc/repo', '/home/pc/repo/../other')).toBe(false);
    expect(isWithinPosixRoot('/', '/home/pc')).toBe(true);
  });
});
