import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { MemorySettings } from '../../../desktop/src/main/maker-host/memory-settings-store.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { commitHostMemorySettings, memoryValues, requireHostMemorySettings, type HostMemorySettingsValues, type MemorySettingsRuntime } from '../agent/memory-settings.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from './index.js';

export interface MakerMemorySettingsDeps {
  memorySettings: HostTaskWriteAdmissionDeps & {
    profileDir: string;
    onChanged?(): void;
    getRuntime(): MemorySettingsRuntime | null;
  };
}

const VALUES = {
  maker: 'required', claudeCode: 'required', codex: 'required', pi: 'required',
} as const satisfies ResultFields<HostMemorySettingsValues>;
const STATE = { isCustomized: 'required', customizedKeys: 'required', defaults: 'required' } as const;
const SETTINGS_STATE = { result: { ...VALUES, ...STATE }, 'result.defaults': VALUES };
export const MAKER_MEMORY_SETTINGS_RESULT_FIELDS = {
  'maker:maker-memory:set-enabled': {
    result: { ...STATE, effective: 'required', codexRestartDeferred: 'required' }, 'result.defaults': VALUES,
  },
  'maker:memory:get-settings': { result: { ...VALUES, legacyMigrationPending: 'required' } },
  'maker:memory:get-settings-state': { ...SETTINGS_STATE, result: { ...SETTINGS_STATE.result, legacyMigrationPending: 'required' } },
  'maker:memory:preserve-legacy-maker-disabled': { result: VALUES },
  'maker:memory:reset-settings': {
    result: { ...SETTINGS_STATE.result, codexRestartDeferred: 'required' }, 'result.defaults': VALUES,
  },
  'maker:memory:set': { result: { ...STATE, effective: 'required' }, 'result.defaults': VALUES },
} as const;

export function makerMemorySettingsIpcBindings({ memorySettings: deps }: MakerMemorySettingsDeps): Record<string, HostIpcBinding> {
  // Serialize runtime projection with the next mutation. Waiting here touches no profile files.
  let previous = Promise.resolve();

  function capture(ctx: HostIpcHandlerContext) {
    const ownerId = ctx.owner.dataOwnerId;
    const db = getCurrentDbClientSnapshot();
    const stillCurrent = () => !deps.isOwnerBoundaryPending() &&
      matchesHostIpcOwnerStamp(ctx.owner, deps.readOwnerStamp()) &&
      db === getCurrentDbClientSnapshot() && db?.userId === ownerId;
    if (!ownerId || !stillCurrent()) throwIpcError('OWNER_CHANGED', 'Active memory settings account changed');
    return { ownerId, ownerRoot: ownerScopedPath(deps.profileDir, ownerId), stillCurrent };
  }

  const read = (ctx: HostIpcHandlerContext) => {
    ctx.signal.throwIfAborted();
    const { ownerRoot, ownerId } = capture(ctx);
    // `makerSaved` is an in-process decision detail; the wire contract carries only the values.
    const { makerSaved: _makerSaved, ...settings } = requireHostMemorySettings(ownerRoot, ownerId);
    return settings;
  };

  function write(ctx: HostIpcHandlerContext, change: Parameters<typeof commitHostMemorySettings>[0]['change']) {
    const admission = capture(ctx);
    const guard = captureHostTaskWriteAdmission(deps, ctx);
    const assertWritable = () => {
      guard();
      if (!admission.stillCurrent()) throwIpcError('OWNER_CHANGED', 'Active memory settings database changed');
    };
    const canApplyRuntime = () => {
      if (!admission.stillCurrent()) return false;
      try { deps.assertWritable(); return true; } catch { return false; }
    };
    const captureCodexRuntimeAdmission = () => {
      const generation = deps.profileHoldGeneration();
      return () => deps.profileHoldGeneration() === generation && canApplyRuntime();
    };
    assertWritable();
    const result = previous.then(() => {
      assertWritable();
      return commitHostMemorySettings({ ...admission, change, assertWritable, canApplyRuntime,
        captureCodexRuntimeAdmission, getRuntime: deps.getRuntime })
        .then(result => {
          if (admission.stillCurrent() && result.changed) deps.onChanged?.();
          return result;
        });
    });
    previous = result.then(() => {}, () => {});
    return result;
  }

  return {
    'maker:memory:get-settings': (_args, ctx) => {
      const settings = read(ctx);
      return { ...memoryValues(settings), legacyMigrationPending: settings.legacyMigrationPending };
    },
    'maker:memory:get-settings-state': (_args, ctx) => read(ctx),
    'maker:memory:preserve-legacy-maker-disabled': async ([value, expectedOwner], ctx) => {
      // The window may have collected the marker before receiving an account switch.
      if (expectedOwner !== ctx.owner.dataOwnerId) throwIpcError('OWNER_CHANGED', 'Legacy memory setting belongs to another account');
      const { result } = await write(ctx, { kind: 'migrate', legacyValue: value as boolean | null });
      return memoryValues(result);
    },
    'maker:memory:reset-settings': async (_args, ctx) => {
      const { result, codexRestartDeferred } = await write(ctx, { kind: 'reset' });
      return { ...result, codexRestartDeferred };
    },
    'maker:memory:set': async ([agent, enabled], ctx) => {
      const { result: { isCustomized, customizedKeys, defaults }, effective } =
        await write(ctx, { kind: 'native', agent: agent as 'claude-code' | 'codex' | 'pi', enabled: enabled as boolean });
      return { isCustomized, customizedKeys, defaults, effective };
    },
    'maker:maker-memory:set-enabled': async ([enabled], ctx) => {
      const { result: { isCustomized, customizedKeys, defaults }, codexRestartDeferred } =
        await write(ctx, { kind: 'maker', enabled: enabled as boolean });
      return { isCustomized, customizedKeys, defaults, codexRestartDeferred, effective: 'next-session' };
    },
  };
}
