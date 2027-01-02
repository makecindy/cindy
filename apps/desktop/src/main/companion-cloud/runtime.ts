import type { DeliverToCanonical } from './directRoom.js';
import { randomUUID } from 'node:crypto';
import {
  COMPANION_CLOUD_LEGACY_SKILL_MAX_BODY_BYTES, COMPANION_CLOUD_REMOTE_HAND_OVER_VERSION, COMPANION_CLOUD_SKILL_SOURCE_VERSION,
  COMPANION_CLOUD_STORE_READ_VERSION, COMPANION_CLOUD_TEAMMATE_PROJECT_VERSION, type CompanionOversizedSkill,
  isCloudDeviceId,
} from '@cindy/device-link';
import { parseBotSkillFile } from '../maker-ipc/botSkillStore.js';
import { tryBeginSessionWrite } from '../maker-ipc/clearSessionBoundary.js';
import { correctedProfile, profileRepairFields, profileRepairVersion, CompanionProfileRepairError, type ProfileCorrection } from './profileRepair.js';
import type {
  CompanionProfileConfigResult,
  CompanionProfileRepairRequest,
  CompanionProfileRepairField,
  CompanionProfileRepairResult,
  CompanionCindyCopy,
  CompanionDeleteOptions,
  CompanionDeletionDisposition,
  CompanionCloudActionResult,
  CompanionCloudSyncOptions,
  CompanionHomeChoices,
  CompanionLocalOnly,
  CompanionSwitchOptions,
  CompanionTakeOverOptions,
  CompanionTranscriptPage,
  CompanionTransferTarget,
} from '../../shared/companionCloud.js';
import type { DeviceLinkDeviceView } from '../../shared/deviceLinkIpc.js';
import { BotProfileSourceTooLong, type BotProfileSourceFailure } from '../../shared/botProfileSources.js';
import type { CompanionCloudSyncSetting } from '../../shared/companionCloudSync.js';
import { clearCompanionRoom, clearCompanionValues } from './localOnly.js';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import type { CompanionHomeRegistry } from './homes.js';
import type { CompanionArrivalNotice } from './capabilities.js';
import { assertCompanionIdentity, CompanionIdentityConflict, CompanionRestoreBlockedError, materializeCompanion, rebuildPending, type CompanionHistoryAttachment, type CompanionMaterializeHost, type CompanionMaterializeResult, type CompanionRoomDownload, type CompanionWriteFence } from './materialize.js';
import { COMPANION_HISTORY_CLIENT_PREFIX, createCompanionMirror, type CompanionMediaUpload, type CompanionMirrorAttachment, type CompanionMirrorCursor, type CompanionMirrorRow } from './mirror.js';
import { COMPANION_HOT_WINDOW_PRUNE_INITIAL_DELAY_MS, COMPANION_HOT_WINDOW_PRUNE_INTERVAL_MS, logHotWindowPruneError, pruneCompanionHotWindowTick, type CompanionHotWindowPruneTickResult } from './hotWindowPrune.js';
import type { PruneCompanionHotWindowArgs, PruneCompanionHotWindowResult } from '../localDb/worker/opHandlers/companionHotWindowPruneTx.js';
import {
  createRoomScanFailureReporter,
  readCompanionRoomHistory,
  readRoomMessage,
  readTranscriptPage,
  roomMessageView,
  searchCompanionRooms,
  type CompanionRoomHistoryResult,
  type CompanionRoomSearchFilter,
  type CompanionRoomSearchResult,
} from './room.js';
import { resolveCompanionSkillFiles } from './skillFiles.js';
import { isCindyCompanion, readProfileSnapshot } from './merge.js';
import { CLOUD_HISTORY_INCREMENTAL_OVERLAP_MS, hasLocalCloudMessage, importCloudHistoryDetailed, importCloudHistoryMessages, removedCloudHistoryIds } from './materialize.js';
import type { CompanionBotState, CompanionCloudState } from './state.js';
import { chatRejection, errorCode, isCompanionModelUnavailableError, isUnreachable, structuredErrorCode, withCompanionRequestGuard, type CompanionApi, type CompanionLog } from './types.js';
import { buildCompanionProfileConfigSnapshot } from './profileConfigSnapshot.js';
import { createCompanionStore, readCompanionKeyVersions, readCompanionRestoreValue, readCompanionRowsWithVersions, readPreference, type CompanionCloudKeyVersion, type CompanionRow, type CompanionStoreTransfer } from './store.js';
import { COMPANION_PROFILE_KEY, COMPANION_READ_INCOMPLETE, COMPANION_SESSION_CLEAR_KEY, COMPANION_SKILL_FILES_PREFIX, COMPANION_SKILL_PREFIX, COMPANION_VALUE_TOO_LARGE, canonicalJson, createCompanionUploader, isCompanionProfileSnapshot, parseCompanionSessionClear, type CompanionPreferenceValue } from './uploader.js';

export interface CompanionCloudHost {
  deferRetirement?: (botId: string, options: { keepLocalProject?: boolean; expectedActorId?: string }) => void;
  retireLocalCopy?: (botId: string, current: () => boolean) => Promise<void>;
  removeRetiredCompanion?: (
    botId: string,
    disposition: CompanionDeletionDisposition,
    assertCurrent: () => void,
  ) => Promise<void>;
  homes: CompanionHomeRegistry;
  openState: (endpoint: string, humanActorId: string, current: () => boolean) => CompanionCloudState;
  readValues: (botId: string, scope?: 'skills') => Promise<CompanionPreferenceValue[]>;
  hasProjectAutomations?: (botId: string) => Promise<boolean>;
  hasLocalData?: (botId: string) => Promise<boolean>;
  replyAttachments?: (botId: string, sessionId: string, row: CompanionMirrorRow, text: string, unavailable: (name: string) => void) => Promise<CompanionMirrorAttachment[]>;
  canonicalSession: (botId: string) => Promise<string | null>;
  rowsAfter: (sessionId: string, cursor: CompanionMirrorCursor, limit: number) => Promise<CompanionMirrorRow[]>;
  latestRows: (sessionId: string, limit: number, options?: { excludeClientIdPrefix?: string }) => Promise<CompanionMirrorRow[]>;
  pruneHotWindowBatch?: (args: PruneCompanionHotWindowArgs) => Promise<PruneCompanionHotWindowResult>;
  deliverToCanonical: DeliverToCanonical;
  onLocalChange?: (listener: (botId: string) => void) => () => void;
  materializer?: Omit<CompanionMaterializeHost, 'latestRows'>;
  repairProfileSources?: (botId: string, fields: CompanionProfileRepairField[], values: ProfileCorrection['values'], fence: CompanionWriteFence) => Promise<void>;
  upgradeArrived?: (botId: string) => Promise<void>;
  listDevices?: () => Promise<DeviceLinkDeviceView[]>;
  probeCompanionCloud?: (deviceId: string) => Promise<boolean>;
  receiveCompanionVersion?: (deviceId: string) => Promise<number>;
  homeLink?: {
    version: (deviceId: string) => Promise<number>;
    receiveVersion?: (deviceId: string) => Promise<number>;
    targets: (deviceId: string, botId?: string) => Promise<CompanionTransferTarget[]>;
    handOver?: (deviceId: string, botId: string, targetDeviceId: string, options?: CompanionSwitchOptions) => Promise<CompanionCloudActionResult>;
    flush?: (deviceId: string, botId: string) => Promise<CompanionCloudActionResult>;
  };
  stopBotTurns?: (botId: string) => Promise<void>;
  isBotBusy?: (botId: string) => Promise<boolean>;
  installationId?: () => string;
  shadows?: { read: () => string[]; write: (ids: string[]) => void };
  readCloudSync?: () => Promise<Map<string, CompanionCloudSyncSetting>>;
  writeCloudSync?: (
    botId: string,
    enabled: boolean,
    at: number | undefined,
    assertCurrent: () => void,
    options?: { restoreSince?: boolean },
  ) => Promise<void>;
}

export interface CompanionCloudBot { botId: string; actorId: string; name: string }
export interface CompanionRuntimeActor {
  id: string; kind: string; externalId: string; name: string; avatar?: string | null; avatarSource?: string | null; homeDeviceId?: string | null;
  disabled?: boolean;
  deleteDisposition?: CompanionDeletionDisposition | null;
}

export interface CompanionCloudRuntime {
  readonly state: CompanionCloudState;
  kickUploads: (botId?: string) => void;
  kickMirror: (botId?: string) => void;
  roomIdFor: (botId: string) => string | null;
  isDirectRoom: (roomId: string) => boolean;
  searchOtherRooms: (query: string, options: { teammateId?: string; excludeBotId?: string; includeLocalPruned?: boolean; includeAllLocal?: boolean; timeoutMs?: number; filter?: CompanionRoomSearchFilter }) => Promise<CompanionRoomSearchResult>;
  searchOwnRoom: (botId: string, query: string, filter?: CompanionRoomSearchFilter, options?: { timeoutMs?: number }) => Promise<CompanionRoomSearchResult | null>;
  searchLocalRooms: (botIds: readonly string[], query: string, options?: { filter?: CompanionRoomSearchFilter; timeoutMs?: number }) => Promise<CompanionRoomSearchResult>;
  readOwnRoomHistory: (botId: string, before?: string) => Promise<CompanionRoomHistoryResult | null>;
  syncNow: () => Promise<void>;
  pruneHotWindowNow: () => Promise<CompanionHotWindowPruneTickResult>;
  reconcile: (localProfiles: Array<{ id: string; status: string }>) => Promise<void>;
  takeOver: (
    botId: string,
    options?: CompanionTakeOverOptions | (ProfileCorrection & { actorId: string; home: string | null }),
  ) => Promise<CompanionCloudActionResult>;
  deleteCompanion: (botId: string, options?: CompanionDeleteOptions) => Promise<CompanionCloudActionResult>;
  repairProfile: (botId: string, request: CompanionProfileRepairRequest) => Promise<CompanionProfileRepairResult>;
  transfer: (botId: string, targetDeviceId: string, options?: CompanionSwitchOptions) => Promise<CompanionCloudActionResult>;
  transferTargets: (botId?: string) => Promise<CompanionTransferTarget[]>;
  homeChoices: (botId: string, includeProjectNotice?: boolean) => Promise<CompanionHomeChoices>;
  switchHome: (botId: string, targetDeviceId: string, options?: CompanionSwitchOptions) => Promise<CompanionCloudActionResult>;
  transcript: (botId: string, before?: string, assertWritable?: () => void) => Promise<CompanionTranscriptPage>;
  profileConfigSnapshot: (botId: string) => Promise<CompanionProfileConfigResult>;
  receivePrivateReport: (botId: string, reportId?: string) => Promise<boolean>;
  cindyCopies: () => Promise<CompanionCindyCopy[]>;
  flushHere: (botId: string) => Promise<CompanionCloudActionResult>;
  arrivalNotices: (botId: string) => CompanionArrivalNotice[];
  profileFailure: (botId: string) => BotProfileSourceFailure | undefined;
  needsModelSetup: (botId: string) => boolean;
  localPrunedBefore: (botId: string) => number | undefined;
  dismissArrivalNotices: (botId: string) => void;
  attachment: (botId: string, mediaId: string, assertWritable?: () => void) => Promise<CompanionHistoryAttachment>;
  retire: (botId: string, options?: CompanionDeleteOptions & { expectedActorId?: string }) => Promise<void>;
  retireHere: (botId: string, expectedActorId: string, options?: CompanionDeleteOptions) => Promise<boolean>;
  isShadowed: (botId: string) => boolean;
  installConfirmed: (botId: string, actorId?: string) => boolean;
  waitForInstallCheck: (botId: string, actorId: string) => Promise<void>;
  shadowIds: () => string[];
  setCloudSync: (botId: string, enabled: boolean, options?: CompanionCloudSyncOptions) => Promise<CompanionCloudActionResult>;
  localOnly: () => CompanionLocalOnly[];
  isLocalOnly: (botId: string) => boolean;
  dispose: () => void;
}

export const COMPANION_INSTALL_KEY = 'companion.install.v1';
const INSTALL_RECHECK_MS = 2 * 60_000;

const companionDeletionKey = (actorId: string) => `companion.deleted.v2:${actorId}`;
const legacyCompanionDeletionKey = (actorId: string) => `companion.deleted.v1:${actorId}`;
const companionDeletionDispositionKey = (actorId: string) => `companion.deletion-disposition.v1:${actorId}`;

function parseDeletionDisposition(value: unknown): CompanionDeletionDisposition | null {
  if (value === 'purge' || value === 'keep_project') return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as { disposition?: unknown; keepLocalProject?: unknown };
  if (record.disposition === 'purge' || record.disposition === 'keep_project') return record.disposition;
  if (typeof record.keepLocalProject === 'boolean') return record.keepLocalProject ? 'keep_project' : 'purge';
  return null;
}

function parseDeletionMarker(value: unknown, actorId: string): { actorId: string; disposition: CompanionDeletionDisposition } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as { actorId?: unknown; disposition?: unknown };
  const disposition = record.disposition;
  return record.actorId === actorId && (disposition === 'purge' || disposition === 'keep_project')
    ? { actorId, disposition }
    : null;
}

export async function readCompanionDeletionMarker(
  api: CompanionApi,
  actorId: string,
  hintDisposition?: CompanionDeletionDisposition | null,
): Promise<{ actorId: string; disposition: CompanionDeletionDisposition } | null> {
  if (hintDisposition === 'purge' || hintDisposition === 'keep_project') {
    return { actorId, disposition: hintDisposition };
  }
  const current = (await readPreference(api, undefined, companionDeletionKey(actorId)))?.value;
  if (current !== undefined) return parseDeletionMarker(current, actorId);
  const legacy = (await readPreference(api, undefined, legacyCompanionDeletionKey(actorId)))?.value;
  if (legacy === actorId) {
    const row = await readPreference(api, undefined, companionDeletionDispositionKey(actorId));
    const disposition = parseDeletionDisposition(row?.value);
    return disposition ? { actorId, disposition } : null;
  }
  if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
    const record = legacy as { actorId?: unknown };
    const disposition = parseDeletionDisposition(record);
    if (disposition && (record.actorId === actorId || record.actorId === undefined)) return { actorId, disposition };
  }
  return null;
}

export async function writeCompanionDeletionMarker(
  api: CompanionApi,
  actorId: string,
  disposition: CompanionDeletionDisposition,
): Promise<void> {
  const key = companionDeletionKey(actorId);
  await api('/preferences', 'POST', {
    operationId: key, key, expectedRevision: 0, value: { actorId, disposition },
  }).catch(async error => {
    if (!chatRejection(error, 409, 'REVISION_CONFLICT')) throw error;
    const current = (await readPreference(api, undefined, key))?.value;
    if (parseDeletionMarker(current, actorId)?.disposition !== disposition) throw error;
  });
}

type TakeOverFailureStage = 'actor-lookup' | 'profile-check' | 'home-cas' | 'local-demotion' | 'install-claim' | 'local-restore';

let active: CompanionCloudRuntime | null = null;
export function activeCompanionCloud(): CompanionCloudRuntime | null { return active; }

type Only = Set<string> | null | undefined;
const union = (left: Only, right: Set<string> | null): Only =>
  left === null || right === null ? null : new Set([...(left ?? []), ...right]);

export { isUnreachable };

class SkillTargetOutdated extends Error {
  constructor(readonly skill: CompanionOversizedSkill) { super('SKILL_TARGET_OUTDATED'); }
}

function checkLegacySkillSizes(values: CompanionPreferenceValue[]): void {
  for (const { key, value } of values) {
    if (!key.startsWith(COMPANION_SKILL_PREFIX)) continue;
    const content = (value as { content?: unknown } | null)?.content;
    if (typeof content !== 'string') continue;
    const bodyBytes = Buffer.byteLength(parseBotSkillFile(content).body, 'utf8');
    if (bodyBytes > COMPANION_CLOUD_LEGACY_SKILL_MAX_BODY_BYTES) {
      throw new SkillTargetOutdated({ slug: key.slice(COMPANION_SKILL_PREFIX.length), bodyBytes });
    }
  }
}

function actionFailure(error: unknown, fallback: 'FAILED' | 'OFFLINE' = 'FAILED'): CompanionCloudActionResult {
  if (error instanceof Error && 'code' in error && error.code === 'REMOTE_RESULT_UNKNOWN') {
    return { ok: false, code: 'REMOTE_RESULT_UNKNOWN' };
  }
  if (error instanceof CompanionProfileRepairError) return { ok: false, code: 'FAILED', profileRepairError: error.reason };
  if (error instanceof BotProfileSourceTooLong) return { ok: false, code: 'FAILED', profileFailure: error.failure };
  if (error instanceof CompanionIdentityConflict) return { ok: false, code: 'LOCAL_CINDY_CONFLICT' };
  if (error instanceof Error && error.message === 'PROFILE_SNAPSHOT_MISSING') return { ok: false, code: 'PROFILE_SNAPSHOT_MISSING' };
  if (isCompanionModelUnavailableError(error)) return { ok: false, code: 'MODEL_UNAVAILABLE' };
  const conflict = chatRejection(error, 409, 'HOME_DEVICE_CONFLICT');
  if (conflict) return { ok: false, code: 'HOME_CONFLICT', homeDeviceId: typeof conflict.homeDeviceId === 'string' ? conflict.homeDeviceId : null };
  return { ok: false, code: isUnreachable(error) ? 'OFFLINE' : fallback };
}

const AUTO_RETRY_MS = 60_000;
const PROFILE_CACHE_MS = 5 * 60_000;

export const COMPANION_BUSY_WAIT_MS = 4 * 60_000;
const COMPANION_STOP_SETTLE_MS = 30_000;
const BUSY_POLL_MS = 2_000;

export function hasProfileSnapshot(rows: unknown): boolean {
  const row = (Array.isArray(rows) ? rows : []).find((candidate: { key?: unknown }) => candidate?.key === COMPANION_PROFILE_KEY) as { value?: unknown } | undefined;
  return isCompanionProfileSnapshot(row?.value);
}

export function isCompanionTransferTarget(device: DeviceLinkDeviceView): boolean {
  return device.online && device.remoteControlEnabled && device.controlEnabled && !device.isSelf && !isMobilePlatform(device.platform);
}

