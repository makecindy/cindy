import '../downloader/transport.desktop.js';
import { onQuit } from '../lifecycle.js';
import { createLogger } from '../logger.js';
import { installTool } from '../managed-tools/installer.js';
import { GH_VERSION, ghArtifact } from './ghArtifact.js';
import { exposeManagedGhOnPath, managedGhNeedsUpgrade, managedGhRoot, resolveGhBinary } from './ghBinary.js';
import { checkGhBinary, isGhUpToDate } from './githubSetup.js';

const UPGRADE_DELAY_MS = 30_000;
const UPGRADE_RETRY_MS = 60 * 60_000;
const log = createLogger('git-context/gh-install');
const lifetime = new AbortController();
onQuit('managed-gh-install', () => lifetime.abort(), 'sync');

export function ghFailureCode(error: unknown): string {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return [code, message].find((value): value is string => typeof value === 'string' && /^[A-Z][A-Z0-9_]{1,47}$/.test(value)) ?? 'UNEXPECTED';
}

let installing: Promise<string> | undefined;

async function install(): Promise<string> {
  const root = managedGhRoot();
  const artifact = ghArtifact(process.platform, process.arch);
  if (!root || !artifact) throw new Error('GH_UNAVAILABLE');
  const binary = await installTool({
    root,
    artifact,
    signal: lifetime.signal,
    onProgress: () => undefined,
    validate: (executable) => checkGhBinary(executable, GH_VERSION, lifetime.signal),
  });
  exposeManagedGhOnPath(root, binary);
  return binary;
}

export function installManagedGh(): Promise<string> {
  return installing ??= install().finally(() => { installing = undefined; });
}

export async function currentGhBinary(): Promise<string> {
  const existing = await resolveGhBinary();
  return await isGhUpToDate(existing) ? existing : installManagedGh();
}

export function scheduleManagedGhUpgrade(delay = UPGRADE_DELAY_MS): void {
  setTimeout(() => void upgradeManagedGh(), delay).unref();
}

async function upgradeManagedGh(): Promise<void> {
  try {
    if (!await managedGhNeedsUpgrade()) return;
    await installManagedGh();
    log.info('managed gh upgraded', { version: GH_VERSION });
  } catch (error) {
    if (lifetime.signal.aborted) return;
    log.warn('managed gh upgrade failed, keeping the installed version', { version: GH_VERSION, code: ghFailureCode(error) });
    scheduleManagedGhUpgrade(UPGRADE_RETRY_MS);
  }
}
