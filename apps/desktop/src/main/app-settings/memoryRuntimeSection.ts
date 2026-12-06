import { z } from 'zod';
import { registerRuntimeSettingsSection } from './runtime.js';
import { getMemorySettingsConflict, type NativeMemoryPatch } from './memory.js';

type MemorySettingsValue = {
  maker: boolean;
  claudeCode: boolean;
  codex: boolean;
  pi: boolean;
};

export interface MemoryRuntimeSectionDeps {
  maker: { makerMemory?: { isEnabled(): boolean | null } | null };
  readSettings(): { value: MemorySettingsValue };
  readWire(): Record<string, unknown>;
  updateMaker(enabled: boolean, nativePatch: NativeMemoryPatch): Promise<unknown>;
  updateNative(agentKind: 'claude-code' | 'codex' | 'pi', enabled: boolean): Promise<unknown>;
  reset(): Promise<unknown>;
}

/** Register the production memory settings section used by app settings and MCP. */
export function registerMemoryRuntimeSettingsSection(deps: MemoryRuntimeSectionDeps): void {
  registerRuntimeSettingsSection({
    id: 'memory',
    title: '记忆开关',
    description: 'Cindy 记忆和各引擎记忆的开关。恢复默认只恢复开关，不删除已有记忆。',
    effective: 'immediate-or-when-idle',
    schema: z.strictObject({
      maker: z.boolean().optional(),
      claudeCode: z.boolean().optional(),
      codex: z.boolean().optional(),
      pi: z.boolean().optional(),
    }),
    read: () => ({ ...deps.readWire(), runtime: { maker: deps.maker.makerMemory?.isEnabled() ?? null } }),
    update: async patch => {
      const next = { ...deps.readSettings().value, ...patch } as MemorySettingsValue;
      const memoryConflict = getMemorySettingsConflict(next, patch);
      if (memoryConflict) return memoryConflict;
      if (patch.maker !== undefined) {
        const nativePatch: NativeMemoryPatch = {};
        for (const key of ['claudeCode', 'codex', 'pi'] as const) {
          if (typeof patch[key] === 'boolean') nativePatch[key] = patch[key] as boolean;
        }
        return deps.updateMaker(patch.maker as boolean, nativePatch);
      }
      for (const key of ['claudeCode', 'codex', 'pi'] as const) {
        if (patch[key] !== undefined) {
          await deps.updateNative(key === 'claudeCode' ? 'claude-code' : key, patch[key] as boolean);
          if (deps.readSettings().value[key] !== patch[key]) {
            throw new Error('memory setting was not persisted');
          }
        }
      }
      return undefined;
    },
    reset: deps.reset,
  });
}
