import '../downloader/transport.desktop.js';
import { onQuit } from '../lifecycle.js';
import { createLogger } from '../logger.js';
import { installTool } from '../managed-tools/installer.js';
import { GH_VERSION, ghArtifact } from './ghArtifact.js';
import { exposeManagedGhOnPath, managedGhNeedsUpgrade, managedGhRoot } from './ghBinary.js';
import { checkGhBinary } from './githubSetup.js';

const UPGRADE_DELAY_MS = 30_000;
const log = createLogger('git-context/gh-install');
const lifetime = new AbortController();
onQuit('managed-gh-install', () => lifetime.abort(), 'sync');

type InstallProgress = Parameters<typeof installTool>[0]['onProgress'];

export async function installManagedGh(signal: AbortSignal, onProgress: InstallProgress): Promise<string> {
  const root = managedGhRoot();
  const artifact = ghArtifact(process.platform, process.arch);
  if (!root || !artifact) throw new Error('unsupported');
  const binary = await installTool({
    root, artifact, signal, onProgress, validate: (executable) => checkGhBinary(executable, GH_VERSION),
  });
  exposeManagedGhOnPath(root, binary);
  return binary;
}

async function upgradeManagedGh(): Promise<void> {
  try {
    if (await managedGhNeedsUpgrade()) await installManagedGh(lifetime.signal, () => undefined);
  } catch {
    if (lifetime.signal.aborted) return;
    log.warn('managed gh upgrade failed, keeping the installed version', { version: GH_VERSION });
  }
}

export function scheduleManagedGhUpgrade(): void {
  setTimeout(() => void upgradeManagedGh(), UPGRADE_DELAY_MS).unref();
}
