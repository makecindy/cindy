import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const WINDOWS_UPDATER_RUNTIME_MISSING_ERROR_CODE =
  'windows_vc_runtime_missing';

export const WINDOWS_UPDATER_RUNTIME_DIRECTORY = 'cindy-updater-runtime';

export const WINDOWS_UPDATER_RUNTIME_FILES = [
  'vcruntime140.dll',
  'vcruntime140_1.dll',
] as const;

export const SUPPORTED_WINDOWS_UPDATER_RUNTIME_ARCHES = ['x64', 'arm64'] as const;

export type WindowsUpdaterRuntimeArch =
  (typeof SUPPORTED_WINDOWS_UPDATER_RUNTIME_ARCHES)[number];

interface WindowsUpdaterRuntimeManifestFile {
  name: string;
  size: number;
  sha256: string;
  fileVersion: string;
  signer: string;
}

export interface WindowsUpdaterRuntimeManifest {
  schemaVersion: number;
  component: string;
  version: string;
  architecture: string;
  files: WindowsUpdaterRuntimeManifestFile[];
}

export interface WindowsUpdaterPrerequisiteResult {
  satisfied: boolean;
  missingFiles: string[];
}

export type WindowsUpdaterRuntimeStageResult =
  | 'staged'
  | 'fallback-safe'
  | 'blocked';

function isNonEmptyFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function runtimeDirectory(resourcesPath: string): string {
  return path.join(resourcesPath, WINDOWS_UPDATER_RUNTIME_DIRECTORY);
}

function validateRuntimeFile(
  directory: string,
  entry: WindowsUpdaterRuntimeManifestFile,
): void {
  const filePath = path.join(directory, entry.name);
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size !== entry.size) {
    throw new Error(
      `${entry.name} size mismatch: expected ${entry.size}, got ${stat.isFile() ? stat.size : 'not a file'}`,
    );
  }
  const actualHash = sha256File(filePath);
  if (actualHash !== entry.sha256.toLowerCase()) {
    throw new Error(
      `${entry.name} sha256 mismatch: expected ${entry.sha256}, got ${actualHash}`,
    );
  }
}

function assertSupportedWindowsUpdaterRuntimeArch(
  arch: string,
): WindowsUpdaterRuntimeArch {
  if (arch === 'x64' || arch === 'arm64') {
    return arch;
  }
  throw new Error(`unsupported Windows updater runtime architecture: ${arch}`);
}

export function defaultWindowsUpdaterRuntimeArch(
  platform: string = process.platform,
  arch: string = process.arch,
): WindowsUpdaterRuntimeArch {
  return platform === 'win32' && arch === 'arm64' ? 'arm64' : 'x64';
}

export function windowsUpdaterRuntimeExtraResourceForTarget(
  targetPlatform: string,
  targetArch = 'x64',
): string | null {
  if (targetPlatform !== 'win32') return null;
  const arch = assertSupportedWindowsUpdaterRuntimeArch(targetArch);
  return arch === 'arm64'
    ? `native/${WINDOWS_UPDATER_RUNTIME_DIRECTORY}/arm64/${WINDOWS_UPDATER_RUNTIME_DIRECTORY}`
    : `resources/${WINDOWS_UPDATER_RUNTIME_DIRECTORY}`;
}

export function windowsUpdaterRuntimeSourceResourcesPath(
  desktopRoot: string,
  targetArch: string,
): string {
  const arch = assertSupportedWindowsUpdaterRuntimeArch(targetArch);
  return arch === 'arm64'
    ? path.join(desktopRoot, 'native', WINDOWS_UPDATER_RUNTIME_DIRECTORY, 'arm64')
    : path.join(desktopRoot, 'resources');
}

