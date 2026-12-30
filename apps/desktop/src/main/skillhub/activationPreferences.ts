import { builtInSkillsRoot, resolveBuiltInSkillsRoot, sharedBuiltInSkillsRoot } from '../maker-host/built-in-skill-activation';
import { invalidateAgentSkillListCache } from '../maker-ipc/agentSkillListCacheCore.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getAppDataDir, getUserDataDir, isIsolatedUserDataDir } from '../userDataPath';
import { CINDY_BUILT_IN_SKILL_NAMES } from '../../shared/cindyBuiltInSkills';
import { createLogger } from '../logger';
import { createOverrideSettingsFile, type LockedPublication } from '../maker-host/override-settings-file';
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

function migrateLegacyBuiltInRoot(value: string): string {
  try {
    const userDataDir = getUserDataDir();
    const appDataDir = getAppDataDir();
    if (!appDataDir || !isIsolatedUserDataDir(userDataDir)) return value;
    const name = path.basename(value);
    if (!(CINDY_BUILT_IN_SKILL_NAMES as readonly string[]).includes(name)) return value;
    const normalize = (input: string) => {
      const resolved = path.resolve(input);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    if (normalize(path.dirname(value)) !== normalize(sharedBuiltInSkillsRoot(appDataDir))) return value;
    return skillActivationKey(path.join(resolveBuiltInSkillsRoot(userDataDir, appDataDir), name));
  } catch {
    return value;
  }
}

const store = createOverrideSettingsFile<SkillActivationPreferences>({
  filePath: () => path.join(getUserDataDir(), 'skillhub', 'activation-preferences.json'),
  defaults: { disabledPaths: [] },
  normalize: (raw) => {
    const values = (raw as Partial<SkillActivationPreferences> | null)?.disabledPaths;
    return { disabledPaths: Array.isArray(values)
      ? [...new Set(values.filter((v): v is string => typeof v === 'string' && path.isAbsolute(v))
        .map(migrateLegacyBuiltInRoot))].sort()
      : [],
      discoveryPaths: Object.fromEntries(Object.entries((raw as SkillActivationPreferences | null)?.discoveryPaths ?? {})
        .filter(([source, aliases]) => path.isAbsolute(source) && Array.isArray(aliases))
        .map(([source, aliases]) => [migrateLegacyBuiltInRoot(source), aliases.filter((alias): alias is string =>
          typeof alias === 'string' && path.isAbsolute(alias))])),
      revisions: Object.fromEntries(Object.entries((raw as SkillActivationPreferences | null)?.revisions ?? {})
        .filter(([source, revision]) => path.isAbsolute(source) && typeof revision === 'string')
        .map(([source, revision]) => [migrateLegacyBuiltInRoot(source), revision])),
    };
  },
  log: createLogger('skillhub:activation'),
  label: 'skill activation',
  logLoadedValue: false,
  preserveUnreadableFile: true,
});

export function readDisabledSkillPaths(descriptors?: readonly BuiltInSkillDescriptor[]): readonly string[] {
  store.invalidateIfChanged();
  const value = store.read();
  if (value.disabledPaths.length === 0) return [];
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
    path.join(resolveBuiltInSkillsRoot(getUserDataDir(), getAppDataDir()), BUILT_IN_LEARN_SKILL_NAME),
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
  const value = store.read();
  const key = skillActivationKey(source);
  return value.disabledPaths.includes(key)
    ? { key, revision: value.revisions?.[key], aliases: value.discoveryPaths?.[key] ?? [] } : null;
}

export async function clearSkillActivationSnapshot(snapshot: SkillActivationSnapshot, canMutate: () => boolean): Promise<void> {
  await store.updateAtomic(({ value }) => {
    const { key } = snapshot;
    if (value.revisions?.[key] !== snapshot.revision
      || JSON.stringify(value.discoveryPaths?.[key] ?? []) !== JSON.stringify(snapshot.aliases)) return value;
    const discoveryPaths = { ...value.discoveryPaths };
    const revisions = { ...value.revisions };
    delete discoveryPaths[key];
    delete revisions[key];
    return { disabledPaths: value.disabledPaths.filter((item) => item !== key), discoveryPaths, revisions };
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
    return { revisions, discoveryPaths: aliases, disabledPaths: enabled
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
    return { disabledPaths: [...new Set(disabledPaths)].sort(), discoveryPaths, revisions };
  }, skillMutationWriteOptions(canMutate));
  invalidateAgentSkillListCache();
}
