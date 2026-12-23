import { GH_VERSION, ghArtifact } from '../../git-context/ghArtifact.js';
import { exposeManagedGhOnPath, managedGhRoot, resolveGhBinary } from '../../git-context/ghBinary.js';
import { checkGhBinary, isGhUpToDate } from '../../git-context/githubSetup.js';
import { installTool } from '../../managed-tools/installer.js';

export function ghEventsSupported(): boolean {
  return ghArtifact(process.platform, process.arch) !== undefined;
}

export function createGhEventBinary(signal: AbortSignal): () => Promise<string> {
  let resolving: Promise<string> | undefined;
  const resolve = async () => {
    const existing = await resolveGhBinary();
    if (await isGhUpToDate(existing, signal)) return existing;
    signal.throwIfAborted();
    const root = managedGhRoot();
    const artifact = ghArtifact(process.platform, process.arch);
    if (!root || !artifact) throw new Error('GH_EVENTS_UNAVAILABLE');
    const installed = await installTool({
      root,
      artifact,
      signal,
      onProgress: () => undefined,
      validate: (binary) => checkGhBinary(binary, GH_VERSION, signal),
    });
    exposeManagedGhOnPath(root, installed);
    return installed;
  };
  return () => resolving ??= resolve().finally(() => { resolving = undefined; });
}
