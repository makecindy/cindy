import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  existing: new Set<string>(),
  files: new Set<string>(),
}));

vi.mock('node:fs', () => ({
  existsSync: (p: string) => fixture.existing.has(p),
  statSync: (p: string) => {
    if (fixture.files.has(p)) return { isFile: () => true };
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  },
  readlinkSync: () => {
    throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' });
  },
}));

import { buildInstallCommand } from '../ssh-keys.js';

const ORIGINAL_ENV = { ...process.env };

function setExistingFiles(paths: string[]): void {
  fixture.existing.clear();
  fixture.files.clear();
  for (const p of paths) {
    fixture.existing.add(p);
    fixture.files.add(p);
  }
}

beforeEach(() => {
  for (const key of Object.keys(process.env)) delete process.env[key];
  setExistingFiles([]);
});

afterEach(() => {
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, ORIGINAL_ENV);
  setExistingFiles([]);
});

describe('buildInstallCommand', () => {
  it('uses per-user %LOCALAPPDATA%\\Programs\\Git\\bin\\bash.exe when discovered on Windows', () => {
    process.env.LOCALAPPDATA = 'C:\\Users\\alice\\AppData\\Local';
    const perUserBash = 'C:\\Users\\alice\\AppData\\Local\\Programs\\Git\\bin\\bash.exe';
    setExistingFiles([perUserBash]);

    expect(
      buildInstallCommand('alice', 'example.com', 22, 'C:\\keys\\id_ed25519.pub', 'win32'),
    ).toBe(`& '${perUserBash}' -lc "ssh-copy-id -i /c/keys/id_ed25519.pub alice@example.com"`);
  });

  it('uses MSYS2 ARM64 usr\\bin\\bash.exe when clangarm64\\bin\\git.exe is on PATH', () => {
    process.env.PATH = 'C:\\msys64\\clangarm64\\bin';
    process.env.PATHEXT = '.EXE';
    setExistingFiles([
      'C:\\msys64\\clangarm64\\bin\\git.exe',
      'C:\\msys64\\usr\\bin\\bash.exe',
    ]);

    expect(
      buildInstallCommand('alice', 'example.com', 2222, 'D:\\ssh\\id_ed25519.pub', 'win32'),
    ).toBe(`& 'C:\\msys64\\usr\\bin\\bash.exe' -lc "ssh-copy-id -p 2222 -i /d/ssh/id_ed25519.pub alice@example.com"`);
  });

  it('uses CLI bash.exe instead of GUI git-bash.exe when git-bash.exe is on PATH', () => {
    process.env.PATH = 'D:\\PortableGit';
    process.env.PATHEXT = '.EXE';
    setExistingFiles([
      'D:\\PortableGit\\git-bash.exe',
      'D:\\PortableGit\\bin\\bash.exe',
    ]);

    expect(
      buildInstallCommand('alice', 'example.com', 22, 'D:\\ssh\\id_ed25519.pub', 'win32'),
    ).toBe(`& 'D:\\PortableGit\\bin\\bash.exe' -lc "ssh-copy-id -i /d/ssh/id_ed25519.pub alice@example.com"`);
  });

  it('escapes single quotes in discovered Windows bash paths for PowerShell', () => {
    process.env.LOCALAPPDATA = "C:\\Users\\O'Brien\\AppData\\Local";
    const quotedBash = "C:\\Users\\O'Brien\\AppData\\Local\\Programs\\Git\\bin\\bash.exe";
    setExistingFiles([quotedBash]);

    expect(
      buildInstallCommand('alice', 'example.com', 22, 'C:\\keys\\id_ed25519.pub', 'win32'),
    ).toBe(`& 'C:\\Users\\O''Brien\\AppData\\Local\\Programs\\Git\\bin\\bash.exe' -lc "ssh-copy-id -i /c/keys/id_ed25519.pub alice@example.com"`);
  });

  it('falls back to C:\\Program Files\\Git\\bin\\bash.exe when no Windows bash is discovered', () => {
    expect(
      buildInstallCommand('alice', 'example.com', 22, 'C:\\keys\\id_ed25519.pub', 'win32'),
    ).toBe(`& 'C:\\Program Files\\Git\\bin\\bash.exe' -lc "ssh-copy-id -i /c/keys/id_ed25519.pub alice@example.com"`);
  });

  it('builds standard ssh-copy-id command on POSIX platforms', () => {
    expect(
      buildInstallCommand('alice', 'example.com', 2222, '/home/alice/.ssh/id_ed25519.pub', 'linux'),
    ).toBe("ssh-copy-id -p 2222 -i '/home/alice/.ssh/id_ed25519.pub' alice@example.com");
  });
});
