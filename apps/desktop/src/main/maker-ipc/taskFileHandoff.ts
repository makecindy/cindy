import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AgentInputSerializedFile } from '../../shared/agentInputQueue';
import { ownerScopedUserDataPath as ownerScopedImUserDataPath } from '../appSessionState.js';
import { sanitizeInboundFileName, stageInboundFile } from '../im/shared/inboundFileStaging';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile';

/** One recipient's accepted artifacts. This is not a grant to the source workdir. */
export function taskFileHandoffRoot(sessionId: string): string {
  if (!sessionId || sessionId === '.' || sessionId === '..' || /[/\\\0]/.test(sessionId))
    throw new Error('FILE_HANDOFF_INVALID_TARGET');
  return ownerScopedImUserDataPath('im-attachments', 'handoff', 'sessions', sessionId);
}

/** Called only after ordinary task-action authorization and target admission checks. */
export async function prepareTaskFileHandoff(input: {
  sourceSessionId: string; sourceRoot: string; targetSessionId: string; paths: string[];
  assertCurrent(): Promise<void>;
}): Promise<AgentInputSerializedFile[]> {
  if (!input.paths.length || input.paths.length > 4) throw new Error('FILE_HANDOFF_INVALID_FILES');
  await input.assertCurrent();
  const root = await fs.realpath(input.sourceRoot);
  const target = taskFileHandoffRoot(input.targetSessionId);
  const files: AgentInputSerializedFile[] = [];
  let total = 0;
  for (const file of input.paths) {
    if (!path.isAbsolute(file)) throw new Error('FILE_HANDOFF_PATH_DENIED');
    const bytes = await readBoundedFileNoFollow(file, 30 * 1024 * 1024, {
      containWithin: root, nonBlocking: true, rejectHardLinks: true, verifyContentStability: true,
    });
    if (!bytes?.length || (total += bytes.length) > 30 * 1024 * 1024)
      throw new Error('FILE_HANDOFF_PATH_OR_SIZE_DENIED');
    await input.assertCurrent();
    const name = sanitizeInboundFileName(path.basename(file));
    const id = createHash('sha256').update(JSON.stringify([input.sourceSessionId, root, file, name])).update(bytes).digest('hex');
    // Reserve the full digest prefix within the filesystem's 255-byte component limit.
    const diskName = sanitizeInboundFileName(name, 255 - id.length - 1);
    const destination = path.join(target, id + '-' + diskName);
    await fs.mkdir(target, { recursive: true });
    // Host-owned recipient directory: do not accept a retargeted directory or overwrite a prior artifact.
    if (await fs.realpath(target) !== path.resolve(target)) throw new Error('FILE_HANDOFF_PATH_DENIED');
    await input.assertCurrent();
    const staged = await stageInboundFile({ integration: 'handoff', buffer: bytes, fileName: name });
    try {
      await input.assertCurrent();
      // Publish only complete bytes. link is exclusive; a crash cannot expose a partial destination.
      try { await fs.link(staged.absPath, destination); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const previous = await readBoundedFileNoFollow(destination, bytes.length, { containWithin: target });
        if (!previous?.equals(bytes)) throw new Error('FILE_HANDOFF_SNAPSHOT_CHANGED');
      }
    } finally { await staged.discard(); }
    files.push({ id, name, path: destination, ext: path.extname(name).slice(1), size: bytes.length,
      category: 'file', mimeType: 'application/octet-stream' });
  }
  await input.assertCurrent();
  return files;
}
