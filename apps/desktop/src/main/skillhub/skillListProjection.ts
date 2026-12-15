import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import matter from 'gray-matter';
import type { AgentCustomization, ListCustomizationsResult } from '@cindy/maker-core';
import type { BuiltInSkillDescriptor } from '../maker-host/built-in-skills';
import { canonicalBuiltInSkillActivationPath, isProtectedFormalBuiltInSkillPath, resolveFormalBuiltInSkillRoots, resolveBuiltInSkillsRoot, sharedBuiltInSkillsRoot } from '../maker-host/built-in-skill-activation';
import type { StoredInstall } from './registry/types';
import type { ProjectInput, ScanResult, Skill, SkillFileEntry, SkillScope, SkillKind, SourceReport } from './scanner';
import { inspectLocalSkillTarget, isPluginManagedSkillPath } from './localSkillTarget';
import { isIgnoredSkillPackagePath } from './packageIgnore';
import { workingDirComparisonKey } from '../../shared/workingDir';

export interface SkillListProjectionInput {
  projects: ProjectInput[];
  listed: ListCustomizationsResult;
  registryEntries: Array<{ skillName: string; installPath: string; entry: StoredInstall }>;
  managedSkillRoots: readonly string[];
  builtInSkills: readonly BuiltInSkillDescriptor[];
  disabledPaths: readonly string[];
  userDataDir: string;
  appDataDir: string;
  builtInSkillStorageRoot?: string;
}

