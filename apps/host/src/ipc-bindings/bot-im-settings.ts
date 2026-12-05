/**
 * Host handlers for the `bot-im-settings` family:
 * - `local-db:bots:model-chain-settings-{get,set,reset}`
 * - `local-db:bots:read-state:{get,update}`
 * - `maker:im-default-settings:{get,set,reset}`
 *
 * These are the same owner-scoped files the desktop main process uses, reached through the
 * zero-Electron cores (`bot-model-chain-settingsCore`, `botReadStateStoreCore`,
 * `defaultSettingsStoreCore`, `defaultSettingsProjectionCore`). The Host owns the read positions
 * of a window connected in client mode, so a write there must be fenced like any other Host write:
 * profile hold, account boundaries and client disconnects are rechecked immediately before the
 * file is touched, and a write is never replayed by the proxy (registry access: `write`).
 */
import path from 'node:path';

import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { createHostOwnerImDefaultSettingsStore } from '../../../desktop/src/main/im/defaultSettingsStoreCore.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import {
  projectImDefaultSettingsWithPorts,
  type ImDefaultProjectionPorts,
} from '../../../desktop/src/main/im/defaultSettingsProjectionCore.js';
import {
  prepareImDefaultSettingsChangeWith,
  type PreparedImDefaultSettingsChange,
} from '../../../desktop/src/main/im/defaultSettingsPrepareCore.js';
import { parseImDefaultSettingsPatch } from '../../../desktop/src/main/im/parseDefaultSettingsPatch.js';
import { fingerprintImDefaultSettings } from '../../../desktop/src/main/im/shared/channelDefaultRoute.js';
import {
  captureSessionRuntimeControlOwnerEpoch,
  sessionRuntimeControlOwnerEpochMatches,
} from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.js';
import type { createBotModelChainStore } from '../../../desktop/src/main/maker-host/bot-model-chain-settingsCore.js';
import {
  applyBotReadStateUpdateAt,
  loadAcknowledgedBotReadStateAt,
  loadBotReadStateAt,
} from '../../../desktop/src/main/maker-ipc/botReadStateStoreCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { normalizeBotModelChain, type BotModelRoute } from '../../../desktop/src/shared/botModelChain.js';
import { usesAutomaticImModel } from '../../../desktop/src/shared/imAutomaticModel.js';
import {
  type ImDefaultAgentSettings,
  type ImDefaultSettings,
  type ImDefaultSettingsChannel,
} from '../../../desktop/src/shared/imDefaultSettings.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';

/** Owner stamp shape used by the route and by every push that must name its account. */
export interface BotImOwnerStamp {
  readonly dataOwnerId: string | null;
  readonly ownerGeneration: number;
}

export interface BotModelChainWire {
  modelChain: BotModelRoute[];
  isCustomized: boolean;
}

export interface BotReadStateWire {
  ownerId: string | null;
  positions: Record<string, number>;
  acknowledgedPositions: Record<string, number>;
}

export type ImAgentWire = ImDefaultAgentSettings;
export type ImSettingsWire = ImDefaultSettings;

export interface ImDefaultSettingsWire extends ImDefaultSettings {
  automaticModel: boolean;
  isCustomized: boolean;
  customizedKeys: string[];
  defaults: ImDefaultSettings;
}

const MODEL_CHAIN_FIELDS = { modelChain: 'required', isCustomized: 'required' } as const satisfies ResultFields<BotModelChainWire>;
const MODEL_ROUTE_FIELDS = {
  agentDeviceId: 'optional', effort: 'required', fastMode: 'required', harness: 'required',
  model: 'required', modelGroup: 'optional', providerId: 'required',
} as const satisfies ResultFields<BotModelRoute>;
const READ_STATE_FIELDS = {
  acknowledgedPositions: 'required', ownerId: 'required', positions: 'required',
} as const satisfies ResultFields<BotReadStateWire>;
const IM_AGENT_FIELDS = {
  agentDeviceId: 'optional', effort: 'required', model: 'required', providerId: 'required',
} as const satisfies ResultFields<ImAgentWire>;
const IM_AGENTS_FIELDS = {
  'claude-code': 'required', acp: 'optional', codex: 'required', pi: 'required',
} as const satisfies ResultFields<ImSettingsWire['agents']>;
const IM_SETTINGS_FIELDS = {
  agentKind: 'required', agents: 'required', groupPermissionMode: 'required',
  modelGroup: 'optional', permissionMode: 'required',
} as const satisfies ResultFields<ImSettingsWire>;
const IM_WIRE_FIELDS = {
  agentKind: 'required', agents: 'required', automaticModel: 'required',
  customizedKeys: 'required', defaults: 'required', groupPermissionMode: 'required',
  isCustomized: 'required', modelGroup: 'optional', permissionMode: 'required',
} as const satisfies ResultFields<ImDefaultSettingsWire>;

