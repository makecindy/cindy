import fsSync from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { stageExclusiveFileSync } from '../utils/atomicWriteFile.js';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';

export function createMediaPublicationLock(profile: () => string) {
  let pending: Promise<void> = Promise.resolve();
  function withRootLock<T>(work: () => Promise<T>): Promise<T> {
    const result = pending.then(() => withCrossProcessLock(path.join(profile(), '.outbox-media.lock'),
      { label: 'outbox-media', waitMs: 12000 }, async status => {
        if (!status.held) throw new Error('Outbox media is busy');
        return work();
      }));
    pending = result.then(() => {}, () => {});
    return result;
  }

  function revisionPath(): string {
    return path.join(profile(), '.outbox-media-revision');
  }

  function withMediaLock<T>(work: (beforePublish: () => void) => Promise<T>): Promise<T> {
    return withRootLock(() => work(() => {
      const file = revisionPath();
      const temporary = stageExclusiveFileSync(file, randomUUID(), 0o600);
      try { fsSync.renameSync(temporary, file); }
      finally { fsSync.rmSync(temporary, { force: true }); }
    }));
  }
  return { withRootLock, withMediaLock, revisionPath };
}
