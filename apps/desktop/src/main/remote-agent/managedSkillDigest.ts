import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_FILES = 2048;
const MAX_DEPTH = 8;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const IGNORED_SKILL_SCAN_ENTRIES = new Set(['.git', 'node_modules', '__pycache__', '.DS_Store', '.trash']);

export function isIgnoredSkillScanEntry(name: string): boolean {
  return IGNORED_SKILL_SCAN_ENTRIES.has(name);
}

export interface ManagedSkillFile {
  relative: string;
  local: string;
  size: number;
  mtimeMs: number;
}

export async function listManagedSkillFiles(dir: string): Promise<ManagedSkillFile[] | null> {
  const out: ManagedSkillFile[] = [];
  let total = 0;
  const walk = async (current: string, within: string, depth: number, ancestors: ReadonlySet<string>): Promise<boolean> => {
    if (depth > MAX_DEPTH) return false;
    const real = await fs.realpath(current);
    if (ancestors.has(real)) return true;
    const inside = new Set(ancestors).add(real);
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      if (isIgnoredSkillScanEntry(entry.name)) continue;
      const local = path.join(current, entry.name);
      const relative = within ? `${within}/${entry.name}` : entry.name;
      let stat: import('node:fs').Stats;
      try {
        stat = await fs.stat(local);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (!(await walk(local, relative, depth + 1, inside))) return false;
      } else if (stat.isFile()) {
        total += stat.size;
        out.push({ relative, local, size: stat.size, mtimeMs: stat.mtimeMs });
        if (out.length > MAX_FILES || total > MAX_TOTAL_BYTES) return false;
      }
    }
    return true;
  };
  try {
    if (!(await walk(dir, '', 0, new Set()))) return null;
  } catch {
    return null;
  }
  return out.sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0));
}

const cache = new Map<string, { signature: string; digest: string }>();

export async function managedSkillDigest(dir: string, files?: readonly ManagedSkillFile[] | null): Promise<string | null> {
  const list = files === undefined ? await listManagedSkillFiles(dir) : files;
  if (!list) return null;
  const signature = JSON.stringify(list.map((file) => [file.relative, file.size, file.mtimeMs]));
  const key = path.resolve(dir);
  const cached = cache.get(key);
  if (cached?.signature === signature) return cached.digest;
  const hash = createHash('sha256');
  try {
    for (const file of list) {
      const data = await fs.readFile(file.local);
      hash.update(`${file.relative}\0${data.length}\0`);
      hash.update(data);
    }
  } catch {
    return null;
  }
  const digest = hash.digest('hex');
  if (cache.size >= 256) cache.clear();
  cache.set(key, { signature, digest });
  return digest;
}
