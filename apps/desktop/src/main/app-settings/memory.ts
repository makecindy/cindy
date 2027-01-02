import type { Maker, MakerMemoryManager } from '@cindy/maker-core';
import { z } from 'zod';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { AppSettingsSection, AppSettingsWriteGuard } from './service.js';
import type { MemorySettings, writeMemorySetting } from '../maker-host/memory-settings-store.js';
import type { MemoryChangeParts } from '../maker-ipc/deferredCodexRestart.js';

export type NativeMemoryPatch = Partial<Omit<MemorySettings, 'maker'>>;
interface Deps {
  makerMemory: Pick<MakerMemoryManager, 'isEnabled' | 'enable' | 'disable' | 'syncNativeAgentsOff'>;
  maker: { setAgentMemory(kind: 'claude-code' | 'codex', enabled: boolean): Promise<unknown> };
  writeMemorySetting: typeof writeMemorySetting;
  applyChange<T extends object>(parts: MemoryChangeParts<T>): Promise<T & { codexRestartDeferred: boolean }>;
  invalidateBridge(reason: string): Promise<void>;
}

export async function updateMakerMemorySettings(enabled: boolean, nativePatch: NativeMemoryPatch, deps: Deps, guard?: AppSettingsWriteGuard) {
  const { makerMemory, maker, writeMemorySetting } = deps;
  const wasEnabled = makerMemory.isEnabled();
  let persistedSettings: MemorySettings | null = null;
  return deps.applyChange({
    persist: async () => {
      guard?.assertUnchanged();
      for (const key of ['claudeCode', 'codex'] as const) {
        if (nativePatch[key] !== undefined) writeMemorySetting(key, nativePatch[key]);
      }
      const settingsState = writeMemorySetting('maker', enabled, { preserveDefault: enabled });
      persistedSettings = settingsState.value;
      const result = enabled
        ? await makerMemory.enable({ skipAgentSync: true })
        : await makerMemory.disable();
      if (enabled) {
        await makerMemory.syncNativeAgentsOff(['claude-code']);
      } else if (!settingsState.value.maker) {
        await maker.setAgentMemory('claude-code', settingsState.value.claudeCode);
      }
      return {
        ...result,
        isCustomized: settingsState.isCustomized,
        customizedKeys: settingsState.customizedKeys,
        defaults: settingsState.defaults,
      };
    },
    applyRuntime: async () => {
      if (enabled) {
        await makerMemory.syncNativeAgentsOff(['codex']);
      } else if (persistedSettings && !persistedSettings.maker) {
        await maker.setAgentMemory('codex', persistedSettings.codex);
      }
      if (wasEnabled !== enabled) {
        await deps.invalidateBridge('maker-memory toggle');
      }
    },
  });
}

export async function updateNativeMemorySettings(
  agentKind: 'claude-code' | 'codex',
  enabled: boolean,
  deps: {
    maker: Pick<Maker, 'getAgentMemoryStatus' | 'setAgentMemory'>;
    writeMemorySetting: typeof writeMemorySetting;
    log: { warn(message: string, meta: Record<string, unknown>): void };
  },
  guard?: AppSettingsWriteGuard,
) {
  const { maker, log } = deps;
  const { enabled: wasEnabled } = await maker.getAgentMemoryStatus(agentKind);
  guard?.assertUnchanged();
  const result = await maker.setAgentMemory(agentKind, enabled);
  try {
    guard?.assertUnchanged();
    const { isCustomized, customizedKeys, defaults } =
      deps.writeMemorySetting(agentKind === 'claude-code' ? 'claudeCode' : agentKind, enabled);
    return { ...result, isCustomized, customizedKeys, defaults };
  } catch (error) {
    log.warn('memory:set was not saved; restoring the previous state', {
      agentKind, enabled, wasEnabled, error: error instanceof Error ? error.message : String(error),
    });
    await maker.setAgentMemory(agentKind, wasEnabled).catch(() => {});
    throw error;
  }
}

interface MemorySectionDeps {
  read(): object;
  readState(): { value: MemorySettings };
  isMakerEnabled(): boolean | null;
  updateMaker(enabled: unknown, patch: NativeMemoryPatch, guard?: AppSettingsWriteGuard): Promise<unknown>;
  updateNative(kind: 'claude-code' | 'codex', enabled: unknown, guard?: AppSettingsWriteGuard): Promise<unknown>;
  reset(): Promise<unknown>;
}

export function createMemorySettingsSection(deps: MemorySectionDeps): AppSettingsSection {
  return {
    id: 'memory', title: '记忆开关', description: 'Cindy 记忆和各引擎记忆的开关。恢复默认只恢复开关，不删除已有记忆。',
    effective: 'immediate-or-when-idle',
    schema: z.strictObject({ maker: z.boolean().optional(), claudeCode: z.boolean().optional(),
      codex: z.boolean().optional() }),
    read: () => ({ ...deps.read(), runtime: { maker: deps.isMakerEnabled() } }),
    update: async (patch, guard) => {
      const next = { ...deps.readState().value, ...patch };
      const conflictingFields = (['claudeCode', 'codex'] as const).filter(key => patch[key] !== undefined);
      if (next.maker && conflictingFields.length) return {
        ok: false,
        errorCode: 'MEMORY_SETTINGS_CONFLICT',
        message: 'Cindy 记忆开启时不能修改 Claude Code 或 Codex 原生记忆。请先将 maker 设为 false，再修改这些字段；本次未应用任何字段。',
        conflictingFields,
        requires: { maker: false },
      };
      let result: unknown;
      if (patch.maker !== undefined) {
        const nativePatch: NativeMemoryPatch = {};
        for (const key of ['claudeCode', 'codex'] as const) {
          if (typeof patch[key] === 'boolean') nativePatch[key] = patch[key];
        }
        return deps.updateMaker(patch.maker, nativePatch, guard);
      }
      let firstWrite = guard;
      for (const key of ['claudeCode', 'codex'] as const) {
        if (patch[key] !== undefined) {
          await deps.updateNative(key === 'claudeCode' ? 'claude-code' : key, patch[key], firstWrite);
          firstWrite = undefined;
          if (deps.readState().value[key] !== patch[key]) throwIpcError('INTERNAL', 'memory setting was not persisted');
        }
      }
      return result;
    }, reset: deps.reset,
  };
}
