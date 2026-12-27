import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { parseBlobUrl } from '../cindy-media/blobStore.desktop.js';
import { sessionCanRead } from '../cindy-media/ledger.js';
import { getSessionFsSnapshot } from '../localDb/ipc/sessions.js';
import { getDbClient } from '../localDb/client/current.js';
import type { SharedTaskPeerCapture } from './sharedTaskDispatch.js';
import { openSharedTaskPathScope } from './sharedTaskPathScope.js';
import { isTaskStorage, sharedTaskReferencesFile } from './sharedTaskFileReferences.js';
import { resolveRealpathWithPercentFallback } from '../percentEncodedPathCore.js';

function deny(): never { throw new Error('[PERMISSION_DENIED] Media does not belong to this shared task'); }

export async function assertSharedTaskMedia(url: string, capture: SharedTaskPeerCapture): Promise<string | { file: string } | undefined> {
  if (!capture.isCurrent() || !capture.authorize('attachment.read')) deny();
  const sessionId = capture.author.sessionId;
  const blob = parseBlobUrl(url);
  if (blob) {
    if (!await sessionCanRead(blob.hash, sessionId) || !capture.isCurrent()) deny();
    return;
  }
  const parsed = new URL(url);
  if (parsed.protocol === 'xdt-image:' && decodeURIComponent(parsed.hostname) === sessionId) return;
  if (parsed.protocol === 'xdt-video:' || parsed.protocol === 'xdt-image:') {
    const rows = await getDbClient().query<{ content: string }>(
      "SELECT content FROM messages WHERE session_id = ? AND role IN ('assistant', 'tool_use', 'tool_result') AND instr(content, ?) > 0",
      [sessionId, url],
    );
    const present = rows.some((row) => row.content.match(/xdt-(?:image|video):\/\/[^\s"'<>\x60\\)\]}]+/g)?.includes(url) === true);
    if (!present || !capture.isCurrent()) deny();
    return;
  }
  if (!['xdt-file:', 'xdt-audio:'].includes(parsed.protocol)) deny();
  const snapshot = await getSessionFsSnapshot(sessionId);
  if (!snapshot?.workingDir || !capture.isCurrent()) deny();
  if (snapshot.remoteHostId) {
    if (parsed.searchParams.get('sessionId') !== sessionId ||
        parsed.searchParams.get('remoteHostId') !== snapshot.remoteHostId ||
        parsed.searchParams.get('workdir') !== snapshot.workingDir) deny();
    return;
  }
  if (parsed.searchParams.has('remoteHostId')) deny();
  const requested = parsed.searchParams.get('path');
  if (!requested || !path.isAbsolute(requested)) deny();
  const [resolvedFile, root] = await Promise.all([
    resolveRealpathWithPercentFallback(requested, { realpathFn: realpath }),
    realpath(snapshot.workingDir),
  ]);
  if (!resolvedFile.ok) throw resolvedFile.error;
  const file = resolvedFile.realPath;
  const relative = path.relative(root, file);
  const kept = (await openSharedTaskPathScope(snapshot.workingDir)).hides(file);
  if (!capture.isCurrent()) deny();
  if (kept || relative.startsWith('..') || path.isAbsolute(relative)) {
    const filesOnly = kept && !await isTaskStorage(file, sessionId);
    if (!await sharedTaskReferencesFile(requested, snapshot.workingDir, capture, filesOnly) || !capture.isCurrent()) deny();
  }
  return { file };
}
