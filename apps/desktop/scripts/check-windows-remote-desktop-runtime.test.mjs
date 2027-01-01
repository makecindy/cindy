import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  findMsvcDumpbin,
  resolveCargoExecutable,
  resolveWindowsRemoteDesktopRuntimeConfig,
} from './check-windows-remote-desktop-runtime.mjs';

describe('check-windows-remote-desktop-runtime configuration', () => {
  it('maps arm64 and x64 to MSVC components, Rust targets, dumpbin patterns, and NSIS arches', () => {
    expect(resolveWindowsRemoteDesktopRuntimeConfig('arm64')).toEqual({
      arch: 'arm64',
      cargoTarget: 'aarch64-pc-windows-msvc',
      vsComponent: 'Microsoft.VisualStudio.Component.VC.Tools.ARM64',
      dumpbinPatterns: [
        'VC\\Tools\\MSVC\\**\\bin\\Hostarm64\\arm64\\dumpbin.exe',
        'VC\\Tools\\MSVC\\**\\bin\\Hostx64\\arm64\\dumpbin.exe',
        'VC\\Tools\\MSVC\\**\\bin\\Hostx64\\x64\\dumpbin.exe',
      ],
      electronBuilderArch: 'arm64',
    });
    expect(resolveWindowsRemoteDesktopRuntimeConfig('x64')).toEqual({
      arch: 'x64',
      cargoTarget: 'x86_64-pc-windows-msvc',
      vsComponent: 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
      dumpbinPatterns: ['VC\\Tools\\MSVC\\**\\bin\\Hostx64\\x64\\dumpbin.exe'],
      electronBuilderArch: 'x64',
    });
    expect(() => resolveWindowsRemoteDesktopRuntimeConfig('ia32')).toThrow(
      'This acceptance check covers Windows x64 and arm64',
    );
  });

  it('finds Hostarm64 dumpbin first and falls back to Hostx64\\arm64 on ARM64', () => {
    const config = resolveWindowsRemoteDesktopRuntimeConfig('arm64');
    const calls = [];
    const runCommand = vi.fn((_binary, args) => {
      calls.push(args);
      if (args.at(-1) === 'VC\\Tools\\MSVC\\**\\bin\\Hostx64\\arm64\\dumpbin.exe') {
        return 'C:\\VS\\VC\\Tools\\MSVC\\14.44.35207\\bin\\Hostx64\\arm64\\dumpbin.exe\r\n';
      }
      return '';
    });
    expect(findMsvcDumpbin('C:\\vswhere.exe', config, runCommand)).toBe(
      'C:\\VS\\VC\\Tools\\MSVC\\14.44.35207\\bin\\Hostx64\\arm64\\dumpbin.exe',
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('Microsoft.VisualStudio.Component.VC.Tools.ARM64');
  });

  it('prefers USERPROFILE cargo.exe before home directory and PATH', () => {
    const profileCargo = path.join('C:\\Users\\profile', '.cargo', 'bin', 'cargo.exe');
    const homeCargo = path.join('C:\\Users\\home', '.cargo', 'bin', 'cargo.exe');
    expect(
      resolveCargoExecutable(
        'C:\\Users\\home',
        { USERPROFILE: 'C:\\Users\\profile' },
        (candidate) => candidate === profileCargo,
      ),
    ).toBe(profileCargo);
    expect(
      resolveCargoExecutable(
        'C:\\Users\\home',
        { USERPROFILE: 'C:\\Users\\profile' },
        (candidate) => candidate === homeCargo,
      ),
    ).toBe(homeCargo);
    expect(resolveCargoExecutable('C:\\Users\\home', {}, () => false)).toBe('cargo');
  });
});
