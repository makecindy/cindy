import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

async function inspectBackup(candidate: string, original: Buffer, mode: number) {
  try {
    const stat = await fs.lstat(candidate);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== original.length || (stat.mode & 0o777) !== mode) {
      return 'different';
    }
    const handle = await fs.open(candidate, 'r');
    try {
      const chunk = Buffer.allocUnsafe(Math.min(65536, original.length));
      for (let offset = 0; offset < original.length;) {
        const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, original.length - offset));
        if (!bytesRead || !chunk.subarray(0, bytesRead).equals(original.subarray(offset, offset + bytesRead))) {
          return 'different';
        }
        offset += bytesRead;
      }
      return 'match';
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'missing';
    if (code === 'EACCES' || code === 'EPERM') return 'different';
    throw error;
  }
}

export async function backupClaudeResumeJsonl(filePath: string, original: Buffer, mode: number): Promise<string> {
  const prefix = `${filePath}.bak.`;
  // Keep both new suffixes within the original 23-character timestamp budget.
  // The compact key only selects a candidate; inspectBackup verifies its exact contents and mode.
  const key = createHash('sha256').update(String(mode) + ':').update(original).digest('base64url').slice(0, 18);
  const preferred = `${prefix}${key}`;
  const first = await inspectBackup(preferred, original, mode);
  if (first === 'match') return preferred;

  // An interrupted run from before the upgrade may already have a complete timestamped backup.
  const directory = path.dirname(filePath);
  const namePrefix = path.basename(prefix);
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(namePrefix)) continue;
    if (!/^(?:\d{8}-\d{9}|[a-f0-9]{64}-[0-7]{1,3})(?:-\d+)?$/.test(entry.name.slice(namePrefix.length))) continue;
    const legacy = path.join(directory, entry.name);
    if (await inspectBackup(legacy, original, mode) === 'match') return legacy;
  }

  // Leave an incomplete or mismatching candidate intact. Concurrent writers of
  // the same snapshot publish complete, identical bytes to the same destination.
  let destination = preferred;
  let state = first;
  for (let suffix = 1; state !== 'missing'; suffix++) {
    const ending = `-${suffix}`;
    destination = prefix + key.slice(0, key.length - ending.length) + ending;
    const existing = await inspectBackup(destination, original, mode);
    if (existing === 'match') return destination;
    state = existing;
  }
  // Also finish publication if the previous process exited after writing the
  // stage. A partial stage never becomes the recovery copy.
  const stagePrefix = `${path.basename(filePath)}.backup-`;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(stagePrefix)) continue;
    if (!/^(?:[\w-]{11}|[a-f0-9]{64}-[0-7]{1,3}-[a-f0-9-]{36})\.tmp$/.test(entry.name.slice(stagePrefix.length))) continue;
    const stage = path.join(directory, entry.name);
    if (await inspectBackup(stage, original, mode) !== 'match') continue;
    await publishBackup(stage, destination, original, mode);
    return destination;
  }
  const pending = path.join(directory, `${stagePrefix}${randomBytes(8).toString('base64url')}.tmp`);
  const handle = await fs.open(pending, 'wx', mode);
  try {
    try {
      await handle.writeFile(original);
      await handle.chmod(mode);
    } finally {
      await handle.close();
    }
    await publishBackup(pending, destination, original, mode);
    return destination;
  } finally {
    await fs.rm(pending, { force: true });
  }
}

async function publishBackup(stage: string, destination: string, original: Buffer, mode: number) {
  try {
    await fs.rename(stage, destination);
  } catch (error) {
    // Another process may already have published this snapshot (or this stage).
    if (await inspectBackup(destination, original, mode) !== 'match') throw error;
  }
}