export function startCompanionCloud(input: {
  api: CompanionApi;
  backgroundIdentity?: { api: CompanionApi; isDeferred: (error: unknown) => boolean };
  backgroundMirror?: { api: CompanionApi; check: () => void };
  host: CompanionCloudHost;
  endpoint: string;
  humanActorId: string;
  selfDeviceId?: string;
  current: () => boolean;
  assertWriteAccess?: () => void;
  transcriptPage?: (roomId: string, actorId: string, before: string | undefined, refresh: boolean) => Promise<CompanionTranscriptPage>;
  invalidateTranscript?: (roomId: string) => void;
  bots: () => CompanionCloudBot[];
  paused?: (botId: string) => boolean;
  actors?: () => CompanionRuntimeActor[];
  refresh?: () => Promise<void>;
  refreshForeground?: () => Promise<void>;
  publish?: () => void;
  onShadowChanged?: () => void;
  syncProfile?: (botId: string) => Promise<void>;
  drainActorRegistration?: () => Promise<void>;
  media?: { upload: CompanionMediaUpload; download: CompanionRoomDownload };
  store?: { enabled: () => boolean; transfer?: CompanionStoreTransfer };
  deleteDisposition?: () => boolean;
  log?: CompanionLog;
  uploadIntervalMs?: number;
  onRetiredCopy?: (actor: CompanionRuntimeActor) => void;
  cloudSync?: {
    read: (botId: string) => CompanionCloudSyncSetting;
    set: (botId: string, setting: CompanionCloudSyncSetting) => void;
    offIds: () => string[];
    settling?: () => Promise<void> | undefined;
  };
  mirrorIntervalMs?: number;
  hotWindowPruneIntervalMs?: number;
  hotWindowPruneInitialDelayMs?: number;
  initialKick?: boolean;
}): CompanionCloudRuntime {
  const backgroundIdentityApi = input.backgroundIdentity?.api ?? input.api;
  const refreshForeground = input.refreshForeground ?? input.refresh;
  const state = input.host.openState(input.endpoint, input.humanActorId, () => {
    input.assertWriteAccess?.();
    return input.current();
  });
  const roomName = (botId: string) => input.bots().find(bot => bot.botId === botId)?.name ?? '';
  const store = input.store ? createCompanionStore(input.api, input.store) : undefined;
  function waitCloudSyncSettled(): Promise<void> | undefined {
    if (!input.cloudSync?.settling?.()) return undefined;
    return (async () => {
      for (let pending = input.cloudSync?.settling?.(); pending; ) {
        await pending;
        const next = input.cloudSync?.settling?.();
        pending = next && next !== pending ? next : undefined;
      }
    })();
  }
  const uploader = createCompanionUploader({ api: input.api, state, log: input.log, store,
    ...(input.cloudSync?.settling ? { settle: waitCloudSyncSettled } : {}),
    canUpload: (botId, actorId) => {
      const runnable = input.bots().some(bot => bot.botId === botId && bot.actorId === actorId);
      return live() && runnable
        && !state.isDemoted(botId) && installOwner(botId) === 'mine' && !uploadsBlocked(botId);
    },
    readValues: async (botId, actorId, assertCurrent) => {
      const localValues = await input.host.readValues(botId);
      const waiting = waitCloudSyncSettled();
      if (waiting) await waiting;
      assertCurrent();
      const entry = state.bot(botId);
      const blocked = new Set(entry?.actorId === actorId ? entry.restoreBlockedKeys : undefined);
      const blockedFiles = [...blocked].filter(key => key.startsWith(COMPANION_SKILL_FILES_PREFIX));
      return resolveCompanionSkillFiles(localValues.filter(value => !blocked.has(value.key) || value.customReview), {
        known: sha256 => state.bot(botId)?.skillFileMedia?.[sha256],
        gaps: state.bot(botId)?.skillFileGaps ?? {},
        ...(input.media ? { upload: async file => {
          const beforeRoom = waitCloudSyncSettled();
          if (beforeRoom) await beforeRoom;
          assertCurrent();
          const roomId = await mirror.ensureRoom(botId, actorId, roomName(botId));
          const checkUpload = async () => {
            const pending = waitCloudSyncSettled();
            if (pending) await pending;
            assertCurrent();
          };
          await checkUpload();
          const [block] = await input.media!.upload(roomId, `skill-file:${file.sha256}`, [{ id: file.sha256, name: file.name, category: 'file',
            mimeType: 'application/octet-stream', size: file.size, url: null, path: file.path }], input.humanActorId, checkUpload);
          await checkUpload();
          if (!block?.mediaId) throw new Error('ATTACHMENT_UNAVAILABLE');
          return block.mediaId;
        } } : {}),
        retain: (media, gaps, preserveExisting) => {
          assertCurrent();
          const known = state.bot(botId);
          const nextMedia = preserveExisting || blockedFiles.length ? { ...known?.skillFileMedia, ...media } : media;
          const nextGaps = preserveExisting ? known?.skillFileGaps ?? {} : { ...gaps };
          if (!preserveExisting) for (const key of blockedFiles) {
            const slug = key.slice(COMPANION_SKILL_FILES_PREFIX.length);
            const gap = known?.skillFileGaps?.[slug];
            if (gap) nextGaps[slug] = gap;
          }
          if (canonicalJson([nextMedia, nextGaps]) === canonicalJson([known?.skillFileMedia ?? {}, known?.skillFileGaps ?? {}])) return;
          state.update(botId, actorId, entry => { entry.skillFileMedia = nextMedia; entry.skillFileGaps = nextGaps; });
        },
        ...(input.log ? { log: input.log } : {}),
      });
    },
    confirmHome: async (_botId, actorId) => {
      const actors = await input.api<CompanionRuntimeActor[]>('/actors');
      return actors.find(actor => actor.id === actorId)?.homeDeviceId === input.selfDeviceId;
    },
    onLostHome: () => { void input.refresh?.().catch(() => undefined); },
  });
  const syncOf = (botId: string): CompanionCloudSyncSetting => input.cloudSync?.read(botId) ?? { off: false };
  const localOnly = (botId: string) => syncOf(botId).off;
  const cloudActor = (botId: string) => (input.actors?.() ?? []).find(a => a.kind === 'bot' && a.externalId === botId);
  const clearFor = (actor: CompanionRuntimeActor) => {
    const entry = state.bot(actor.externalId);
    return entry?.actorId === actor.id ? entry.cloudClear : undefined;
  };
  const switchingSync = new Set<string>();
  const uploadsBlocked = (botId: string) => {
    if (switchingSync.has(botId) || localOnly(botId)) return true;
    const entry = state.bot(botId);
    return !!entry?.cloudClear && entry.actorId === cloudActor(botId)?.id;
  };
  const mirrorDeps = { state, humanActorId: () => input.humanActorId, syncSince: (botId: string) => syncOf(botId).since,
    canonicalSession: input.host.canonicalSession, rowsAfter: input.host.rowsAfter, latestRows: input.host.latestRows,
    ...(input.host.materializer?.sessionClearedAt ? { sessionClearedAt: input.host.materializer.sessionClearedAt } : {}),
    ...(input.media ? { uploadMedia: input.media.upload } : {}),
    ...(input.host.replyAttachments ? { replyAttachments: input.host.replyAttachments } : {}), ...(input.log ? { log: input.log } : {}) };
  const mirror = createCompanionMirror({ ...mirrorDeps, api: input.api });
  const backgroundMirror = input.backgroundMirror
    ? createCompanionMirror({ ...mirrorDeps, api: input.backgroundMirror.api }) : mirror;
  let disposed = false;
  const live = () => !disposed && input.current();
  const aborts = new AbortController();
  const fence = {
    assertCurrent: () => {
      input.assertWriteAccess?.();
      if (!live()) throw new Error('OWNER_CHANGED');
    },
    signal: aborts.signal,
  };
  type InstallOwner = 'mine' | 'other' | 'handed';
  const installs = new Map<string, { actorId: string; owner: InstallOwner | 'pending'; checkedAt: number; settledEpoch?: number }>();
  const installChecks = new Map<string, { actorId: string; promise: Promise<void> }>();
  const installId = input.host.installationId?.();
  const installOwner = (botId: string) => installId ? installs.get(botId)?.owner : 'mine';
  const pick = (only: Set<string> | null) => input.bots()
    .filter(bot => (!only || only.has(bot.botId)) && installOwner(bot.botId) === 'mine' && !uploadsBlocked(bot.botId));
  const actorOf = (botId: string) => (input.actors?.() ?? []).find(a => a.kind === 'bot' && !a.disabled && (a.externalId === botId || a.id === botId));
  let shadowKey = '';
  const publish = () => {
    if (!live()) return;
    input.publish?.();
    const key = [...state.demotedBotIds(), ...[...installs].flatMap(([botId, value]) => value.owner === 'other' ? [botId] : [])].sort().join('|');
    if (key !== shadowKey) { shadowKey = key; input.onShadowChanged?.(); }
  };

  function homeActionFailure(action: 'takeOver' | 'transfer' | 'switchHome' | 'cloudSync', botId: string, error: unknown,
    { fallback, stage }: { fallback?: 'FAILED' | 'OFFLINE'; stage?: TakeOverFailureStage } = {}): CompanionCloudActionResult {
    const result = actionFailure(error, fallback);
    const reason = errorCode(error);
    const structured = structuredErrorCode(error);
    input.log?.warn('Companion home change failed', { action, botId,
      code: /^[A-Z][A-Z0-9_]{0,79}$/.test(reason) ? reason : (structured ?? (result.ok ? 'FAILED' : result.code)),
      ...(stage ? { stage } : {}),
      ...(error instanceof CompanionIdentityConflict ? { conflictingBotId: error.conflictingBotId } : {}),
    });
    return !result.ok && error instanceof CompanionIdentityConflict
      ? { ...result, conflictingBotId: error.conflictingBotId, conflictingDeviceId: input.selfDeviceId } : result;
  }

  function loop(run: (only: Set<string> | null) => Promise<void>, intervalMs: number, debounceMs: number) {
    let busy: Promise<void> | undefined;
    let queued: Only;
    let kicked: Only;
    let debounce: ReturnType<typeof setTimeout> | undefined;
    let urgent = false;
    const hold = (work: Promise<unknown>): Promise<void> => {
      busy = work.then(() => undefined, () => undefined).finally(() => {
        busy = undefined;
        const next = queued; queued = undefined;
        if (next !== undefined) void fire(next);
      });
      return busy;
    };
    const fire = (only: Set<string> | null): Promise<void> => {
      if (!live()) return Promise.resolve();
      if (busy) { queued = union(queued, only); return busy; }
      return hold(run(only).catch(error => { input.log?.warn('Companion sync cycle failed', { code: errorCode(error) }); }));
    };
    const interval = setInterval(() => { void fire(null); }, intervalMs);
    interval.unref?.();
    return {
      run: () => fire(null),
      async exclusive<T>(task: () => Promise<T>): Promise<T> {
        while (busy) await busy;
        const result = task();
        void hold(result);
        return result;
      },
      kick(botId?: string, delayMs?: number) {
        kicked = union(kicked, botId === undefined ? null : new Set([botId]));
        const nextUrgent = delayMs === 0;
        if (urgent && !nextUrgent && debounce) return;
        urgent = nextUrgent;
        clearTimeout(debounce);
        debounce = setTimeout(() => {
          debounce = undefined; urgent = false;
          const only = kicked ?? null; kicked = undefined;
          void fire(only);
        }, delayMs ?? debounceMs);
        debounce.unref?.();
      },
      dispose() { clearInterval(interval); clearTimeout(debounce); debounce = undefined; urgent = false; },
    };
  }

  const botRunnable = (botId: string, actorId: string) =>
    live() && input.bots().some(next => next.botId === botId && next.actorId === actorId) && !uploadsBlocked(botId);
  const settledRunnable = (botId: string, actorId: string): boolean | Promise<boolean> => {
    const waiting = waitCloudSyncSettled();
    return waiting ? waiting.then(() => botRunnable(botId, actorId)) : botRunnable(botId, actorId);
  };
  const uploads = loop(async only => {
    const waiting = waitCloudSyncSettled();
    if (waiting) await waiting;
    if (!live()) return;
    if (await uploader.syncAll(pick(only))) uploads.kick();
    for (const bot of pick(only)) {
      const entry = state.bot(bot.botId), restored = entry?.profileCorrection?.restored;
      if (entry?.actorId === bot.actorId && restored && !entry.demoted
        && ((entry.prefs[COMPANION_PROFILE_KEY]?.revision ?? 0) > restored.preference
          || (entry.stored?.[COMPANION_PROFILE_KEY]?.revision ?? 0) > restored.store)) {
        state.update(bot.botId, bot.actorId, next => { delete next.profileCorrection; });
      }
    }
  }, input.uploadIntervalMs ?? 60_000, 15_000);
  const mirrors = loop(async only => {
    const waiting = waitCloudSyncSettled();
    if (waiting) await waiting;
    if (!live()) return;
    for (const bot of pick(only)) {
      if (!live()) return;
      try {
        input.backgroundMirror?.check();
        if (state.bot(bot.botId)?.pendingRebuild && input.host.materializer) {
          const sessionId = await input.host.canonicalSession(bot.botId);
          if (sessionId) await rebuildPending({ state, host: input.host.materializer, botId: bot.botId, actorId: bot.actorId, sessionId, fence });
        }
        await backgroundMirror.syncBot(bot.botId, bot.actorId, bot.name, {
          allowed: () => settledRunnable(bot.botId, bot.actorId),
        });
      } catch (error) {
        if (input.backgroundIdentity?.isDeferred(error)) return;
        input.log?.warn('Companion conversation mirror will retry', { actorId: bot.actorId, code: errorCode(error) });
      }
    }
  }, input.mirrorIntervalMs ?? 15_000, 2_000);
  const lastHotWindowPrunedAt = new Map<string, number>();
  const runHotWindowPruneTick = async (): Promise<CompanionHotWindowPruneTickResult> => {
    const waiting = waitCloudSyncSettled();
    if (waiting) await waiting;
    if (!live() || !input.selfDeviceId || !input.host.pruneHotWindowBatch) {
      return { botId: null, deletedCount: 0, batches: 0, skippedGate6Count: 0 };
    }
    return pruneCompanionHotWindowTick({
      live, assertCurrent: fence.assertCurrent, candidates: () => input.bots(), state, publish,
      lastPrunedAt: lastHotWindowPrunedAt, canonicalSession: input.host.canonicalSession,
      syncSince: botId => syncOf(botId).since, pruneBatch: input.host.pruneHotWindowBatch,
      isEligible: (botId, actorId) => {
        const actor = actorOf(botId);
        return live() && !!input.selfDeviceId && actor?.id === actorId && actor.homeDeviceId === input.selfDeviceId
          && !actor.disabled && !uploadsBlocked(botId) && !state.isDemoted(botId) && installOwner(botId) === 'mine';
      },
      ...(input.host.isBotBusy ? { isBotBusy: input.host.isBotBusy } : {}),
      ...(input.log ? { log: input.log } : {}),
    });
  };
  const hotWindowPruner = input.host.pruneHotWindowBatch && input.hotWindowPruneIntervalMs !== 0
    ? loop(async () => {
      try { await runHotWindowPruneTick(); }
      catch (error) { if (live()) logHotWindowPruneError(input.log, error); }
    }, input.hotWindowPruneIntervalMs ?? COMPANION_HOT_WINDOW_PRUNE_INTERVAL_MS,
      input.hotWindowPruneInitialDelayMs ?? COMPANION_HOT_WINDOW_PRUNE_INITIAL_DELAY_MS)
    : null;
  const unsubscribe = input.host.onLocalChange?.(botId => { mirrors.kick(botId); uploads.kick(botId); });

  const profiles = new Map<string, { at: number; value: unknown }>();
  const profileOf = async (actorId: string) => {
    const cached = profiles.get(actorId);
    if (cached && Date.now() - cached.at < PROFILE_CACHE_MS) return cached.value;
    const value = await readProfileSnapshot(input.api, actorId, store);
    profiles.set(actorId, { at: Date.now(), value });
    return value;
  };

  const reportRoomScanFailure = createRoomScanFailureReporter(input.log);
  const ROOM_HISTORY_CACHE_MS = 30_000;
  const roomHistoryCache = new Map<string, {
    at: number;
    before: string | undefined;
    externalId: string;
    localSessionId: string | null;
    clearedAt: number | null;
    result: Extract<CompanionRoomHistoryResult, { failed: null }>;
  }>();
  const roomHistoryInFlight = new Map<string, {
    before: string | undefined;
    externalId: string;
    localSessionId: string | null;
    clearedAt: number | null | undefined;
    result: Promise<CompanionRoomHistoryResult | null>;
  }>();
  const remoteClearCache = new Map<string, { at: number; clearedAt: number | null }>();
  const remoteClearInFlight = new Map<string, Promise<number | null>>();
  let roomHistoryGeneration = 0;
  const invalidateRoomHistory = (actorId?: string) => {
    roomHistoryGeneration += 1;
    if (!actorId) {
      roomHistoryCache.clear();
      roomHistoryInFlight.clear();
      remoteClearCache.clear();
      remoteClearInFlight.clear();
      return;
    }
    roomHistoryCache.delete(actorId);
    roomHistoryInFlight.delete(actorId);
    remoteClearCache.delete(actorId);
    remoteClearInFlight.delete(actorId);
  };
  const readRemoteClearedAt = async (
    actorId: string,
    forceRefresh: boolean,
    assertWritable?: () => void,
    options?: { failOnError?: boolean },
  ): Promise<number | null> => {
    const cached = remoteClearCache.get(actorId);
    if (!forceRefresh && cached && Date.now() - cached.at < ROOM_HISTORY_CACHE_MS) {
      return cached.clearedAt;
    }
    const pending = !forceRefresh ? remoteClearInFlight.get(actorId) : undefined;
    const raw = pending ?? (() => {
      const generation = roomHistoryGeneration;
      const api: CompanionApi = assertWritable
        ? <T>(route: string, method?: string, data?: unknown, targetActorId?: string) =>
          withCompanionRequestGuard(assertWritable, () => input.api<T>(route, method, data, targetActorId))
        : input.api;
      const run = readPreference(api, actorId, COMPANION_SESSION_CLEAR_KEY)
        .then(row => {
          const received = row ? parseCompanionSessionClear(row.value) : null;
          const known = remoteClearCache.get(actorId)?.clearedAt;
          const clearedAt = known != null && (received === null || received < known) ? known : received;
          if (generation === roomHistoryGeneration) {
            remoteClearCache.set(actorId, { at: Date.now(), clearedAt });
          }
          return clearedAt;
        })
        .finally(() => {
          if (remoteClearInFlight.get(actorId) === run) remoteClearInFlight.delete(actorId);
        });
      remoteClearInFlight.set(actorId, run);
      return run;
    })();
    const result = options?.failOnError
      ? await raw
      : await raw.catch(error => {
        if (errorCode(error) === 'OWNER_CHANGED') throw error;
        return cached?.clearedAt ?? null;
      });
    assertWritable?.();
    return result;
  };
  const readActorClearedAt = async (
    actor: CompanionRuntimeActor,
    options?: { failOnError?: boolean },
  ): Promise<number | null> => {
    const readLocalClearedAt = input.host.materializer?.sessionClearedAt;
    if (actor.homeDeviceId === input.selfDeviceId && readLocalClearedAt) {
      const sessionId = await input.host.canonicalSession(actor.externalId);
      if (sessionId) return readLocalClearedAt(sessionId);
    }
    return readRemoteClearedAt(actor.id, true, undefined, options);
  };
  const searchTarget = (actor: CompanionRuntimeActor) => ({
    id: actor.id,
    externalId: actor.externalId,
    name: actor.name,
    room: () => mirror.ensureRoom(actor.externalId, actor.id, actor.name),
    clearedAt: () => readActorClearedAt(actor, { failOnError: true }),
  });

  const materializing = new Map<string, Promise<CompanionMaterializeResult>>();
  const autoRetryAt = new Map<string, number>();
  const autoPending = new Set<string>();
  const missingModelActors = new Map<string, string>();
  const oversizedMemoryBlocks = new Map<string, { actorId: string; versions: ReadonlyMap<string, CompanionCloudKeyVersion> }>();
  const identityConflicts = new Map<string, { actorId: string; conflictingBotId: string }>();
  const blockedMemorySignature = (versions: ReadonlyMap<string, CompanionCloudKeyVersion>) =>
    [...versions.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, version]) => `${key}:${version.prefRevision}:${version.storeRevision}`)
      .join('|');
  const profileFailures = new Map<string, { actorId: string; failure: BotProfileSourceFailure }>();
  const repairDrafts = new Map<string, { token: string; actorId: string; home: string | null; version: string }>();
  const repairing = new Set<string>();
  const caughtUpReportRetries = new Map<string, { actorId: string; sessionId: string; roomId: string; reportId: string }>();
  function recordProfileFailure(actor: CompanionRuntimeActor, actorId: string, error: unknown): boolean {
    if (!(error instanceof BotProfileSourceTooLong)) return false;
    if (!live() || actorOf(actor.externalId)?.id !== actorId || actor.homeDeviceId !== input.selfDeviceId || !state.isDemoted(actor.externalId)) return true;
    const previous = profileFailures.get(actor.externalId);
    profileFailures.set(actor.externalId, { actorId, failure: error.failure });
    if (previous?.actorId !== actorId || previous.failure.field !== error.failure.field) {
      input.log?.warn('Companion take-over waiting for corrected profile', { actorId, code: error.code, ...error.failure });
      publish();
    }
    return true;
  }
  async function checkProfileSources(actor: CompanionRuntimeActor, correction?: ProfileCorrection) {
    const actorId = actor.id;
    const profile = await readCompanionRestoreValue(input.api, store, actorId, COMPANION_PROFILE_KEY);
    fence.assertCurrent();
    if (actorOf(actor.externalId)?.id !== actorId) throw new Error('COMPANION_CHANGED');
    if (!profile || !isCompanionProfileSnapshot(profile.value)) throw new Error('PROFILE_SNAPSHOT_MISSING');
    return correctedProfile(profile, correction);
  }
  async function repairOwnProfile(actor: CompanionRuntimeActor, correction: ProfileCorrection & { actorId: string; home: string | null }) {
    const botId = actor.externalId;
    const repairFence: CompanionWriteFence = { ...fence, assertCurrent: () => {
      fence.assertCurrent();
      const current = actorOf(botId);
      if (current?.id !== correction.actorId || current.homeDeviceId !== correction.home
        || current.homeDeviceId !== input.selfDeviceId || state.isDemoted(botId) || installOwner(botId) !== 'mine') {
        throw new CompanionProfileRepairError('changed');
      }
    } };
    repairFence.assertCurrent();
    const row = await readCompanionRestoreValue(input.api, store, actor.id, COMPANION_PROFILE_KEY);
    repairFence.assertCurrent();
    if (!row) throw new CompanionProfileRepairError('changed');
    correctedProfile(row, correction);
    if (!input.host.repairProfileSources || !input.host.materializer?.backupProfileSource) throw new CompanionProfileRepairError('backup');
    if (await claimInstall(actor, 'check', input.api) !== 'mine') throw new CompanionProfileRepairError('changed');
    repairFence.assertCurrent();
    await input.api(`/actors/${actor.id}`, 'PATCH', { homeDeviceId: input.selfDeviceId, expectedHomeDeviceId: correction.home });
    repairFence.assertCurrent();
    try { await input.host.materializer.backupProfileSource(botId, row.value, repairFence); }
    catch { repairFence.assertCurrent(); throw new CompanionProfileRepairError('backup'); }
    await input.host.repairProfileSources(botId, profileRepairFields(row), correction.values, repairFence);
    repairFence.assertCurrent();
    profileFailures.delete(botId);
    publish(); mirrors.kick(botId); uploads.kick(botId);
    return { ok: true } as const;
  }
  let actorRosterFlight: Promise<CompanionRuntimeActor[]> | undefined;
  let queuedActorRoster: Promise<CompanionRuntimeActor[]> | undefined;
  function readMaterializeActors(): Promise<CompanionRuntimeActor[]> {
    if (queuedActorRoster) return queuedActorRoster;
    const read: Promise<CompanionRuntimeActor[]> = (actorRosterFlight ?? Promise.resolve()).then(() => {
      if (queuedActorRoster === read) queuedActorRoster = undefined;
      fence.assertCurrent();
      return input.api<CompanionRuntimeActor[]>('/actors');
    });
    queuedActorRoster = read;
    actorRosterFlight = read;
    const clear = () => {
      if (actorRosterFlight === read) actorRosterFlight = undefined;
      if (queuedActorRoster === read) queuedActorRoster = undefined;
    };
    void read.then(clear, clear);
    return read;
  }

  function materialize(
    actor: CompanionRuntimeActor,
    correction?: ProfileCorrection,
    options?: { allowMissingProfile?: boolean; resilient?: boolean },
  ): Promise<CompanionMaterializeResult> {
    const materializer = input.host.materializer;
    if (!materializer) return Promise.reject(new Error('MATERIALIZE_UNAVAILABLE'));
    const botId = actor.externalId;
    const actorId = actor.id;
    const pending = materializing.get(botId);
    if (pending && !options?.resilient && !options?.allowMissingProfile) return pending;
    const run = (async () => {
      if (pending) {
        try { return await pending; } catch { }
      }
      fence.assertCurrent();
      const actors = await readMaterializeActors();
      fence.assertCurrent();
      const current = actorOf(botId);
      const fresh = actors.find(value => value.id === actorId && value.externalId === botId && value.kind === 'bot' && !value.disabled);
      if (current?.id !== actorId || current.homeDeviceId !== input.selfDeviceId
        || !fresh || fresh.homeDeviceId !== input.selfDeviceId) throw new Error('COMPANION_CHANGED');
      const restore = () => materializeCompanion({ api: input.api, store, state, log: input.log, fence, correction,
        ...(options?.allowMissingProfile ? { allowMissingProfile: true } : {}),
        ...(options?.resilient ? { resilient: true } : {}),
        onDemoted: publish, host: {
        ...materializer, latestRows: input.host.latestRows,
        ...(correction && materializer.backupProfileSource ? { backupProfileSource: async (id: string, value: unknown, writeFence: CompanionWriteFence) => {
          const pending = state.bot(id)?.profileCorrection;
          if (pending?.version === correction.version && pending.backedUp) return;
          await materializer.backupProfileSource!(id, value, writeFence);
          writeFence.assertCurrent();
          state.update(id, actorId, entry => { if (entry.profileCorrection?.version === correction.version) entry.profileCorrection.backedUp = true; });
        } } : {}),
      },
        ...(input.media ? { download: input.media.download } : {}),
        actor: { id: actorId, externalId: botId, name: actor.name, avatar: fresh.avatar ?? null },
        roomId: () => mirror.ensureRoom(botId, actorId, actor.name) });
      return uploads.exclusive(async () => {
        fence.assertCurrent();
        const current = actorOf(botId);
        if (current?.id !== actorId || current.disabled || current.homeDeviceId !== input.selfDeviceId) {
          throw new Error('COMPANION_CHANGED');
        }
        return restore();
      });
    })()
      .then(result => {
        if (correction) state.update(botId, actorId, entry => {
          if (entry.profileCorrection?.version === correction.version) entry.profileCorrection.restored = {
            preference: entry.prefs[COMPANION_PROFILE_KEY]?.revision ?? 0, store: entry.stored?.[COMPANION_PROFILE_KEY]?.revision ?? 0,
          };
        });
        if (live() && input.host.upgradeArrived) {
          void input.host.upgradeArrived(botId).catch(error => {
            input.log?.warn('Teammate upgrade after arrival will retry', { actorId: actorId, code: errorCode(error) });
          });
        }
        return result;
      })
      .finally(() => { if (materializing.get(botId) === run) materializing.delete(botId); });
    materializing.set(botId, run);
    return run;
  }

  const installEpochs = new Map<string, number>();
  const nextInstallEpoch = (botId: string) => {
    const next = (installEpochs.get(botId) ?? 0) + 1;
    installEpochs.set(botId, next);
    return next;
  };
  const currentInstallEpoch = (botId: string, epoch: number) => installEpochs.get(botId) === epoch;
  const settledInstallOwner = (botId: string, actorId: string): InstallOwner | null => {
    const latest = installs.get(botId);
    const currentEpoch = installEpochs.get(botId);
    return latest?.actorId === actorId && latest.owner !== 'pending' && currentEpoch !== undefined && latest.settledEpoch === currentEpoch
      ? latest.owner
      : null;
  };
  const dropStaleMineInstall = (botId: string, minEpoch: number) => {
    const latest = installs.get(botId);
    if (latest && latest.owner === 'mine' && (latest.settledEpoch === undefined || latest.settledEpoch < minEpoch)) {
      installs.delete(botId);
      publish();
    }
  };

  type ParsedInstallOwner = InstallOwner | 'unclaimed' | 'invalid';
  const isValidInstallField = (value: unknown): value is string =>
    typeof value === 'string' && value.trim().length > 0;

  function classifyInstallRow(row: CompanionRow | undefined): ParsedInstallOwner {
    if (row === undefined) return 'unclaimed';
    if (!row.value || typeof row.value !== 'object' || Array.isArray(row.value)) return 'invalid';
    const record = row.value as { installationId?: unknown; deviceId?: unknown };
    if (!isValidInstallField(record.installationId)) return 'invalid';
    if (record.deviceId !== undefined && !isValidInstallField(record.deviceId)) return 'invalid';
    if (record.deviceId !== undefined && !!input.selfDeviceId && record.deviceId !== input.selfDeviceId) {
      return 'handed';
    }
    return record.installationId === installId ? 'mine' : 'other';
  }

  async function claimInstall(
    actor: CompanionRuntimeActor,
    mode: 'check' | 'handed' | 'takeover',
    api: CompanionApi,
    epoch = nextInstallEpoch(actor.externalId),
  ): Promise<InstallOwner> {
    if (!installId) return 'mine';
    const row = await readPreference(api, actor.id, COMPANION_INSTALL_KEY);
    if (!currentInstallEpoch(actor.externalId, epoch)) {
      const settled = settledInstallOwner(actor.externalId, actor.id);
      if (settled && (mode === 'check' || settled !== 'mine')) return settled;
      dropStaleMineInstall(actor.externalId, installEpochs.get(actor.externalId) ?? epoch);
      return 'other';
    }
    const parsed = classifyInstallRow(row);
    let owner: InstallOwner = parsed === 'mine' || parsed === 'handed' ? parsed : 'other';
    let claimConflict = false;
    if ((owner === 'other' && (mode === 'takeover' || parsed === 'unclaimed')) || (owner === 'handed' && mode !== 'check')) {
      try {
        await api('/preferences', 'POST', { operationId: `cinstall:${actor.id}:${installId}:${row?.revision ?? 0}`,
          key: COMPANION_INSTALL_KEY, expectedRevision: row?.revision ?? 0,
          value: { installationId: installId, ...(input.selfDeviceId ? { deviceId: input.selfDeviceId } : {}) } }, actor.id);
        owner = 'mine';
      } catch (error) {
        if (!chatRejection(error, 409, 'REVISION_CONFLICT')) throw error;
        owner = 'other';
        claimConflict = true;
      }
    }
    if (claimConflict && mode !== 'check') {
      const settledEpoch = nextInstallEpoch(actor.externalId);
      const prior = installs.get(actor.externalId);
      installs.set(actor.externalId, { actorId: actor.id, owner: 'other', checkedAt: Date.now(), settledEpoch });
      if (prior?.actorId !== actor.id || prior.owner !== 'other') publish();
      return 'other';
    }
    if (!currentInstallEpoch(actor.externalId, epoch)) {
      if (!claimConflict) {
        const settled = settledInstallOwner(actor.externalId, actor.id);
        if (settled && (mode === 'check' || settled !== 'mine')) return settled;
      }
      dropStaleMineInstall(actor.externalId, installEpochs.get(actor.externalId) ?? epoch);
      return 'other';
    }
    const prior = installs.get(actor.externalId);
    installs.set(actor.externalId, { actorId: actor.id, owner, checkedAt: Date.now(), settledEpoch: epoch });
    if (mode !== 'check' && (prior?.actorId !== actor.id || prior.owner !== owner)) publish();
    return owner;
  }

  const homeConflict = (homeDeviceId: string | null | undefined) =>
    Object.assign(new Error('HOME_DEVICE_CONFLICT'), { status: 409, details: { homeDeviceId: homeDeviceId ?? null } });

  async function readInstallOwner(
    actor: CompanionRuntimeActor,
    api: CompanionApi,
  ): Promise<{ owner: ParsedInstallOwner; epoch: number }> {
    if (!installId) return { owner: 'mine', epoch: 0 };
    const epoch = nextInstallEpoch(actor.externalId);
    const row = await readPreference(api, actor.id, COMPANION_INSTALL_KEY);
    fence.assertCurrent();
    const owner = classifyInstallRow(row);
    if (!currentInstallEpoch(actor.externalId, epoch)) {
      const settled = settledInstallOwner(actor.externalId, actor.id);
      if (owner === 'other' || owner === 'handed' || owner === 'invalid') {
        dropStaleMineInstall(actor.externalId, (installEpochs.get(actor.externalId) ?? epoch) + 1);
        throw homeConflict(actor.homeDeviceId);
      }
      if (settled === 'other' || settled === 'handed') throw homeConflict(actor.homeDeviceId);
      dropStaleMineInstall(actor.externalId, installEpochs.get(actor.externalId) ?? epoch);
      throw new Error('INSTALL_CHECK_SUPERSEDED');
    }
    if (owner === 'mine' || owner === 'other') {
      const prior = installs.get(actor.externalId);
      installs.set(actor.externalId, { actorId: actor.id, owner, checkedAt: Date.now(), settledEpoch: epoch });
      if (prior?.actorId !== actor.id || prior.owner !== owner) publish();
    } else if (owner === 'handed') {
      const prior = installs.get(actor.externalId);
      installs.set(actor.externalId, { actorId: actor.id, owner: 'handed', checkedAt: Number.NEGATIVE_INFINITY, settledEpoch: epoch });
      if (prior?.owner === 'mine' || prior?.owner === 'other') publish();
    } else if (owner === 'invalid') {
      dropStaleMineInstall(actor.externalId, epoch);
    }
    return { owner, epoch };
  }

  async function verifyLocalOnlyInstallOwner(actor: CompanionRuntimeActor, api: CompanionApi): Promise<number> {
    const { owner, epoch } = await readInstallOwner(actor, api);
    if (owner === 'other' || owner === 'handed' || owner === 'invalid') throw homeConflict(actor.homeDeviceId);
    return epoch;
  }

  function verifyPreferencesInstallRow(actor: CompanionRuntimeActor, rows: readonly CompanionRow[]): void {
    if (!installId) return;
    const owner = classifyInstallRow(rows.find(row => row.key === COMPANION_INSTALL_KEY));
    if (owner === 'mine' || owner === 'unclaimed') return;
    const botId = actor.externalId;
    const settledEpoch = nextInstallEpoch(botId);
    if (owner === 'other') {
      const prior = installs.get(botId);
      installs.set(botId, { actorId: actor.id, owner: 'other', checkedAt: Date.now(), settledEpoch });
      if (prior?.actorId !== actor.id || prior.owner !== 'other') publish();
    } else if (owner === 'handed') {
      const prior = installs.get(botId);
      installs.set(botId, { actorId: actor.id, owner: 'handed', checkedAt: Number.NEGATIVE_INFINITY, settledEpoch });
      if (prior?.owner === 'mine' || prior?.owner === 'other') publish();
    } else {
      dropStaleMineInstall(botId, settledEpoch);
    }
    throw homeConflict(actor.homeDeviceId);
  }

  function checkInstall(actor: CompanionRuntimeActor) {
    if (!installId) return;
    const prior = installs.get(actor.externalId);
    const known = prior?.actorId === actor.id ? prior : undefined;
    if (known && Date.now() - known.checkedAt < INSTALL_RECHECK_MS) return;
    const epoch = nextInstallEpoch(actor.externalId);
    const checking = {
      actorId: actor.id,
      owner: known?.owner ?? 'pending' as const,
      checkedAt: Date.now(),
      ...(known?.settledEpoch !== undefined ? { settledEpoch: known.settledEpoch } : {}),
    };
    installs.set(actor.externalId, checking);
    const promise = claimInstall(actor, 'check', backgroundIdentityApi, epoch).then(owner => {
      if (!currentInstallEpoch(actor.externalId, epoch)) {
        if (installs.get(actor.externalId) === checking) installs.delete(actor.externalId);
        return;
      }
      if (owner === 'handed' && input.host.materializer) scheduleAuto(actor);
      if (owner !== known?.owner) {
        publish();
        const needsInitialProfile = owner === 'mine' && input.initialKick !== false
          && !state.bot(actor.externalId)?.prefs[COMPANION_PROFILE_KEY]
          && !state.bot(actor.externalId)?.stored?.[COMPANION_PROFILE_KEY];
        uploads.kick(actor.externalId, needsInitialProfile ? 0 : undefined);
        mirrors.kick(actor.externalId);
      }
    }, error => {
      const deferred = input.backgroundIdentity?.isDeferred(error) === true;
      if (installs.get(actor.externalId) === checking) {
        if (deferred && known) installs.set(actor.externalId, known);
        else installs.delete(actor.externalId);
      }
      if (deferred || !currentInstallEpoch(actor.externalId, epoch)) return;
      input.log?.warn('Companion installation check will retry', { actorId: actor.id, code: errorCode(error) });
    }).finally(() => {
      if (installChecks.get(actor.externalId)?.promise === promise) installChecks.delete(actor.externalId);
    });
    installChecks.set(actor.externalId, { actorId: actor.id, promise });
  }

  function demoteNow(actor: CompanionRuntimeActor) {
    uploader.invalidate(actor.externalId);
    if (state.isDemoted(actor.externalId)) return;
    state.update(actor.externalId, actor.id, entry => { entry.demoted = true; });
    publish();
  }

  function scheduleAuto(actor: CompanionRuntimeActor) {
    const botId = actor.externalId;
    const actorId = actor.id;
    if (repairing.has(botId) || autoPending.has(botId) || materializing.has(botId) || Date.now() < (autoRetryAt.get(botId) ?? 0)) return;
    autoPending.add(botId);
    autoRetryAt.set(botId, Date.now() + AUTO_RETRY_MS);
    demoteNow(actor);
    void (async () => {
      if (identityConflicts.get(botId)?.actorId === actor.id) {
        await assertCompanionIdentity(input.host.materializer!, botId, 'cindy', fence);
      }
      identityConflicts.delete(botId);
      const entry = state.bot(botId);
      let correction = entry?.actorId === actorId && entry.profileCorrection && entry.profileCorrection.homeDeviceId === input.selfDeviceId
        && !entry.profileCorrection.restored ? entry.profileCorrection : undefined;
      if (correction) {
        try { await checkProfileSources(actor, correction); }
        catch (error) {
          if (!(error instanceof CompanionProfileRepairError) || error.reason !== 'changed') throw error;
          state.update(botId, actorId, next => { delete next.profileCorrection; });
          correction = undefined;
          await checkProfileSources(actor);
        }
      } else if (profileFailures.get(botId)?.actorId === actorId) await checkProfileSources(actor);
      fence.assertCurrent();
      const memoryBlock = oversizedMemoryBlocks.get(botId);
      if (memoryBlock?.actorId === actorId) {
        const currentVersions = await readCompanionKeyVersions(backgroundIdentityApi, store, actorId, [...memoryBlock.versions.keys()]);
        fence.assertCurrent();
        const unchanged = [...memoryBlock.versions.entries()].every(([key, version]) => {
          const current = currentVersions.get(key);
          return current?.prefRevision === version.prefRevision && current?.storeRevision === version.storeRevision;
        });
        if (unchanged) return null;
        oversizedMemoryBlocks.delete(botId);
      }
      await backgroundIdentityApi(`/actors/${actor.id}`, 'PATCH', { homeDeviceId: input.selfDeviceId, expectedHomeDeviceId: input.selfDeviceId });
      if (await claimInstall(actor, 'handed', backgroundIdentityApi) !== 'mine') throw new Error('INSTALL_CLAIM_LOST');
      return materialize(actor, correction);
    })().then(result => {
      if (!result) return;
      autoRetryAt.delete(botId);
      missingModelActors.delete(botId);
      oversizedMemoryBlocks.delete(botId);
      profileFailures.delete(botId);
      input.log?.info?.('Companion moved to this computer', { actorId: actor.id, created: result.created, inserted: result.inserted, rebuild: result.rebuild });
      publish(); mirrors.kick(botId); uploads.kick(botId);
    }, error => {
      autoRetryAt.set(botId, Date.now() + AUTO_RETRY_MS);
      const current = actorOf(botId);
      if (live() && current?.id === actorId && current.homeDeviceId === input.selfDeviceId) {
        if (isCompanionModelUnavailableError(error) && state.isDemoted(botId) && installOwner(botId) === 'mine') {
          if (missingModelActors.get(botId) !== actorId) {
            profileFailures.delete(botId);
            missingModelActors.set(botId, actorId);
            input.log?.warn('Companion take-over waiting for a local model', {
              actorId, code: structuredErrorCode(error) ?? 'MODEL_UNAVAILABLE',
            });
            publish();
          }
          return;
        }
        if (missingModelActors.delete(botId)) publish();
      }
      if (recordProfileFailure(actor, actorId, error)) return;
      if (error instanceof CompanionRestoreBlockedError) {
        if (live() && current?.id === actorId && current.homeDeviceId === input.selfDeviceId) {
          const previous = oversizedMemoryBlocks.get(botId);
          const same = previous?.actorId === actorId
            && blockedMemorySignature(previous.versions) === blockedMemorySignature(error.versions);
          oversizedMemoryBlocks.set(botId, { actorId, versions: error.versions });
          if (!same) {
            input.log?.warn('Companion take-over blocked by oversized memory until cloud content changes', {
              actorId, count: error.versions.size,
            });
          }
        }
        return;
      }
      if (error instanceof CompanionIdentityConflict) {
        const previous = identityConflicts.get(botId);
        identityConflicts.set(botId, { actorId: actor.id, conflictingBotId: error.conflictingBotId });
        if (previous?.actorId !== actor.id || previous.conflictingBotId !== error.conflictingBotId) {
          input.log?.warn('Companion take-over blocked by a different local Cindy; choose a different main computer', {
            actorId: actor.id, botId, conflictingBotId: error.conflictingBotId, code: errorCode(error),
          });
        }
        return;
      }
      if (chatRejection(error, 409, 'HOME_DEVICE_CONFLICT')) { void input.refresh?.().catch(() => undefined); return; }
      input.log?.warn('Companion take-over will retry', { actorId: actor.id, code: errorCode(error) });
    }).finally(() => { autoPending.delete(botId); });
  }

  function clearPendingRetire(entry: CompanionBotState) {
    delete entry.retirePending;
    delete entry.retireDisposition;
    delete entry.retireUnassigned;
    delete entry.retireMarkerPending;
  }

  async function retireOwned(
    actor: CompanionRuntimeActor,
    mode: 'foreground' | 'background',
    disposition: CompanionDeletionDisposition | null,
  ) {
    const api = mode === 'background' ? backgroundIdentityApi : input.api;
    let owner = installOwner(actor.externalId);
    if (owner !== 'mine' && owner !== 'other') owner = await claimInstall(actor, 'handed', api);
    if (owner !== 'mine') {
      state.update(actor.externalId, actor.id, clearPendingRetire);
      return;
    }
    await retireActor(actor, mode, false, disposition);
  }

  async function retireUnassigned(
    actor: CompanionRuntimeActor,
    mode: 'foreground' | 'background',
    disposition: CompanionDeletionDisposition | null,
  ) {
    const api = mode === 'background' ? backgroundIdentityApi : input.api;
    if (installId) {
      try {
        const { owner } = await readInstallOwner(actor, api);
        if (owner === 'other' || owner === 'invalid') {
          state.update(actor.externalId, actor.id, clearPendingRetire);
          return;
        }
      } catch (error) {
        if (chatRejection(error, 409, 'HOME_DEVICE_CONFLICT')) {
          state.update(actor.externalId, actor.id, clearPendingRetire);
          return;
        }
        throw error;
      }
    }
    await retireActor(actor, mode, false, disposition, null);
  }

  async function patchDisableActor(
    api: CompanionApi,
    actorId: string,
    disposition: CompanionDeletionDisposition | null,
    expectedHomeDeviceId?: string | null,
  ): Promise<boolean> {
    const base = {
      disabled: true,
      homeDeviceId: null,
      ...(expectedHomeDeviceId !== undefined ? { expectedHomeDeviceId } : {}),
    };
    if (disposition === null || input.deleteDisposition?.() !== true) {
      await api(`/actors/${actorId}`, 'PATCH', base);
      return false;
    }
    try {
      await api(`/actors/${actorId}`, 'PATCH', { ...base, deleteDisposition: disposition });
      return true;
    } catch (error) {
      if (!chatRejection(error, 400, 'INVALID_INPUT')) throw error;
      await api(`/actors/${actorId}`, 'PATCH', base);
      return false;
    }
  }

  async function retireActor(
    actor: CompanionRuntimeActor,
    mode: 'foreground' | 'background',
    demoteLocal: boolean,
    disposition: CompanionDeletionDisposition | null,
    expectedHomeDeviceId: string | null | undefined = input.selfDeviceId,
  ) {
    const api = mode === 'background' ? backgroundIdentityApi : input.api;
    const deferMarkerUntilDisabled = expectedHomeDeviceId === null;
    if (!deferMarkerUntilDisabled && disposition !== null) {
      await writeCompanionDeletionMarker(api, actor.id, disposition);
    }
    fence.assertCurrent();
    let dispositionSavedOnActor = false;
    try {
      dispositionSavedOnActor = await patchDisableActor(api, actor.id, disposition, expectedHomeDeviceId);
    } catch (error) {
      const conflict = chatRejection(error, 409, 'HOME_DEVICE_CONFLICT');
      if (!conflict) throw error;
      actor.homeDeviceId = typeof conflict.homeDeviceId === 'string' ? conflict.homeDeviceId : null;
      state.update(actor.externalId, actor.id, clearPendingRetire);
      void (mode === 'background' ? input.refresh : refreshForeground)?.().catch(() => undefined);
      publish();
      return false;
    }
    actor.disabled = true;
    actor.homeDeviceId = null;
    actor.deleteDisposition = deferMarkerUntilDisabled && !dispositionSavedOnActor ? null : disposition;
    uploader.invalidate(actor.externalId);
    if (deferMarkerUntilDisabled && disposition !== null) {
      state.update(actor.externalId, actor.id, entry => {
        delete entry.retirePending;
        delete entry.retireUnassigned;
        entry.retireMarkerPending = true;
        entry.retireDisposition = disposition;
        if (demoteLocal) entry.demoted = true;
      });
      publish();
      fence.assertCurrent();
      await writeCompanionDeletionMarker(api, actor.id, disposition);
      actor.deleteDisposition = disposition;
      const currentEntry = state.bot(actor.externalId);
      if (currentEntry?.actorId === actor.id && currentEntry.retireMarkerPending && currentEntry.retireDisposition === disposition) {
        state.update(actor.externalId, actor.id, entry => {
          clearPendingRetire(entry);
          if (demoteLocal) entry.demoted = true;
        });
      }
      publish();
      return true;
    }
    state.update(actor.externalId, actor.id, entry => {
      clearPendingRetire(entry);
      if (demoteLocal) entry.demoted = true;
    });
    publish();
    return true;
  }

  class MissingRunnableCopy extends Error {}

  async function flush(botId: string, options: { preferencesOnly?: boolean; validateValues?: (values: CompanionPreferenceValue[]) => void } = {}) {
    const waiting = waitCloudSyncSettled();
    if (waiting) await waiting;
    const bot = pick(null).find(candidate => candidate.botId === botId);
    if (!bot) throw new MissingRunnableCopy('NOT_HOME');
    options.validateValues?.(await input.host.readValues(botId, 'skills'));
    await mirror.syncBot(bot.botId, bot.actorId, bot.name, {
      drain: true,
      allowed: () => settledRunnable(bot.botId, bot.actorId),
    });
    await input.syncProfile?.(bot.botId);
    for (let pass = 0; ; pass += 1) {
      if (await uploader.syncBot(bot.botId, bot.actorId, Number.POSITIVE_INFINITY, { requireAll: true, ...options }) === 0) break;
      if (pass >= 2) throw new Error('COMPANION_STILL_CHANGING');
    }
  }

  function syncFailure(error: unknown): CompanionCloudActionResult {
    const code = errorCode(error);
    const status = error instanceof Error && 'status' in error ? error.status : undefined;
    const clientError = typeof status === 'number' && status >= 400 && status < 500;
    return ['NOT_HOME', COMPANION_VALUE_TOO_LARGE, COMPANION_READ_INCOMPLETE, 'COMPANION_STILL_CHANGING', 'INVALID_AVATAR', 'AVATAR_UPLOAD_FAILED'].includes(code)
      ? { ok: false, code: 'FAILED' } : actionFailure(error, clientError ? 'FAILED' : 'OFFLINE');
  }

  async function flushOwn(botId: string, options: { preferencesOnly?: boolean } = {}): Promise<CompanionCloudActionResult> {
    if (!input.selfDeviceId || actorOf(botId)?.homeDeviceId !== input.selfDeviceId) return { ok: false, code: 'HOME_CONFLICT' };
    if (input.paused?.(botId)) return { ok: false, code: 'PAUSED' };
    if (await input.host.isBotBusy?.(botId)) return { ok: false, code: 'BUSY' };
    try {
      await flush(botId, options);
      if (await input.host.isBotBusy?.(botId)) return { ok: false, code: 'BUSY' };
      return { ok: true };
    }
    catch (error) {
      input.log?.warn('Companion flush did not finish', { code: errorCode(error) });
      return syncFailure(error);
    }
  }

  async function settleBusy(botId: string, whenBusy: CompanionSwitchOptions['whenBusy']): Promise<boolean> {
    const busy = async () => !!(await input.host.isBotBusy?.(botId));
    if (!(await busy())) return true;
    if (!whenBusy) return false;
    if (whenBusy === 'stop') await input.host.stopBotTurns?.(botId).catch(error => {
      input.log?.warn('Companion turns could not be stopped before a move', { code: errorCode(error) });
    });
    const deadline = Date.now() + (whenBusy === 'stop' ? COMPANION_STOP_SETTLE_MS : COMPANION_BUSY_WAIT_MS);
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, BUSY_POLL_MS));
      if (!live()) return false;
      if (!(await busy())) return true;
    }
    return false;
  }

  async function targetVersion(deviceId: string): Promise<number> {
    if (input.host.receiveCompanionVersion) return input.host.receiveCompanionVersion(deviceId).catch(() => 0);
    if (input.host.homeLink) return (input.host.homeLink.receiveVersion ?? input.host.homeLink.version)(deviceId).catch(() => 0);
    const probe = input.host.probeCompanionCloud;
    if (!probe) return COMPANION_CLOUD_TEAMMATE_PROJECT_VERSION;
    return (await probe(deviceId).catch(() => false)) ? COMPANION_CLOUD_TEAMMATE_PROJECT_VERSION : 0;
  }

  async function handOver(actor: CompanionRuntimeActor, targetDeviceId: string, targetVersion: number): Promise<CompanionCloudActionResult> {
    const host = input.host.materializer;
    const turnActive = async () => !!(await input.host.isBotBusy?.(actor.externalId));
    if (await turnActive()) return { ok: false, code: 'BUSY' };
    let sessionId: string | null;
    let clearedAt: number | null = null;
    try {
      sessionId = await input.host.canonicalSession(actor.externalId);
      if (sessionId) {
        if (!host?.sessionClearedAt) return { ok: false, code: 'NOT_ENABLED' };
        clearedAt = await host.sessionClearedAt(sessionId);
      }
      await flush(actor.externalId, {
        preferencesOnly: targetVersion < COMPANION_CLOUD_STORE_READ_VERSION,
        validateValues: targetVersion < COMPANION_CLOUD_SKILL_SOURCE_VERSION ? checkLegacySkillSizes : undefined,
      });
      await checkProfileSources(actor);
    }
    catch (error) {
      input.log?.warn('Companion hand-over stopped: sync did not finish', { actorId: actor.id, code: errorCode(error) });
      if (error instanceof MissingRunnableCopy && actorOf(actor.externalId)?.homeDeviceId === input.selfDeviceId) {
        return { ok: false, code: 'FAILED', handOverFailure: 'HOME_NOT_READY' };
      }
      if (error instanceof SkillTargetOutdated) return { ok: false, code: 'SKILL_TARGET_OUTDATED', oversizedSkill: error.skill };
      return error instanceof BotProfileSourceTooLong ? actionFailure(error) : syncFailure(error);
    }
    if (await turnActive()) return { ok: false, code: 'BUSY' };
    const release = sessionId ? tryBeginSessionWrite(sessionId, 'handover') : null;
    if (sessionId && !release) return { ok: false, code: 'BUSY' };
    try {
      if (await input.host.canonicalSession(actor.externalId) !== sessionId ||
        (sessionId && (!host?.sessionClearedAt || await host.sessionClearedAt(sessionId) !== clearedAt))) return { ok: false, code: 'BUSY' };
      fence.assertCurrent();
      await input.api(`/actors/${actor.id}`, 'PATCH', { homeDeviceId: targetDeviceId, expectedHomeDeviceId: input.selfDeviceId });
    } catch (error) {
      const failure = homeActionFailure('transfer', actor.externalId, error);
      await refreshForeground?.().catch(() => undefined);
      return failure;
    } finally {
      release?.();
    }
    if (input.assertWriteAccess && !live()) return { ok: true };
    actor.homeDeviceId = targetDeviceId;
    uploader.invalidate(actor.externalId);
    state.update(actor.externalId, actor.id, entry => { entry.demoted = true; });
    publish();
    return { ok: true };
  }

  const settling = new Map<string, Promise<void>>();

  async function restoreSyncAfterHomeConflict(
    botId: string,
    actorId: string,
    previous?: CompanionCloudSyncSetting,
    previousCleared = false,
  ) {
    const write = input.host.writeCloudSync;
    const sync = input.cloudSync;
    let changed = false;
    if (sync) {
      const current = syncOf(botId);
      const target: CompanionCloudSyncSetting = previous ?? current;
      if (current.off !== target.off || current.since !== target.since) {
        if (!write) return;
        await write(botId, !target.off, target.since, fence.assertCurrent);
        sync.set(botId, { off: target.off, ...(target.since !== undefined ? { since: target.since } : {}) });
        changed = true;
      }
    }
    const existing = state.bot(botId);
    if (existing?.actorId === actorId) {
      const keepCleared = previous ? previousCleared : existing.cloudCleared === true;
      if (existing.cloudClear !== undefined || Boolean(existing.cloudCleared) !== keepCleared) {
        state.update(botId, actorId, entry => {
          delete entry.cloudClear;
          if (keepCleared) entry.cloudCleared = true;
          else delete entry.cloudCleared;
        });
        changed = true;
      }
    }
    if (changed) publish();
  }

  function settleLocalOnly(botId: string, mode: 'foreground' | 'background'): Promise<void> {
    const running = settling.get(botId);
    if (running) return running;
    const retryKey = `cloud-sync:${botId}`;
    const disableRetryKey = `cloud-sync-disable:${botId}`;
    const noteDisableRetry = (error: unknown) => {
      if (input.backgroundIdentity?.isDeferred(error)) return;
      const status = (error as { status?: unknown })?.status;
      if (status !== 429 && status !== 401 && status !== 409) {
        autoRetryAt.set(disableRetryKey, Date.now() + AUTO_RETRY_MS);
      }
    };
    const task = (async () => {
      const api = mode === 'background' ? backgroundIdentityApi : input.api;
      const self = input.selfDeviceId;
      const actor = cloudActor(botId);
      if (!self || !actor) return;
      let clear = clearFor(actor);
      if (!localOnly(botId) && (!clear || actor.homeDeviceId !== self)) return;
      if ((actor.homeDeviceId != null && actor.homeDeviceId !== self) || state.isDemoted(botId) || installOwner(botId) === 'other') {
        throw homeConflict(actor.homeDeviceId);
      }
      const patch = async (disabled: boolean, request = api, assertWriteCurrent = fence.assertCurrent) => {
        assertWriteCurrent();
        const home = actor.homeDeviceId ?? null;
        try {
          await withCompanionRequestGuard(
            assertWriteCurrent,
            () => request(`/actors/${actor.id}`, 'PATCH', { disabled, ...(home === null ? { homeDeviceId: self } : {}), expectedHomeDeviceId: home }),
          );
        } catch (error) {
          const conflict = chatRejection(error, 409, 'HOME_DEVICE_CONFLICT');
          if (conflict) actor.homeDeviceId = typeof conflict.homeDeviceId === 'string' ? conflict.homeDeviceId : null;
          throw error;
        }
        assertWriteCurrent();
        actor.disabled = disabled;
        if (!disabled) actor.deleteDisposition = null;
        actor.homeDeviceId = self;
      };
      const finishDisable = async (request: CompanionApi) => {
        try {
          await patch(true, request, assertClearCurrent);
        } catch (error) {
          noteDisableRetry(error);
          throw error;
        }
        autoRetryAt.delete(disableRetryKey);
        state.update(botId, actor.id, entry => {
          if (entry.cloudClear) delete entry.cloudClear.disablePending;
        });
        publish();
      };
      let verifiedEpoch: number | null = null;
      const assertClearCurrent = () => {
        fence.assertCurrent();
        const current = cloudActor(botId);
        if (state.isDemoted(botId) || installOwner(botId) === 'other') {
          throw homeConflict(current?.homeDeviceId ?? actor.homeDeviceId);
        }
        if (!current) {
          throw new Error('ACTOR_REGISTRY_UNAVAILABLE');
        }
        if (current.id !== actor.id || (current.homeDeviceId != null && current.homeDeviceId !== self)) {
          throw homeConflict(current.homeDeviceId);
        }
        if (installId && (verifiedEpoch === null || !currentInstallEpoch(botId, verifiedEpoch))) {
          const settled = settledInstallOwner(botId, actor.id);
          if (settled === 'other' || settled === 'handed') throw homeConflict(current.homeDeviceId);
          dropStaleMineInstall(botId, installEpochs.get(botId) ?? (verifiedEpoch ?? 0) + 1);
          throw new Error('INSTALL_CHECK_SUPERSEDED');
        }
      };
      const ensureInstallOwner = async (request: CompanionApi): Promise<boolean> => {
        if (verifiedEpoch !== null && (!installId || currentInstallEpoch(botId, verifiedEpoch))) {
          assertClearCurrent();
          return true;
        }
        try {
          verifiedEpoch = await verifyLocalOnlyInstallOwner(actor, request);
        } catch (error) {
          if (mode === 'background' && input.backgroundIdentity?.isDeferred(error)) return false;
          throw error;
        }
        return true;
      };
      if (clear?.disablePending) {
        if (mode === 'background' && Date.now() < (autoRetryAt.get(disableRetryKey) ?? 0)) return;
        const request = mode === 'background' ? input.backgroundMirror?.api ?? api : api;
        try {
          if (!await ensureInstallOwner(request)) return;
          assertClearCurrent();
          await finishDisable(request);
        } catch (error) {
          if (mode === 'background' && input.backgroundIdentity?.isDeferred(error)) return;
          noteDisableRetry(error);
          throw error;
        }
        return;
      }
      if (mode === 'background' && Date.now() < (autoRetryAt.get(retryKey) ?? 0)) return;
      if (clear?.stage === 'values') {
        if (mode === 'background') {
          try { input.backgroundMirror?.check(); } catch (error) {
            if (input.backgroundIdentity?.isDeferred(error)) return;
            throw error;
          }
        }
        if (!await ensureInstallOwner(api)) return;
        assertClearCurrent();
        state.update(botId, actor.id, entry => { entry.cloudClear = { stage: 'values', disablePending: true }; });
        try {
          await patch(false, api, assertClearCurrent);
        } catch (error) {
          noteDisableRetry(error);
          throw error;
        }
        let clearError: unknown;
        let hasClearError = false;
        let readingFullPreferences = false;
        let invalidPreferencesResponse = false;
        let ownershipRecheckFailed = false;
        let mutatedValues = false;
        const reverifyClearOwner = async () => {
          verifiedEpoch = null;
          mutatedValues = false;
          if (installId) {
            const invalidatedEpoch = nextInstallEpoch(botId);
            dropStaleMineInstall(botId, invalidatedEpoch);
          }
          try {
            verifiedEpoch = await verifyLocalOnlyInstallOwner(actor, api);
          } catch (error) {
            ownershipRecheckFailed = true;
            noteDisableRetry(error);
            throw error;
          }
          assertClearCurrent();
        };
        try {
          assertClearCurrent();
          await mirror.ensureRoom(botId, actor.id, actor.name, assertClearCurrent, api);
          readingFullPreferences = true;
          await clearCompanionValues({
            api,
            state,
            ...(store ? { store } : {}),
            botId,
            actorId: actor.id,
            keep: new Set([COMPANION_INSTALL_KEY]),
            assertCurrent: assertClearCurrent,
            onPreferencesRead: rows => {
              readingFullPreferences = false;
              verifyPreferencesInstallRow(actor, rows);
            },
            onRevisionConflict: reverifyClearOwner,
            onStoreRevisionsRead: reverifyClearOwner,
            onValuesMutated: () => {
              mutatedValues = true;
            },
          });
          assertClearCurrent();
          if (mutatedValues) {
            verifiedEpoch = null;
            if (installId) {
              const invalidatedEpoch = nextInstallEpoch(botId);
              dropStaleMineInstall(botId, invalidatedEpoch);
            }
          }
          state.update(botId, actor.id, entry => { entry.cloudClear = { stage: 'room', disablePending: true }; });
        } catch (error) {
          clearError = error;
          hasClearError = true;
          verifiedEpoch = null;
          const status = (error as { status?: unknown })?.status;
          invalidPreferencesResponse = error instanceof Error
            && (error.message === 'PREFERENCES_RESPONSE_INVALID'
              || (readingFullPreferences
                && (error.message === 'INVALID_CHAT_RESPONSE' || error.message === 'CHAT_RESPONSE_INVALID')
                && status !== 401 && status !== 409 && status !== 429));
          const revisionConflict = Boolean(chatRejection(error, 409, 'REVISION_CONFLICT'));
          if ((invalidPreferencesResponse || revisionConflict) && installId) {
            const invalidatedEpoch = nextInstallEpoch(botId);
            dropStaleMineInstall(botId, invalidatedEpoch);
          }
          if (invalidPreferencesResponse) {
            noteDisableRetry(error);
          }
        }
        const conflict = hasClearError && Boolean(chatRejection(clearError, 409, 'HOME_DEVICE_CONFLICT'));
        const actorRegistryUnavailable = hasClearError && clearError instanceof Error && clearError.message === 'ACTOR_REGISTRY_UNAVAILABLE';
        if (actorRegistryUnavailable) {
          noteDisableRetry(clearError);
        }
        if (!conflict && !invalidPreferencesResponse && !ownershipRecheckFailed && !actorRegistryUnavailable && live() && Boolean(cloudActor(botId))) {
          let disableError: unknown;
          let hasDisableError = false;
          try {
            if (!await ensureInstallOwner(input.api)) return;
            assertClearCurrent();
            await finishDisable(input.api);
          } catch (error) {
            noteDisableRetry(error);
            disableError = error;
            hasDisableError = true;
          }
          if (hasDisableError) throw disableError;
        }
        if (hasClearError) throw clearError;
        clear = clearFor(actor);
      }
      if (!actor.disabled) {
        if (!await ensureInstallOwner(api)) return;
        assertClearCurrent();
        await patch(true, api, assertClearCurrent);
        input.log?.info?.('Companion cloud sync is off; its cloud identity is disabled', { actorId: actor.id });
        publish();
      }
      if (clear?.stage === 'room' && mode === 'foreground') {
        await ensureInstallOwner(api);
        assertClearCurrent();
        roomClears.kick(botId, 0);
      }
      autoRetryAt.delete(retryKey);
      autoRetryAt.delete(disableRetryKey);
    })().catch(error => {
      if (mode === 'background' && live() && chatRejection(error, 409, 'HOME_DEVICE_CONFLICT')) {
        autoRetryAt.delete(disableRetryKey);
        const currentActor = cloudActor(botId);
        if (currentActor && clearFor(currentActor)) {
          state.update(botId, currentActor.id, entry => { delete entry.cloudClear; });
          publish();
        }
      }
      autoRetryAt.set(retryKey, Date.now() + AUTO_RETRY_MS);
      throw error;
    }).finally(() => { settling.delete(botId); });
    settling.set(botId, task);
    return task;
  }

  async function rehydratePrunedCloudHistory(
    botId: string,
    actorId: string,
    roomId: string,
    api: CompanionApi,
    assertCurrent: () => void,
  ): Promise<void> {
    const host = input.host.materializer;
    if (!host) throw new Error('CLOUD_REHYDRATE_UNAVAILABLE');
    const sessionId = await input.host.canonicalSession(botId);
    if (!sessionId) throw new Error('CLOUD_REHYDRATE_UNAVAILABLE');
    assertCurrent();
    const latestRebuildAt = host.latestContextRebuildAt
      ? await host.latestContextRebuildAt(sessionId)
      : null;
    assertCurrent();
    const hadPendingRebuild = state.bot(botId)?.actorId === actorId && Boolean(state.bot(botId)?.pendingRebuild);
    let markedRebuild = false;
    let mayHaveCommittedQualifying = false;
    let needsRebuild = hadPendingRebuild;
    const markPendingRebuild = () => {
      if (markedRebuild) return;
      try {
        state.update(botId, actorId, next => { next.pendingRebuild = true; }, { required: true });
      } catch (error) {
        if (errorCode(error) === 'OWNER_CHANGED') throw error;
        const code = structuredErrorCode(error) ?? 'SYNC_STATE_PERSIST_FAILED';
        throw Object.assign(new Error(code), { code });
      }
      markedRebuild = true;
    };
    const rehydrateHost = {
      ...host,
      insertHistory: async (...args: Parameters<typeof host.insertHistory>) => {
        assertCurrent();
        const [, row] = args;
        const qualifies = latestRebuildAt === null || row.createdAt > latestRebuildAt;
        if (qualifies) markPendingRebuild();
        const previouslyCommitted = mayHaveCommittedQualifying;
        if (qualifies) mayHaveCommittedQualifying = true;
        try {
          return await host.insertHistory(...args);
        } catch (error) {
          const code = structuredErrorCode(error) ?? errorCode(error);
          if (qualifies && !previouslyCommitted
            && (code === 'REMOTE_OPTIMISTIC_INPUT_CLEARED' || code === 'HISTORY_IMAGE_COMMIT_FAILED')) {
            mayHaveCommittedQualifying = false;
          }
          throw error;
        }
      },
    };
    const guardedApi: CompanionApi = <T>(route: string, method?: string, data?: unknown, targetActorId?: string) =>
      withCompanionRequestGuard(assertCurrent, () => api<T>(route, method, data, targetActorId));
    try {
      const imported = await importCloudHistoryDetailed({
        api: guardedApi,
        host: rehydrateHost,
        sessionId,
        botActorId: actorId,
        roomId,
        fence: { assertCurrent },
        mode: 'full',
        ...(input.media ? { download: input.media.download } : {}),
        ...(input.log ? { log: input.log } : {}),
      });
      assertCurrent();
      needsRebuild = hadPendingRebuild
        || (imported.inserted > 0
          && (latestRebuildAt === null || (imported.maxInsertedCreatedAt ?? Number.POSITIVE_INFINITY) > latestRebuildAt));
      if (needsRebuild) {
        markPendingRebuild();
        const outcome = await rebuildPending({ state, host, botId, actorId, sessionId, fence: { assertCurrent } });
        if (outcome === 'busy') throw new Error('REHYDRATE_REBUILD_BUSY');
        assertCurrent();
      }
      state.update(botId, actorId, next => {
        delete next.localPrunedBefore;
      });
    } finally {
      if (markedRebuild && !hadPendingRebuild && !mayHaveCommittedQualifying && !needsRebuild
        && live() && state.bot(botId)?.actorId === actorId) {
        try { state.update(botId, actorId, next => { delete next.pendingRebuild; }); } catch {}
      }
    }
  }

  const roomClears = loop(async only => {
    for (const botId of state.clearingBotIds()) {
      if (!live()) return;
      if (only && !only.has(botId)) continue;
      const entry = state.bot(botId);
      if (!entry?.cloudClear || entry.cloudClear.stage !== 'room' || entry.cloudClear.disablePending) continue;
      const actor = cloudActor(botId);
      if (!actor?.disabled || actor.id !== entry.actorId || actor.homeDeviceId !== input.selfDeviceId) continue;
      if (state.isDemoted(botId) || installOwner(botId) === 'other') {
        state.update(botId, entry.actorId, next => { delete next.cloudClear; });
        publish();
        continue;
      }
      if (entry.roomId) {
        try {
          input.backgroundMirror?.check();
          const api = input.backgroundMirror?.api ?? input.api;
          const identityApi = input.backgroundMirror?.api ?? backgroundIdentityApi;
          let verifiedEpoch: number | null = await verifyLocalOnlyInstallOwner(actor, identityApi);
          const assertRoomClearCurrent = () => {
            fence.assertCurrent();
            const currentEntry = state.bot(botId);
            if (!currentEntry?.cloudClear || currentEntry.cloudClear.stage !== 'room' || currentEntry.cloudClear.disablePending) {
              throw new Error('ROOM_CLEAR_STOPPED');
            }
            const currentActor = cloudActor(botId);
            if (state.isDemoted(botId) || installOwner(botId) === 'other') {
              throw homeConflict(currentActor?.homeDeviceId ?? actor.homeDeviceId);
            }
            if (!currentActor) {
              throw new Error('ACTOR_REGISTRY_UNAVAILABLE');
            }
            if (currentActor.id !== entry.actorId || currentActor.homeDeviceId !== input.selfDeviceId) {
              throw homeConflict(currentActor.homeDeviceId);
            }
            if (installId && (verifiedEpoch === null || !currentInstallEpoch(botId, verifiedEpoch))) {
              const settled = settledInstallOwner(botId, entry.actorId);
              if (settled === 'other' || settled === 'handed') throw homeConflict(currentActor.homeDeviceId);
              dropStaleMineInstall(botId, installEpochs.get(botId) ?? (verifiedEpoch ?? 0) + 1);
              throw new Error('INSTALL_CHECK_SUPERSEDED');
            }
            if (!currentActor.disabled) throw new Error('ROOM_CLEAR_STOPPED');
          };
          if (state.bot(botId)?.localPrunedBefore !== undefined) {
            assertRoomClearCurrent();
            await rehydratePrunedCloudHistory(botId, entry.actorId, entry.roomId, api, assertRoomClearCurrent);
            assertRoomClearCurrent();
          }
          if (!await clearCompanionRoom({
            api,
            state,
            botId,
            actorId: entry.actorId,
            roomId: entry.roomId,
            assertCurrent: assertRoomClearCurrent,
            onPageRead: async () => {
              verifiedEpoch = null;
              if (installId) {
                const invalidatedEpoch = nextInstallEpoch(botId);
                dropStaleMineInstall(botId, invalidatedEpoch);
              }
              verifiedEpoch = await verifyLocalOnlyInstallOwner(actor, identityApi);
            },
          })) continue;
          assertRoomClearCurrent();
        } catch (error) {
          if (error instanceof Error && error.message === 'ROOM_CLEAR_STOPPED') continue;
          if (chatRejection(error, 409, 'HOME_DEVICE_CONFLICT')) {
            if (live()) {
              state.update(botId, entry.actorId, next => { delete next.cloudClear; });
              publish();
            }
            continue;
          }
          if (!live() || input.backgroundIdentity?.isDeferred(error) || (error as { status?: unknown })?.status === 429) return;
          input.log?.warn('Companion cloud conversation clear will retry', { actorId: entry.actorId, code: errorCode(error) });
          continue;
        }
      }
      state.update(botId, entry.actorId, next => { delete next.cloudClear; next.cloudCleared = true; });
      publish();
    }
  }, 30_000, 0);

  const runtime: CompanionCloudRuntime = {
    state,
    kickUploads: botId => uploads.kick(botId),
    kickMirror: botId => mirrors.kick(botId),
    roomIdFor: botId => state.bot(botId)?.roomId ?? null,
    isDirectRoom: roomId => state.botForRoom(roomId) !== null,
    syncNow: async () => { await uploads.run(); await mirrors.run(); },
    pruneHotWindowNow: () => hotWindowPruner
      ? hotWindowPruner.exclusive(runHotWindowPruneTick)
      : runHotWindowPruneTick(),

    async reconcile(localProfiles) {
      const self = input.selfDeviceId;
      if (!self || !live()) return;
      for (const actor of input.actors?.() ?? []) {
        if (actor.kind !== 'bot') continue;
        const botId = actor.externalId;
        if (switchingSync.has(botId)) continue;
        const local = localProfiles.find(profile => profile.id === botId);
        const clearingHere = !!clearFor(actor) && actor.homeDeviceId === self;
        if ((local && localOnly(botId)) || clearingHere) {
          try {
            if (actor.homeDeviceId != null && actor.homeDeviceId !== self) {
              await restoreSyncAfterHomeConflict(botId, actor.id);
            } else {
              await settleLocalOnly(botId, 'background');
            }
          } catch (error) {
            if (!chatRejection(error, 409, 'HOME_DEVICE_CONFLICT')) {
              input.log?.warn('Companion cloud sync switch-off will retry', { actorId: actor.id, code: errorCode(error) });
            }
          }
          if (!live()) return;
          if (localOnly(botId) || clearingHere) continue;
        }
        const waitingActor = missingModelActors.get(botId);
        if (waitingActor && (waitingActor !== actor.id || actor.disabled || actor.homeDeviceId !== self)) {
          missingModelActors.delete(botId);
          autoRetryAt.delete(botId);
        }
        const failure = profileFailures.get(botId);
        if (failure && (failure.actorId !== actor.id || actor.disabled || actor.homeDeviceId !== self)) {
          profileFailures.delete(botId);
          autoRetryAt.delete(botId);
        }
        const blockedMemory = oversizedMemoryBlocks.get(botId);
        if (blockedMemory && (blockedMemory.actorId !== actor.id || actor.disabled || actor.homeDeviceId !== self)) {
          oversizedMemoryBlocks.delete(botId);
          autoRetryAt.delete(botId);
        }
        let entry = state.bot(botId);
        if (actor.disabled && entry?.actorId === actor.id) {
          if (entry.retirePending) {
            const promoteMarker = entry.retireUnassigned === true
              && entry.retireDisposition != null
              && !actor.deleteDisposition
              && (actor.homeDeviceId ?? null) === null;
            entry = state.update(botId, actor.id, next => {
              delete next.retirePending;
              delete next.retireUnassigned;
              if (promoteMarker) {
                next.retireMarkerPending = true;
              } else if (!next.retireMarkerPending) {
                delete next.retireDisposition;
              }
            });
          }
          if (entry.retireMarkerPending && entry.retireDisposition) {
            if (Date.now() >= (autoRetryAt.get(`retire-marker:${botId}`) ?? 0)) {
              autoRetryAt.set(`retire-marker:${botId}`, Date.now() + AUTO_RETRY_MS);
              const pendingDisposition = entry.retireDisposition;
              void writeCompanionDeletionMarker(backgroundIdentityApi, actor.id, pendingDisposition)
                .then(() => {
                  if (!live()) return;
                  actor.deleteDisposition = pendingDisposition;
                  const currentEntry = state.bot(botId);
                  if (currentEntry?.actorId === actor.id && currentEntry.retireMarkerPending && currentEntry.retireDisposition === pendingDisposition) {
                    state.update(botId, actor.id, clearPendingRetire);
                  }
                })
                .catch(error => {
                  if (chatRejection(error, 409, 'REVISION_CONFLICT')) {
                    if (!live()) return;
                    const currentEntry = state.bot(botId);
                    if (currentEntry?.actorId === actor.id && currentEntry.retireMarkerPending && currentEntry.retireDisposition === pendingDisposition) {
                      state.update(botId, actor.id, clearPendingRetire);
                    }
                    return;
                  }
                  input.log?.warn('Companion deletion marker will retry', {
                    actorId: actor.id,
                    code: structuredErrorCode(error) ?? 'RETRY_PENDING',
                  });
                });
            }
          }
        }
        const matchingActors = (input.actors?.() ?? []).filter(candidate => candidate.kind === 'bot' && candidate.externalId === botId);
        const matchesThisActor = entry ? entry.actorId === actor.id : matchingActors.length === 1 && matchingActors[0]?.id === actor.id;
        if (actor.disabled && input.onRetiredCopy && (!matchesThisActor || actorOf(botId)
          || autoPending.has(botId) || materializing.has(botId) || repairing.has(botId))) continue;
        if (entry && entry.actorId !== actor.id) entry = state.update(botId, actor.id, () => undefined);
        if (entry?.profileCorrection && (actor.disabled || actor.homeDeviceId !== entry.profileCorrection.homeDeviceId)) {
          entry = state.update(botId, actor.id, next => { delete next.profileCorrection; });
        }
        if (actor.disabled) {
          identityConflicts.delete(botId);
          if (local && local.status !== 'deleting' && !entry?.demoted) {
            uploader.invalidate(botId);
            state.update(botId, actor.id, next => { next.demoted = true; });
            input.log?.info?.('Companion was disabled in the cloud; local copy demoted', { actorId: actor.id });
          }
          if (local && local.status !== 'deleting' && local.status !== 'archived' && input.host.retireLocalCopy) {
            const warning = `archive:${actor.id}`;
            try {
              await input.host.retireLocalCopy(botId, live);
              autoRetryAt.delete(warning);
            } catch (error) {
              const now = Date.now();
              if (live() && now >= (autoRetryAt.get(warning) ?? 0)) {
                autoRetryAt.set(warning, now + AUTO_RETRY_MS);
                input.log?.warn('Retired companion copy will retry', { code: errorCode(error) });
              }
            }
            if (!live()) return;
          }
          if (actor.homeDeviceId === null && local && local.status !== 'deleting') input.onRetiredCopy?.(actor);
          continue;
        }
        if (entry?.retirePending) {
          const actorHome = actor.homeDeviceId ?? null;
          const expectedHome = entry.retireUnassigned ? null : self;
          if (actorHome !== expectedHome) {
            entry = state.update(botId, actor.id, clearPendingRetire);
          } else {
            if (Date.now() >= (autoRetryAt.get(`retire:${botId}`) ?? 0)) {
              autoRetryAt.set(`retire:${botId}`, Date.now() + AUTO_RETRY_MS);
              const isUnassigned = entry.retireUnassigned === true;
              const retry = isUnassigned
                ? retireUnassigned(actor, 'background', entry.retireDisposition ?? null)
                : retireOwned(actor, 'background', entry.retireDisposition ?? null);
              void retry.catch(error => input.log?.warn('Companion retire will retry', {
                actorId: actor.id,
                code: isUnassigned ? (structuredErrorCode(error) ?? 'RETRY_PENDING') : errorCode(error),
              }));
            }
            continue;
          }
        }
        if (actor.homeDeviceId === self && local && !profileFailures.has(botId)) checkInstall(actor);
        if (actor.homeDeviceId && actor.homeDeviceId !== self) {
          identityConflicts.delete(botId);
          if (local && local.status !== 'deleting' && !entry?.demoted) {
            uploader.invalidate(botId);
            state.update(botId, actor.id, next => { next.demoted = true; });
            input.log?.info?.('Companion now runs on another computer; local copy demoted', { actorId: actor.id });
          }
        } else if (actor.homeDeviceId === self && input.host.materializer) {
          const ranHere = !!entry?.mirror || entry?.prefsSeeded === true;
          if (installOwner(botId) !== 'other' && (entry?.demoted === true || (!local && !ranHere))) scheduleAuto(actor);
        }
      }
    },

    async repairProfile(botId, request) {
      if (!live() || !input.selfDeviceId || !input.host.materializer) return { ok: false, code: 'NOT_ENABLED' };
      if (await input.host.isBotBusy?.(botId)) return { ok: false, code: 'BUSY' };
      const actor = actorOf(botId);
      if (!actor || actor.disabled) return { ok: false, code: 'FAILED', profileRepairError: 'changed' };
      if (repairing.has(botId) || autoPending.has(botId) || materializing.has(botId)) return { ok: false, code: 'BUSY' };
      repairing.add(botId);
      try {
        fence.assertCurrent();
        if (request?.action === 'read') {
          const row = await readCompanionRestoreValue(input.api, store, actor.id, COMPANION_PROFILE_KEY);
          fence.assertCurrent();
          if (!row || actorOf(botId)?.id !== actor.id) throw new CompanionProfileRepairError('changed');
          const fields = profileRepairFields(row);
          if (!fields.length) throw new CompanionProfileRepairError('changed');
          const token = randomUUID();
          repairDrafts.set(botId, { token, actorId: actor.id, home: actor.homeDeviceId ?? null, version: profileRepairVersion(row) });
          return { ok: true, draft: { token, fields } };
        }
        const draft = repairDrafts.get(botId);
        if (request?.action !== 'save' || !draft || request.token !== draft.token || actor.id !== draft.actorId
          || (actor.homeDeviceId ?? null) !== draft.home) throw new CompanionProfileRepairError('changed');
        const result = await mirrors.exclusive(async () => {
          const correction = { version: draft.version, values: request.values, actorId: draft.actorId, home: draft.home };
          const repaired = await uploads.exclusive(async () => {
            const local = await input.host.materializer!.readProfile(botId);
            fence.assertCurrent();
            if (local && local.status !== 'deleting' && draft.home === input.selfDeviceId && !state.isDemoted(botId) && installOwner(botId) === 'mine') {
              return repairOwnProfile(actor, correction);
            }
            return null;
          });
          return repaired ?? runtime.takeOver(botId, correction);
        });
        if (result.ok) repairDrafts.delete(botId);
        return result;
      } catch (error) { return actionFailure(error); }
      finally { repairing.delete(botId); }
    },

    async takeOver(botId, optionsOrCorrection) {
      type TakeOverCorrection = ProfileCorrection & { actorId: string; home: string | null };
      let correction: TakeOverCorrection | undefined = optionsOrCorrection && 'actorId' in optionsOrCorrection && 'values' in optionsOrCorrection
        ? optionsOrCorrection : undefined;
      const allowMissingProfileOption = !correction && !!optionsOrCorrection
        && 'allowMissingProfile' in optionsOrCorrection && optionsOrCorrection.allowMissingProfile === true;
      if (repairing.has(botId) && !correction) return { ok: false, code: 'BUSY' };
      const self = input.selfDeviceId;
      if (!self || !live() || !input.host.materializer || localOnly(botId)) return { ok: false, code: 'NOT_ENABLED' };
      let actor = actorOf(botId);
      if (!actor) {
        try { await refreshForeground?.(); } catch (error) {
          return homeActionFailure('takeOver', botId, error, { stage: 'actor-lookup' });
        }
        actor = actorOf(botId);
      }
      if (!actor) return homeActionFailure('takeOver', botId, new Error('COMPANION_NOT_FOUND'), { stage: 'actor-lookup' });
      const actorId = actor.id;
      const pendingCorrection = state.bot(botId);
      if (!correction && pendingCorrection?.actorId === actorId && pendingCorrection.profileCorrection
        && !pendingCorrection.profileCorrection.restored && actor.homeDeviceId === input.selfDeviceId
        && pendingCorrection.profileCorrection.homeDeviceId === actor.homeDeviceId) {
        correction = { ...pendingCorrection.profileCorrection, actorId, home: actor.homeDeviceId };
      }
      const assertRepairHome = () => {
        if (!correction) return;
        const current = actorOf(botId);
        if (!current || current.disabled || current.id !== correction.actorId
          || (current.homeDeviceId ?? null) !== correction.home) throw new CompanionProfileRepairError('changed');
      };
      let missingProfileFallback = false;
      try {
        assertRepairHome();
        let templateId: unknown;
        try {
          const profile = await checkProfileSources(actor, correction);
          templateId = (profile as { templateId?: unknown }).templateId;
        } catch (error) {
          if (!correction && error instanceof Error && error.message === 'PROFILE_SNAPSHOT_MISSING'
            && (actor.homeDeviceId === self || allowMissingProfileOption)) {
            missingProfileFallback = true;
            templateId = isCindyCompanion(actor.externalId, null) ? 'cindy' : undefined;
          } else {
            throw error;
          }
        }
        await assertCompanionIdentity(input.host.materializer, actor.externalId, templateId, fence);
        assertRepairHome();
        identityConflicts.delete(actor.externalId);
      } catch (error) {
        recordProfileFailure(actor, actorId, error);
        return homeActionFailure('takeOver', botId, error, { stage: 'profile-check' });
      }
      uploader.invalidate(botId);
      try {
        await input.api(`/actors/${actor.id}`, 'PATCH', { homeDeviceId: self,
          expectedHomeDeviceId: correction ? correction.home : actor.homeDeviceId ?? null });
      } catch (error) {
        const failure = homeActionFailure('takeOver', botId, error, { stage: 'home-cas' });
        if (!failure.ok && failure.code === 'HOME_CONFLICT') {
          actor.homeDeviceId = failure.homeDeviceId ?? null;
          await refreshForeground?.().catch(() => undefined);
          publish();
        }
        return failure;
      }
      if (input.assertWriteAccess && !live()) return { ok: false, code: 'REMOTE_RESULT_UNKNOWN' };
      actor.homeDeviceId = self;
      let stage: TakeOverFailureStage = 'local-demotion';
      try {
        demoteNow(actor);
        stage = 'install-claim';
        if (await claimInstall(actor, 'takeover', input.api) !== 'mine') {
          return homeActionFailure('takeOver', botId, new Error('INSTALL_CLAIM_LOST'), { stage });
        }
        stage = 'local-restore';
        if (correction) {
          const accepted = { homeDeviceId: self, version: correction.version,
            values: Object.fromEntries(Object.entries(correction.values).map(([key, value]) => [key, value.trim()])) };
          state.update(botId, actorId, entry => {
            const previous = entry.profileCorrection;
            entry.profileCorrection = { ...accepted, ...(previous?.version === accepted.version
              && canonicalJson(previous.values) === canonicalJson(accepted.values) && previous.backedUp ? { backedUp: true } : {}) };
          });
        }
        await materialize(actor, correction, { allowMissingProfile: missingProfileFallback, resilient: true });
        identityConflicts.delete(actor.externalId);
        profileFailures.delete(actor.externalId);
        missingModelActors.delete(actor.externalId);
        oversizedMemoryBlocks.delete(actor.externalId);
        autoRetryAt.delete(actor.externalId);
      } catch (error) {
        if (input.assertWriteAccess && !live()) return { ok: false, code: 'REMOTE_RESULT_UNKNOWN' };
        const current = actorOf(actor.externalId);
        if (live() && current?.id === actorId && current.homeDeviceId === self
          && state.isDemoted(actor.externalId) && installOwner(actor.externalId) === 'mine') {
          if (isCompanionModelUnavailableError(error)) {
            profileFailures.delete(actor.externalId);
            missingModelActors.set(actor.externalId, actorId);
          } else {
            missingModelActors.delete(actor.externalId);
          }
        }
        recordProfileFailure(actor, actorId, error);
        publish();
        return homeActionFailure('takeOver', botId, error, { stage });
      }
      publish(); mirrors.kick(actor.externalId);
      uploads.kick(actor.externalId, missingProfileFallback && input.initialKick !== false ? 0 : undefined);
      return { ok: true };
    },

    async transferTargets(botId) {
      const devices = (await input.host.listDevices?.().catch(() => []) ?? []).filter(isCompanionTransferTarget);
      const versions = await Promise.all(devices.map(device => targetVersion(device.deviceId)));
      const homeHere = () => !!input.selfDeviceId && live() && botId !== undefined && actorOf(botId)?.homeDeviceId === input.selfDeviceId;
      const cloudCanRunPlans = (deviceId: string, index: number) => isCloudDeviceId(deviceId)
        && versions[index]! >= COMPANION_CLOUD_TEAMMATE_PROJECT_VERSION;
      const hasProjectAutomations = botId !== undefined && homeHere()
        && devices.some((device, index) => cloudCanRunPlans(device.deviceId, index))
        && await input.host.hasProjectAutomations?.(botId).catch(() => false);
      const showNotice = hasProjectAutomations && homeHere();
      return devices.flatMap((device, index) => versions[index]! < 1 ? [] : [{ deviceId: device.deviceId, name: device.name, online: device.online,
        ...(versions[index]! < COMPANION_CLOUD_TEAMMATE_PROJECT_VERSION ? { outdated: true } : {}),
        ...(showNotice && cloudCanRunPlans(device.deviceId, index) ? { projectAutomationNotice: true as const } : {}) }]);
    },

    async transfer(botId, targetDeviceId, options) {
      const self = input.selfDeviceId;
      if (!self || !live() || localOnly(botId)) return { ok: false, code: 'NOT_ENABLED' };
      const actor = actorOf(botId);
      if (!actor || actor.homeDeviceId !== self) {
        homeActionFailure('transfer', botId, new Error(actor ? 'NOT_HOME' : 'COMPANION_NOT_FOUND'));
        return { ok: false, code: 'FAILED', homeDeviceId: actor?.homeDeviceId ?? null };
      }
      const devices = await input.host.listDevices?.().catch(() => []) ?? [];
      const target = devices.find(device => device.deviceId === targetDeviceId && isCompanionTransferTarget(device));
      const targetVersionNow = target ? await targetVersion(targetDeviceId) : 0;
      if (!target || targetVersionNow < 1) return { ok: false, code: 'TARGET_UNAVAILABLE' };
      if (!(await settleBusy(actor.externalId, options?.whenBusy))) return { ok: false, code: 'BUSY' };
      return mirrors.exclusive(() => uploads.exclusive(() => handOver(actor, targetDeviceId, targetVersionNow)));
    },

    async homeChoices(botId, includeProjectNotice = true) {
      const self = input.selfDeviceId;
      const actor = actorOf(botId);
      const home = actor?.homeDeviceId ?? null;
      if (!self || !live() || localOnly(botId)) return { homeDeviceId: home, mode: 'unavailable', reason: 'NOT_ENABLED', targets: [] };
      if (!actor) return { homeDeviceId: null, mode: 'unavailable', reason: 'NOT_FOUND', targets: [] };
      const devices = await input.host.listDevices?.().catch(() => []) ?? [];
      const homeName = (home && devices.find(device => device.deviceId === home)?.name) || '';
      const noticeBotId = includeProjectNotice ? botId : undefined;
      if (home === self) return { homeDeviceId: home, homeName, mode: 'local', targets: await runtime.transferTargets(noticeBotId) };
      const selfDevice = devices.find(device => device.deviceId === self);
      const here: CompanionTransferTarget = { deviceId: self, name: selfDevice?.name ?? '', online: true, isSelf: true };
      const homeDevice = home ? devices.find(device => device.deviceId === home) : undefined;
      const version = home && homeDevice?.online && input.host.homeLink
        ? await input.host.homeLink.version(home).catch(() => 0) : 0;
      if (!home || version === 0) return { homeDeviceId: home, homeName, mode: 'takeOver', targets: [here] };
      if (version < COMPANION_CLOUD_REMOTE_HAND_OVER_VERSION) return { homeDeviceId: home, homeName, mode: 'unavailable', reason: 'HOME_OUTDATED', targets: [] };
      const targets = await input.host.homeLink!.targets(home, noticeBotId);
      return { homeDeviceId: home, homeName, mode: 'remote',
        targets: targets.filter(target => target.deviceId !== home).map(target => target.deviceId === self
          ? { ...target, name: target.name || here.name, isSelf: true } : { ...target, isSelf: false }),
        ...(selfDevice?.remoteControlEnabled === false && !targets.some(target => target.deviceId === self)
          ? { thisComputer: 'REMOTE_CONTROL_OFF' as const } : {}) };
    },

    async switchHome(botId, targetDeviceId, options) {
      const self = input.selfDeviceId;
      if (!self || !live() || localOnly(botId)) return { ok: false, code: 'NOT_ENABLED' };
      const choices = await runtime.homeChoices(botId, false);
      if (choices.homeDeviceId === targetDeviceId) return { ok: true };
      if (choices.mode === 'unavailable') return { ok: false, code: choices.reason === 'HOME_OUTDATED' ? 'HOME_OUTDATED' : 'FAILED' };
      const chosen = choices.targets.find(target => target.deviceId === targetDeviceId);
      if (!chosen) return { ok: false, code: 'TARGET_UNAVAILABLE' };
      if (choices.mode === 'local') return runtime.transfer(botId, targetDeviceId, options);
      if (choices.mode === 'takeOver') {
        return runtime.takeOver(botId, options?.allowMissingProfile ? { allowMissingProfile: true } : undefined);
      }
      let result: CompanionCloudActionResult;
      const remoteHandOver = input.host.homeLink?.handOver;
      if (!remoteHandOver) return { ok: false, code: 'HOME_OUTDATED' };
      try { result = await remoteHandOver(choices.homeDeviceId!, botId, targetDeviceId, options); }
      catch (error) {
        await refreshForeground?.().catch(() => undefined);
        publish();
        return homeActionFailure('switchHome', botId, error, { fallback: 'OFFLINE' });
      }
      if (result.ok || result.code === 'HOME_CONFLICT') await refreshForeground?.().catch(() => undefined);
      if (!result.ok) homeActionFailure('switchHome', botId, new Error(result.code));
      publish();
      return result;
    },

    receivePrivateReport(botId, reportId) {
      return mirrors.exclusive(async () => {
        const actor = actorOf(botId), host = input.host.materializer;
        if (!actor || !host || !live() || actor.homeDeviceId !== input.selfDeviceId || runtime.isShadowed(botId) || uploadsBlocked(botId)) return false;
        const sessionId = await input.host.canonicalSession(botId);
        if (!sessionId) throw new Error('COMPANION_TASK_UNAVAILABLE');
        const roomId = await mirror.ensureRoom(botId, actor.id, actor.name);
        const isReportActorCurrent = () => {
          const latestActor = actorOf(botId);
          return Boolean(latestActor && latestActor.id === actor.id && latestActor.homeDeviceId === input.selfDeviceId
            && !runtime.isShadowed(botId));
        };
        const reportFence = {
          assertCurrent: () => {
            fence.assertCurrent();
            if (!isReportActorCurrent()) throw new Error('COMPANION_ACTOR_CHANGED');
          },
          signal: fence.signal,
        };
        const hadPendingRebuild = state.bot(botId)?.actorId === actor.id && Boolean(state.bot(botId)?.pendingRebuild);
        let markedRebuild = false;
        let mayHaveCommitted = false;
        let totalInserted = 0;
        const markPendingRebuild = () => {
          if (markedRebuild) return;
          try {
            state.update(botId, actor.id, entry => { entry.pendingRebuild = true; }, { required: true });
          } catch (error) {
            if (errorCode(error) === 'OWNER_CHANGED') throw error;
            const code = structuredErrorCode(error) ?? 'SYNC_STATE_PERSIST_FAILED';
            throw Object.assign(new Error(code), { code });
          }
          markedRebuild = true;
        };
        const reportHost = {
          ...host,
          insertHistory: async (...args: Parameters<typeof host.insertHistory>) => {
            reportFence.assertCurrent();
            markPendingRebuild();
            const previouslyCommitted = mayHaveCommitted;
            mayHaveCommitted = true;
            try {
              return await host.insertHistory(...args);
            } catch (error) {
              const code = structuredErrorCode(error) ?? errorCode(error);
              if (!previouslyCommitted && (code === 'REMOTE_OPTIMISTIC_INPUT_CLEARED' || code === 'HISTORY_IMAGE_COMMIT_FAILED')) {
                mayHaveCommitted = false;
              }
              throw error;
            }
          },
        };
        try {
          reportFence.assertCurrent();
          let notified = false;
          const notifyImported = (count: number) => {
            reportFence.assertCurrent();
            if (count > 0) markPendingRebuild();
            input.invalidateTranscript?.(roomId);
            invalidateRoomHistory(actor.id);
            publish();
            notified = true;
          };
          const cachedRetry = reportId ? caughtUpReportRetries.get(botId) : undefined;
          const skipCatchUp = Boolean(
            reportId && cachedRetry
            && cachedRetry.actorId === actor.id
            && cachedRetry.sessionId === sessionId
            && cachedRetry.roomId === roomId
            && cachedRetry.reportId === reportId,
          );
          let seenInCatchUp = false;
          if (!skipCatchUp) {
            const [latest] = await input.host.latestRows(sessionId, 1);
            const imported = await importCloudHistoryDetailed({
              api: input.api,
              host: reportHost,
              sessionId,
              botActorId: actor.id,
              roomId,
              fence: reportFence,
              historyState: { state, botId },
              ...(latest
                ? { mode: 'incremental' as const, sinceCreatedAt: Math.max(0, latest.createdAt - CLOUD_HISTORY_INCREMENTAL_OVERLAP_MS) }
                : { mode: 'hot-window' as const }),
              ...(reportId ? { collectSeenIds: true, exactIds: new Set([reportId]) } : {}),
              ...(input.media ? { download: input.media.download } : {}),
              ...(input.log ? { log: input.log } : {}),
            });
            totalInserted += imported.inserted;
            if (imported.inserted > 0) notifyImported(imported.inserted);
            seenInCatchUp = Boolean(reportId && imported.seenIds?.has(reportId));
            if (reportId && !seenInCatchUp) {
              caughtUpReportRetries.set(botId, { actorId: actor.id, sessionId, roomId, reportId });
            } else {
              caughtUpReportRetries.delete(botId);
            }
          }
          let resolved = true;
          if (reportId && !seenInCatchUp) {
            reportFence.assertCurrent();
            const fetched = await withCompanionRequestGuard(reportFence.assertCurrent, () => readRoomMessage(input.api, roomId, reportId));
            reportFence.assertCurrent();
            if (fetched.status === 'missing') {
              resolved = await hasLocalCloudMessage(host, sessionId, reportId);
              reportFence.assertCurrent();
            } else if (fetched.status === 'found') {
              const intentionallyExcluded = Boolean(fetched.message.deleted || fetched.message.origin === 'system' || fetched.message.threadRootId);
              const view = roomMessageView(fetched.message, actor.id);
              if (view) {
                const targetedInserted = await importCloudHistoryMessages({
                  host: reportHost,
                  sessionId,
                  roomId,
                  messages: [view],
                  exactIds: new Set([view.id]),
                  fence: reportFence,
                  ...(input.media ? { download: input.media.download } : {}),
                  ...(input.log ? { log: input.log } : {}),
                });
                totalInserted += targetedInserted;
                if (targetedInserted > 0) notifyImported(targetedInserted);
              } else if (!intentionallyExcluded) {
                resolved = false;
              }
            }
          }
          if (resolved) caughtUpReportRetries.delete(botId);
          if (resolved && !notified) notifyImported(0);
          return resolved;
        } catch (error) {
          if (errorCode(error) === 'COMPANION_ACTOR_CHANGED') return false;
          throw error;
        } finally {
          if (markedRebuild && !hadPendingRebuild && !mayHaveCommitted && totalInserted === 0
            && live() && state.bot(botId)?.actorId === actor.id) {
            try { state.update(botId, actor.id, entry => { delete entry.pendingRebuild; }); } catch {}
          }
        }
      });
    },

    async searchOtherRooms(query, { teammateId, excludeBotId, includeLocalPruned, includeAllLocal, timeoutMs, filter }) {
      if (!live()) return { hits: [], failed: [], incomplete: false };
      const others = (input.actors?.() ?? []).filter(actor => {
        if (actor.kind !== 'bot' || actor.disabled || !actor.homeDeviceId) return false;
        if ((excludeBotId && actor.externalId === excludeBotId) || (teammateId && actor.externalId !== teammateId)) return false;
        if (actor.homeDeviceId !== input.selfDeviceId) return true;
        if (localOnly(actor.externalId) || runtime.isShadowed(actor.externalId)) return false;
        return includeAllLocal === true || (includeLocalPruned !== false && state.bot(actor.externalId)?.localPrunedBefore !== undefined);
      });
      return searchCompanionRooms(input.api, others.map(searchTarget), query, filter,
        { reportFailure: reportRoomScanFailure, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
    },

    async searchOwnRoom(botId, query, filter, options = {}) {
      if (!live() || localOnly(botId)) return null;
      const actor = actorOf(botId);
      if (!actor) return null;
      const result = await searchCompanionRooms(input.api, [searchTarget(actor)], query, filter,
        { reportFailure: reportRoomScanFailure, ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) });
      return live() && !localOnly(botId) ? result : null;
    },

    async searchLocalRooms(botIds, query, options = {}) {
      if (!live() || botIds.length === 0) return { hits: [], failed: [], incomplete: false };
      const wanted = new Set(botIds);
      const targets = (input.actors?.() ?? []).filter(actor => actor.kind === 'bot' && !actor.disabled
        && actor.homeDeviceId === input.selfDeviceId && wanted.has(actor.externalId)
        && !localOnly(actor.externalId) && !runtime.isShadowed(actor.externalId));
      if (targets.length === 0) return { hits: [], failed: [], incomplete: false };
      return searchCompanionRooms(input.api, targets.map(searchTarget), query, options.filter,
        { reportFailure: reportRoomScanFailure, ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) });
    },

    async readOwnRoomHistory(botId, before) {
      if (!live() || localOnly(botId)) return null;
      const actor = actorOf(botId);
      if (!actor) return null;
      const readLocalClearedAt = input.host.materializer?.sessionClearedAt;
      const localSessionId = actor.homeDeviceId === input.selfDeviceId && readLocalClearedAt
        ? await input.host.canonicalSession(actor.externalId)
        : null;
      if (!live() || localOnly(botId)) return null;
      const cacheMatches = (entry: { at: number; before: string | undefined; result: { snapshotBefore: string } }) =>
        Date.now() - entry.at < ROOM_HISTORY_CACHE_MS
        && (before === undefined ? entry.before === undefined : entry.result.snapshotBefore === before);
      const localBoundary = localSessionId && readLocalClearedAt
        ? await readLocalClearedAt(localSessionId)
        : undefined;
      const { id, externalId } = actor;
      const current = () => {
        if (!live() || localOnly(botId)) return false;
        const active = actorOf(botId);
        return active?.id === id && active.externalId === externalId;
      };
      if (!current()) return null;
      const identity = { externalId, localSessionId };
      const matches = (entry: typeof identity) => entry.externalId === externalId && entry.localSessionId === localSessionId;
      const knownBoundary = () => localBoundary === undefined ? remoteClearCache.get(id)?.clearedAt : localBoundary;
      const cached = roomHistoryCache.get(id);
      if (cached && matches(cached) && cacheMatches(cached) && cached.clearedAt === (knownBoundary() ?? null)) {
        return cached.result;
      }
      const pending = roomHistoryInFlight.get(id);
      if (pending && matches(pending) && pending.before === before && pending.clearedAt === localBoundary) return pending.result;
      const generation = roomHistoryGeneration;
      let clearedAt = localBoundary;
      const run = readCompanionRoomHistory(input.api, {
        id, externalId, name: actor.name,
        room: () => mirror.ensureRoom(externalId, id, actor.name),
        clearedAt: async () => {
          clearedAt = localBoundary === undefined
            ? await readRemoteClearedAt(id, before === undefined, undefined, { failOnError: true })
            : localBoundary;
          return clearedAt;
        },
      }, { before, reportFailure: reportRoomScanFailure }).then(result => {
        if (!current()) return null;
        if (result.failed) return result;
        const latest = knownBoundary();
        if (latest != null && (clearedAt == null || latest > clearedAt)) {
          result = { ...result, messages: result.messages.filter(message => message.createdAt > latest) };
          clearedAt = latest;
        }
        if (generation === roomHistoryGeneration && roomHistoryInFlight.get(id)?.result === run) {
          roomHistoryCache.set(id, { ...identity, at: Date.now(), before, clearedAt: clearedAt ?? null, result });
        }
        return result;
      }).finally(() => {
        if (roomHistoryInFlight.get(id)?.result === run) roomHistoryInFlight.delete(id);
      });
      roomHistoryInFlight.set(id, { ...identity, before, clearedAt: localBoundary, result: run });
      return run;
    },

    async transcript(botId, before, assertWritable) {
      const actor = actorOf(botId);
      if (!actor) throw new Error('COMPANION_NOT_FOUND');
      const roomId = await mirror.ensureRoom(actor.externalId, actor.id, actor.name, assertWritable);
      let page: CompanionTranscriptPage;
      if (input.transcriptPage) {
        assertWritable?.();
        page = await input.transcriptPage(roomId, actor.id, before, !before);
      } else {
        const api: CompanionApi = assertWritable
          ? <T>(route: string, method?: string, data?: unknown, targetActorId?: string) =>
            withCompanionRequestGuard(assertWritable, () => input.api<T>(route, method, data, targetActorId))
          : input.api;
        page = await readTranscriptPage(api, roomId, actor.id, before);
      }
      if (page.messages.length === 0) return page;
      const oldestCreatedAt = page.messages.reduce(
        (min, msg) => Math.min(min, msg.createdAt),
        page.messages[0]!.createdAt,
      );
      if (actor.homeDeviceId === input.selfDeviceId && input.host.materializer?.localMessageTimes) {
        const sessionId = await input.host.canonicalSession(botId);
        assertWritable?.();
        if (sessionId) {
          const [localRows, clearedAt] = await Promise.all([
            input.host.materializer.localMessageTimes(sessionId, oldestCreatedAt),
            input.host.materializer.sessionClearedAt
              ? input.host.materializer.sessionClearedAt(sessionId)
              : Promise.resolve(null),
          ]);
          assertWritable?.();
          const incompleteTimes = new Set<number>();
          if (page.nextBefore) incompleteTimes.add(oldestCreatedAt);
          if (before) {
            incompleteTimes.add(page.messages.reduce((latest, msg) => Math.max(latest, msg.createdAt), oldestCreatedAt));
          }
          const removedIds = removedCloudHistoryIds(localRows, page.messages, incompleteTimes);
          const filtered = page.messages.filter(msg =>
            (clearedAt === null || msg.createdAt > clearedAt) && !removedIds.has(msg.id),
          );
          const nextBefore = clearedAt !== null && oldestCreatedAt <= clearedAt ? undefined : page.nextBefore;
          if (filtered.length === page.messages.length && nextBefore === page.nextBefore) return page;
          const { nextBefore: _dropped, ...rest } = page;
          return { ...rest, messages: filtered, ...(nextBefore !== undefined ? { nextBefore } : {}) };
        }
      }
      const remoteClearedAt = await readRemoteClearedAt(actor.id, !before, assertWritable);
      if (remoteClearedAt === null) return page;
      const filtered = page.messages.filter(msg => msg.createdAt > remoteClearedAt);
      const nextBefore = oldestCreatedAt <= remoteClearedAt ? undefined : page.nextBefore;
      if (filtered.length === page.messages.length && nextBefore === page.nextBefore) return page;
      const { nextBefore: _dropped, ...rest } = page;
      return { ...rest, messages: filtered, ...(nextBefore !== undefined ? { nextBefore } : {}) };
    },

    async profileConfigSnapshot(botId) {
      if (!live()) return { ok: false, code: 'NOT_ENABLED' };
      const actor = actorOf(botId);
      if (!actor) return { ok: false, code: 'PROFILE_SNAPSHOT_MISSING' };
      const { rows } = await readCompanionRowsWithVersions(input.api, store, actor.id);
      if (!live()) return { ok: false, code: 'NOT_ENABLED' };
      return buildCompanionProfileConfigSnapshot({ actor, rows });
    },


    async cindyCopies() {
      if (!live()) return [];
      const copies: CompanionCindyCopy[] = [];
      for (const actor of input.actors?.() ?? []) {
        if (actor.kind !== 'bot' || actor.disabled) continue;
        const profile = await profileOf(actor.id).catch(() => null);
        if (isCindyCompanion(actor.externalId, profile)) copies.push({ botId: actor.externalId, name: actor.name, homeDeviceId: actor.homeDeviceId ?? null });
      }
      return copies;
    },

    async flushHere(botId) {
      if (!input.selfDeviceId || !live()) return { ok: false, code: 'NOT_ENABLED' };
      return mirrors.exclusive(() => uploads.exclusive(() => flushOwn(botId, { preferencesOnly: true })));
    },

    arrivalNotices: botId => state.bot(botId)?.arrivalNotices ?? [],
    localPrunedBefore: botId => {
      if (!live() || localOnly(botId)) return undefined;
      const actor = actorOf(botId);
      const entry = state.bot(botId);
      return actor && actor.homeDeviceId === input.selfDeviceId && entry?.actorId === actor.id
        ? entry.localPrunedBefore : undefined;
    },
    needsModelSetup: botId => {
      const actor = actorOf(botId);
      return !!actor && live() && !actor.disabled && actor.homeDeviceId === input.selfDeviceId
        && state.isDemoted(botId) && installOwner(botId) === 'mine' && missingModelActors.get(botId) === actor.id;
    },
    profileFailure: botId => {
      if (!live()) return undefined;
      const actor = actorOf(botId);
      const failure = profileFailures.get(botId);
      return actor && actor.homeDeviceId === input.selfDeviceId && failure?.actorId === actor.id ? failure.failure : undefined;
    },
    dismissArrivalNotices(botId) {
      const entry = state.bot(botId);
      if (!entry?.arrivalNotices) return;
      state.update(botId, entry.actorId, next => { delete next.arrivalNotices; });
    },

    async attachment(botId, mediaId, assertWritable) {
      const actor = actorOf(botId);
      if (!actor || !input.media) throw new Error('COMPANION_NOT_FOUND');
      const roomId = await mirror.ensureRoom(actor.externalId, actor.id, actor.name, assertWritable);
      return input.media.download(roomId, mediaId, assertWritable && { assertWritable });
    },

    async deleteCompanion(botId, options = {}) {
      if (!live()) return { ok: false, code: 'NOT_ENABLED' };
      const disposition: CompanionDeletionDisposition = options.keepLocalProject ? 'keep_project' : 'purge';
      let actor = actorOf(botId);
      if (!actor) {
        try {
          const freshActors = await input.api<CompanionRuntimeActor[]>('/actors');
          fence.assertCurrent();
          actor = freshActors.find(candidate => candidate.kind === 'bot' && !candidate.disabled && (candidate.externalId === botId || candidate.id === botId));
        } catch (error) {
          return actionFailure(error, 'OFFLINE');
        }
      }
      if (!actor) {
        await refreshForeground?.().catch(() => undefined);
        publish();
        return { ok: true };
      }
      try {
        await writeCompanionDeletionMarker(input.api, actor.id, disposition);
        fence.assertCurrent();
        await patchDisableActor(input.api, actor.id, disposition);
        fence.assertCurrent();
      } catch (error) {
        if (chatRejection(error, 404, 'ACTOR_NOT_FOUND')) {
          await refreshForeground?.().catch(() => undefined);
          publish();
          return { ok: true };
        }
        return actionFailure(error, 'OFFLINE');
      }
      actor.disabled = true;
      actor.homeDeviceId = null;
      actor.deleteDisposition = disposition;
      const known = actorOf(botId);
      if (known && known.id === actor.id) {
        known.disabled = true;
        known.homeDeviceId = null;
        known.deleteDisposition = disposition;
      }
      if (state.bot(actor.externalId)?.actorId === actor.id) {
        state.update(actor.externalId, actor.id, entry => {
          clearPendingRetire(entry);
          entry.demoted = true;
        });
      }
      invalidateRoomHistory(actor.id);
      publish();
      void refreshForeground?.().catch(() => undefined);
      return { ok: true };
    },

    async retire(botId, options = {}) {
      const self = input.selfDeviceId;
      if (!self || !live() || runtime.isShadowed(botId)) return;
      const current = cloudActor(botId);
      if (current && clearFor(current)) return;
      const disposition: CompanionDeletionDisposition = options.keepLocalProject ? 'keep_project' : 'purge';
      const expectedActorId = options.expectedActorId;
      const allActiveForBot = (input.actors?.() ?? []).filter(a => a.kind === 'bot' && !a.disabled && a.externalId === botId);
      const matchingActors = expectedActorId
        ? allActiveForBot.filter(a => a.id === expectedActorId)
        : allActiveForBot;
      if (matchingActors.length === 0) {
        if (expectedActorId && allActiveForBot.length > 0) return;
        const entry = state.bot(botId);
        if (entry && (!expectedActorId || entry.actorId === expectedActorId)) state.update(botId, entry.actorId, next => {
          next.retirePending = true;
          next.retireDisposition = disposition;
        });
        return;
      }
      const actor = matchingActors.length === 1
        ? matchingActors[0]
        : matchingActors.find(a => a.homeDeviceId === self);
      if (!actor) return;
      const home = actor.homeDeviceId ?? null;
      if (home !== self && home !== null) return;
      if (home === null) {
        state.update(botId, actor.id, entry => {
          entry.retirePending = true;
          entry.retireDisposition = disposition;
          entry.retireUnassigned = true;
          delete entry.retireMarkerPending;
        });
        await retireUnassigned(actor, 'foreground', disposition);
        return;
      }
      state.update(botId, actor.id, entry => {
        entry.retirePending = true;
        entry.retireDisposition = disposition;
        delete entry.retireUnassigned;
        delete entry.retireMarkerPending;
      });
      await retireOwned(actor, 'foreground', disposition);
    },

    async retireHere(botId, expectedActorId, options = {}) {
      const actor = actorOf(botId);
      if (!live() || !input.selfDeviceId || !actor || actor.id !== expectedActorId
        || actor.homeDeviceId !== input.selfDeviceId || !runtime.installConfirmed(botId) || runtime.isShadowed(botId)
        || autoPending.has(botId) || materializing.has(botId) || repairing.has(botId)) return false;
      const disposition: CompanionDeletionDisposition = options.keepLocalProject ? 'keep_project' : 'purge';
      return retireActor(actor, 'foreground', true, disposition);
    },

    isShadowed: botId => state.isDemoted(botId) || installOwner(botId) === 'other',
    installConfirmed: (botId, actorId) => installOwner(botId) === 'mine'
      && (!actorId || !installId || installs.get(botId)?.actorId === actorId),
    async waitForInstallCheck(botId, actorId) {
      const check = installChecks.get(botId);
      if (check?.actorId === actorId) await check.promise;
    },
    shadowIds: () => [...new Set([...state.demotedBotIds(),
      ...[...installs].flatMap(([botId, value]) => value.owner === 'other' ? [botId] : [])])].sort(),

    async setCloudSync(botId, enabled, options = {}) {
      const self = input.selfDeviceId;
      const sync = input.cloudSync;
      const write = input.host.writeCloudSync;
      if (!self || !live() || !sync || !write) return { ok: false, code: 'NOT_ENABLED' };
      const actor = cloudActor(botId);
      if ((actor?.homeDeviceId != null && actor.homeDeviceId !== self) || state.isDemoted(botId) || installOwner(botId) === 'other')
        return { ok: false, code: 'HOME_CONFLICT', homeDeviceId: actor?.homeDeviceId ?? null };
      if (switchingSync.has(botId) || autoPending.has(botId) || materializing.has(botId) || repairing.has(botId)) return { ok: false, code: 'BUSY' };
      if (!enabled) {
        switchingSync.add(botId);
        try {
          await settling.get(botId)?.catch(() => undefined);
          await input.drainActorRegistration?.();
          await mirrors.exclusive(() => uploads.exclusive(async () => undefined));
          await hotWindowPruner?.exclusive(async () => undefined);
          fence.assertCurrent();
          const hasAmbiguousRegistry = () => {
            const firstActor = cloudActor(botId);
            const active = actorOf(botId);
            return Boolean(active && firstActor && active.id !== firstActor.id);
          };
          const switchOffConflict = () => [cloudActor(botId), actorOf(botId)].find(
            candidate => candidate?.homeDeviceId != null && candidate.homeDeviceId !== self,
          );
          let existingEntry = state.bot(botId);
          let currentActor = hasAmbiguousRegistry() ? undefined : (actorOf(botId) ?? cloudActor(botId));
          if (hasAmbiguousRegistry() || (existingEntry?.localPrunedBefore !== undefined && (!currentActor || currentActor.id !== existingEntry.actorId))) {
            await refreshForeground?.();
            fence.assertCurrent();
            existingEntry = state.bot(botId);
            currentActor = hasAmbiguousRegistry() ? undefined : (actorOf(botId) ?? cloudActor(botId));
          }
          const conflictActor = switchOffConflict();
          if (conflictActor || state.isDemoted(botId) || installOwner(botId) === 'other')
            return { ok: false, code: 'HOME_CONFLICT', homeDeviceId: conflictActor?.homeDeviceId ?? null };
          if (hasAmbiguousRegistry()) throw new Error('ACTOR_REGISTRY_UNAVAILABLE');
          const before = { ...syncOf(botId) };
          let assertRehydrateCurrent: (() => void) | undefined;
          if (existingEntry?.localPrunedBefore !== undefined) {
            if (!currentActor || currentActor.id !== existingEntry.actorId) throw new Error('ACTOR_REGISTRY_UNAVAILABLE');
            const expectedActorId = currentActor.id;
            assertRehydrateCurrent = () => {
              fence.assertCurrent();
              const latestConflict = switchOffConflict();
              if (state.isDemoted(botId) || installOwner(botId) === 'other' || latestConflict) {
                throw homeConflict(latestConflict?.homeDeviceId ?? null);
              }
              const latestActor = hasAmbiguousRegistry() ? undefined : (actorOf(botId) ?? cloudActor(botId));
              if (!latestActor || latestActor.id !== expectedActorId) {
                throw new Error('ACTOR_REGISTRY_UNAVAILABLE');
              }
            };
            const roomId = existingEntry.roomId ?? await mirror.ensureRoom(botId, currentActor.id, currentActor.name, assertRehydrateCurrent);
            await rehydratePrunedCloudHistory(botId, currentActor.id, roomId, input.api, assertRehydrateCurrent);
            assertRehydrateCurrent();
          }
          if (!before.off) {
            await write(botId, false, Date.now(), fence.assertCurrent);
            if (assertRehydrateCurrent) {
              try {
                assertRehydrateCurrent();
              } catch (error) {
                try {
                  await write(botId, true, before.since, fence.assertCurrent);
                  sync.set(botId, { off: false, ...(before.since !== undefined ? { since: before.since } : {}) });
                  publish();
                } catch (rollbackError) {
                  if (live() && errorCode(rollbackError) !== 'OWNER_CHANGED') {
                    const persisted = await input.host.readCloudSync?.().catch(() => undefined);
                    if (live()) {
                      const nextSetting: CompanionCloudSyncSetting = persisted
                        ? (persisted.get(botId) ?? { off: false })
                        : { off: true, ...(before.since !== undefined ? { since: before.since } : {}) };
                      sync.set(botId, {
                        off: nextSetting.off,
                        ...(nextSetting.since !== undefined ? { since: nextSetting.since } : {}),
                      });
                      if (nextSetting.off && currentActor) invalidateRoomHistory(currentActor.id);
                      publish();
                    }
                  }
                  const controlledCode = (err: unknown, fallback: string) => {
                    const structured = structuredErrorCode(err);
                    if (structured) return structured;
                    const raw = errorCode(err);
                    return /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : fallback;
                  };
                  input.log?.warn('Companion cloud sync rollback failed after actor change', {
                    botId,
                    code: controlledCode(rollbackError, 'SYNC_ROLLBACK_FAILED'),
                    cause: controlledCode(error, 'SYNC_ROLLBACK_TRIGGERED'),
                  });
                }
                throw error;
              }
            }
            sync.set(botId, { off: true, ...(before.since !== undefined ? { since: before.since } : {}) });
            if (currentActor) invalidateRoomHistory(currentActor.id);
            publish();
          }
          const entry = state.bot(botId);
          const previousCleared = Boolean(currentActor && entry?.actorId === currentActor.id && entry.cloudCleared);
          if (options.clearCloud && currentActor && (entry?.actorId !== currentActor.id || !entry.cloudClear)) {
            state.update(botId, currentActor.id, entry => { entry.cloudClear = { stage: 'values' }; delete entry.cloudCleared; });
            publish();
          }
          try {
            await settleLocalOnly(botId, 'foreground');
          } catch (error) {
            if (currentActor && chatRejection(error, 409, 'HOME_DEVICE_CONFLICT')) {
              await restoreSyncAfterHomeConflict(botId, currentActor.id, before, previousCleared);
              void refreshForeground?.().catch(() => undefined);
              return homeActionFailure('cloudSync', botId, error);
            }
            input.log?.warn('Companion cloud sync switch-off will retry', { botId, code: errorCode(error) });
          }
          fence.assertCurrent();
          return { ok: true };
        } catch (error) {
          if (error instanceof Error && error.message === 'REHYDRATE_REBUILD_BUSY') return { ok: false, code: 'BUSY' };
          return homeActionFailure('cloudSync', botId, error);
        } finally {
          switchingSync.delete(botId);
        }
      }
      if (!localOnly(botId)) return { ok: true };
      if (state.bot(botId)?.cloudClear) return { ok: false, code: 'BUSY' };
      switchingSync.add(botId);
      try {
        await settling.get(botId)?.catch(() => undefined);
        await input.drainActorRegistration?.();
        fence.assertCurrent();
        const currentActor = cloudActor(botId);
        if ((currentActor?.homeDeviceId != null && currentActor.homeDeviceId !== self) || state.isDemoted(botId) || installOwner(botId) === 'other')
          return { ok: false, code: 'HOME_CONFLICT', homeDeviceId: currentActor?.homeDeviceId ?? null };
        if (state.bot(botId)?.cloudClear) return { ok: false, code: 'BUSY' };
        const verifiedEpoch = currentActor ? await verifyLocalOnlyInstallOwner(currentActor, input.api) : 0;
        const assertEnableCurrent = () => {
          fence.assertCurrent();
          const latestActor = cloudActor(botId);
          if (state.isDemoted(botId) || installOwner(botId) === 'other'
            || (currentActor?.homeDeviceId != null && currentActor.homeDeviceId !== self)) {
            throw homeConflict(latestActor?.homeDeviceId ?? currentActor?.homeDeviceId ?? null);
          }
          if (currentActor && (!latestActor || latestActor.id !== currentActor.id)) {
            throw homeConflict(latestActor?.homeDeviceId ?? currentActor.homeDeviceId ?? null);
          }
          if (latestActor && latestActor.homeDeviceId != null && latestActor.homeDeviceId !== self) {
            throw homeConflict(latestActor.homeDeviceId);
          }
          if (currentActor && installId && !currentInstallEpoch(botId, verifiedEpoch)) {
            const settled = settledInstallOwner(botId, currentActor.id);
            if (settled === 'other' || settled === 'handed') throw homeConflict((latestActor ?? currentActor).homeDeviceId);
            dropStaleMineInstall(botId, installEpochs.get(botId) ?? verifiedEpoch + 1);
            throw new Error('INSTALL_CHECK_SUPERSEDED');
          }
        };
        assertEnableCurrent();
        if (state.bot(botId)?.cloudClear) return { ok: false, code: 'BUSY' };
        if (currentActor?.disabled) {
          try {
            await withCompanionRequestGuard(
              assertEnableCurrent,
              () => input.api(`/actors/${currentActor.id}`, 'PATCH', { disabled: false, expectedHomeDeviceId: currentActor.homeDeviceId ?? null }),
            );
          } catch (error) {
            const conflict = chatRejection(error, 409, 'HOME_DEVICE_CONFLICT');
            if (conflict) currentActor.homeDeviceId = typeof conflict.homeDeviceId === 'string' ? conflict.homeDeviceId : null;
            throw error;
          }
          fence.assertCurrent();
          currentActor.disabled = false;
          currentActor.deleteDisposition = null;
        }
        const before = syncOf(botId);
        const at = Date.now();
        await write(botId, true, at, fence.assertCurrent);
        try {
          assertEnableCurrent();
        } catch (error) {
          if (live() && errorCode(error) !== 'OWNER_CHANGED') {
            try {
              await write(botId, false, before.since, fence.assertCurrent, { restoreSince: true });
              sync.set(botId, { off: true, ...(before.since !== undefined ? { since: before.since } : {}) });
              publish();
            } catch (rollbackError) {
              if (live() && errorCode(rollbackError) !== 'OWNER_CHANGED') {
                const persisted = await input.host.readCloudSync?.().catch(() => undefined);
                if (live()) {
                  const nextSetting: CompanionCloudSyncSetting = persisted
                    ? (persisted.get(botId) ?? { off: false })
                    : { off: false, since: at };
                  sync.set(botId, {
                    off: nextSetting.off,
                    ...(nextSetting.since !== undefined ? { since: nextSetting.since } : {}),
                  });
                  publish();
                }
              }
              const controlledCode = (err: unknown, fallback: string) => {
                const structured = structuredErrorCode(err);
                if (structured) return structured;
                const raw = errorCode(err);
                return /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : fallback;
              };
              input.log?.warn('Companion cloud sync enable rollback failed after actor change', {
                botId,
                code: controlledCode(rollbackError, 'SYNC_ROLLBACK_FAILED'),
                cause: controlledCode(error, 'SYNC_ROLLBACK_TRIGGERED'),
              });
            }
          }
          throw error;
        }
        sync.set(botId, { off: false, since: at });
        if (currentActor && state.bot(botId)?.actorId === currentActor.id)
          state.update(botId, currentActor.id, entry => { delete entry.cloudCleared; });
        await input.drainActorRegistration?.();
        fence.assertCurrent();
      } catch (error) {
        if (chatRejection(error, 409, 'HOME_DEVICE_CONFLICT')) void refreshForeground?.().catch(() => undefined);
        return homeActionFailure('cloudSync', botId, error);
      } finally {
        switchingSync.delete(botId);
      }
      await refreshForeground?.().catch(() => undefined);
      publish();
      uploads.kick(botId, 0); mirrors.kick(botId, 0);
      return { ok: true };
    },

    isLocalOnly: uploadsBlocked,

    localOnly: () => (input.cloudSync?.offIds() ?? []).map(botId => {
      const entry = state.bot(botId);
      const current = entry && entry.actorId === cloudActor(botId)?.id ? entry : undefined;
      return { botId, ...(current?.cloudClear ? { clearing: true as const } : current?.cloudCleared ? { cleared: true as const } : {}) };
    }),

    dispose() {
      invalidateRoomHistory();
      repairDrafts.clear();
      oversizedMemoryBlocks.clear();
      caughtUpReportRetries.clear();
      disposed = true;
      aborts.abort();
      uploads.dispose(); mirrors.dispose(); roomClears.dispose(); hotWindowPruner?.dispose(); unsubscribe?.();
      if (active === runtime) active = null;
    },
  };
  active = runtime;
  if (input.initialKick !== false) {
    uploads.kick();
    mirrors.kick();
    hotWindowPruner?.kick(undefined, input.hotWindowPruneInitialDelayMs ?? COMPANION_HOT_WINDOW_PRUNE_INITIAL_DELAY_MS);
  }
  return runtime;
}
