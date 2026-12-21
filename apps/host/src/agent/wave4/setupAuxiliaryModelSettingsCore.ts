import type { LockedPublication, PortableOverrideSettings } from '../../../../desktop/src/main/maker-host/override-settings-file.js';

export interface SetupAuxiliaryModelSettingsPorts {
  readState(): { customizedKeys: readonly string[]; value: { models: readonly string[] } };
  importSettings(models: unknown, guard: { assertWritable(): void; publishLocked?: LockedPublication }): Promise<boolean>;
}

export function createSetupAuxiliaryModelSettings(ports: SetupAuxiliaryModelSettingsPorts): PortableOverrideSettings {
  const customized = (): Record<string, unknown> => {
    const state = ports.readState();
    return state.customizedKeys.includes('models') && state.value.models.length > 0 ? { models: [...state.value.models] } : {};
  };
  return {
    readCustomized: customized,
    async applyPatch(select, assertWritable, publishLocked) {
      const values = select(customized());
      if (!Object.hasOwn(values, 'models')) return false;
      return ports.importSettings(values.models, { assertWritable: () => assertWritable?.(), publishLocked });
    },
  };
}