const MODEL_CHAIN_OBJECTS = {
  result: MODEL_CHAIN_FIELDS,
  'result.modelChain[]': MODEL_ROUTE_FIELDS,
} as const;

const IM_OBJECTS = {
  result: IM_WIRE_FIELDS,
  'result.agents': IM_AGENTS_FIELDS,
  'result.agents.acp': IM_AGENT_FIELDS,
  'result.agents.claude-code': IM_AGENT_FIELDS,
  'result.agents.codex': IM_AGENT_FIELDS,
  'result.agents.pi': IM_AGENT_FIELDS,
  'result.defaults': IM_SETTINGS_FIELDS,
  'result.defaults.agents': IM_AGENTS_FIELDS,
  'result.defaults.agents.acp': IM_AGENT_FIELDS,
  'result.defaults.agents.claude-code': IM_AGENT_FIELDS,
  'result.defaults.agents.codex': IM_AGENT_FIELDS,
  'result.defaults.agents.pi': IM_AGENT_FIELDS,
} as const;

export const BOT_IM_SETTINGS_RESULT_FIELDS = {
  'local-db:bots:model-chain-settings-get': MODEL_CHAIN_OBJECTS,
  'local-db:bots:model-chain-settings-reset': MODEL_CHAIN_OBJECTS,
  'local-db:bots:model-chain-settings-set': MODEL_CHAIN_OBJECTS,
  'local-db:bots:read-state:get': { result: READ_STATE_FIELDS },
  'local-db:bots:read-state:update': { result: READ_STATE_FIELDS },
  'maker:im-default-settings:get': IM_OBJECTS,
  'maker:im-default-settings:reset': IM_OBJECTS,
  'maker:im-default-settings:set': IM_OBJECTS,
} as const satisfies HostIpcResultFields;

export interface BotImSettingsDeps {
  /** The Host's single bot model chain store (created in main.ts). */
  readonly getBotModelChain: () => ReturnType<typeof createBotModelChainStore>;
  /** Catalog snapshot and capability probe for the IM defaults projection. */
  readonly getImProjectionPorts: () => Promise<ImDefaultProjectionPorts>;
  /** Blocking legacy-route backfill before an IM default route change is saved. */
  readonly prepareImDefaultSettingsChange: (
    channel: ImDefaultSettingsChannel | undefined,
    options?: { assertWrite?: () => void },
  ) => Promise<PreparedImDefaultSettingsChange | null>;
  readonly isOwnerCurrent: (owner: BotImOwnerStamp) => boolean;
  readonly isOwnerBoundaryPending: () => boolean;
  /** Profile-writability guard (holds the profile for a desktop handover). */
  readonly assertWritable: () => void;
  /**
   * The hold generation at the moment a write started. A write that waited for a lock or a
   * backfill across a whole hold cycle (release -> desktop write -> hold again) must refuse:
   * it was admitted for the profile as it was, not as the desktop left it.
   */
  readonly profileHoldGeneration: () => number;
  /** Host-authoritative stamp captured before a read-state write, reused for its push. */
  readonly capturePushStamp: () => BotImOwnerStamp | undefined;
  readonly broadcastBotReadStateChanged: (payload: BotReadStateWire, ownerStamp: BotImOwnerStamp | undefined) => void;
}

/** Thrown inside the store guards when the account moved while a write was queued. */
class OwnerMovedDuringWrite extends Error {}

