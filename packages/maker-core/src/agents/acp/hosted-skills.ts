import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { PluginEngineBriefingSkill } from './briefing.js';
import { parseFrontmatter } from '../shared/customization-scanner.js';
import { shouldPruneSkillScanDirectory } from '../shared/skill-scan-limits.js';

const HOSTED_SKILL_DIRS = ['.agents/skills', '.pi/skills', '.claude/skills', '.codex/skills'] as const;
const SKILL_ENTRY_FILES = ['SKILL.md', 'skill.md'] as const;
const EXCLUDED_HOSTED_SKILL_NAME = 'cua-driver';
const MAX_FRONTMATTER_READ_BYTES = 64 * 1024;
const MAX_HOSTED_SKILL_ENTRIES = 256;

function isInsideRoot(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function normalizeRelativeDir(dir: string): string {
  const normalized = dir.replace(/\\/g, '/');
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized[start] === '/') start += 1;
  while (end > start && normalized[end - 1] === '/') end -= 1;
  return normalized.slice(start, end);
}

async function isSymlinkPath(target: string): Promise<boolean> {
  try {
    return (await lstat(target)).isSymbolicLink();
  } catch {
    return false;
  }
}

function canonicalHostedSkillIdentity(realFile: string): string {
  const identity = path.basename(realFile).toLowerCase() === 'skill.md' ? path.dirname(realFile) : realFile;
  return process.platform === 'win32' ? identity.toLowerCase() : identity;
}