export function validateBundledWindowsUpdaterRuntime(
  resourcesPath: string,
  expectedArch: string = defaultWindowsUpdaterRuntimeArch(),
): WindowsUpdaterRuntimeManifest {
  const arch = assertSupportedWindowsUpdaterRuntimeArch(expectedArch);
  const directory = runtimeDirectory(resourcesPath);
  const manifestPath = path.join(directory, 'manifest.json');
  const manifest = JSON.parse(
    fs.readFileSync(manifestPath, 'utf8'),
  ) as WindowsUpdaterRuntimeManifest;

  if (manifest.schemaVersion !== 1) {
    throw new Error(
      `unsupported Windows updater runtime manifest schema: ${manifest.schemaVersion}`,
    );
  }
  if (manifest.architecture !== arch) {
    throw new Error(`Windows updater runtime must be ${arch}, got ${manifest.architecture}`);
  }
  if (!manifest.version) {
    throw new Error('Windows updater runtime manifest version is empty');
  }

  const expectedNames = new Set<string>(WINDOWS_UPDATER_RUNTIME_FILES);
  const actualNames = new Set(manifest.files.map((entry) => entry.name));
  if (
    manifest.files.length !== expectedNames.size
    || actualNames.size !== expectedNames.size
    || [...expectedNames].some((name) => !actualNames.has(name))
  ) {
    throw new Error(
      'Windows updater runtime manifest file set does not match loader dependencies',
    );
  }

  for (const entry of manifest.files) {
    if (!expectedNames.has(entry.name)) {
      throw new Error(`unexpected Windows updater runtime file: ${entry.name}`);
    }
    if (!entry.fileVersion || !entry.signer || !/^[a-f0-9]{64}$/i.test(entry.sha256)) {
      throw new Error(`invalid provenance metadata for ${entry.name}`);
    }
    validateRuntimeFile(directory, entry);
  }

  return manifest;
}

function hasVerifiedBundledRuntime(
  resourcesPath: string | undefined,
  expectedArch: WindowsUpdaterRuntimeArch,
): boolean {
  if (!resourcesPath) return false;
  try {
    validateBundledWindowsUpdaterRuntime(resourcesPath, expectedArch);
    return true;
  } catch {
    return false;
  }
}

export function checkWindowsUpdaterPrerequisites(
  systemRoot = process.env.SystemRoot ?? process.env.WINDIR,
  resourcesPath = process.resourcesPath,
  expectedArch: string = defaultWindowsUpdaterRuntimeArch(),
): WindowsUpdaterPrerequisiteResult {
  const arch = assertSupportedWindowsUpdaterRuntimeArch(expectedArch);
  if (hasVerifiedBundledRuntime(resourcesPath, arch)) {
    return { satisfied: true, missingFiles: [] };
  }

  if (!systemRoot) {
    return {
      satisfied: false,
      missingFiles: [...WINDOWS_UPDATER_RUNTIME_FILES],
    };
  }

  const systemDirectory = path.join(systemRoot, 'System32');
  const missingFiles = WINDOWS_UPDATER_RUNTIME_FILES.filter(
    (fileName) => !isNonEmptyFile(path.join(systemDirectory, fileName)),
  );

  return {
    satisfied: missingFiles.length === 0,
    missingFiles,
  };
}

export function stageBundledWindowsUpdaterRuntime(
  resourcesPath: string,
  destinationDirectory: string,
  expectedArch: string = defaultWindowsUpdaterRuntimeArch(),
): WindowsUpdaterRuntimeStageResult {
  const arch = assertSupportedWindowsUpdaterRuntimeArch(expectedArch);
  let manifest: WindowsUpdaterRuntimeManifest;
  try {
    manifest = validateBundledWindowsUpdaterRuntime(resourcesPath, arch);
  } catch {
    return 'fallback-safe';
  }

  const sourceDirectory = runtimeDirectory(resourcesPath);
  try {
    for (const entry of manifest.files) {
      fs.copyFileSync(
        path.join(sourceDirectory, entry.name),
        path.join(destinationDirectory, entry.name),
      );
    }
    for (const entry of manifest.files) {
      validateRuntimeFile(destinationDirectory, entry);
    }
    return 'staged';
  } catch {
    let cleanupFailed = false;
    for (const fileName of WINDOWS_UPDATER_RUNTIME_FILES) {
      try {
        fs.rmSync(path.join(destinationDirectory, fileName), { force: true });
      } catch {
        cleanupFailed = true;
      }
    }
    const partialRuntimeRemains = WINDOWS_UPDATER_RUNTIME_FILES.some((fileName) =>
      fs.existsSync(path.join(destinationDirectory, fileName)));
    return cleanupFailed || partialRuntimeRemains ? 'blocked' : 'fallback-safe';
  }
}
