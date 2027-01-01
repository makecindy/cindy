import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  checkWindowsUpdaterPrerequisites,
  defaultWindowsUpdaterRuntimeArch,
  stageBundledWindowsUpdaterRuntime,
  SUPPORTED_WINDOWS_UPDATER_RUNTIME_ARCHES,
  validateBundledWindowsUpdaterRuntime,
  WINDOWS_UPDATER_RUNTIME_DIRECTORY,
  WINDOWS_UPDATER_RUNTIME_FILES,
  windowsUpdaterRuntimeExtraResourceForTarget,
  windowsUpdaterRuntimeSourceResourcesPath,
  type WindowsUpdaterRuntimeArch,
} from '../windowsUpdaterPrerequisites';

let testRoot: string;
let systemDirectory: string;
const desktopRoot = path.resolve(__dirname, '..', '..', '..');
const committedResourcesByArch: Record<WindowsUpdaterRuntimeArch, string> = {
  x64: windowsUpdaterRuntimeSourceResourcesPath(desktopRoot, 'x64'),
  arm64: windowsUpdaterRuntimeSourceResourcesPath(desktopRoot, 'arm64'),
};

beforeEach(() => {
  testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-updater-prerequisites-'));
  systemDirectory = path.join(testRoot, 'System32');
  fs.mkdirSync(systemDirectory);
});