function ownerStillCurrent(ctx: HostIpcHandlerContext, deps: BotImSettingsDeps): boolean {
  return !deps.isOwnerBoundaryPending() && deps.isOwnerCurrent(ctx.owner);
}

/**
 * Refuse before touching the profile. A hold/abort is a typed refusal the client can show; an
 * account move returns `undefined` so the route's egress check answers `owner_scope_changed`,
 * which makes the desktop proxy refresh the owner instead of reporting an internal failure.
 */
function assertWritableHere(
  ctx: HostIpcHandlerContext,
  deps: BotImSettingsDeps,
  holdGeneration: number,
): void {
  if (ctx.signal.aborted) throw new Error('request aborted');
  if (!ownerStillCurrent(ctx, deps)) throw new OwnerMovedDuringWrite('owner moved');
  if (deps.profileHoldGeneration() !== holdGeneration) {
    throwIpcError(
      'PRECONDITION_FAILED',
      'profile was handed to the desktop while this write waited; reload the settings and retry',
    );
  }
  deps.assertWritable();
}

/**
 * The same admission for the backfill's own SQL writes. It runs after every await of the
 * backfill and right before each UPDATE, so a hold that starts while the settings save waits
 * cannot leave a follow record behind a refused save.
 */
function prepareWriteGuard(
  ctx: HostIpcHandlerContext,
  deps: BotImSettingsDeps,
  holdGeneration: number,
): () => void {
  return () => assertWritableHere(ctx, deps, holdGeneration);
}

async function guarded<T>(
  ctx: HostIpcHandlerContext,
  deps: BotImSettingsDeps,
  run: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof OwnerMovedDuringWrite) return undefined;
    // The override store also refuses a write whose scope key moved while it queued for the
    // file lock; report it the same way instead of letting it become an internal error.
    if (!ownerStillCurrent(ctx, deps) && error instanceof Error) return undefined;
    throw error;
  }
}

function modelChainWire(state: {
  value: { modelChain: BotModelRoute[] };
  isCustomized: boolean;
}): BotModelChainWire {
  return { modelChain: state.value.modelChain, isCustomized: state.isCustomized };
}

type PreparePorts = Parameters<typeof prepareImDefaultSettingsChangeWith>[0];

/**
 * Bind the shared blocking backfill to this Host process. The Host wires its personal channels
 * (Telegram, Feishu, Discord) into the same shared orchestrator registry, so the live adapter config
 * is what migrates old tasks; the shared core owns the owner-epoch capture and the failure that
 * must abort the save.
 */
export function createHostImDefaultSettingsPrepare(deps: {
  readOrchestratorConfig: PreparePorts['readOrchestratorConfig'];
  getDbClient: PreparePorts['getDbClient'];
  log: PreparePorts['log'];
}): (
  channel: ImDefaultSettingsChannel | undefined,
  options?: { assertWrite?: () => void },
) => Promise<PreparedImDefaultSettingsChange | null> {
  return (channel, options) => prepareImDefaultSettingsChangeWith({
    readOrchestratorConfig: deps.readOrchestratorConfig,
    captureOwnerEpoch: captureSessionRuntimeControlOwnerEpoch,
    ownerEpochMatches: sessionRuntimeControlOwnerEpochMatches,
    getDbClient: deps.getDbClient,
    ...(options?.assertWrite ? { assertWrite: options.assertWrite } : {}),
    log: deps.log,
  }, channel);
}

