import fs from 'node:fs';
import path from 'node:path';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir';
import type { ApprovedPluginSkillSnapshot } from '../cindy-brain/ghostInstallReceipt.js';
import type { BuiltInSkillDescriptor } from '../maker-host/built-in-skills';
import type { Skill } from './scanner';
import { inspectLocalSkillTarget, isPluginManagedSkillPath, type LocalSkillTarget } from './localSkillTarget';
import { isPathWithin, resolveExistingSkillPathForGrant } from './skillPathPolicy';

export interface SkillScanGrantInput {
  skills: Skill[];
  managedSkillRoots: readonly string[];
  builtInSkills: readonly BuiltInSkillDescriptor[];
  approvedPluginSnapshots?: ReadonlyArray<ApprovedPluginSkillSnapshot & { items: ReadonlyArray<{ dir: string }> }>;
}

/** Private Main/worker snapshot; never sent to Renderer. Operations revalidate it. */
export interface SkillScanGrants {
  error?: string;
  entries: Array<{ root: string; projectRootKey?: string; builtIn?: boolean; pluginSnapshot?: ApprovedPluginSkillSnapshot }>;
  records: Array<{ skill: Skill; physicalIdentity: string; target: LocalSkillTarget | null; pluginSnapshot?: ApprovedPluginSkillSnapshot }>;
  /**
   * Single-file command/agent edits. These have no Skill record, so the file's own identity
   * (from this exact scan) is the grant; a committed save renews it for the next save.
   */
  files: Array<{ source: string; physicalIdentity: string | null; projectRootKey?: string }>;
}

