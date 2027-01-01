import { isBotRotationSettings } from '../../shared/botRotationSettings.js';
import path from 'node:path';
import { parseRemoteWorkerDefault } from '@cindy/maker-shared/orca-team';
import { collaborationSettingsDefaults, notifyBotRotationIntervalChanged, type CollaborationSettings } from '../maker-host/collaborationSettingsCore.js';
import { collaborationPortableOptions, createCollaborationSettingsStore } from '../maker-host/collaborationSettingsStoreCore.js';
import { portableOverrideSettings, type PortableOverrideSettings } from '../maker-host/override-settings-file.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { captureBotResourceRoot } from './botReadStateCore.js';

type Key = keyof CollaborationSettings;
function validate(key: Key, value: unknown, current: CollaborationSettings): CollaborationSettings[Key] {
  if (key === 'botRotation') {
    if (value === null) return undefined;
    if (!isBotRotationSettings(value)) throwIpcError('INVALID_PARAMS', 'Invalid companion rotation limits');
    return value;
  }
  if (key === 'remoteWorkerModel') {
    if (value === null) return undefined;
    const model = parseRemoteWorkerDefault(value);
    if (!model) throwIpcError('INVALID_PARAMS', 'Invalid remote Worker model');
    return model;
  }
  if (typeof value !== 'number' || !Number.isInteger(value)) throwIpcError('INVALID_PARAMS', `${key} must be an integer`);
  const idle = key === 'workerIdleReleaseMinutes';
  if (value < (idle ? 0 : 1) || value > (idle ? 120 : 20)) throwIpcError('INVALID_PARAMS', `${key} out of range`);
  if (key === 'workerSoftLimit' && value > current.workerHardLimit)
    throwIpcError('INVALID_PARAMS', 'workerSoftLimit must be <= workerHardLimit');
  if (key === 'workerHardLimit' && value < current.workerSoftLimit)
    throwIpcError('INVALID_PARAMS', 'workerHardLimit must be >= workerSoftLimit');
  return value;
}

const pendingWrites = new Map<string, Promise<void>>();

async function inWriteOrder<T>(file: string, write: () => Promise<T>): Promise<T> {
  const previous = pendingWrites.get(file);
  const { promise, resolve } = Promise.withResolvers<void>();
  pendingWrites.set(file, promise);
  try {
    if (previous) await previous;
    return await write();
  } finally {
    resolve();
    if (pendingWrites.get(file) === promise) pendingWrites.delete(file);
  }
}

export function createCollaborationSettingsCommands(
  profile: string, log: Parameters<typeof createCollaborationSettingsStore>[1],
) {
  const file = path.join(profile, 'collaboration-settings.json');
  const store = createCollaborationSettingsStore(() => file, log);
  return async (command: 'set' | 'reset', args: readonly unknown[], assertSender: () => void, assertWriteAllowed: () => void,
    assertDelivery: () => void = assertSender) => {
    const pathGuard = captureBotResourceRoot(profile);
    const checkPath = () => {
      pathGuard(file, true);
      pathGuard(file + '.lock', true, true);
    };
    const check = () => {
      assertSender();
      assertWriteAllowed();
      checkPath();
    };
    check();
    return inWriteOrder(file, async () => {
      if (command === 'reset') {
        if (args.length > 0) throwIpcError('INVALID_PARAMS', 'Unexpected reset arguments');
        await store.resetAtomic({ assertWritable: check });
      } else {
        const input = args[0];
        if (args.length !== 1 || !input || typeof input !== 'object' || Array.isArray(input)
          || Object.keys(input).some(key => key !== 'key' && key !== 'value')
          || !('key' in input) || typeof input.key !== 'string'
          || (input.key !== 'botRotation' && input.key !== 'remoteWorkerModel' && !Object.hasOwn(collaborationSettingsDefaults, input.key)) || !('value' in input))
          throwIpcError('INVALID_PARAMS', 'Invalid collaboration setting');
        const key = input.key as Key;
        await store.updateAtomic(current => ({ [key]: validate(key, input.value, current.value) }), { assertWritable: check });
      }
      if (command === 'reset' || (args[0] as { key: string }).key === 'botRotation') {
        notifyBotRotationIntervalChanged(store.read());
      }
      assertDelivery();
      checkPath();
      const { value, isCustomized, customizedKeys, defaults } = store.readState();
      return { ...value, isCustomized, customizedKeys, defaults };
    });
  };
}

function acceptsImport(selected: Record<string, unknown>, customizedHere: Record<string, unknown>): boolean {
  const merged = { ...collaborationSettingsDefaults, ...customizedHere, ...selected } as CollaborationSettings;
  if (merged.workerSoftLimit > merged.workerHardLimit) return false;
  return Object.entries(selected).every(([key, value]) => {
    if (key !== 'remoteWorkerModel' && !Object.hasOwn(collaborationSettingsDefaults, key)) return true;
    try {
      validate(key as Key, value, merged);
      return true;
    } catch {
      return false;
    }
  });
}

export function createCollaborationPortableSettings(
  profile: string, log: Parameters<typeof createCollaborationSettingsStore>[1],
): PortableOverrideSettings {
  const file = path.join(profile, 'collaboration-settings.json');
  const portable = portableOverrideSettings(createCollaborationSettingsStore(() => file, log), collaborationPortableOptions);
  return {
    readCustomized: () => portable.readCustomized(),
    async applyPatch(select, assertWritable, publishLocked) {
      const pathGuard = captureBotResourceRoot(profile);
      const check = () => {
        pathGuard(file, true);
        pathGuard(file + '.lock', true, true);
        assertWritable?.();
      };
      check();
      return inWriteOrder(file, () => {
        check();
        return portable.applyPatch(customizedHere => {
          const selected = select(customizedHere);
          return acceptsImport(selected, customizedHere) ? selected : {};
        }, check, publishLocked);
      });
    },
  };
}
