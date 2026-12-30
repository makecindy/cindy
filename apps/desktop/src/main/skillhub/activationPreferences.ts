import { builtInSkillsRoot, sharedBuiltInSkillsRoot } from '../maker-host/built-in-skill-activation';
import { invalidateAgentSkillListCache } from '../maker-ipc/agentSkillListCacheCore.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getAppDataDir, getUserDataDir } from '../userDataPath';
import { createLogger } from '../logger';
import { createOverrideSettingsFile, type LockedPublication } from '../maker-host/override-settings-file';
import {
  BUILT_IN_LEARN_SKILL_NAME,
  builtInSkillDescriptors,
  canonicalBuiltInSkillActivationPath,
  type BuiltInSkillDescriptor,
} from '../maker-host/built-in-skills';

type ProjectRules = Record<string, Record<string, { aliases: string[]; revision: string }>>;

function normalizeProjects(raw: ProjectRules | undefined): ProjectRules {
  const projects: ProjectRules = {};
  for (const [root, rules] of Object.entries(raw ?? {})) {
    if (!path.isAbsolute(root) || !rules || typeof rules !== 'object') continue;
    for (const [key, rule] of Object.entries(rules)) {
      if (!path.isAbsolute(key) || !rule || typeof rule.revision !== 'string' || !Array.isArray(rule.aliases)) continue;
      (projects[root] ??= {})[key] = {
        revision: rule.revision,
        aliases: rule.aliases.filter(alias => typeof alias === 'string' && path.isAbsolute(alias)),
      };
    }
  }
  return projects;
}

