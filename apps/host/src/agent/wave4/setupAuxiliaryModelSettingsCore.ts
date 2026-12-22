import type { AuxiliaryModelImportState } from '../../../../desktop/src/main/maker-ipc/auxiliaryModelSettingsCore.js';
import type { LockedPublication, PortableOverrideSettings } from '../../../../desktop/src/main/maker-host/override-settings-file.js';

export interface SetupAuxiliaryModelSettingsPorts {
  readState(): AuxiliaryModelImportState;
  importSettings(
    select: (current: AuxiliaryModelImportState) => unknown,
    guard: { assertWritable(): void; publishLocked?: LockedPublication },
  ): Promise<boolean>;
}

export function createSetupAuxiliaryModelSettings(ports: SetupAuxiliaryModelSettingsPorts): PortableOverrideSettings {
  const customizedOf = (state: AuxiliaryModelImportState): Record<string, unknown> =>
    state.customizedKeys.includes('models') && state.value.models.length > 0 ? { models: [...state.value.models] } : {};
  return {
    readCustomized: () => customizedOf(ports.readState()),
    applyPatch(select, assertWritable, publishLocked) {
      return ports.importSettings((current) => {
        const values = select(customizedOf(current));
        return Object.hasOwn(values, 'models') ? values.models : undefined;
      }, { assertWritable: () => assertWritable?.(), publishLocked });
    },
  };
}
