import path from 'node:path';
import { createOverrideSettingsFile, type OverrideSettingsFile } from './maker-host/override-settings-file.js';
import { isSettingsRecord } from './maker-host/inspect-settings-json.js';

export const PROJECTS_ROOT_SETTINGS_FILE = 'projects-root-settings.json';
export const DIALOGUE_WORKSPACE_SETTINGS_FILE = 'dialogue-workspace-settings.json';
export const BUDDY_WORKSPACE_SETTINGS_FILE = 'buddy-workspace-settings.json';

type StorePorts = Pick<Parameters<typeof createOverrideSettingsFile>[0], 'filePath' | 'scopeKey' | 'log'>;
type DirectorySetting = { directory: string | null };
type WorkspaceSetting = DirectorySetting & { previousDirectories: string[] };

function directoryPath(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && !value.includes('\0') && path.isAbsolute(value);
}

const storeOptions = { preserveUnreadableFile: true, logLoadedValue: false, maxBytes: 1024 * 1024 } as const;

export function createProjectsRootStore(ports: StorePorts) {
  return createOverrideSettingsFile<DirectorySetting>({
    ...ports, ...storeOptions, label: 'projects-root', defaults: { directory: null },
    normalize(raw) {
      const directory = isSettingsRecord(raw) ? raw.directory : null;
      return { directory: directoryPath(directory, 32_768) ? path.normalize(directory) : null };
    },
  });
}

export function createWorkspaceDirectoryStore(ports: StorePorts, kind: 'buddy' | 'dialogue') {
  const limit = kind === 'buddy' ? 4096 : 32_768;
  return createOverrideSettingsFile<WorkspaceSetting>({
    ...ports, ...storeOptions, label: kind + '-workspace', defaults: { directory: null, previousDirectories: [] },
    normalize(raw) {
      const { directory, previousDirectories } = isSettingsRecord(raw) ? raw : {};
      return {
        directory: directoryPath(directory, limit) ? path.normalize(directory) : null,
        previousDirectories: Array.isArray(previousDirectories)
          ? [...new Set(previousDirectories.filter(value => directoryPath(value, limit)).map(value => path.normalize(value)))]
          : [],
      };
    },
  });
}

export function writeProjectsRoot(
  store: OverrideSettingsFile<DirectorySetting>, directory: string | null,
) {
  if (directory !== null && !directoryPath(directory, 32_768)) throw new Error('Invalid projects root directory');
  return store.updateAtomic(() => ({ directory }));
}

export function writeWorkspaceDirectory(
  store: OverrideSettingsFile<WorkspaceSetting>, kind: 'buddy' | 'dialogue',
  directory: string | null,
) {
  if (directory !== null && !directoryPath(directory, kind === 'buddy' ? 4096 : 32_768)) {
    throw new Error(`Invalid ${kind} workspace directory`);
  }
  return store.updateAtomic(({ value }) => ({ directory, previousDirectories: history(value, directory) }));
}

function history(value: WorkspaceSetting, directory: string | null): string[] {
  return [...new Set([
    ...value.previousDirectories, ...(value.directory ? [value.directory] : []), ...(directory ? [directory] : []),
  ])];
}

export function commitWorkspaceDirectory(
  store: OverrideSettingsFile<WorkspaceSetting>, directory: string, assertWritable: () => void, prepare: () => void,
) {
  return store.commitAtomic(({ value }) => {
    prepare();
    return { set: { directory, previousDirectories: history(value, directory) } };
  }, { assertWritable });
}

export function resetWorkspaceDirectory(store: OverrideSettingsFile<WorkspaceSetting>, assertWritable: () => void) {
  return store.commitAtomic(({ value }, overrides) => {
    const previousDirectories = history(value, null);
    return { clear: Object.hasOwn(overrides, 'previousDirectories') && !previousDirectories.length
      ? ['directory', 'previousDirectories'] : ['directory'],
    ...(previousDirectories.length ? { set: { previousDirectories } } : {}) };
  }, { assertWritable });
}
