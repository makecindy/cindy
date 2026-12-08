import { open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { PluginEngineBriefingSkill } from './briefing.js';
import { parseFrontmatter } from '../shared/customization-scanner.js';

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
  return dir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

async function readContainedPrefixUtf8(
  candidatePath: string,
  realShadowRoot: string,
): Promise<string | null> {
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
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

async function readHostedSkillEntry(
  absDir: string,
  entryName: string,
  isDir: boolean,
  realShadowRoot: string,
): Promise<{ mdPath: string; raw: string } | null> {
  const candidates = isDir
    ? SKILL_ENTRY_FILES.map((file) => path.join(absDir, entryName, file))
    : [path.join(absDir, entryName)];
  for (const mdPath of candidates) {
    try {
      const raw = await readContainedPrefixUtf8(mdPath, realShadowRoot);
      if (raw) return { mdPath, raw };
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
  const skills: PluginEngineBriefingSkill[] = [];
  const seenNames = new Set<string>();
  let scanned = 0;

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

      const isDir = entry.isDirectory();
      const isMdFile = !isDir && entry.isFile() && /\.md$/i.test(entry.name);
      if (!isDir && !isMdFile) continue;

      const fallbackName = isDir ? entry.name : entry.name.replace(/\.md$/i, '');
      if (!fallbackName || fallbackName.toLowerCase() === EXCLUDED_HOSTED_SKILL_NAME) continue;

      scanned += 1;
      const loaded = await readHostedSkillEntry(absDir, entry.name, isDir, realShadowRoot);
      if (!loaded) continue;

      const parsed = parseFrontmatter(loaded.raw);
      const fmName = typeof parsed.frontmatter?.name === 'string' ? parsed.frontmatter.name.trim() : '';
      const name = fmName || fallbackName;
      const key = name.toLowerCase();
      if (!key || key === EXCLUDED_HOSTED_SKILL_NAME || seenNames.has(key)) continue;
      seenNames.add(key);

      const managed = managedSet.has(normalizeRelativeDir(`${relDir}/${entry.name}`));
      skills.push({
        name,
        ...(parsed.description ? { description: parsed.description } : {}),
        path: loaded.mdPath,
        scope: managed ? 'user' : 'repo',
        ...(managed ? { managed: true } : {}),
      });
    }
  }

  return skills;
}
