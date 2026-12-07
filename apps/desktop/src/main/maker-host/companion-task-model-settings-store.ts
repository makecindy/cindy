import { companionTaskModelSchema, type CompanionTaskModel } from '../../shared/companionTaskModelSettings.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { createOverrideSettingsFile } from './override-settings-file.js';

const store = createOverrideSettingsFile<{ route: CompanionTaskModel | null }>({
  filePath: () => ownerScopedUserDataPath('companion-task-model.json'),
  scopeKey: activeOwnerScopeKey,
  defaults: { route: null },
  normalize: raw => ({ route: companionTaskModelSchema.parse((raw as { route?: unknown } | null)?.route ?? null) }),
  logLoadedValue: false,
  logReadErrorDetails: false,
  maxBytes: 4096,
  preserveUnreadableFile: 'until-write',
  log: desktopMakerLogger.child('companion-task-model-settings'),
  label: 'companion task model',
});

export function readCompanionTaskModel(): CompanionTaskModel | null {
  store.invalidateIfChanged();
  const { route } = store.read();
  if (store.isUnreadable()) throw new Error('Companion task model settings could not be read.');
  return route;
}

export async function writeCompanionTaskModel(route: CompanionTaskModel | null, assertWritable: () => void): Promise<CompanionTaskModel | null> {
  await store.writePatchAtomic({ route }, { assertWritable });
  assertWritable();
  return readCompanionTaskModel();
}