function activationKey(source: string, userDataDir: string, appDataDir: string, storageRoot?: string): string {
  let resolved = realPathOrNormalized(source);
  if (path.basename(resolved).toLowerCase() === 'skill.md') resolved = path.dirname(resolved);
  resolved = canonicalBuiltInSkillActivationPath(resolved, userDataDir, appDataDir, storageRoot);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function skillPackageRelPath(root: string, child: string, fallback: string): string {
  return path.relative(root, child).replace(/\\/g, '/') || fallback;
}

function normalizeScope(engine: string, rawScope: string): SkillScope {
  if (engine === 'codex' || engine === 'pi') {
    return rawScope === 'repo' ? 'project' : 'global';
  }
  return rawScope === 'project' ? 'project' : 'global';
}

function realPathOrNormalized(value: string): string {
  try {
    return fs.realpathSync(value);
  } catch {
    return path.normalize(value);
  }
}

function normalizeSkillEntityPath(c: AgentCustomization): AgentCustomization {
  if (
    c.kind === 'skill' &&
    path.basename(c.absolutePath).toLowerCase() === 'skill.md'
  ) {
    return {
      ...c,
      absolutePath: path.dirname(c.absolutePath),
      mdPath: c.mdPath ?? c.absolutePath,
    };
  }
  return c;
}

function filterSkillPackageFileEntries(rootDir: string, entries: SkillFileEntry[]): SkillFileEntry[] {
  return entries.filter((entry) => {
    const childPath = path.join(rootDir, entry.name);
    return !isIgnoredSkillPackagePath(skillPackageRelPath(rootDir, childPath, entry.name));
  });
}

function readBuiltInCustomization(descriptor: BuiltInSkillDescriptor): AgentCustomization {
  const skillFile = path.join(descriptor.absolutePath, 'SKILL.md');
  const raw = fs.readFileSync(skillFile, 'utf8');
  let frontmatter: Record<string, unknown> | undefined;
  let description: string | undefined;
  let parseError: string | undefined;
  try {
    const parsed = matter(raw);
    frontmatter = parsed.data;
    if (typeof parsed.data.description === 'string') {
      description = parsed.data.description.trim().slice(0, 500) || undefined;
    }
  } catch (error) {
    parseError = error instanceof Error ? error.message : String(error);
  }
  const files = fs.readdirSync(descriptor.absolutePath, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => ({ name: entry.name, kind: entry.isDirectory() ? 'dir' as const : 'file' as const }));
  return {
    engine: 'claude-code',
    kind: 'skill',
    scope: 'global',
    name: descriptor.name,
    description,
    absolutePath: descriptor.absolutePath,
    mdPath: skillFile,
    files,
    frontmatter,
    parseError,
  };
}

export function buildSkillList(input: SkillListProjectionInput): ScanResult {
  const { projects, listed, managedSkillRoots, builtInSkills, registryEntries, disabledPaths, userDataDir, appDataDir } = input;
  const pathKey = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  const formalRoot = pathKey(realPathOrNormalized(sharedBuiltInSkillsRoot(appDataDir)));
  const storageRoot = pathKey(realPathOrNormalized(input.builtInSkillStorageRoot ?? resolveBuiltInSkillsRoot(userDataDir, appDataDir)));
  const excludeFormalStorage = storageRoot !== formalRoot;
  const formalRoots = excludeFormalStorage ? resolveFormalBuiltInSkillRoots(appDataDir, storageRoot, os.homedir(), listed.items.map(item => item.absolutePath)) : undefined;
  const projectByWorkingDir = new Map<string, ProjectInput>();
  const projectsByCanonicalWorkingDir = new Map<string, ProjectInput[]>();
  const projectPathKey = (value: string) => workingDirComparisonKey(path.normalize(value))!;
  const workingDirs: string[] = [];
  for (const p of projects) {
    if (p.projectRoot && path.isAbsolute(p.projectRoot)) {
      const lexicalRoot = projectPathKey(p.projectRoot);
      if (projectByWorkingDir.has(lexicalRoot)) continue;
      workingDirs.push(p.projectRoot);
      projectByWorkingDir.set(lexicalRoot, p);
      const canonicalRoot = projectPathKey(realPathOrNormalized(p.projectRoot));
      const aliases = projectsByCanonicalWorkingDir.get(canonicalRoot) ?? [];
      aliases.push(p);
      projectsByCanonicalWorkingDir.set(canonicalRoot, aliases);
    }
  }
  const projectForWorkingDir = (workingDir?: string): ProjectInput | undefined => {
    if (!workingDir) return undefined;
    const lexicalMatch = projectByWorkingDir.get(projectPathKey(workingDir));
    if (lexicalMatch) return lexicalMatch;
    const canonicalMatches = projectsByCanonicalWorkingDir.get(projectPathKey(realPathOrNormalized(workingDir)));
    return canonicalMatches?.length === 1 ? canonicalMatches[0] : undefined;
  };

  const discoveredEnginesByRealPath = new Map<
    string,
    Map<Skill['engine'], Skill['linkedEngines'][number]>
  >();
  for (const rawItem of listed.items) {
    const item = normalizeSkillEntityPath(rawItem);
    if (item.kind !== 'skill') continue;
    const realPath = realPathOrNormalized(item.absolutePath);
    const engines = discoveredEnginesByRealPath.get(realPath) ?? new Map();
    if (!engines.has(item.engine)) {
      engines.set(item.engine, {
        engine: item.engine,
        label: item.engine === 'claude-code' ? 'Claude' : item.engine === 'codex' ? 'Codex' : 'Pi',
        ...(item.runtimeStatus ? { runtimeStatus: item.runtimeStatus } : {}),
      });
    }
    discoveredEnginesByRealPath.set(realPath, engines);
  }
  const builtInRealPaths = new Set<string>();
  for (const descriptor of builtInSkills) {
    try {
      const customization = readBuiltInCustomization(descriptor);
      const realPath = realPathOrNormalized(customization.absolutePath);
      builtInRealPaths.add(realPath);
      listed.items.push(customization);
    } catch (error) {
      listed.errors.push({
        path: descriptor.absolutePath,
        message: `Could not read built-in Skill ${descriptor.name}: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  const HIDDEN_SCOPES = new Set(['system', 'admin']);
  const isBackupPath = (p: string) => /\.bak\.\d+$/.test(path.basename(p));
  const isGenericPath = (p: string) => /\/\.agents\/skills\//.test(p.replace(/\\/g, '/'));
  const seenItems = new Map<string, { winner: AgentCustomization; all: AgentCustomization[]; realPath: string }>();
  for (const item of listed.items) {
    const c = normalizeSkillEntityPath(item);
    if (HIDDEN_SCOPES.has(c.scope)) continue;
    if (isBackupPath(c.absolutePath)) continue;
    const realKey = realPathOrNormalized(c.absolutePath);
    if (formalRoots && isProtectedFormalBuiltInSkillPath(realKey, formalRoots)) continue;
    const normalizedScope = normalizeScope(c.engine, c.scope);
    const project = normalizedScope === 'project' ? projectForWorkingDir(c.workingDir) : undefined;
    const dedupeKey = project ? `${realKey}\0project:${project.hash}` : realKey;
    const existing = seenItems.get(dedupeKey);
    if (existing) {
      existing.all.push(c);
      if (!isGenericPath(existing.winner.absolutePath) && isGenericPath(c.absolutePath)) {
        existing.winner = c;
      }
      continue;
    }
    seenItems.set(dedupeKey, { winner: c, all: [c], realPath: realKey });
  }
  const deduped = Array.from(seenItems.values());

  const candidates = deduped.map(({ winner: c, all, realPath }) => {
    const engine = c.engine as Skill['engine'];
    const project = projectForWorkingDir(c.workingDir);
    const projectHash = project?.hash;
    const canonicalName = c.kind === 'skill' ? path.basename(realPath) : c.name;
    const rawScope = normalizeScope(engine, c.scope);
    const scope: SkillScope = (rawScope === 'project' && !projectHash) ? 'global' : rawScope;
    const urlKey = scope === 'global'
      ? `${c.kind}:global:${canonicalName}`
      : `${c.kind}:project:${projectHash}:${canonicalName}`;
    return { c, all, realPath, engine, project, projectHash, canonicalName, scope, urlKey };
  });
  const identityCounts = new Map<string, number>();
  for (const candidate of candidates) {
    const identity = `${candidate.engine}:${candidate.urlKey}`;
    identityCounts.set(identity, (identityCounts.get(identity) ?? 0) + 1);
  }

  const skills: Skill[] = candidates.map(({
    c,
    all,
    realPath,
    engine,
    project,
    projectHash,
    canonicalName,
    scope,
    urlKey,
  }) => {
    const builtIn = builtInRealPaths.has(realPath);
    const hasIdentityCollision = (identityCounts.get(`${engine}:${urlKey}`) ?? 0) > 1;
    const sourceKey = engine === 'pi' || hasIdentityCollision
      ? createHash('sha256').update(realPath).digest('hex')
      : undefined;
    const id = `${engine}:${urlKey}${sourceKey ? `:source:${sourceKey}` : ''}`;

    const engineSet = new Map<Skill['engine'], Skill['linkedEngines'][number]>();
    for (const item of all) {
      const eng = item.engine;
      if (!engineSet.has(eng)) {
        engineSet.set(eng, {
          engine: eng,
          label: eng === 'claude-code' ? 'Claude' : eng === 'codex' ? 'Codex' : 'Pi',
          ...(item.runtimeStatus ? { runtimeStatus: item.runtimeStatus } : {}),
        });
      }
    }
    const linkedEngines = builtIn
      ? Array.from(discoveredEnginesByRealPath.get(realPath)?.values() ?? [])
      : Array.from(engineSet.values());

    const skill: Skill = {
      id,
      urlKey,
      ...(sourceKey ? { sourceKey } : {}),
      ...(hasIdentityCollision ? { requiresSourceKey: true } : {}),
      engine,
      linkedEngines,
      kind: c.kind as SkillKind,
      scope,
      name: canonicalName,
      description: c.description,
      absolutePath: realPath,
      discoveredPath: c.absolutePath,
      mdPath: c.mdPath ?? realPath,
      files: c.kind === 'skill'
        ? filterSkillPackageFileEntries(realPath, (c.files ?? []) as SkillFileEntry[])
        : [],
      frontmatter: c.frontmatter,
      parseError: c.parseError,
      registryEntry: null,
      ...(c.kind === 'skill' ? (() => {
        const discoveryPaths = [...new Set(all.map((item) => item.absolutePath))];
        const target = inspectLocalSkillTarget(realPath, discoveryPaths, managedSkillRoots);
        return { cindyEnabled: !disabledPaths.includes(activationKey(realPath, userDataDir, appDataDir, input.builtInSkillStorageRoot)), discoveryPaths,
          ...(builtIn ? { builtIn: true } : {}),
          managedByPlugin: isPluginManagedSkillPath(realPath, managedSkillRoots),
          canUninstall: !builtIn && target !== null, uninstallLinkOnly: target?.linkOnly ?? false };
      })() : {}),
      ...(project ? { projectRoot: project.projectRoot } : {}),
      ...(projectHash ? { projectHash } : {}),
    };
    return skill;
  });

  const registryByPath = new Map<string, (typeof registryEntries)[number]>();
  for (const r of registryEntries) {
    const installPathKey = path.normalize(r.installPath);
    registryByPath.set(installPathKey, r);
    try {
      const realInstallPathKey = path.normalize(fs.realpathSync(r.installPath));
      registryByPath.set(realInstallPathKey, r);
    } catch {
    }
  }
  for (const s of skills) {
    if (s.kind !== 'skill') continue;
    let resolved: string;
    try {
      resolved = fs.realpathSync(s.absolutePath);
    } catch {
      resolved = s.absolutePath;
    }
    const normPath = path.normalize(resolved);
    const registered = registryByPath.get(normPath);
    s.registryEntry = registered?.entry ?? null;
    s.registrySkillName = registered?.skillName;
  }

  const sources: SourceReport[] = listed.errors.map((e) => ({
    kind: 'skill',
    scope: 'global',
    path: e.path ?? '',
    status: { state: 'error', message: e.message },
  }));

  return { skills, sources, learnSkillEnabled: skills.some((skill) => skill.builtIn && skill.name === 'learn' && skill.cindyEnabled !== false) };
}
