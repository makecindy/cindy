import { mkdir, open, opendir, lstat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { TraceLineage, type LineageEntry } from './lineage';

/** One exclusive file per exact anchor, plus an exclusive consumption tombstone.
 * No shared read/modify/write snapshot and no lock stealing after process death.
 * I/O failure only removes diagnostic correlation; it never blocks a business dispatch. */
export async function openTraceLineage(root: string, isCurrent: () => boolean): Promise<TraceLineage> {
  const dir = path.join(root, 'task-lineage-v2');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const entries: LineageEntry[] = [];
  const names: string[] = [];
  const directory = await opendir(dir);
  for await (const entry of directory) {
    if (names.length >= 4096) break;
    if (!entry.isFile() || !/^[a-f0-9]{64}\.(json|consumed)$/.test(entry.name)) continue;
    const filePath = path.join(dir, entry.name);
    try {
      const info = await lstat(filePath);
      if (info.isSymbolicLink()) continue;
      // Keep tombstones beyond the 24h validity window, so deleting one cannot revive a live link.
      if (Date.now() - info.mtimeMs > 2 * 86400_000) {
        if (isCurrent()) await unlink(filePath);
        continue;
      }
    } catch { continue; }
    names.push(entry.name);
  }
  const consumed = new Set(names.filter(n => /^[a-f0-9]{64}\.consumed$/.test(n)).map(n => n.slice(0, 64)));
  for (const name of names.filter(n => /^[a-f0-9]{64}\.json$/.test(n)).slice(0, 4096)) {
    if (!isCurrent() || entries.length >= 256) break;
    if (consumed.has(name.slice(0, 64))) continue;
    try {
      const file = await open(path.join(dir, name), 'r');
      try {
        const buffer = Buffer.alloc(512);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        if (bytesRead === buffer.length) continue;
        const row = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
        if (row?.key === name.slice(0, 64)) entries.push(...new TraceLineage({ version: 1, entries: [row] }).snapshot().entries);
      } finally { await file.close(); }
    } catch { /* A torn exclusive write stays unknown, never inferred. */ }
  }
  const exclusive = async (name: string, body: string): Promise<boolean> => {
    if (!isCurrent()) return false;
    try {
      const file = await open(path.join(dir, name), 'wx', 0o600);
      try { await file.writeFile(body); await file.sync(); } finally { await file.close(); }
      return isCurrent();
    } catch { return false; }
  };
  return new TraceLineage({ version: 1, entries }, Date.now, {
    put: entry => exclusive(`${entry.key}.json`, JSON.stringify(entry)),
    claim: key => exclusive(`${key}.consumed`, ''),
  });
}