export function projectRootKey(value: unknown): string | null {
  if (typeof value !== 'string' || value.includes('\0') || value.includes('\uFFFD')) return null;
  const normalized = normalizeWorkingDirForStorage(value);
  if (!normalized || !path.isAbsolute(normalized)) return null;
  const resolved = path.resolve(normalized);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
export function physicalIdentityFromDevIno(realPath: string, dev: bigint | string, ino: bigint | string): string {
  return JSON.stringify([realPath, String(dev), String(ino)]);
}
export function physicalIdentity(source: string): string {
  const st = fs.statSync(source, { bigint: true });
  return physicalIdentityFromDevIno(fs.realpathSync.native(source), st.dev, st.ino);
}
export function prepareSkillScanGrants(
  input: SkillScanGrantInput,
  resolveGrant = resolveExistingSkillPathForGrant,
): SkillScanGrants {
  const { skills, managedSkillRoots, builtInSkills } = input;
  const normalizePathForCompare = (value: string): string => {
    const withoutWindowsNamespace = process.platform === 'win32'
      ? value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
      : value;
    const normalized = path.resolve(withoutWindowsNamespace);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  const realPathOrResolved = (value: string): string => {
    try { return normalizePathForCompare(fs.realpathSync.native(value)); }
    catch { return normalizePathForCompare(value); }
  };
  const configuredBuiltInRoot = (source: string): string | null => {
    const physicalSource = realPathOrResolved(source);
    const descriptor = builtInSkills.find((skill) => (
      realPathOrResolved(skill.absolutePath) === physicalSource
    ));
    return descriptor ? realPathOrResolved(descriptor.absolutePath) : null;
  };

  const pluginFolders = new Map<string, ApprovedPluginSkillSnapshot>();
  for (const { items, ...snapshot } of input.approvedPluginSnapshots ?? []) {
    const physicalRoot = realPathOrResolved(snapshot.root);
    for (const item of items) {
      const root = realPathOrResolved(path.join(snapshot.root, item.dir));
      if (isPathWithin(physicalRoot, root)) pluginFolders.set(root, snapshot);
    }
  }

  const pluginSnapshotsBySkill = new Map<Skill, ApprovedPluginSkillSnapshot>();
  const pluginManaged = new Set(input.approvedPluginSnapshots === undefined ? [] : skills.filter(skill =>
    skill.managedByPlugin === true || isPluginManagedSkillPath(skill.absolutePath, managedSkillRoots)
    || (skill.discoveryPaths ?? [skill.discoveredPath]).some(source => isPluginManagedSkillPath(source, managedSkillRoots))));
  const entries: SkillScanGrants['entries'] = [];
  const seenEntries = new Set<string>();
  for (const skill of skills) {
    const skillProjectRootKey = skill.scope === 'project'
      ? projectRootKey(skill.projectRoot)
      : undefined;
    if (skill.scope === 'project' && !skillProjectRootKey) continue;
    if (pluginManaged.has(skill)) {
      const root = realPathOrResolved(skill.absolutePath);
      const pluginSnapshot = pluginFolders.get(root);
      if (skill.kind === 'skill' && pluginSnapshot) {
        pluginSnapshotsBySkill.set(skill, pluginSnapshot);
        const entryKey = [root, 'plugin', skillProjectRootKey ?? ''].join('\0');
        if (!seenEntries.has(entryKey)) {
          seenEntries.add(entryKey);
          entries.push({ root, pluginSnapshot, ...(skillProjectRootKey ? { projectRootKey: skillProjectRootKey } : {}) });
        }
      }
      continue;
    }
    // A built-in discovered through ~/.agents/skills still resolves to the
    // app-owned physical root. Keep Main's built-in attestation instead of
    // downgrading it to an ordinary discovery grant, otherwise the later
    // read handlers re-apply the lexical user-skill whitelist and reject the
    // exact path that the scan returned.
    if (skill.builtIn === true) {
      const root = configuredBuiltInRoot(skill.absolutePath);
      const entryKey = root ? `${root}\0built-in` : null;
      if (root && entryKey && !seenEntries.has(entryKey)) {
        seenEntries.add(entryKey);
        entries.push({ root, builtIn: true });
      }
      continue;
    }
    // discoveredPath preserves an allowed lexical alias when absolutePath was
    // canonicalized through a parent-directory symlink.
    for (const candidate of [skill.discoveredPath, skill.absolutePath]) {
      const root = resolveGrant(candidate);
      if (root) {
        const entryKey = `${root}\0${skillProjectRootKey ?? ''}`;
        if (!seenEntries.has(entryKey)) {
          seenEntries.add(entryKey);
          entries.push({
            root,
            ...(skillProjectRootKey ? { projectRootKey: skillProjectRootKey } : {}),
          });
        }
        break;
      }
    }
  }
  const records = skills.flatMap((skill) => {
    if (skill.kind !== 'skill') return [];
    const pluginSnapshot = pluginSnapshotsBySkill.get(skill);
    if (pluginManaged.has(skill) && !pluginSnapshot) return [];
    try {
      return [{ skill, physicalIdentity: physicalIdentity(skill.absolutePath),
        target: inspectLocalSkillTarget(skill.absolutePath, skill.discoveryPaths ?? [skill.discoveredPath], managedSkillRoots),
        ...(pluginSnapshot ? { pluginSnapshot } : {}) }];
    } catch { return []; }
  });
  const aliasesByIdentity = new Map<string, Set<string>>();
  for (const record of records) {
    const aliases = aliasesByIdentity.get(record.physicalIdentity) ?? new Set<string>();
    // Pending entries were discovered for this Skill but were temporarily unreadable. Keep them
    // in the cleanup snapshot so uninstall retries them instead of succeeding while the link stays
    // behind; destructive callers verify the link again before removing it.
    for (const alias of [...(record.target?.aliases ?? []), ...(record.target?.pendingAliases ?? [])]) {
      aliases.add(alias);
    }
    aliasesByIdentity.set(record.physicalIdentity, aliases);
  }
  for (const record of records) {
    // Removing the physical entity must clean every scanned scope's links.
    // Removing an external import keeps its scope-local operation/aliases.
    if (record.target && !record.target.linkOnly) {
      record.target.aliases = [...aliasesByIdentity.get(record.physicalIdentity)!];
    }
  }
  const files: SkillScanGrants['files'] = [];
  const seenFiles = new Set<string>();
  for (const skill of skills) {
    if (skill.kind === 'skill' || skill.builtIn === true || pluginManaged.has(skill)) continue;
    const skillProjectRootKey = skill.scope === 'project' ? projectRootKey(skill.projectRoot) : undefined;
    if (skill.scope === 'project' && !skillProjectRootKey) continue;
    let root: string | null = null;
    for (const candidate of [skill.discoveredPath, skill.absolutePath]) {
      root = resolveGrant(candidate);
      if (root) break;
    }
    if (!root) continue;
    const fileKey = JSON.stringify([root, skillProjectRootKey ?? '']);
    if (seenFiles.has(fileKey)) continue;
    seenFiles.add(fileKey);
    try {
      files.push({ source: root, physicalIdentity: physicalIdentity(root),
        ...(skillProjectRootKey ? { projectRootKey: skillProjectRootKey } : {}) });
    } catch { /* A file whose identity cannot be read stays uneditable until the next scan. */ }
  }
  return { entries, records, files };
}

export async function validateRequestedProjects(
  requestedProjects: import('./scanner').ProjectInput[] | undefined,
  getAllowedProjectRoots: (requestedAliases?: Map<string, string>) => Promise<readonly string[]>,
): Promise<{ projects: import('./scanner').ProjectInput[]; sources: import('./scanner').SourceReport[] }> {
  const projects = requestedProjects ?? [];
  if (projects.length === 0) return { projects: [], sources: [] };

  const aliases = new Map<string, string>();
  for (const project of projects) {
    const key = projectRootKey(project.projectRoot);
    if (key) aliases.set(key, '');
  }
  const allowedKeys = new Set(
    (await getAllowedProjectRoots(aliases))
      .map(projectRootKey)
      .filter((key): key is string => key !== null),
  );
  const validated: import('./scanner').ProjectInput[] = [];
  const sources: import('./scanner').SourceReport[] = [];
  for (const project of projects) {
    const key = projectRootKey(project.projectRoot);
    if (key && allowedKeys.has(key)) {
      validated.push(project);
      continue;
    }
    const owned = key && aliases.get(key);
    const ownedKey = projectRootKey(owned);
    if (!owned || !ownedKey || !allowedKeys.has(ownedKey)) {
      // A rejected root must never reach discovery, but cannot suppress other sources.
      const rejectedPath = typeof project.projectRoot === 'string' ? project.projectRoot : '';
      sources.push({ kind: 'skill', scope: 'project', projectRoot: rejectedPath, path: rejectedPath,
        status: { state: 'error', message: 'projectRoot is not owned by an active local project session' } });
      continue;
    }
    if (!aliases.has(ownedKey)) validated.push({ ...project, projectRoot: owned });
  }
  return { projects: validated, sources };
}
