import { builtInSkillsRoot, resolveBuiltInSkillsRoot, sharedBuiltInSkillsRoot, validActiveBundle } from '../maker-host/built-in-skill-activation';
import { CINDY_BUILT_IN_SKILL_NAMES } from '../../shared/cindyBuiltInSkills';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { getAppDataDir, getUserDataDir, isIsolatedUserDataDir } from '../userDataPath';
import { createLogger } from '../logger';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file';
import {
  BUILT_IN_LEARN_SKILL_NAME,
  builtInSkillDescriptors,
  canonicalBuiltInSkillActivationPath,
  type BuiltInSkillDescriptor,
} from '../maker-host/built-in-skills';

interface SkillActivationPreferences {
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

function realDirectoryPath(source: string): string {
  try { return fs.realpathSync.native(source); }
  catch { return path.resolve(source); }
}

function isolatedFormalSkillPaths(): string[] {
  if (!isIsolatedUserDataDir(getUserDataDir())) return [];
  const normalize = (source: string) => process.platform === 'win32' ? source.toLowerCase() : source;
  const shared = normalize(realDirectoryPath(sharedBuiltInSkillsRoot(getAppDataDir())));
  const home = os.homedir();
  const paths: string[] = [];
  for (const config of ['.claude', '.agents']) {
    for (const name of CINDY_BUILT_IN_SKILL_NAMES) {
      const alias = path.join(home, config, 'skills', name);
      let target: string;
      try { target = normalize(fs.realpathSync.native(alias)); } catch { continue; }
      const relative = path.relative(shared, target).split(path.sep);
      if ((relative.length === 1 && relative[0] === name) ||
        (relative.length === 3 && relative[0] === '.versions' && validActiveBundle(relative[1]) && relative[2] === name)) {
        paths.push(alias, target);
      }
    }
  }
  return paths;
}

function currentActivationPreferences(value: SkillActivationPreferences): SkillActivationPreferences {
  const profile = getUserDataDir();
  if (!isIsolatedUserDataDir(profile)) return value;
  const normalize = (source: string) => process.platform === 'win32' ? path.resolve(source).toLowerCase() : path.resolve(source);
  const shared = sharedBuiltInSkillsRoot(getAppDataDir());
  const legacyRoots = [...new Set([shared, realDirectoryPath(shared)])];
  const legacyKeys = new Map(CINDY_BUILT_IN_SKILL_NAMES.flatMap((name) => legacyRoots.map((legacyRoot) => [
    normalize(path.join(legacyRoot, name)),
    skillActivationKey(path.join(builtInSkillsRoot(profile), '.active', name)),
  ] as const)));
  const currentKey = (source: string) => legacyKeys.get(normalize(source)) ?? source;
  const remap = <T>(record: Record<string, T> | undefined): Record<string, T> => {
    const result: Record<string, T> = {};
    for (const [key, item] of Object.entries(record ?? {})) {
      const mapped = currentKey(key);
      if (mapped === key || !(mapped in result)) result[mapped] = item;
    }
    return result;
  };
  return {
    disabledPaths: [...new Set(value.disabledPaths.map(currentKey))].sort(),
    discoveryPaths: remap(value.discoveryPaths),
    revisions: remap(value.revisions),
  };
}

const store = createOverrideSettingsFile<SkillActivationPreferences>({
  filePath: () => path.join(getUserDataDir(), 'skillhub', 'activation-preferences.json'),
  defaults: { disabledPaths: [] },
  normalize: (raw) => {
    const values = (raw as Partial<SkillActivationPreferences> | null)?.disabledPaths;
    return { disabledPaths: Array.isArray(values)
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

export function readDisabledSkillPaths(descriptors?: readonly BuiltInSkillDescriptor[]): readonly string[] {
  store.invalidateIfChanged();
  const value = currentActivationPreferences(store.read());
  const suppressed = isolatedFormalSkillPaths();
  if (value.disabledPaths.length === 0) return suppressed;
  const disabledSet = new Set(value.disabledPaths);
  const paths = value.disabledPaths.flatMap((source) => [source,
    ...(value.discoveryPaths?.[source] ?? []).filter((alias) => {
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
  return [...new Set([...paths, ...suppressed])];
}

export function readDisabledSkillPathsForListing(): readonly string[] {
  store.invalidateIfChanged();
  return [...new Set([...currentActivationPreferences(store.read()).disabledPaths,
    ...isolatedFormalSkillPaths().map(skillActivationKey)])];
}

export function isCindySkillEnabled(source: string): boolean {
  return !readDisabledSkillPaths().includes(skillActivationKey(source));
}

export function isCindyLearnSkillEnabledForListing(descriptors: readonly { name: string }[]): boolean {
  if (!descriptors.some((skill) => skill.name === BUILT_IN_LEARN_SKILL_NAME)) return false;
  const disabled = readDisabledSkillPathsForListing();
  return ![
    path.join(builtInSkillsRoot(getUserDataDir()), BUILT_IN_LEARN_SKILL_NAME),
    path.join(resolveBuiltInSkillsRoot(getUserDataDir(), getAppDataDir()), '.active', BUILT_IN_LEARN_SKILL_NAME),
  ].some((value) => disabled.includes(skillActivationKey(value)));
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
  const source = path.join(resolveBuiltInSkillsRoot(getUserDataDir(), getAppDataDir()), '.active', BUILT_IN_LEARN_SKILL_NAME);
  return !readDisabledSkillPathsForListing().includes(skillActivationKey(source));
}

export interface SkillActivationSnapshot { key: string; revision?: string; aliases: string[] }

function skillMutationWriteOptions(canMutate: () => boolean) {
  return { assertWritable: () => {
    if (!canMutate()) throw new Error('Skill mutation context changed');
  } };
}

export function snapshotSkillActivation(source: string): SkillActivationSnapshot | null {
  store.invalidateIfChanged();
  const value = currentActivationPreferences(store.read());
  const key = skillActivationKey(source);
  return value.disabledPaths.includes(key)
    ? { key, revision: value.revisions?.[key], aliases: value.discoveryPaths?.[key] ?? [] } : null;
}

export async function clearSkillActivationSnapshot(snapshot: SkillActivationSnapshot, canMutate: () => boolean): Promise<void> {
  await store.updateAtomic(({ value: stored }) => {
    const value = currentActivationPreferences(stored);
    const { key } = snapshot;
    if (value.revisions?.[key] !== snapshot.revision
      || JSON.stringify(value.discoveryPaths?.[key] ?? []) !== JSON.stringify(snapshot.aliases)) return value;
    const discoveryPaths = { ...value.discoveryPaths };
    const revisions = { ...value.revisions };
    delete discoveryPaths[key];
    delete revisions[key];
    return { disabledPaths: value.disabledPaths.filter((item) => item !== key), discoveryPaths, revisions };
  }, skillMutationWriteOptions(canMutate));
}

export async function setCindySkillEnabled(source: string, enabled: boolean, canMutate: () => boolean = () => true, discoveryPaths: readonly string[] = []): Promise<void> {
  const key = skillActivationKey(source);
  await store.updateAtomic(({ value: stored }) => {
    const value = currentActivationPreferences(stored);
    const aliases = { ...value.discoveryPaths };
    const revisions = { ...value.revisions };
    delete revisions[key];
    if (!enabled) revisions[key] = randomUUID();
    delete aliases[key];
    if (!enabled) aliases[key] = [...new Set([...(value.discoveryPaths?.[key] ?? []), ...discoveryPaths])]
      .filter((alias) => path.isAbsolute(alias) && skillActivationKey(alias) === key);
    return { revisions, discoveryPaths: aliases, disabledPaths: enabled
      ? value.disabledPaths.filter((item) => item !== key)
      : [...new Set([...value.disabledPaths, key])].sort(),
    };
  }, skillMutationWriteOptions(canMutate));
}

export async function renameSkillWithActivation(
  source: string,
  destination: string,
  renameFiles: () => void,
  canMutate: () => boolean,
): Promise<void> {
  await store.updateAtomic(({ value: stored }) => {
    const value = currentActivationPreferences(stored);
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
    return { disabledPaths: [...new Set(disabledPaths)].sort(), discoveryPaths, revisions };
  }, skillMutationWriteOptions(canMutate));
}
