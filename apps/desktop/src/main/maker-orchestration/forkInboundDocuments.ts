import fs from 'node:fs/promises';
import path from 'node:path';
import { ownerScopedPath } from '../ownerContext.js';

export async function copyForkDocuments(
  rows: readonly { role: string; content: string }[],
  source: string,
  child: string,
  created: Set<string>,
  check: () => void,
) {
  const contents: Record<number, string> = {};
  const copies = new Map<string, string>();
  for (const [index, row] of rows.entries()) {
    if (row.role !== 'user' || !row.content.includes('im-attachments')) continue;
    let parsed;
    try { parsed = JSON.parse(row.content); } catch { continue; }
    if (!Array.isArray(parsed?.files)) continue;
    let changed = false;
    for (const file of parsed.files) {
      if (file?.url || typeof file?.path !== 'string' || !path.isAbsolute(file.path)) continue;
      check();
      const root = ownerScopedPath('im-attachments');
      const [channel, bucket, id, name, ...extra] = path.relative(root, file.path).split(path.sep);
      if (!channel || channel === '..' || path.isAbsolute(channel) || bucket !== 'sessions'
        || id !== source || !name || extra.length) continue;
      const parent = path.join(root, channel, bucket);
      const dir = path.join(parent, child);
      if (path.dirname(dir) !== parent || path.basename(dir) !== child) throw new Error('Invalid fork destination');
      const original = path.join(parent, id, name);
      let copy = copies.get(original);
      if (!copy) {
        if (!created.has(dir)) {
          for (const folder of [root, path.join(root, channel), parent, path.join(parent, id)]) {
            if (!(await fs.lstat(folder)).isDirectory()) throw new Error('Invalid inbound document directory');
          }
          check();
          await fs.mkdir(dir);
          created.add(dir);
        }
        if (!(await fs.lstat(original)).isFile()) throw new Error('Invalid inbound document');
        copy = path.join(dir, name);
        check();
        await fs.copyFile(original, copy, fs.constants.COPYFILE_EXCL);
        copies.set(original, copy);
      }
      file.path = copy;
      changed = true;
    }
    if (changed) contents[index] = JSON.stringify(parsed);
  }
  return contents;
}

export async function discardForkDocuments(created: Set<string>) {
  for (const dir of created) await fs.rm(dir, { recursive: true, force: true });
}
