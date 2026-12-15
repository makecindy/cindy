import fs from 'node:fs';
import path from 'node:path';
import { CINDY_BUILT_IN_SKILL_NAMES } from '../../shared/cindyBuiltInSkills';
import { isIsolatedUserDataDir } from '../userDataPath.js';
import { OFFICIAL_USER_DATA_DIR_NAMES } from '../devCliFlags.js';
const ACTIVE_BUNDLE_LINK = '.active';
const VERSIONS_DIRECTORY = '.versions';
function normalizeForCompare(value: string): string {
  const withoutWindowsNamespace = process.platform === 'win32'
    ? value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
    : value;
  const resolved = path.resolve(withoutWindowsNamespace);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function realPathOrNormalized(value: string): string {
  try { return normalizeForCompare(fs.realpathSync.native(value)); }
  catch { return normalizeForCompare(value); }
}
export function validActiveBundle(value: unknown): value is string {
  return typeof value === 'string' && /^v[1-9][0-9]*-[a-f0-9]{16}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
}
export function builtInSkillsRoot(userDataDir: string): string {
  return path.join(userDataDir, 'system-skills');
}

export function sharedBuiltInSkillsRoot(appDataDir: string): string {
  return path.join(appDataDir, 'Cindy', 'shared-system-skills');
}

export function resolveBuiltInSkillsRoot(userDataDir: string, appDataDir?: string): string {
  return appDataDir && !isIsolatedUserDataDir(userDataDir)
    ? sharedBuiltInSkillsRoot(appDataDir)
    : builtInSkillsRoot(userDataDir);
}

export function isProtectedFormalSkillPath(source: string, formalRoot: string, storageRoot: string, includeAncestors = false): boolean {
  const target = normalizeForCompare(source);
  const formal = normalizeForCompare(formalRoot);
  const selected = normalizeForCompare(storageRoot);
  const inside = (candidate: string, root: string) => {
    const relative = path.relative(root, candidate);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  };
  const privateTarget = selected !== formal && inside(selected, formal) && inside(target, selected);
  return (inside(target, formal) && !privateTarget) || (includeAncestors && inside(formal, target));
}

export interface FormalBuiltInSkillRoots {
  roots: readonly string[];
  appDataRoots: readonly string[];
  storageRoot: string;
  suppressedPaths: readonly string[];
}

function legacyProfileSkillRoot(source: string, appDataRoots: readonly string[]): string | undefined {
  const target = normalizeForCompare(source);
  const profileName = process.platform === 'win32'
    ? /^cindy(?:global|dev)?(?:[-.][a-z0-9._-]+)?$/
    : /^Cindy(?:Global|Dev)?(?:[-.][A-Za-z0-9._-]+)?$/;
  for (const appData of appDataRoots) {
    const [profile, directory] = path.relative(appData, target).split(path.sep);
    if (profileName.test(profile)
      && (directory === undefined || directory === 'system-skills')) {
      return path.join(appData, profile, 'system-skills');
    }
  }
  return undefined;
}

function formalRootsForPath(source: string, context: FormalBuiltInSkillRoots): readonly string[] {
  const inferred = legacyProfileSkillRoot(source, context.appDataRoots);
  return inferred && inferred !== context.storageRoot ? [...context.roots, inferred] : context.roots;
}

export function formalBuiltInSkillName(source: string, context: FormalBuiltInSkillRoots): string | undefined {
  const target = normalizeForCompare(source);
  const name = path.basename(target);
  if (!(CINDY_BUILT_IN_SKILL_NAMES as readonly string[]).includes(name)) return undefined;
  return formalRootsForPath(target, context).some((root) => {
    if (!isProtectedFormalSkillPath(target, root, context.storageRoot)) return false;
    const parts = path.relative(root, target).split(path.sep);
    return (parts.length === 1 && parts[0] === name)
      || (parts.length === 2 && parts[0] === ACTIVE_BUNDLE_LINK && parts[1] === name)
      || (parts.length === 3 && parts[0] === VERSIONS_DIRECTORY && validActiveBundle(parts[1]) && parts[2] === name);
  }) ? name : undefined;
}

export function isProtectedFormalBuiltInSkillPath(source: string, context: FormalBuiltInSkillRoots, includeAncestors = false): boolean {
  const target = realPathOrNormalized(source);
  return formalRootsForPath(target, context).some((root) =>
    isProtectedFormalSkillPath(target, root, context.storageRoot, includeAncestors));
}

export function resolveFormalBuiltInSkillRoots(appDataDir: string, storageRoot: string, homeDir: string, discoveredPaths: readonly string[] = []): FormalBuiltInSkillRoots {
  const selected = realPathOrNormalized(storageRoot);
  const appDataRoots = [...new Set([normalizeForCompare(appDataDir), realPathOrNormalized(appDataDir)])];
  const roots = new Set<string>();
  const lexicalRoots = new Set<string>();
  const addRoot = (root: string) => {
    const lexical = normalizeForCompare(root);
    if (lexicalRoots.has(lexical)) return;
    lexicalRoots.add(lexical);
    for (const value of [lexical, realPathOrNormalized(root)]) {
      if (value !== selected) roots.add(value);
    }
  };
  addRoot(sharedBuiltInSkillsRoot(appDataDir));
  for (const profile of OFFICIAL_USER_DATA_DIR_NAMES) addRoot(builtInSkillsRoot(path.join(appDataDir, profile)));
  const context: FormalBuiltInSkillRoots = { roots: [], appDataRoots, storageRoot: selected, suppressedPaths: [] };
  const suppressedPaths: string[] = [];
  const candidates = new Set([
    ...['.claude', '.agents'].flatMap(config => CINDY_BUILT_IN_SKILL_NAMES.map(name => path.join(homeDir, config, 'skills', name))),
    ...discoveredPaths.filter(source => path.isAbsolute(source)),
  ]);
  const resolved: Array<{ source: string; target: string }> = [];
  for (const source of candidates) {
    const alias = path.basename(source).toLowerCase() === 'skill.md' ? path.dirname(source) : source;
    let target: string;
    try { target = normalizeForCompare(fs.realpathSync.native(alias)); } catch { continue; }
    if (path.basename(target).toLowerCase() === 'skill.md') target = path.dirname(target);
    const lexicalRoot = legacyProfileSkillRoot(alias, appDataRoots);
    if (lexicalRoot) addRoot(lexicalRoot);
    try {
      const raw = fs.readlinkSync(alias);
      const lexicalTarget = path.resolve(path.dirname(alias), raw);
      const root = legacyProfileSkillRoot(lexicalTarget, appDataRoots);
      if (root) addRoot(root);
    } catch { }
    resolved.push({ source, target });
  }
  context.roots = [...roots];
  for (const { source, target } of resolved) {
    if (formalBuiltInSkillName(target, context)) suppressedPaths.push(source, target);
  }
  return { ...context, roots: [...roots], suppressedPaths };
}

export function canonicalBuiltInSkillActivationPath(
  source: string,
  userDataDir: string,
  appDataDir?: string,
  storageRoot?: string,
): string {
  const name = path.basename(source);
  if (!(CINDY_BUILT_IN_SKILL_NAMES as readonly string[]).includes(name)) return source;
  const bundleRoot = path.dirname(source);
  const managedRoots = [
    builtInSkillsRoot(userDataDir),
    storageRoot ?? resolveBuiltInSkillsRoot(userDataDir, appDataDir),
  ];
  const directRoot = managedRoots.find((root) => realPathOrNormalized(root) === realPathOrNormalized(bundleRoot));
  if (directRoot) return path.join(realPathOrNormalized(directRoot), name);
  if (
    path.basename(bundleRoot) === ACTIVE_BUNDLE_LINK
    && managedRoots.some((root) => realPathOrNormalized(path.dirname(bundleRoot)) === realPathOrNormalized(root))
  ) {
    return path.join(path.dirname(bundleRoot), name);
  }
  const versionsRoot = path.dirname(bundleRoot);
  const stableRoot = path.dirname(versionsRoot);
  if (
    path.basename(versionsRoot) !== VERSIONS_DIRECTORY ||
    !validActiveBundle(path.basename(bundleRoot)) ||
    !managedRoots.some((root) => realPathOrNormalized(stableRoot) === realPathOrNormalized(root))
  ) return source;
  return path.join(stableRoot, name);
}
