import { GH_EVENT_VERSION, ghArtifact } from '../../git-context/ghArtifact.js';
import { managedGhRoot } from '../../git-context/ghBinary.js';
import { checkGhBinary } from '../../git-context/githubSetup.js';
import { installTool, installedTool } from '../../managed-tools/installer.js';

export function ghEventsSupported(): boolean {
  return ghArtifact(process.platform, process.arch, GH_EVENT_VERSION) !== undefined;
}

export function createGhEventBinary(signal: AbortSignal): () => Promise<string> {
  let installing: Promise<string> | undefined;
  const resolve = async () => {
    const root = managedGhRoot();
    const artifact = ghArtifact(process.platform, process.arch, GH_EVENT_VERSION);
    if (!root || !artifact) throw new Error('GH_EVENTS_UNAVAILABLE');
    return await installedTool(root, artifact) ?? await installTool({
      root,
      artifact,
      signal,
      onProgress: () => undefined,
      validate: (binary) => checkGhBinary(binary, GH_EVENT_VERSION, signal),
    });
  };
  return () => installing ??= resolve().finally(() => { installing = undefined; });
}
