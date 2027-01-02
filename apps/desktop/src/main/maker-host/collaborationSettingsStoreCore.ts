import { parseRemoteWorkerDefault } from '@cindy/maker-shared/orca-team';
import { validateAdditionalSettingsOverrides } from '../../shared/settingsEditableCatalog.js';
import { collaborationSettingsDefaults, normalizeCollaborationSettings, type CollaborationSettings } from './collaborationSettingsCore.js';
import { createOverrideSettingsFile } from './override-settings-file.js';

export const collaborationPortableOptions = {
  optionalKeys: ['remoteWorkerModel'],
  filter(values: Record<string, unknown>) {
    if ('remoteWorkerModel' in values && !parseRemoteWorkerDefault(values.remoteWorkerModel)) {
      const rest = { ...values };
      delete rest.remoteWorkerModel;
      return rest;
    }
    return values;
  },
} as const;

export function createCollaborationSettingsStore(
  filePath: () => string,
  log: Parameters<typeof createOverrideSettingsFile>[0]['log'],
) {
  return createOverrideSettingsFile<CollaborationSettings>({
    filePath, log, label: 'collaboration',
    defaults: collaborationSettingsDefaults,
    normalize: normalizeCollaborationSettings,
    validateOverrides: raw => validateAdditionalSettingsOverrides('collaboration', raw),
  });
}
