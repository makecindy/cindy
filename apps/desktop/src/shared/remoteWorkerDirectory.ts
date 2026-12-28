import { normalizeOrcaRemoteWorkerWorkingDir, stripOrcaRemoteWorkerTrailingSpaces } from '@cindy/device-link';

export type RemoteWorkingDirRejectionReason =
  'invalid' | 'not-found' | 'not-directory' | 'unavailable' | 'timeout' | 'ambiguous';

export type RemoteWorkingDirCheckResult =
  | { allowed: true; source: 'filesystem'; workingDir?: string }
  | { allowed: false; reason: RemoteWorkingDirRejectionReason };

export async function selectTrailingSpaceWorkingDir(
  rawDir: string, probe: (dir: string) => Promise<RemoteWorkingDirCheckResult>, resolveTarget: (dir: string) => string,
): Promise<RemoteWorkingDirCheckResult> {
  const first = await probe(rawDir);
  if (first.allowed || first.reason !== 'not-found') return first;
  const stripped = stripOrcaRemoteWorkerTrailingSpaces(rawDir);
  if (!stripped || stripped === rawDir) return first;
  const target = resolveTarget(stripped);
  if (normalizeOrcaRemoteWorkerWorkingDir(target) !== target) return first;
  const second = await probe(stripped);
  return second.allowed && !second.workingDir ? { ...second, workingDir: stripped } : second;
}
