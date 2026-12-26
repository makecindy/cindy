import type { PortableOverrideSettings } from '../../../../desktop/src/main/maker-host/override-settings-file.js';
import {
  commitHostMemorySettings, HOST_MEMORY_PATCH_KEYS, inHostMemorySettingsWriteOrder, requireHostMemorySettings,
  type HostMemoryPatchKey, type MemorySettingsRuntime,
} from '../memory-settings.js';

export interface SetupMemorySettingsPorts {
  ownerRoot: string;
  ownerId: string;
  stillCurrent(): boolean;
  assertWritable(): void;
  canApplyRuntime(): boolean;
  captureCodexRuntimeAdmission(): () => boolean;
  getRuntime(): MemorySettingsRuntime | null;
  onChanged?(): void;
}

function patchValues(values: Record<string, unknown>): Partial<Record<HostMemoryPatchKey, boolean>> {
  const out: Partial<Record<HostMemoryPatchKey, boolean>> = {};
  for (const key of HOST_MEMORY_PATCH_KEYS) {
    const value = values[key];
    if (typeof value === 'boolean') out[key] = value;
  }
  return out;
}

export function createSetupMemorySettings(ports: SetupMemorySettingsPorts): PortableOverrideSettings {
  const customized = () => {
    const current = requireHostMemorySettings(ports.ownerRoot, ports.ownerId);
    const out: Record<string, unknown> = {};
    for (const key of HOST_MEMORY_PATCH_KEYS) {
      if (current.customizedKeys.includes(key)) out[key] = current[key];
    }
    return out;
  };
  return {
    readCustomized: customized,
    async applyPatch(select, assertWritable, publishLocked) {
      const check = () => {
        ports.assertWritable();
        assertWritable?.();
      };
      check();
      return inHostMemorySettingsWriteOrder(ports.ownerRoot, async () => {
        check();
        const values = patchValues(select(customized()));
        if (Object.keys(values).length === 0) return false;
        const { changed } = await commitHostMemorySettings({
          ownerRoot: ports.ownerRoot, ownerId: ports.ownerId, change: { kind: 'patch', values },
          assertWritable: check, stillCurrent: ports.stillCurrent, canApplyRuntime: ports.canApplyRuntime,
          captureCodexRuntimeAdmission: ports.captureCodexRuntimeAdmission, getRuntime: ports.getRuntime, publishLocked,
        });
        if (changed && ports.stillCurrent()) ports.onChanged?.();
        return changed;
      });
    },
  };
}
