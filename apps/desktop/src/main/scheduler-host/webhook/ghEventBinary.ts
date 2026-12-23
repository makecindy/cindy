import { ghArtifact } from '../../git-context/ghArtifact.js';
import { resolveGhBinary } from '../../git-context/ghBinary.js';
import { installManagedGh } from '../../git-context/ghInstall.desktop.js';
import { isGhUpToDate } from '../../git-context/githubSetup.js';

export function ghEventsSupported(): boolean {
  return ghArtifact(process.platform, process.arch) !== undefined;
}

export async function ghEventBinary(): Promise<string> {
  const existing = await resolveGhBinary();
  return await isGhUpToDate(existing) ? existing : installManagedGh();
}
