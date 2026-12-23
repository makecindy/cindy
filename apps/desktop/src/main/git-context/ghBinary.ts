import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { installedTool } from '../managed-tools/installed.js';
import { GH_VERSION, PREVIOUS_GH_VERSION, ghArtifact } from './ghArtifact.js';

let managedRoot: string | undefined;
export function configureManagedGhRoot(root: string): void {
  managedRoot = root;
}
export function managedGhRoot(): string | undefined {
  return managedRoot;
}

export function systemGhBinary(
  platform: string = process.platform,
  exists: (candidate: string) => boolean = existsSync,
  home = homedir(),
): string {
  const candidates: Record<string, string[]> = {
    darwin: ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', path.join(home, '.local/bin/gh')],
    linux: [
      '/usr/bin/gh',
      '/usr/local/bin/gh',
      '/home/linuxbrew/.linuxbrew/bin/gh',
      path.join(home, '.local/bin/gh'),
    ],
    win32: [
      'C:\\Program Files\\GitHub CLI\\gh.exe',
      'C:\\Program Files (x86)\\GitHub CLI\\gh.exe',
      path.join(home, '.local', 'bin', 'gh.exe'),
    ],
  };
  return candidates[platform]?.find(exists) ?? (platform === 'win32' ? 'gh.exe' : 'gh');
}

export function exposeManagedGhOnPath(
  root: string,
  executable: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): void {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const key =
    Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ??
    (platform === 'win32' ? 'Path' : 'PATH');
  const directory = paths.dirname(executable);
  const previousGenerations = paths.join(root, 'tools', 'gh-');
  const raw = env[key] ?? '';
  const entries = (raw === '' ? [] : raw.split(paths.delimiter)).filter(
    (entry) => entry === directory || !entry.startsWith(previousGenerations),
  );
  if (!entries.includes(directory)) entries.push(directory);
  env[key] = entries.join(paths.delimiter);
}

async function installedVersion(root: string, version: typeof GH_VERSION | typeof PREVIOUS_GH_VERSION): Promise<string | undefined> {
  const artifact = ghArtifact(process.platform, process.arch, version);
  return artifact && installedTool(root, artifact);
}

async function installedManagedGh(root: string): Promise<string | undefined> {
  return await installedVersion(root, GH_VERSION) ?? installedVersion(root, PREVIOUS_GH_VERSION);
}

export async function managedGhNeedsUpgrade(): Promise<boolean> {
  return !!managedRoot && !await installedVersion(managedRoot, GH_VERSION)
    && !!await installedVersion(managedRoot, PREVIOUS_GH_VERSION);
}

export async function exposeInstalledManagedGh(): Promise<void> {
  const root = managedRoot;
  if (!root) return;
  const installed = await installedManagedGh(root);
  if (installed && managedRoot === root) exposeManagedGhOnPath(root, installed);
}

export async function resolveGhBinary(): Promise<string> {
  return (managedRoot && await installedManagedGh(managedRoot)) || systemGhBinary();
}
