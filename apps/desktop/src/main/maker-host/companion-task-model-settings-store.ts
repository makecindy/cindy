import fs from 'node:fs';
import path from 'node:path';
import { companionTaskModelSchema, type CompanionTaskModel } from '../../shared/companionTaskModelSettings.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { createOverrideSettingsFile } from './override-settings-file.js';
import { renameSyncWithRetry } from '../utils/atomicWriteFile.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';

const FILE_NAME = 'companion-task-model.json';
const MAX_BYTES = 4096;

function parsePreference(raw: unknown): { route: CompanionTaskModel | null } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid companion task preference.');
  return { route: companionTaskModelSchema.parse(('route' in raw ? raw.route : null) ?? null) };
}

const store = createOverrideSettingsFile<{ route: CompanionTaskModel | null }>({
  filePath: () => ownerScopedUserDataPath(FILE_NAME),
  scopeKey: activeOwnerScopeKey,
  defaults: { route: null },
  normalize: parsePreference,
  logLoadedValue: false,
  logReadErrorDetails: false,
  maxBytes: MAX_BYTES,
  preserveUnreadableFile: true,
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

export async function recoverCompanionTaskModel(assertWritable: () => void): Promise<CompanionTaskModel | null> {
  const file = ownerScopedUserDataPath(FILE_NAME);
  const state = await store.updateAtomic(() => null, {
    assertWritable,
    prepareLockedWrite: () => {
      let bytes: Buffer | null;
      try {
        bytes = readBoundedFileNoFollowSync(file, MAX_BYTES);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      if (bytes === null) throw new Error('Companion task preference cannot be recovered automatically.');
      try {
        parsePreference(JSON.parse(bytes.toString('utf8')));
        return; // Another window or an external edit may already have repaired the file.
      } catch {
        // Archive the original bytes, not a normalized replacement.
      }
      const backup = fs.mkdtempSync(`${file}.corrupt-`);
      renameSyncWithRetry(file, path.join(backup, FILE_NAME), true);
    },
  });
  assertWritable();
  return state.route;
}
