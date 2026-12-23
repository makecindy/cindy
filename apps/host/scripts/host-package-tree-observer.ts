import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  inspectTreeObserverExecutable,
  treeObserverSourceFor,
  treeObserverTargetSupported,
  type TreeObserverArch,
} from '../src/agent/wave4/maintenanceTreeObserverExecutableCore.ts';

export const MACOS_TREE_OBSERVER_MIN_VERSION = '11.0';

export type TreeObserverCompile = (command: string, args: string[]) => void;

export type StagedTreeObserver =
  | { readonly staged: true; readonly sha256: string; readonly arch: TreeObserverArch }
  | { readonly staged: false; readonly reason: string };

export function treeObserverCompileArgs(
  platform: 'darwin' | 'linux',
  arch: TreeObserverArch,
  source: string,
  output: string,
  hostArch: string = process.arch,
): string[] {
  const common = ['-O2', '-Wall'];
  if (platform === 'darwin') {
    return [
      ...common, '-Werror', '-pthread', '-arch', arch === 'arm64' ? 'arm64' : 'x86_64',
      `-mmacosx-version-min=${MACOS_TREE_OBSERVER_MIN_VERSION}`, source, '-o', output,
    ];
  }
  if (arch !== hostArch) throw new Error(`Linux tree observer must be built on a native ${arch} host`);
  return [...common, source, '-o', output];
}

const defaultCompile: TreeObserverCompile = (command, args) => {
  execFileSync(command, args, { stdio: 'inherit', timeout: 120_000, windowsHide: true });
};

export async function stageHostTreeObserver(options: {
  readonly destination: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly compile?: TreeObserverCompile;
}): Promise<StagedTreeObserver> {
  const { platform, arch } = options;
  const source = treeObserverSourceFor(platform);
  if (!source || !treeObserverTargetSupported({ platform, arch })) {
    return { staged: false, reason: `No packaged tree observer for ${platform}-${arch}` };
  }
  const work = await mkdtemp(path.join(os.tmpdir(), 'cindy-host-tree-observer-'));
  try {
    const sourceFile = path.join(work, 'cindy-tree-observer.c');
    const built = path.join(work, 'cindy-tree-observer');
    await writeFile(sourceFile, source, { mode: 0o600 });
    (options.compile ?? defaultCompile)(
      'cc',
      treeObserverCompileArgs(platform as 'darwin' | 'linux', arch as TreeObserverArch, sourceFile, built),
    );
    const bytes = await readFile(built);
    const verdict = inspectTreeObserverExecutable(bytes, { platform, arch });
    if (!verdict.ok) throw new Error(`Built tree observer rejected: ${verdict.reason}`);
    await mkdir(path.dirname(options.destination), { recursive: true });
    await copyFile(built, options.destination);
    await chmod(options.destination, 0o755);
    const staged = await readFile(options.destination);
    if (!staged.equals(bytes)) throw new Error('Staged tree observer differs from the verified build');
    return { staged: true, sha256: createHash('sha256').update(staged).digest('hex'), arch: verdict.arch };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export async function assertPackagedTreeObserver(root: string, platform: NodeJS.Platform, arch: string) {
  if (!treeObserverTargetSupported({ platform, arch })) return null;
  const file = path.join(root, 'resources', 'native', 'cindy-tree-observer');
  const verdict = inspectTreeObserverExecutable(await readFile(file), { platform, arch });
  if (!verdict.ok) throw new Error(`Packaged tree observer rejected: ${verdict.reason}`);
  return verdict;
}
