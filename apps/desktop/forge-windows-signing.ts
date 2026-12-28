import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { WINDOWS_UPDATER_RUNTIME_DIRECTORY } from './src/main/windowsUpdaterPrerequisites';

const SIGNABLE_PE_EXTENSIONS = new Set(['.exe', '.dll', '.node']);

const EXCLUDED_TOP_LEVEL_RESOURCE_DIRS = new Set([
  WINDOWS_UPDATER_RUNTIME_DIRECTORY.toLowerCase(),
  'cindy-host',
]);

const EXCLUDED_BUILD_DIR_NAMES = new Set(['obj', 'obj.target']);

function collectPeFilesInResources(dir: string, out: string[], relativeDir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const nameLower = entry.name.toLowerCase();
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!relativeDir && EXCLUDED_TOP_LEVEL_RESOURCE_DIRS.has(nameLower)) continue;
      if (EXCLUDED_BUILD_DIR_NAMES.has(nameLower)) continue;
      collectPeFilesInResources(full, out, path.posix.join(relativeDir, nameLower));
    } else if (entry.isFile() && SIGNABLE_PE_EXTENSIONS.has(path.extname(nameLower))) {
      if (relativeDir === 'remote-daemon/release/native' && nameLower === 'node.exe') continue;
      out.push(full);
    }
  }
}

export function collectPackagedWindowsPeFiles(
  buildPath: string,
  executableName: string,
): string[] {
  const mainExe = path.join(buildPath, `${executableName}.exe`);
  if (!fs.existsSync(mainExe)) {
    throw new Error(`[forge:postPackage] main Windows executable missing: ${mainExe}`);
  }

  const seen = new Set<string>();
  const targets: string[] = [];
  const addUnique = (filePath: string): void => {
    const resolved = path.resolve(filePath);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push(resolved);
  };

  addUnique(mainExe);

  const resourcesDir = path.join(buildPath, 'resources');
  const resourceFiles: string[] = [];
  collectPeFilesInResources(resourcesDir, resourceFiles, '');
  resourceFiles.sort();
  for (const filePath of resourceFiles) {
    addUnique(filePath);
  }

  return targets;
}

export function signOneWindowsPeWithExternalCommand(
  filePath: string,
  commandTemplate: string,
  displayLabel?: string,
): void {
  if (!commandTemplate.includes('{file}')) {
    throw new Error('[forge:sign] CINDY_WIN_SIGN_CMD must contain a "{file}" placeholder');
  }
  const command = commandTemplate.replaceAll('{file}', `"${filePath}"`);
  console.log(`[forge:sign] signing ${displayLabel ?? path.basename(filePath)}...`);
  const r = spawnSync(command, { stdio: 'inherit', shell: true });
  if (r.error) throw new Error(`[forge:sign] sign command spawn failed: ${r.error.message}`);
  if (r.status !== 0) {
    throw new Error(`[forge:sign] sign command exited ${r.status} for ${filePath}`);
  }
}

export interface SignPackagedWindowsOptions {
  executableName: string;
  platform?: string;
  hostPlatform?: NodeJS.Platform;
  signCmd?: string;
  signFile?: (filePath: string, commandTemplate: string, displayLabel?: string) => void;
}

export function signPackagedWindowsBinaries(
  buildPath: string,
  options: SignPackagedWindowsOptions,
): string[] {
  const hostPlatform = options.hostPlatform ?? process.platform;
  const targetPlatform = options.platform ?? hostPlatform;
  if (hostPlatform !== 'win32' || targetPlatform !== 'win32') return [];

  const signCmd = 'signCmd' in options ? options.signCmd : process.env.CINDY_WIN_SIGN_CMD;
  if (!signCmd) {
    console.log('[forge:postPackage] CINDY_WIN_SIGN_CMD not set — skipping Windows PE signing');
    return [];
  }

  const targets = collectPackagedWindowsPeFiles(buildPath, options.executableName);
  const signFile = options.signFile ?? signOneWindowsPeWithExternalCommand;
  for (const target of targets) {
    signFile(target, signCmd, path.relative(buildPath, target));
  }
  return targets;
}
