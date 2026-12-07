import { createHash, randomBytes } from 'node:crypto';
import { constants, promises as fs, type Stats } from 'node:fs';
import path from 'node:path';

const legacyTimestamp = /^\d{8}-\d{9}(?:-\d+)?$/;
const stageId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface Snapshot {
  digest: string;
  size: number;
  mode: number;
}

// A name or size match alone cannot distinguish a complete backup from a failed write.
async function matchesBackup(file: string, snapshot: Snapshot): Promise<boolean> {
  const eligible = (s: Stats) =>
    s.isFile() && s.nlink === 1 && s.size === snapshot.size && (s.mode & 0o777) === snapshot.mode;
  if (!eligible(await fs.lstat(file))) return false;
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await fs.open(file, flags);
  try {
    if (!eligible(await handle.stat())) return false;
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      hash.update(chunk);
    }
    return hash.digest('hex') === snapshot.digest;
  } finally {
    await handle.close();
  }
}

/** Reuse a restorable snapshot of these exact bytes before replacing the transcript. */
export async function ensureResumeJsonlBackup(file: string, source: string | Buffer, mode: number): Promise<string> {
  const prefix = path.basename(file) + '.bak.';
  const dir = path.dirname(file);
  const snapshot = { digest: createHash('sha256').update(source).digest('hex'), size: Buffer.byteLength(source), mode };
  const version = snapshot.digest + '-' + mode.toString(8);
  // Bound both suffixes to the old timestamp budget. The compact key selects
  // a candidate; matchesBackup still checks the full digest and file mode.
  const key = createHash('sha256').update(version).digest('base64url').slice(0, 18);
  const base = file + '.bak.' + key;
  // Preserve conflicting or damaged files. All concurrent writers of a free slot
  // have the same bytes and mode, including on filesystems without hard links.
  let target = base;
  for (let slot = 0; ; slot++) {
    const suffix = slot ? '-' + slot : '';
    target = file + '.bak.' + key.slice(0, key.length - suffix.length) + suffix;
    try {
      if (await matchesBackup(target, snapshot)) return target;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw err;
    }
  }

  const oldPendingPrefix = version + '.pending-';
  const stagePrefix = path.basename(file) + '.backup-';
  let pending: string | undefined;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    // A write/search-only directory can still hold a new backup.
    if (err.code === 'EACCES' || err.code === 'EPERM') return [];
    throw err;
  });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name.startsWith(prefix) ? entry.name.slice(prefix.length) : '';
    const legacy = legacyTimestamp.test(name) || name === version ||
      (name.startsWith(version + '-') && /^\d+$/.test(name.slice(version.length + 1)));
    const stagedBackup = (name.startsWith(oldPendingPrefix) && stageId.test(name.slice(oldPendingPrefix.length))) ||
      (entry.name.startsWith(stagePrefix) && /^[\w-]{11}\.tmp$/.test(entry.name.slice(stagePrefix.length)));
    if (!legacy && !stagedBackup) continue;
    const candidate = path.join(dir, entry.name);
    try {
      if (!await matchesBackup(candidate, snapshot)) continue;
      if (legacy) return candidate;
      pending = candidate;
      break;
    } catch (err) {
      // A concurrent publisher may already have moved this candidate.
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM') throw err;
    }
  }

  const staged = pending ?? path.join(dir, stagePrefix + randomBytes(8).toString('base64url') + '.tmp');
  const writer = pending ? undefined : await fs.open(staged, 'wx', mode);
  try {
    if (writer) {
      try {
        await writer.writeFile(source);
        await writer.chmod(mode);
      } finally {
        await writer.close();
      }
    }
    try {
      await fs.rename(staged, target);
    } catch (err) {
      // Windows may refuse replacement, or another caller may have published our stage.
      if (!await matchesBackup(target, snapshot).catch(() => false)) throw err;
    }
    return target;
  } finally {
    if (writer) await fs.rm(staged, { force: true }).catch(() => undefined);
  }
}