/** Registry family `bot-im-settings`. */
export function botImSettingsIpcBindings(deps: BotImSettingsDeps): Record<string, HostIpcBinding> {
  const imStore = createHostOwnerImDefaultSettingsStore({
    userDataDir: getUserDataDir,
    scopedFile: () => path.join(ownerScopedUserDataPath(), 'im-default-settings.json'),
    ownerId: () => getActiveDataOwnerPushStamp().dataOwnerId,
  });

  const readStateDir = (): string => ownerScopedUserDataPath();

  const readStateSnapshot = (ctx: HostIpcHandlerContext): BotReadStateWire => {
    const ownerId = ctx.owner.dataOwnerId;
    if (!ownerId || deps.isOwnerBoundaryPending()) {
      return { ownerId: null, positions: {}, acknowledgedPositions: {} };
    }
    const dir = readStateDir();
    return {
      ownerId,
      positions: loadBotReadStateAt(dir),
      acknowledgedPositions: loadAcknowledgedBotReadStateAt(dir),
    };
  };

  /** The wire allows null for "global"; normalize it once, exactly as the desktop parser does. */
  const channelArg = (raw: unknown): ImDefaultSettingsChannel | undefined =>
    (raw ?? undefined) as ImDefaultSettingsChannel | undefined;

  /**
   * Route-change test from one fresh disk snapshot: both sides of the comparison come from the
   * same read, so a concurrent channel edit cannot make a permission-only save look like a
   * route change (and trigger the blocking backfill against an unrelated table).
   */
  const routeChangedByPatch = (
    patch: Parameters<typeof imStore.previewImDefaultSettingsChange>[0],
    channel: ImDefaultSettingsChannel | undefined,
  ): boolean => {
    const { current, next } = imStore.previewImDefaultSettingsChange(patch, channel);
    return fingerprintImDefaultSettings(next) !== fingerprintImDefaultSettings(current);
  };

  const imWire = async (
    channel: ImDefaultSettingsChannel | undefined,
  ): Promise<ImDefaultSettingsWire> => {
    const state = imStore.readImDefaultSettingsState(channel);
    const automaticModel = usesAutomaticImModel(state.value);
    const value = await projectImDefaultSettingsWithPorts(state.value, channel, await deps.getImProjectionPorts());
    return {
      ...value,
      automaticModel,
      isCustomized: state.isCustomized,
      customizedKeys: state.customizedKeys,
      defaults: state.defaults,
    };
  };

  /**
   * The backfill runs before the save and may span several awaits. A failed backfill must block
   * the save (old tasks would lose their follow record); an account that moved underneath it is
   * reported as an owner change so the window refreshes and retries under the new account.
   */
  const prepareBeforeSave = async (
    ctx: HostIpcHandlerContext,
    channel: ImDefaultSettingsChannel | undefined,
    holdGeneration: number,
  ): Promise<PreparedImDefaultSettingsChange | null | false> => {
    try {
      return await deps.prepareImDefaultSettingsChange(channel, {
        assertWrite: prepareWriteGuard(ctx, deps, holdGeneration),
      });
    } catch (error) {
      if (!ownerStillCurrent(ctx, deps)) return false;
      if (ctx.signal.aborted) throw new Error('request aborted');
      if (error instanceof OwnerMovedDuringWrite) return false;
      // A guard refusal (desktop hold, crossed hold cycle) keeps its typed reply; only an
      // untyped backfill failure becomes the save refusal the window already shows.
      if (isIpcError(error)) throw error;
      throwIpcError(
        'INTERNAL',
        '渠道默认未保存：旧任务的跟随记录补全失败，请重试（' + (error instanceof Error ? error.message : String(error)) + '）',
      );
    }
  };

  return {
    'local-db:bots:model-chain-settings-get': async (_args, ctx) =>
      guarded(ctx, deps, async () => modelChainWire(await deps.getBotModelChain().readBotModelChainSettingsState())),

    'local-db:bots:model-chain-settings-set': async ([raw], ctx) => {
      const holdGeneration = deps.profileHoldGeneration();
      const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
      return guarded(ctx, deps, async () => {
        // The desktop normalizes the submitted routes; an edit that leaves no usable route is
        // rejected as invalid input rather than surfacing a store exception as INTERNAL.
        if (normalizeBotModelChain(body.modelChain).length === 0) {
          throwIpcError('INVALID_PARAMS', 'partner model chain must contain at least one usable route');
        }
        return modelChainWire(await deps.getBotModelChain().writeBotModelChainSettings(body.modelChain, {
          assertWritable: () => assertWritableHere(ctx, deps, holdGeneration),
        }));
      });
    },

    'local-db:bots:model-chain-settings-reset': async (_args, ctx) => {
      const holdGeneration = deps.profileHoldGeneration();
      return guarded(ctx, deps, async () => modelChainWire(
        await deps.getBotModelChain().resetBotModelChainSettings({
          assertWritable: () => assertWritableHere(ctx, deps, holdGeneration),
        }),
      ));
    },

    'local-db:bots:read-state:get': async (_args, ctx) => {
      if (ctx.signal.aborted) throw new Error('request aborted');
      return readStateSnapshot(ctx);
    },

    'local-db:bots:read-state:update': async ([raw], ctx) => {
      const holdGeneration = deps.profileHoldGeneration();
      const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
      // A window that has not caught up with the account switch reads the current ledger and
      // writes nothing, exactly as the embedded handler does.
      const before = readStateSnapshot(ctx);
      if (typeof body.ownerId !== 'string' || !before.ownerId || body.ownerId !== before.ownerId) return before;
      try {
        assertWritableHere(ctx, deps, holdGeneration);
      } catch (error) {
        if (error instanceof OwnerMovedDuringWrite) return before;
        throw error;
      }
      const stamp = deps.capturePushStamp();
      // A damaged or unreadable ledger makes this throw before any write; the caller then keeps
      // the original file and no window is woken.
      const changed = applyBotReadStateUpdateAt(readStateDir(), body);
      const next = readStateSnapshot(ctx);
      // A repeat mark, an existing seed or an empty prune changes nothing; windows already
      // re-read on mount, so only a real change may wake every window.
      if (changed.length > 0 && ownerStillCurrent(ctx, deps)) deps.broadcastBotReadStateChanged(next, stamp);
      return next;
    },

    'maker:im-default-settings:get': async ([rawChannel], ctx) =>
      guarded(ctx, deps, async () => imWire(channelArg(rawChannel))),

    'maker:im-default-settings:set': async ([raw, rawChannel], ctx) => {
      const holdGeneration = deps.profileHoldGeneration();
      return guarded(ctx, deps, async () => {
        const channel = channelArg(rawChannel);
        const patch = parseImDefaultSettingsPatch(raw);
        // Only an actual route change needs the blocking backfill (PR #5155 P2): a permission-only
        // save must not be held hostage by an unrelated provider-catalog failure.
        const routeDefaultChanged = routeChangedByPatch(patch, channel);
        let prepared: PreparedImDefaultSettingsChange | null = null;
        if (routeDefaultChanged) {
          const result = await prepareBeforeSave(ctx, channel, holdGeneration);
          if (result === false) return undefined;
          prepared = result;
        }
        assertWritableHere(ctx, deps, holdGeneration);
        // The backfill crossed awaits; the account and the exact database it wrote through must
        // still be the ones this save commits against, right now and inside the file lock.
        prepared?.assertStillCurrent();
        imStore.prepareWrite(prepareWriteGuard(ctx, deps, holdGeneration));
        // The lock re-reads the on-disk document and merges this patch into the current channel:
        // a desktop write during the backfill (Slack, say) survives a queued Discord save.
        await imStore.writeImDefaultSettingsPatchAtomic(patch, channel, {
          assertWritable: () => { assertWritableHere(ctx, deps, holdGeneration); prepared?.assertStillCurrent(); },
        });
        return imWire(channel);
      });
    },

    'maker:im-default-settings:reset': async ([rawChannel], ctx) => {
      const holdGeneration = deps.profileHoldGeneration();
      return guarded(ctx, deps, async () => {
        const channel = channelArg(rawChannel);
        const { current, next } = imStore.previewImDefaultSettingsReset(channel);
        const routeDefaultChanged = fingerprintImDefaultSettings(next) !== fingerprintImDefaultSettings(current);
        let prepared: PreparedImDefaultSettingsChange | null = null;
        if (routeDefaultChanged) {
          const result = await prepareBeforeSave(ctx, channel, holdGeneration);
          if (result === false) return undefined;
          prepared = result;
        }
        assertWritableHere(ctx, deps, holdGeneration);
        prepared?.assertStillCurrent();
        imStore.prepareWrite(prepareWriteGuard(ctx, deps, holdGeneration));
        await imStore.resetImDefaultSettingsAtomic(channel, {
          assertWritable: () => { assertWritableHere(ctx, deps, holdGeneration); prepared?.assertStillCurrent(); },
        });
        return imWire(channel);
      });
    },
  };
}
