import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * Which teammate model configuration was last applied to each of its tasks. A task keeps
 * its own model until that configuration changes, across restarts too; without this record
 * every restart would put the teammate's model back over a choice made in the task.
 */
const FILE = 'bot-route-applied.v1.json';
const MAX_ENTRIES = 5_000;
const MAX_READ_ATTEMPTS = 3;
const MAX_WIN32_RENAME_ATTEMPTS = 4;
const WIN32_RENAME_RETRY_DELAY_MS = 15;

export interface BotRouteAppliedStoreOptions {
  /** Optional owner epoch getter; when changed, queued writes for a retired owner are rejected before disk IO. */
  ownerEpoch?: () => string;
}

type StatIdentityResult =
  | { status: 'present'; identity: string }
  | { status: 'missing' }
  | { status: 'error'; error: unknown };

type SnapshotReadResult =
  | { status: 'loaded'; entries: Map<string, string>; identity: string }
  | { status: 'missing'; entries: Map<string, string> }
  | { status: 'damaged' }
  | { status: 'unstable' }
  | { status: 'error'; error: unknown };

function formatIdentity(stat: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/**
 * Windows sharing violations surface as one of these codes from both rename
 * and stat while another process holds the file open. They are transient:
 * retry the same verification instead of dropping the write.
 */
function isWin32TransientShareLock(error: unknown): boolean {
  if (process.platform !== 'win32') return false;
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

function createRetiredOwnerError(): Error {
  return Object.assign(new Error('[OWNER_CHANGED] Bot route applied store owner changed'), {
    code: 'OWNER_CHANGED',
  });
}

export function createBotRouteAppliedStore(
  root: () => string,
  options?: BotRouteAppliedStoreOptions,
) {
  let loaded: { root: string; fileIdentity: string | null; entries: Map<string, string> } | null = null;
  let writing = Promise.resolve();

  const statIdentity = async (file: string): Promise<StatIdentityResult> => {
    try {
      return { status: 'present', identity: formatIdentity(await fs.stat(file, { bigint: true })) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { status: 'missing' };
      }
      return { status: 'error', error };
    }
  };

  const readSnapshot = async (dir: string): Promise<SnapshotReadResult> => {
    const file = path.join(dir, FILE);

    for (let attempt = 0; attempt < MAX_READ_ATTEMPTS; attempt += 1) {
      const before = await statIdentity(file);
      if (before.status === 'error') {
        if (loaded?.root === dir) loaded = null;
        return { status: 'error', error: before.error };
      }
      if (before.status === 'present') {
        if (loaded && loaded.root === dir && loaded.fileIdentity === before.identity) {
          return { status: 'loaded', entries: loaded.entries, identity: before.identity };
        }
      } else {
        if (loaded && loaded.root === dir && loaded.fileIdentity === null) {
          return { status: 'missing', entries: loaded.entries };
        }
        const afterMissing = await statIdentity(file);
        if (afterMissing.status === 'error') {
          if (loaded?.root === dir) loaded = null;
          return { status: 'error', error: afterMissing.error };
        }
        if (afterMissing.status === 'missing') {
          const empty = new Map<string, string>();
          loaded = { root: dir, fileIdentity: null, entries: empty };
          return { status: 'missing', entries: empty };
        }
        // File appeared concurrently; loop to read the new contents rather than caching ENOENT.
        continue;
      }

      let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
      let openedIdentity: string;
      let text: string;
      let pathAfterRead: StatIdentityResult | null = null;
      try {
        handle = await fs.open(file, 'r');
        const statBeforeRead = await handle.stat({ bigint: true });
        openedIdentity = formatIdentity(statBeforeRead);
        text = await handle.readFile({ encoding: 'utf8' });
        const statAfterRead = await handle.stat({ bigint: true });
        if (formatIdentity(statAfterRead) !== openedIdentity) {
          continue;
        }
        // On POSIX, check path identity while the opened fd still pins the inode so a
        // concurrent atomic rename cannot recycle the same inode number before verification.
        // On Windows, NTFS refuses MoveFileExW over an open handle (EPERM) and encodes a
        // sequence number in the 64-bit FileIndex, so close the handle before re-statting.
        if (process.platform !== 'win32') {
          pathAfterRead = await statIdentity(file);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          continue;
        }
        // Transient read failure: never cache an empty map as a valid snapshot.
        if (loaded?.root === dir) loaded = null;
        return { status: 'error', error };
      } finally {
        await handle?.close().catch(() => undefined);
      }

      if (pathAfterRead === null) {
        pathAfterRead = await statIdentity(file);
      }

      if (pathAfterRead.status === 'error') {
        if (loaded?.root === dir) loaded = null;
        return { status: 'error', error: pathAfterRead.error };
      }
      const pathMatches = pathAfterRead.status === 'present' && pathAfterRead.identity === openedIdentity;
      if (!pathMatches) continue;

      const entries = new Map<string, string>();
      try {
        const raw = JSON.parse(text) as unknown;
        const sessions = raw && typeof raw === 'object' ? (raw as { sessions?: unknown }).sessions : null;
        if (sessions && typeof sessions === 'object' && !Array.isArray(sessions)) {
          for (const [id, key] of Object.entries(sessions)) if (typeof key === 'string') entries.set(id, key);
        }
      } catch {
        // Damaged file: retry if another writer replaced it concurrently; otherwise report damaged without caching.
        const recheck = await statIdentity(file);
        if (recheck.status === 'error') {
          if (loaded?.root === dir) loaded = null;
          return { status: 'error', error: recheck.error };
        }
        if (recheck.status !== 'present' || recheck.identity !== openedIdentity) continue;
        if (loaded?.root === dir) loaded = null;
        return { status: 'damaged' };
      }

      loaded = { root: dir, fileIdentity: openedIdentity, entries };
      return { status: 'loaded', entries, identity: openedIdentity };
    }

    // Continuous churn across bounded retries: never pin possibly stale bytes in cache,
    // and mark unstable so writers refuse to clobber concurrent updates.
    if (loaded?.root === dir) loaded = null;
    return { status: 'unstable' };
  };

  return {
    async get(sessionId: string): Promise<string | undefined> {
      const capturedDir = root();
      const snapshot = await readSnapshot(capturedDir);
      if (snapshot.status === 'loaded') return snapshot.entries.get(sessionId);
      if (snapshot.status === 'damaged' || snapshot.status === 'unstable') {
        throw Object.assign(new Error(`Bot route applied snapshot is ${snapshot.status}`), { code: 'EAGAIN' });
      }
      return undefined;
    },
    async set(sessionId: string, key: string): Promise<void> {
      // Bind target directory and owner epoch at call entry so queued writes
      // never leak across an account switch onto the new owner's directory.
      const capturedDir = root();
      const capturedEpoch = options?.ownerEpoch?.();
      const assertCurrentOwner = () => {
        if (root() !== capturedDir) throw createRetiredOwnerError();
        if (options?.ownerEpoch && options.ownerEpoch() !== capturedEpoch) {
          throw createRetiredOwnerError();
        }
      };
      assertCurrentOwner();

      const run = writing.catch(() => {}).then(async () => {
        assertCurrentOwner();
        const snapshot = await readSnapshot(capturedDir);
        assertCurrentOwner();
        if (snapshot.status !== 'loaded' && snapshot.status !== 'missing') {
          if (snapshot.status === 'error') {
            throw snapshot.error instanceof Error
              ? snapshot.error
              : new Error('Failed to read bot route applied snapshot before write');
          }
          throw Object.assign(
            new Error(`Refusing to overwrite bot route applied store (${snapshot.status})`),
            { code: 'EAGAIN' },
          );
        }

        const entries = new Map(snapshot.entries);
        if (entries.get(sessionId) === key) return;
        entries.delete(sessionId);
        entries.set(sessionId, key);
        while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value as string);
        const payload = JSON.stringify({ version: 1, sessions: Object.fromEntries(entries) });

        assertCurrentOwner();
        await fs.mkdir(capturedDir, { recursive: true });
        assertCurrentOwner();
        const file = path.join(capturedDir, FILE);
        const temp = `${file}.${randomUUID()}.tmp`;
        let published = false;
        try {
          await fs.writeFile(temp, payload, { mode: 0o600 });
          const expectedIdentity = snapshot.status === 'loaded' ? snapshot.identity : null;
          for (let attempt = 0; ; attempt += 1) {
            assertCurrentOwner();
            const current = await statIdentity(file);
            // The same sharing violation the rename loop tolerates can hit this
            // verification stat while another process holds the file open. Re-verify
            // owner and identity after the same backoff instead of dropping the write.
            if (current.status === 'error' && isWin32TransientShareLock(current.error)) {
              if (attempt >= MAX_WIN32_RENAME_ATTEMPTS) throw current.error;
              await new Promise((resolve) => setTimeout(resolve, WIN32_RENAME_RETRY_DELAY_MS));
              continue;
            }
            const matchesExpected = expectedIdentity === null
              ? current.status === 'missing'
              : current.status === 'present' && current.identity === expectedIdentity;
            if (!matchesExpected) {
              if (current.status === 'error') {
                throw current.error instanceof Error
                  ? current.error
                  : new Error('Failed to verify bot route applied file before commit');
              }
              throw Object.assign(
                new Error('Bot route applied file changed concurrently before commit'),
                { code: 'EAGAIN' },
              );
            }
            assertCurrentOwner();
            try {
              await fs.rename(temp, file);
              break;
            } catch (error) {
              if (!isWin32TransientShareLock(error) || attempt >= MAX_WIN32_RENAME_ATTEMPTS) throw error;
              await new Promise((resolve) => setTimeout(resolve, WIN32_RENAME_RETRY_DELAY_MS));
            }
          }
          published = true;
        } finally {
          // Clear cache on publish so the next read binds identity strictly to the on-disk inode.
          if (published && loaded?.root === capturedDir) {
            loaded = null;
          }
          await fs.rm(temp, { force: true }).catch(() => undefined);
        }
      });
      writing = run.catch(() => {});
      await run;
    },
  };
}
