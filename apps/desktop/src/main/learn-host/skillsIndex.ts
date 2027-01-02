import { promises as fs } from 'node:fs';
import type { Dirent } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseFrontmatterDocument } from '@cindy/frontmatter';
import { shouldPruneSkillScanDirectory } from '@cindy/maker-core/skill-scan-limits';

import { createLogger } from '../logger';
import { redactSensitive } from './redaction';

const log = createLogger('learn-host:skills-index');

export const SKILLS_INDEX_MAX = 100;
const DESC_CAP = 160;

export interface InstalledSkillEntry {
  name: string;
  description: string;
  absolutePath: string;
}

function redactPromptMetadata(value: string): string {
  return redactSensitive(value).text.replace(/\s+/g, ' ').trim();
}

export function formatSkillsIndexBlock(entries: InstalledSkillEntry[], truncatedCount = 0): string {
  if (entries.length === 0) return '';
  const lines = entries.map(
    (e) => {
      const name = redactPromptMetadata(e.name) || '(unnamed skill)';
      const description = redactPromptMetadata(e.description) || '(no description)';
      return `- ${name}: ${description}`;
    },
  );
  const tail = truncatedCount > 0 ? `\n(${truncatedCount} more installed skill(s) omitted.)` : '';
  return `${lines.join('\n')}${tail}`;
}

async function isDirectoryEntry(entry: Dirent, fullPath: string): Promise<boolean> {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return (await fs.stat(fullPath)).isDirectory();
  } catch {
    return false;
  }
}

async function isSymlinkDirectory(target: string): Promise<boolean> {
  try {
    return (await fs.lstat(target)).isSymbolicLink();
  } catch {
    return false;
  }
}

async function findSkillMd(dir: string): Promise<string | null> {
  for (const name of ['SKILL.md', 'skill.md']) {
    try {
      if ((await fs.stat(path.join(dir, name))).isFile()) return name;
    } catch {
    }
  }
  return null;
}

export async function listInstalledSkills(): Promise<{ entries: InstalledSkillEntry[]; truncatedCount: number }> {
  const root = path.join(os.homedir(), '.agents', 'skills');
  let skillTargets: Array<{ dir: string; skillFile: string }>;
  try {
    const topLevel: Array<{ name: string; path: string; isSymlink: boolean }> = [];
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || /\.bak\.\d+$/.test(entry.name)) continue;
      const fullPath = path.join(root, entry.name);
      if (!(await isDirectoryEntry(entry, fullPath))) continue;
      const isSymlink = entry.isSymbolicLink()
        || (entry.isDirectory() && await isSymlinkDirectory(fullPath));
      topLevel.push({ name: entry.name, path: fullPath, isSymlink });
    }
    topLevel.sort((a, b) => a.name.localeCompare(b.name));

    skillTargets = [];
    const namespaces: typeof topLevel = [];
    for (const entry of topLevel) {
      const skillFile = await findSkillMd(entry.path);
      if (skillFile) {
        skillTargets.push({ dir: entry.path, skillFile });
        continue;
      }
      if (entry.isSymlink || shouldPruneSkillScanDirectory(entry.name)) continue;
      namespaces.push(entry);
    }
    for (const entry of namespaces) {
      let nestedEntries: Dirent[];
      try {
        nestedEntries = await fs.readdir(entry.path, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const nested of nestedEntries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (nested.name.startsWith('.') || /\.bak\.\d+$/.test(nested.name)) continue;
        if (skillTargets.some((target) => path.basename(target.dir) === nested.name)) continue;
        const nestedPath = path.join(entry.path, nested.name);
        if (!(await isDirectoryEntry(nested, nestedPath))) continue;
        const nestedSkillFile = await findSkillMd(nestedPath);
        if (nestedSkillFile) skillTargets.push({ dir: nestedPath, skillFile: nestedSkillFile });
      }
    }
    skillTargets.sort((a, b) => {
      const byName = path.basename(a.dir).localeCompare(path.basename(b.dir));
      return byName !== 0 ? byName : a.dir.localeCompare(b.dir);
    });
  } catch {
    return { entries: [], truncatedCount: 0 };
  }

  const entries: InstalledSkillEntry[] = [];
  let truncatedCount = 0;
  for (const target of skillTargets) {
    if (entries.length >= SKILLS_INDEX_MAX) {
      truncatedCount = skillTargets.length - SKILLS_INDEX_MAX;
      break;
    }
    const dirName = path.basename(target.dir);
    try {
      const raw = await fs.readFile(path.join(target.dir, target.skillFile), 'utf8');
      const parsed = parseFrontmatterDocument(raw);
      const data = parsed.data as Record<string, unknown>;
      const name = redactPromptMetadata(String(data.name ?? dirName)) || dirName;
      const description = redactPromptMetadata(String(data.description ?? '')).slice(0, DESC_CAP);
      entries.push({ name, description, absolutePath: target.dir });
    } catch (err) {
      log.debug?.('skip skill dir:', dirName, err);
    }
  }
  return { entries, truncatedCount };
}
