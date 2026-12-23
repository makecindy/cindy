import '../downloader/transport.desktop.js';
import { onQuit } from '../lifecycle.js';
import { createLogger } from '../logger.js';
import { failureCode } from '../scheduler-host/webhook/failureLogCore.js';
import { installTool } from '../managed-tools/installer.js';
import { GH_VERSION, ghArtifact } from './ghArtifact.js';
import { exposeManagedGhOnPath, managedGhNeedsUpgrade, managedGhRoot } from './ghBinary.js';
import { checkGhBinary } from './githubSetup.js';

const UPGRADE_DELAY_MS = 30_000;
const UPGRADE_RETRY_MS = 60 * 60_000;
const log = createLogger('git-context/gh-install');
const lifetime = new AbortController();
onQuit('managed-gh-install', () => lifetime.abort(), 'sync');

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

export function scheduleManagedGhUpgrade(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let failing = false;
  const arm = (delay: number) => {
    if (stopped || lifetime.signal.aborted) return;
    timer = setTimeout(() => void upgrade(), delay);
    timer.unref();
  };
  const upgrade = async () => {
    try {
      if (!await managedGhNeedsUpgrade()) return;
      await installManagedGh();
      log.info('managed gh upgraded', { version: GH_VERSION });
    } catch (error) {
      if (!failing && !lifetime.signal.aborted) log.warn('managed gh upgrade failed, keeping the installed version', { version: GH_VERSION, code: failureCode(error) });
      failing = true;
      arm(UPGRADE_RETRY_MS);
    }
  };
  arm(UPGRADE_DELAY_MS);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