function projectKey(root: string) {
  if (!path.isAbsolute(root)) throw new Error('Invalid project directory');
  const resolved = path.resolve(root);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

interface SkillActivationPreferences {
  disabledByProject?: ProjectRules;
  disabledPaths: string[];
  discoveryPaths?: Record<string, string[]>;
  revisions?: Record<string, string>;
}

export function skillActivationKey(source: string): string {
  let resolved = path.resolve(source);
  try { resolved = fs.realpathSync.native(resolved); } catch { }
  if (path.basename(resolved).toLowerCase() === 'skill.md') resolved = path.dirname(resolved);
  resolved = canonicalBuiltInSkillActivationPath(
    resolved,
    getUserDataDir(),
    getAppDataDir(),
  );
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const store = createOverrideSettingsFile<SkillActivationPreferences>({
  filePath: () => path.join(getUserDataDir(), 'skillhub', 'activation-preferences.json'),
  defaults: { disabledPaths: [] },
  normalize: (raw) => {
    const values = (raw as Partial<SkillActivationPreferences> | null)?.disabledPaths;
    return { disabledByProject: normalizeProjects((raw as SkillActivationPreferences | null)?.disabledByProject),
      disabledPaths: Array.isArray(values)
      ? [...new Set(values.filter((v): v is string => typeof v === 'string' && path.isAbsolute(v)))].sort()
      : [],
      discoveryPaths: Object.fromEntries(Object.entries((raw as SkillActivationPreferences | null)?.discoveryPaths ?? {})
        .filter(([source, aliases]) => path.isAbsolute(source) && Array.isArray(aliases))
        .map(([source, aliases]) => [source, aliases.filter((alias): alias is string =>
          typeof alias === 'string' && path.isAbsolute(alias))])),
      revisions: Object.fromEntries(Object.entries((raw as SkillActivationPreferences | null)?.revisions ?? {})
        .filter(([source, revision]) => path.isAbsolute(source) && typeof revision === 'string')),
    };
  },
  log: createLogger('skillhub:activation'),
  label: 'skill activation',
  logLoadedValue: false,
  preserveUnreadableFile: true,
});

export function readDisabledSkillPaths(descriptors?: readonly BuiltInSkillDescriptor[], projectRoot?: string): readonly string[] {
  store.invalidateIfChanged();
  const value = store.read();
  const project = projectRoot ? value.disabledByProject?.[projectKey(projectRoot)] : undefined;
  const disabledSet = new Set([...value.disabledPaths, ...Object.keys(project ?? {})]);
  if (!disabledSet.size) return [];
  const paths = [...disabledSet].flatMap((source) => [source,
    ...[...value.discoveryPaths?.[source] ?? [], ...project?.[source]?.aliases ?? []].filter((alias) => {
      try { return fs.existsSync(alias) && skillActivationKey(alias) === source; }
      catch { return false; }
    }),
  ]);
  for (const descriptor of descriptors ?? builtInSkillDescriptors(
    getUserDataDir(),
    getAppDataDir(),
  )) {
    const absoluteKey = skillActivationKey(descriptor.absolutePath);
    if (disabledSet.has(absoluteKey)) {
      try {
        if (skillActivationKey(descriptor.nativeClaudePath) === absoluteKey) {
          paths.push(descriptor.nativeClaudePath);
        }
      } catch {
      }
    }
  }
  return [...new Set(paths)];
}

export function readDisabledSkillPathsForListing(): readonly string[] {
  store.invalidateIfChanged();
  return [...store.read().disabledPaths];
}

export function isCindySkillEnabled(source: string): boolean {
  return !readDisabledSkillPaths().includes(skillActivationKey(source));
}

export function isCindyLearnSkillEnabledForListing(descriptors: readonly { name: string }[]): boolean {
  if (!descriptors.some((skill) => skill.name === BUILT_IN_LEARN_SKILL_NAME)) return false;
  const disabled = readDisabledSkillPathsForListing();
  return ![
    path.join(builtInSkillsRoot(getUserDataDir()), BUILT_IN_LEARN_SKILL_NAME),
    path.join(sharedBuiltInSkillsRoot(getAppDataDir()), BUILT_IN_LEARN_SKILL_NAME),
  ].some((value) => disabled.includes(process.platform === 'win32' ? value.toLowerCase() : value));
}

export function isCindyLearnSkillEnabled(): boolean {
  const descriptors = builtInSkillDescriptors(
    getUserDataDir(),
    getAppDataDir(),
  );
  const descriptor = descriptors.find((skill) => skill.name === BUILT_IN_LEARN_SKILL_NAME);
  return descriptor
    ? !readDisabledSkillPaths(descriptors).includes(skillActivationKey(descriptor.absolutePath))
    : false;
}

export function isCindyLearnSkillEnabledForCommandListing(): boolean {
  const source = path.join(sharedBuiltInSkillsRoot(getAppDataDir()), '.active', BUILT_IN_LEARN_SKILL_NAME);
  return !readDisabledSkillPathsForListing().includes(skillActivationKey(source));
}

export function projectDisabledKeys(root: string): ReadonlySet<string> {
  store.invalidateIfChanged();
  return new Set(Object.keys(store.readStrict().disabledByProject?.[projectKey(root)] ?? {}));
}

export async function setProjectSkillDisabled(root: string, source: string, disabled: boolean,
  discoveryPaths: readonly string[], canMutate: () => boolean): Promise<void> {
  const project = projectKey(root);
  const key = skillActivationKey(source);
  await store.updateAtomic(({ value }) => {
    if (value.disabledPaths.includes(key)) throw new Error('Skill disabled globally');
    const rules = { ...value.disabledByProject?.[project] };
    if (!!rules[key] === disabled) return value;
    if (disabled) rules[key] = {
      revision: randomUUID(),
      aliases: [...new Set(discoveryPaths)].filter(alias => path.isAbsolute(alias) && skillActivationKey(alias) === key),
    };
    else delete rules[key];
    const disabledByProject = { ...value.disabledByProject };
    if (Object.keys(rules).length) disabledByProject[project] = rules;
    else delete disabledByProject[project];
    return { ...value, disabledByProject };
  }, skillMutationWriteOptions(canMutate));
  invalidateAgentSkillListCache();
}

export interface SkillActivationSnapshot { projects?: Record<string, string>; key: string; revision?: string; aliases: string[] }

function skillMutationWriteOptions(canMutate: () => boolean) {
  return { assertWritable: () => {
    if (!canMutate()) throw new Error('Skill mutation context changed');
  } };
}

export function snapshotSkillActivation(source: string): SkillActivationSnapshot | null {
  store.invalidateIfChanged();
  const value = store.read();
  const key = skillActivationKey(source);
  const projects = Object.fromEntries(Object.entries(value.disabledByProject ?? {})
    .filter(([, rules]) => rules[key]).map(([root, rules]) => [root, rules[key].revision]));
  return value.disabledPaths.includes(key) || Object.keys(projects).length
    ? { key, projects, revision: value.revisions?.[key], aliases: value.discoveryPaths?.[key] ?? [] } : null;
}

export async function clearSkillActivationSnapshot(snapshot: SkillActivationSnapshot, canMutate: () => boolean): Promise<void> {
  await store.updateAtomic(({ value }) => {
    const { key } = snapshot;
    const disabledByProject = normalizeProjects(value.disabledByProject);
    for (const [root, rules] of Object.entries(disabledByProject)) {
      if (rules[key] && rules[key].revision === snapshot.projects?.[root]) delete rules[key];
      if (!Object.keys(rules).length) delete disabledByProject[root];
    }
    if (value.revisions?.[key] !== snapshot.revision
      || JSON.stringify(value.discoveryPaths?.[key] ?? []) !== JSON.stringify(snapshot.aliases)) return { ...value, disabledByProject };
    const discoveryPaths = { ...value.discoveryPaths };
    const revisions = { ...value.revisions };
    delete discoveryPaths[key];
    delete revisions[key];
    return { disabledByProject, disabledPaths: value.disabledPaths.filter((item) => item !== key), discoveryPaths, revisions };
  }, skillMutationWriteOptions(canMutate));
  invalidateAgentSkillListCache();
}

export async function setCindySkillEnabled(source: string, enabled: boolean, canMutate: () => boolean = () => true,
  discoveryPaths: readonly string[] = [], publishLocked?: LockedPublication): Promise<void> {
  const key = skillActivationKey(source);
  await store.updateAtomic(({ value }) => {
    const aliases = { ...value.discoveryPaths };
    const revisions = { ...value.revisions };
    delete revisions[key];
    if (!enabled) revisions[key] = randomUUID();
    delete aliases[key];
    if (!enabled) aliases[key] = [...new Set([...(value.discoveryPaths?.[key] ?? []), ...discoveryPaths])]
      .filter((alias) => path.isAbsolute(alias) && skillActivationKey(alias) === key);
    return { ...value, revisions, discoveryPaths: aliases, disabledPaths: enabled
      ? value.disabledPaths.filter((item) => item !== key)
      : [...new Set([...value.disabledPaths, key])].sort(),
    };
  }, { ...skillMutationWriteOptions(canMutate), publishLocked });
  invalidateAgentSkillListCache();
}

export async function renameSkillWithActivation(
  source: string,
  destination: string,
  renameFiles: () => void,
  canMutate: () => boolean,
): Promise<void> {
  await store.updateAtomic(({ value }) => {
    const oldKey = skillActivationKey(source);
    renameFiles();
    const newKey = skillActivationKey(destination);
    const disabledPaths = value.disabledPaths.filter((key) => key !== oldKey && key !== newKey);
    if (value.disabledPaths.includes(oldKey)) disabledPaths.push(newKey);
    const discoveryPaths = { ...value.discoveryPaths };
    const revisions = { ...value.revisions };
    delete revisions[oldKey];
    delete revisions[newKey];
    if (value.disabledPaths.includes(oldKey)) revisions[newKey] = randomUUID();
    delete discoveryPaths[oldKey];
    delete discoveryPaths[newKey];
    if (value.disabledPaths.includes(oldKey)) discoveryPaths[newKey] = [destination];
    const disabledByProject = normalizeProjects(value.disabledByProject);
    for (const [root, rules] of Object.entries(disabledByProject)) {
      const prior = rules[oldKey];
      delete rules[oldKey];
      delete rules[newKey];
      if (prior) rules[newKey] = { revision: randomUUID(), aliases: [destination] };
      if (!Object.keys(rules).length) delete disabledByProject[root];
    }
    return { disabledByProject, disabledPaths: [...new Set(disabledPaths)].sort(), discoveryPaths, revisions };
  }, skillMutationWriteOptions(canMutate));
  invalidateAgentSkillListCache();
}