async function readContainedPrefixUtf8(
  candidatePath: string,
  realShadowRoot: string,
): Promise<{ realFile: string; raw: string } | null> {
  let realFile: string;
  try {
    realFile = await realpath(candidatePath);
  } catch {
    return null;
  }
  if (!isInsideRoot(realFile, realShadowRoot)) return null;
  const handle = await open(realFile, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0) return null;
    const buffer = Buffer.allocUnsafe(Math.min(stat.size, MAX_FRONTMATTER_READ_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return { realFile, raw: buffer.subarray(0, bytesRead).toString('utf8') };
  } finally {
    await handle.close();
  }
}

async function readHostedSkillEntry(
  absDir: string,
  entryName: string,
  isDir: boolean,
  realShadowRoot: string,
): Promise<{ mdPath: string; realFile: string; raw: string } | null> {
  const candidates = isDir
    ? SKILL_ENTRY_FILES.map((file) => path.join(absDir, entryName, file))
    : [path.join(absDir, entryName)];
  for (const mdPath of candidates) {
    try {
      const read = await readContainedPrefixUtf8(mdPath, realShadowRoot);
      if (read) return { mdPath, realFile: read.realFile, raw: read.raw };
    } catch {
      continue;
    }
  }
  return null;
}

export async function listHostedPluginEngineSkills(
  shadowDir: string,
  options?: { managedSkillDirs?: readonly string[] },
): Promise<PluginEngineBriefingSkill[]> {
  if (!shadowDir) return [];
  let realShadowRoot: string;
  try {
    realShadowRoot = await realpath(shadowDir);
  } catch {
    return [];
  }

  const managedSet = new Set((options?.managedSkillDirs ?? []).map(normalizeRelativeDir).filter(Boolean));
  const managedSkills: Array<{ skill: PluginEngineBriefingSkill; identity: string }> = [];
  const customSkills: Array<{ skill: PluginEngineBriefingSkill; identity: string }> = [];
  let scanned = 0;

  const pushSkill = (
    relEntryDir: string,
    fallbackName: string,
    loaded: { mdPath: string; realFile: string; raw: string },
  ): void => {
    if (!fallbackName || fallbackName.toLowerCase() === EXCLUDED_HOSTED_SKILL_NAME) return;
    const parsed = parseFrontmatter(loaded.raw);
    const fmName = typeof parsed.frontmatter?.name === 'string' ? parsed.frontmatter.name.trim() : '';
    if (fmName.toLowerCase() === EXCLUDED_HOSTED_SKILL_NAME) return;
    const managed = managedSet.has(normalizeRelativeDir(relEntryDir));
    const name = managed && fmName ? fmName : fallbackName;
    const key = name.toLowerCase();
    if (!key || key === EXCLUDED_HOSTED_SKILL_NAME) return;
    const target = managed ? managedSkills : customSkills;
    target.push({
      skill: {
        name,
        ...(parsed.description ? { description: parsed.description } : {}),
        path: loaded.mdPath,
        scope: managed ? 'user' : 'repo',
        ...(managed ? { managed: true } : {}),
      },
      identity: canonicalHostedSkillIdentity(loaded.realFile),
    });
  };

  for (const relDir of HOSTED_SKILL_DIRS) {
    if (scanned >= MAX_HOSTED_SKILL_ENTRIES) break;
    const absDir = path.join(shadowDir, ...relDir.split('/'));
    let entries: import('node:fs').Dirent[];
    try {
      if (!isInsideRoot(await realpath(absDir), realShadowRoot)) continue;
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (scanned >= MAX_HOSTED_SKILL_ENTRIES) break;
      if (entry.name.startsWith('.') || /\.bak\.\d+$/.test(entry.name)) continue;

      const isMdFile = entry.isFile() && /\.md$/i.test(entry.name);
      if (isMdFile) {
        const fallbackName = entry.name.replace(/\.md$/i, '');
        if (!fallbackName || fallbackName.toLowerCase() === EXCLUDED_HOSTED_SKILL_NAME) continue;
        scanned += 1;
        const loaded = await readHostedSkillEntry(absDir, entry.name, false, realShadowRoot);
        if (loaded) pushSkill(`${relDir}/${entry.name}`, fallbackName, loaded);
        continue;
      }

      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      scanned += 1;
      const loaded = await readHostedSkillEntry(absDir, entry.name, true, realShadowRoot);
      if (loaded) {
        pushSkill(`${relDir}/${entry.name}`, entry.name, loaded);
        continue;
      }

      const folder = path.join(absDir, entry.name);
      if (
        entry.isSymbolicLink()
        || !entry.isDirectory()
        || await isSymlinkPath(folder)
        || shouldPruneSkillScanDirectory(entry.name)
      ) {
        continue;
      }

      let nestedEntries: import('node:fs').Dirent[];
      try {
        if (!isInsideRoot(await realpath(folder), realShadowRoot)) continue;
        nestedEntries = await readdir(folder, { withFileTypes: true });
      } catch {
        continue;
      }
      nestedEntries.sort((a, b) => a.name.localeCompare(b.name));
      for (const nested of nestedEntries) {
        if (scanned >= MAX_HOSTED_SKILL_ENTRIES) break;
        if (nested.name.startsWith('.') || /\.bak\.\d+$/.test(nested.name)) continue;
        if (!nested.isDirectory() && !nested.isSymbolicLink()) continue;
        scanned += 1;
        const nestedLoaded = await readHostedSkillEntry(folder, nested.name, true, realShadowRoot);
        if (nestedLoaded) {
          pushSkill(`${relDir}/${entry.name}/${nested.name}`, nested.name, nestedLoaded);
        }
      }
    }
  }

  const seenNames = new Set<string>();
  const slotByIdentity = new Map<string, number>();
  const skills: PluginEngineBriefingSkill[] = [];
  for (const entry of [...managedSkills, ...customSkills]) {
    const key = entry.skill.name.toLowerCase();
    if (seenNames.has(key)) continue;
    const existingIndex = slotByIdentity.get(entry.identity);
    if (existingIndex !== undefined) {
      const existing = skills[existingIndex]!;
      if (!existing.aliases?.some((alias) => alias.toLowerCase() === key)) {
        skills[existingIndex] = { ...existing, aliases: [...(existing.aliases ?? []), entry.skill.name] };
      }
      continue;
    }
    seenNames.add(key);
    slotByIdentity.set(entry.identity, skills.length);
    skills.push(entry.skill);
  }
  return skills;
}