afterEach(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

function writeSystemRuntime(fileName: string, contents = 'runtime'): void {
  fs.writeFileSync(path.join(systemDirectory, fileName), contents);
}

function withProcessPlatformAndArch<T>(
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture,
  fn: () => T,
): T {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const originalArch = Object.getOwnPropertyDescriptor(process, 'arch');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  Object.defineProperty(process, 'arch', { value: arch, configurable: true });
  try {
    return fn();
  } finally {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    if (originalArch) Object.defineProperty(process, 'arch', originalArch);
  }
}

describe('defaultWindowsUpdaterRuntimeArch', () => {
  it('resolves arm64 only on win32-arm64 and defaults to x64 otherwise', () => {
    expect(defaultWindowsUpdaterRuntimeArch('win32', 'arm64')).toBe('arm64');
    expect(defaultWindowsUpdaterRuntimeArch('win32', 'x64')).toBe('x64');
    expect(defaultWindowsUpdaterRuntimeArch('darwin', 'arm64')).toBe('x64');
    expect(defaultWindowsUpdaterRuntimeArch('linux', 'arm64')).toBe('x64');

    expect(
      withProcessPlatformAndArch('win32', 'arm64', () => defaultWindowsUpdaterRuntimeArch()),
    ).toBe('arm64');
    expect(
      withProcessPlatformAndArch('win32', 'x64', () => defaultWindowsUpdaterRuntimeArch()),
    ).toBe('x64');
    expect(
      withProcessPlatformAndArch('darwin', 'arm64', () => defaultWindowsUpdaterRuntimeArch()),
    ).toBe('x64');
  });

  it('uses process platform and arch as the default expected architecture', () => {
    withProcessPlatformAndArch('win32', 'arm64', () => {
      expect(
        validateBundledWindowsUpdaterRuntime(committedResourcesByArch.arm64),
      ).toMatchObject({
        version: '14.44.35211.0',
        architecture: 'arm64',
      });
      expect(
        checkWindowsUpdaterPrerequisites('', committedResourcesByArch.arm64),
      ).toEqual({
        satisfied: true,
        missingFiles: [],
      });
      expect(() =>
        validateBundledWindowsUpdaterRuntime(committedResourcesByArch.x64),
      ).toThrow(/must be arm64, got x64/);
    });

    withProcessPlatformAndArch('win32', 'x64', () => {
      expect(
        validateBundledWindowsUpdaterRuntime(committedResourcesByArch.x64),
      ).toMatchObject({
        version: '14.44.35211.0',
        architecture: 'x64',
      });
      expect(() =>
        validateBundledWindowsUpdaterRuntime(committedResourcesByArch.arm64),
      ).toThrow(/must be x64, got arm64/);
    });
  });
});

describe('checkWindowsUpdaterPrerequisites', () => {
  it.each(SUPPORTED_WINDOWS_UPDATER_RUNTIME_ARCHES)(
    'prefers the committed, hash-verified %s app-local Runtime',
    (arch) => {
      const resourcesPath = committedResourcesByArch[arch];
      expect(validateBundledWindowsUpdaterRuntime(resourcesPath, arch)).toMatchObject({
        version: '14.44.35211.0',
        architecture: arch,
      });
      expect(checkWindowsUpdaterPrerequisites('', resourcesPath, arch)).toEqual({
        satisfied: true,
        missingFiles: [],
      });
    },
  );

  it('rejects cross-architecture Runtime mismatches', () => {
    expect(() =>
      validateBundledWindowsUpdaterRuntime(committedResourcesByArch.x64, 'arm64'),
    ).toThrow(/must be arm64, got x64/);
    expect(() =>
      validateBundledWindowsUpdaterRuntime(committedResourcesByArch.arm64, 'x64'),
    ).toThrow(/must be x64, got arm64/);

    expect(
      checkWindowsUpdaterPrerequisites('', committedResourcesByArch.x64, 'arm64'),
    ).toEqual({
      satisfied: false,
      missingFiles: [...WINDOWS_UPDATER_RUNTIME_FILES],
    });
    expect(
      checkWindowsUpdaterPrerequisites('', committedResourcesByArch.arm64, 'x64'),
    ).toEqual({
      satisfied: false,
      missingFiles: [...WINDOWS_UPDATER_RUNTIME_FILES],
    });
  });

  it('fails closed for unsupported Windows architectures', () => {
    expect(() =>
      validateBundledWindowsUpdaterRuntime(committedResourcesByArch.x64, 'ia32'),
    ).toThrow(/unsupported Windows updater runtime architecture: ia32/);
    expect(() =>
      checkWindowsUpdaterPrerequisites('', committedResourcesByArch.x64, 'ia32'),
    ).toThrow(/unsupported Windows updater runtime architecture: ia32/);
    expect(() =>
      windowsUpdaterRuntimeSourceResourcesPath(desktopRoot, 'ia32'),
    ).toThrow(/unsupported Windows updater runtime architecture: ia32/);
  });

  it('accepts two non-empty machine-wide fallback DLL files', () => {
    for (const fileName of WINDOWS_UPDATER_RUNTIME_FILES) writeSystemRuntime(fileName);

    expect(checkWindowsUpdaterPrerequisites(testRoot, '', 'x64')).toEqual({
      satisfied: true,
      missingFiles: [],
    });
    expect(checkWindowsUpdaterPrerequisites(testRoot, '', 'arm64')).toEqual({
      satisfied: true,
      missingFiles: [],
    });
  });

  it.each(WINDOWS_UPDATER_RUNTIME_FILES)(
    'reports %s when that dependency is missing',
    (missingFile) => {
      for (const fileName of WINDOWS_UPDATER_RUNTIME_FILES) {
        if (fileName !== missingFile) writeSystemRuntime(fileName);
      }

      expect(checkWindowsUpdaterPrerequisites(testRoot, '', 'x64')).toEqual({
        satisfied: false,
        missingFiles: [missingFile],
      });
    },
  );

  it('rejects empty files and directories', () => {
    fs.writeFileSync(path.join(systemDirectory, WINDOWS_UPDATER_RUNTIME_FILES[0]), '');
    fs.mkdirSync(path.join(systemDirectory, WINDOWS_UPDATER_RUNTIME_FILES[1]));

    expect(checkWindowsUpdaterPrerequisites(testRoot, '', 'x64')).toEqual({
      satisfied: false,
      missingFiles: [...WINDOWS_UPDATER_RUNTIME_FILES],
    });
  });

  it('reports both dependencies when the Windows root is unavailable', () => {
    expect(checkWindowsUpdaterPrerequisites('', '', 'x64')).toEqual({
      satisfied: false,
      missingFiles: [...WINDOWS_UPDATER_RUNTIME_FILES],
    });
  });

  it.each(SUPPORTED_WINDOWS_UPDATER_RUNTIME_ARCHES)(
    'rejects a modified %s app-local DLL instead of trusting its filename',
    (arch) => {
      const resourcesPath = path.join(testRoot, `resources-${arch}`);
      const runtimePath = path.join(resourcesPath, WINDOWS_UPDATER_RUNTIME_DIRECTORY);
      fs.cpSync(
        path.join(committedResourcesByArch[arch], WINDOWS_UPDATER_RUNTIME_DIRECTORY),
        runtimePath,
        { recursive: true },
      );
      fs.appendFileSync(path.join(runtimePath, WINDOWS_UPDATER_RUNTIME_FILES[0]), 'tampered');

      expect(() => validateBundledWindowsUpdaterRuntime(resourcesPath, arch)).toThrow(
        /size mismatch/,
      );
      expect(checkWindowsUpdaterPrerequisites('', resourcesPath, arch)).toEqual({
        satisfied: false,
        missingFiles: [...WINDOWS_UPDATER_RUNTIME_FILES],
      });
    },
  );
});

describe('windowsUpdaterRuntimeExtraResourceForTarget', () => {
  it('selects the architecture-specific Runtime only in Windows artifacts', () => {
    expect(windowsUpdaterRuntimeExtraResourceForTarget('win32')).toBe(
      `resources/${WINDOWS_UPDATER_RUNTIME_DIRECTORY}`,
    );
    expect(windowsUpdaterRuntimeExtraResourceForTarget('win32', 'x64')).toBe(
      `resources/${WINDOWS_UPDATER_RUNTIME_DIRECTORY}`,
    );
    expect(windowsUpdaterRuntimeExtraResourceForTarget('win32', 'arm64')).toBe(
      `native/${WINDOWS_UPDATER_RUNTIME_DIRECTORY}/arm64/${WINDOWS_UPDATER_RUNTIME_DIRECTORY}`,
    );
    expect(() => windowsUpdaterRuntimeExtraResourceForTarget('win32', 'ia32')).toThrow(
      /unsupported Windows updater runtime architecture: ia32/,
    );
    expect(windowsUpdaterRuntimeExtraResourceForTarget('darwin')).toBeNull();
    expect(windowsUpdaterRuntimeExtraResourceForTarget('darwin', 'arm64')).toBeNull();
    expect(windowsUpdaterRuntimeExtraResourceForTarget('darwin', 'universal')).toBeNull();
    expect(windowsUpdaterRuntimeExtraResourceForTarget('mas', 'arm64')).toBeNull();
    expect(windowsUpdaterRuntimeExtraResourceForTarget('linux', 'arm64')).toBeNull();
  });
});

describe('stageBundledWindowsUpdaterRuntime', () => {
  it.each(SUPPORTED_WINDOWS_UPDATER_RUNTIME_ARCHES)(
    'copies both verified %s DLLs beside the temporary updater',
    (arch) => {
      const destination = path.join(testRoot, `workdir-${arch}`);
      fs.mkdirSync(destination);
      const sourceResources = committedResourcesByArch[arch];

      expect(stageBundledWindowsUpdaterRuntime(sourceResources, destination, arch)).toBe(
        'staged',
      );
      for (const fileName of WINDOWS_UPDATER_RUNTIME_FILES) {
        expect(fs.readFileSync(path.join(destination, fileName))).toEqual(
          fs.readFileSync(
            path.join(sourceResources, WINDOWS_UPDATER_RUNTIME_DIRECTORY, fileName),
          ),
        );
      }
    },
  );

  it('refuses to stage mismatched architecture DLLs and fails closed on unknown arch', () => {
    const destination = path.join(testRoot, 'workdir-mismatch');
    fs.mkdirSync(destination);

    expect(
      stageBundledWindowsUpdaterRuntime(committedResourcesByArch.x64, destination, 'arm64'),
    ).toBe('fallback-safe');
    expect(
      stageBundledWindowsUpdaterRuntime(committedResourcesByArch.arm64, destination, 'x64'),
    ).toBe('fallback-safe');
    expect(fs.readdirSync(destination)).toEqual([]);
    expect(() =>
      stageBundledWindowsUpdaterRuntime(committedResourcesByArch.arm64, destination, 'ia32'),
    ).toThrow(/unsupported Windows updater runtime architecture: ia32/);
  });

  it('copies nothing when the bundled Runtime is unavailable', () => {
    const destination = path.join(testRoot, 'workdir');
    fs.mkdirSync(destination);

    expect(stageBundledWindowsUpdaterRuntime('', destination, 'x64')).toBe('fallback-safe');
    expect(stageBundledWindowsUpdaterRuntime('', destination, 'arm64')).toBe('fallback-safe');
    expect(fs.readdirSync(destination)).toEqual([]);
  });

  it.each(SUPPORTED_WINDOWS_UPDATER_RUNTIME_ARCHES)(
    'rejects and removes a %s DLL modified after it is copied',
    (arch) => {
      const destination = path.join(testRoot, `workdir-tamper-${arch}`);
      fs.mkdirSync(destination);
      const copyFileSync = fs.copyFileSync.bind(fs);
      const copySpy = vi.spyOn(fs, 'copyFileSync').mockImplementation((source, target, mode) => {
        copyFileSync(source, target, mode);
        if (path.basename(String(target)) === WINDOWS_UPDATER_RUNTIME_FILES[0]) {
          fs.appendFileSync(target, 'tampered-after-copy');
        }
      });

      try {
        expect(
          stageBundledWindowsUpdaterRuntime(committedResourcesByArch[arch], destination, arch),
        ).toBe('fallback-safe');
        expect(fs.readdirSync(destination)).toEqual([]);
      } finally {
        copySpy.mockRestore();
      }
    },
  );

  it.each(SUPPORTED_WINDOWS_UPDATER_RUNTIME_ARCHES)(
    'blocks fallback when an invalid staged %s DLL cannot be removed',
    (arch) => {
      const destination = path.join(testRoot, `workdir-blocked-${arch}`);
      fs.mkdirSync(destination);
      const copyFileSync = fs.copyFileSync.bind(fs);
      const copySpy = vi.spyOn(fs, 'copyFileSync').mockImplementation((source, target, mode) => {
        copyFileSync(source, target, mode);
        if (path.basename(String(target)) === WINDOWS_UPDATER_RUNTIME_FILES[0]) {
          fs.appendFileSync(target, 'tampered-after-copy');
        }
      });
      const rmSync = fs.rmSync.bind(fs);
      const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
        if (path.basename(String(target)) === WINDOWS_UPDATER_RUNTIME_FILES[0]) {
          throw new Error('locked by security software');
        }
        rmSync(target, options);
      });

      try {
        expect(
          stageBundledWindowsUpdaterRuntime(committedResourcesByArch[arch], destination, arch),
        ).toBe('blocked');
        expect(fs.existsSync(path.join(destination, WINDOWS_UPDATER_RUNTIME_FILES[0]))).toBe(
          true,
        );
      } finally {
        rmSpy.mockRestore();
        copySpy.mockRestore();
      }
    },
  );
});
