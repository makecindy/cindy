import { parseFsWatchTopic } from '@cindy/device-link';
import { getSessionFsSnapshot } from '../localDb/sessionFsSnapshot.js';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import { openSharedTaskPathScope, rememberSharedTaskWatchScope } from './sharedTaskPathScope.js';
import { MAX_SHARED_TASK_TOPICS, sharedTaskWorkdirGeneration, type SharedTaskPeerCapture } from './sharedTaskDispatch.js';

function deny(): never { throw new Error('[PERMISSION_DENIED] Working directory does not belong to this shared task'); }

async function sharedTaskWorkdir(capture: SharedTaskPeerCapture): Promise<{ workingDir: string; recorded: string; remoteHostId: string | null } | null> {
  const snapshot = await getSessionFsSnapshot(capture.author.sessionId);
  const workingDir = normalizeWorkingDirForStorage(snapshot?.workingDir);
  return snapshot?.workingDir && workingDir
    ? { workingDir, recorded: snapshot.workingDir, remoteHostId: snapshot.remoteHostId } : null;
}

export async function assertSharedTaskWorkdir(
  capture: SharedTaskPeerCapture, workdir: string, operation: 'file.read' | 'file.write',
): Promise<{ remoteHostId: string | null }> {
  if (!capture.isCurrent() || !capture.authorize(operation)) deny();
  const own = await sharedTaskWorkdir(capture);
  if (!own || normalizeWorkingDirForStorage(workdir) !== own.workingDir ||
      !capture.isCurrent() || !capture.authorize(operation)) deny();
  return { remoteHostId: own.remoteHostId };
}

export async function admitSharedTaskFsWatchTopics(
  capture: SharedTaskPeerCapture, topics: readonly unknown[],
): Promise<{ topics: unknown[]; verified: Set<string>; isFresh: () => boolean }> {
  const generation = sharedTaskWorkdirGeneration(capture.author.sessionId);
  const isFresh = () => sharedTaskWorkdirGeneration(capture.author.sessionId) === generation;
  if (topics.length > MAX_SHARED_TASK_TOPICS) return { topics: [...topics], verified: new Set(), isFresh };
  const watched = new Set(topics.filter((topic): topic is string => typeof topic === 'string' && parseFsWatchTopic(topic) !== null));
  if (watched.size === 0) return { topics: [...topics], verified: new Set(), isFresh };
  const own = capture.isCurrent() && capture.authorize('file.read') ? await sharedTaskWorkdir(capture) : null;
  const verified = new Set<string>();
  const scope = own && !own.remoteHostId ? await openSharedTaskPathScope(own.recorded) : null;
  if (own && capture.isCurrent() && scope?.accepts('') !== false) {
    const allowed = new Set([own.recorded, own.workingDir]);
    for (const topic of watched) {
      const workdir = parseFsWatchTopic(topic)!;
      if (!allowed.has(workdir)) continue;
      rememberSharedTaskWatchScope(capture.author.sessionId, workdir, scope);
      verified.add(topic);
    }
  }
  return { topics: topics.filter((topic) => typeof topic !== 'string' || !watched.has(topic) || verified.has(topic)), verified, isFresh };
}
