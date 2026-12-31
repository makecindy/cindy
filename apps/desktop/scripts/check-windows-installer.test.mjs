import { describe, expect, it } from 'vitest';

import {
  resolveElectronBuilderArch,
  resolveWindowsInstallerArch,
} from './check-windows-installer.mjs';

describe('check-windows-installer architecture resolution', () => {
  it('defaults to host architecture for arm64 and x64', () => {
    expect(resolveWindowsInstallerArch([], 'arm64')).toBe('arm64');
    expect(resolveWindowsInstallerArch([], 'x64')).toBe('x64');
  });

  it('supports explicit --arch overrides in space and equals forms', () => {
    expect(resolveWindowsInstallerArch(['--arch', 'arm64'], 'x64')).toBe('arm64');
    expect(resolveWindowsInstallerArch(['--arch=x64'], 'arm64')).toBe('x64');
    expect(resolveWindowsInstallerArch(['--arch=ARM64'], 'x64')).toBe('arm64');
  });

  it('rejects missing or unsupported architecture values', () => {
    expect(() => resolveWindowsInstallerArch(['--arch'], 'arm64')).toThrow(/Missing value for --arch/);
    expect(() => resolveWindowsInstallerArch(['--arch='], 'arm64')).toThrow(/Missing value for --arch/);
    expect(() => resolveWindowsInstallerArch(['--arch', 'ia32'], 'arm64')).toThrow(
      /Unsupported Windows installer check architecture: ia32/,
    );
    expect(() => resolveWindowsInstallerArch([], 'ia32')).toThrow(
      /Unsupported Windows installer check architecture: ia32/,
    );
  });

  it('maps resolved architecture names to app-builder-lib Arch enum values', () => {
    const Arch = { x64: 1, arm64: 3 };
    expect(resolveElectronBuilderArch('arm64', Arch)).toBe(3);
    expect(resolveElectronBuilderArch('x64', Arch)).toBe(1);
    expect(() => resolveElectronBuilderArch('ia32', Arch)).toThrow(
      /Unsupported Windows installer check architecture: ia32/,
    );
  });
});
