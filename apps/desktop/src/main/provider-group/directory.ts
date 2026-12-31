import { isPluginGroupProviderId } from '../../shared/pluginGroupIdentity.js';
import { createPluginGroupDirectory, unsupportedPluginGroupDirectory, type PluginGroupDirectoryPorts } from './pluginGroupDirectory.js';
import type { PluginGroupQuotaFacts } from './pluginGroupRoutingFacts.js';
import type { AgentKind, ProviderView } from '@cindy/model-providers';
import { readProviderRunningTurns, readProviderShareGuestRunning, type ProviderMetadataContinuity, type ProviderShareReceived } from '@cindy/device-link';
import { resolveRemoteProviderRoute } from '../remote-agent/controller/deviceCatalog.js';

import {
  PROVIDER_SHARE_AGENT_DEVICE_PREFIX,
  isProviderShareAgentDeviceId,
} from '../../shared/providerShare.js';
import {
  providerGroupMemberKey,
  readProviderGroupAppVersion,
  type ProviderGroupCandidate,
  type ProviderGroupConfig,
  type ProviderGroupMember,
  type ProviderGroupUnavailableReason,
  type PluginGroupUnavailableReason,
} from '../../shared/providerGroup.js';
import type { DeviceLinkDeviceView } from '../../shared/deviceLinkIpc.js';
import type { ClaudeSubscriptionUsageSnapshot } from '../../shared/claudeSubscriptionUsage.js';
import { providerUsageReaderSource } from '../../shared/providerQuotaSource.js';
import { isSameProvider } from './matching.js';
import type { PluginEngineView } from '../../shared/pluginEngines.js';
import type { ProviderGroupCodexUsageSnapshot, ProviderGroupShareQuotaSnapshot, ProviderGroupUsageInvalidation } from './usage.js';

export interface ProviderGroupDirectoryDeps {
  listLocalProviders(): Promise<ProviderView[]>;
  pluginGroups?: Pick<PluginGroupDirectoryPorts, 'listLocalEngines' | 'readRemoteEngines' | 'readCaps' | 'readQuota' | 'captureScope' | 'captureLink'>;
  localDeviceName(): string;
  localAppVersion?(): string;
  listDevices(): Promise<readonly DeviceLinkDeviceView[]>;
  readDeviceProviders(agentDeviceId: string, options?: { live: true }): Promise<ProviderView[]>;
  readDeviceProviderCatalog?(agentDeviceId: string, options?: { live: true }):
    Promise<{ views: ProviderView[]; stale: boolean; remainingMs?: number }>;
  captureCatalogAccess?(agentDeviceId: string): (() => void) | undefined;
  readDevicePluginEngines?(agentDeviceId: string, options?: { live: true }): Promise<PluginEngineView[]>;
  listReceivedShares(options?: { retainUnavailable?: true }): readonly ProviderShareReceived[];
  receivedShareRemoved?(shareId: string): boolean;
  isMobilePlatform(platform: string | null): boolean;
  captureCandidateScope?(): () => boolean;
  onCandidateReadFailed?(agentDeviceId: string, error: unknown): void;
  captureLinkCloseEpoch?(agentDeviceId: string): () => boolean;
  localRunning?(providerId: string): Promise<number | null>;
  readClaudeUsage?(member: ProviderGroupMember): Promise<ClaudeSubscriptionUsageSnapshot | null>;
  readCodexUsage?(member: ProviderGroupMember): Promise<ProviderGroupCodexUsageSnapshot | null>;
  peekCodexUsage?(member: ProviderGroupMember): ProviderGroupCodexUsageSnapshot | null;
  readShareQuota?(member: ProviderGroupMember, accept?: ResolveMembersOptions['acceptShareQuota']): Promise<ProviderGroupShareQuotaSnapshot | null>;
  invalidateUsage?(scope?: ProviderGroupUsageInvalidation): void;
  now(): number;
  mono?(): number;
}

export type ResolvedMemberState = 'ok' | 'offline' | 'unavailable';

export interface ProviderGroupCatalogRead {
  views: ProviderView[];
  freshRead: boolean;
  stale: boolean;
  remainingMs?: number;
}

export interface ResolvedProviderGroupMember {
  member: ProviderGroupMember;
  label: string;
  ownerName?: string;
  appVersion?: string;
  state: ResolvedMemberState;
  reason?: ProviderGroupUnavailableReason;
  pluginGroupReason?: PluginGroupUnavailableReason;
  view?: ProviderView;
  pluginEngine?: PluginEngineView;
  pluginQuota?: PluginGroupQuotaFacts;
  reportedRunning?: number;
  providerContinuity?: ProviderMetadataContinuity;
  claudeUsage?: ClaudeSubscriptionUsageSnapshot | null;
  codexUsage?: ProviderGroupCodexUsageSnapshot | null;
  shareQuota?: ProviderGroupShareQuotaSnapshot | null;
  pending?: boolean;
}

export interface ResolveMembersOptions {
  pluginModel?: string;
  liveShares?: true;
  acceptShareQuota?(member: ProviderGroupMember, quota: ProviderGroupShareQuotaSnapshot | null): boolean;
  skipUsage?: boolean;
  quickMs?: number;
  enough?(resolved: ResolvedProviderGroupMember): boolean;
  fresh?: boolean;
}

const CATALOG_TTL_MS = 15_000;
const CATALOG_FAILURE_TTL_MS = 5_000;
const DEVICES_TTL_MS = 10_000;
const LOCAL_LOAD_TIMEOUT_MS = 1_000;

const SHARE_REASON = /^\[REMOTE_AGENT_SHARE_(PAUSED|REMOVED|UNAVAILABLE)\]/;

interface CatalogReadResult {
  views: ProviderView[];
  stale: boolean;
  remainingMs?: number;
  wallUntil?: number;
  monoUntil?: number;
  expired?: boolean;
}

interface CatalogEntry {
  at: number;
  ok: boolean;
  promise: Promise<CatalogReadResult>;
  assertCurrent?: () => void;
}

export interface ProviderGroupDirectory {
  resolveMembers(
    providerId: string,
    config: ProviderGroupConfig,
    options?: ResolveMembersOptions,
  ): Promise<ResolvedProviderGroupMember[]>;
  listCandidates(providerId: string, config: ProviderGroupConfig | null, options?: { fresh?: true }): Promise<ProviderGroupCandidate[]>;
  readDeviceCatalog(agentDeviceId: string): Promise<ProviderView[]>;
  readDeviceCatalogState?(agentDeviceId: string): Promise<ProviderGroupCatalogRead>;
  probe(
    agentDeviceId: string,
    providerId: string,
    options?: { agentKind?: string; model?: string },
  ): Promise<ResolvedMemberState>;
  memberLabel(member: ProviderGroupMember): string;
  offlineForMs?(agentDeviceId: string): Promise<number | null>;
  invalidate(agentDeviceId?: string, options?: Omit<ProviderGroupUsageInvalidation, 'agentDeviceId'>): void;
}

function isInterruptedCatalogRead(error: unknown): boolean {
  const row = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown } : {};
  return row.message === 'Metadata scope changed' || row.code === 'MODEL_VISIBILITY_NOT_READY';
}

export function createProviderGroupDirectory(deps: ProviderGroupDirectoryDeps): ProviderGroupDirectory & { invalidatePluginGroups(agentDeviceId?: string): void } {
  const catalogs = new Map<string, CatalogEntry>();
  let devices: { at: number; promise: Promise<readonly DeviceLinkDeviceView[]> } | null = null;
  const shareOfflineSince = new Map<string, number>();

  function noteShareOnline(shareId: string, online: boolean): void {
    if (online) shareOfflineSince.delete(shareId);
    else if (!shareOfflineSince.has(shareId)) shareOfflineSince.set(shareId, deps.now());
  }

  function monoNow(): number {
    return deps.mono?.() ?? performance.now();
  }

  function toCatalogRead(result: CatalogReadResult, freshRead: boolean): ProviderGroupCatalogRead {
    const measuredMs = result.wallUntil === undefined || result.monoUntil === undefined
      ? result.remainingMs
      : Math.max(0, Math.min(result.wallUntil - deps.now(), result.monoUntil - monoNow()));
    if (!result.expired && measuredMs !== undefined && measuredMs <= 0) result.expired = true;
    const remainingMs = result.expired ? 0 : measuredMs;
    const stale = result.stale || (remainingMs !== undefined && remainingMs <= 0);
    return { views: result.views, stale, ...(remainingMs !== undefined ? { remainingMs } : {}), freshRead };
  }

  function readCatalogUncached(agentDeviceId: string, live: boolean): Promise<CatalogReadResult> {
    const options = live ? { live: true as const } : undefined;
    const requestedAt = { wall: deps.now(), mono: monoNow() };
    if (deps.readDeviceProviderCatalog) {
      return deps.readDeviceProviderCatalog(agentDeviceId, options).then(({ views, stale, remainingMs }) => ({
        views, stale,
        ...(remainingMs === undefined ? {} : { remainingMs,
          wallUntil: requestedAt.wall + remainingMs, monoUntil: requestedAt.mono + remainingMs }),
      }));
    }
    return deps.readDeviceProviders(agentDeviceId, options).then((views) => ({ views, stale: false }));
  }

  function consumeCatalog(agentDeviceId: string, entry: CatalogEntry, freshRead: boolean): Promise<ProviderGroupCatalogRead> {
    return entry.promise.then(result => {
      try {
        entry.assertCurrent?.();
      } catch (error) {
        if (catalogs.get(agentDeviceId) === entry) catalogs.delete(agentDeviceId);
        throw error;
      }
      return toCatalogRead(result, freshRead);
    });
  }

  async function readCatalogState(agentDeviceId: string, live = false): Promise<ProviderGroupCatalogRead> {
    if (live) return readCatalogUncached(agentDeviceId, true).then((result) => toCatalogRead(result, true));
    const now = deps.now();
    const cached = catalogs.get(agentDeviceId);
    if (cached && now - cached.at < (cached.ok ? CATALOG_TTL_MS : CATALOG_FAILURE_TTL_MS)) {
      try {
        cached.assertCurrent?.();
        return consumeCatalog(agentDeviceId, cached, false);
      } catch {
        catalogs.delete(agentDeviceId);
      }
    }
    const assertCurrent = deps.captureCatalogAccess?.(agentDeviceId);
    const entry: CatalogEntry = { at: now, ok: true, assertCurrent, promise: readCatalogUncached(agentDeviceId, false) };
    entry.promise.catch(() => {
      entry.ok = false;
    });
    catalogs.set(agentDeviceId, entry);
    return consumeCatalog(agentDeviceId, entry, true);
  }

  function readCatalog(agentDeviceId: string, live = false): Promise<ProviderView[]> {
    return readCatalogState(agentDeviceId, live).then((result) => result.views);
  }

  function readDevices(): Promise<readonly DeviceLinkDeviceView[]> {
    const now = deps.now();
    if (devices && now - devices.at < DEVICES_TTL_MS) return devices.promise;
    const entry = { at: now, promise: deps.listDevices() };
    entry.promise.catch(() => {
      if (devices === entry) devices = null;
    });
    devices = entry;
    return entry.promise;
  }

  function isControllable(device: DeviceLinkDeviceView): boolean {
    return device.online && device.remoteControlEnabled && device.controlEnabled && !device.isSelf
      && !deps.isMobilePlatform(device.platform);
  }

  const pluginGroups = deps.pluginGroups ? createPluginGroupDirectory({
    ...deps.pluginGroups, now: deps.now, localName: deps.localDeviceName,
    localVersion: () => deps.localAppVersion?.(), isControllable,
  }) : null;

  async function localGroupProvider(providerId: string): Promise<ProviderView | null> {
    const views = await deps.listLocalProviders();
    return views.find((view) => view.id === providerId) ?? null;
  }

  async function resolveLocal(member: ProviderGroupMember): Promise<ResolvedProviderGroupMember> {
    const label = deps.localDeviceName();
    const appVersion = readProviderGroupAppVersion(deps.localAppVersion?.());
    const base = { member, label, ...(appVersion ? { appVersion } : {}) };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const running = Promise.race([
        deps.localRunning?.(member.providerId).catch(() => null),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), LOCAL_LOAD_TIMEOUT_MS);
        }),
      ]);
      const view = await localGroupProvider(member.providerId);
      if (!view || !view.connected || view.suspended) return { ...base, state: 'unavailable', reason: 'disconnected' };
      const reportedRunning = await running;
      return { ...base, state: 'ok', view, ...(typeof reportedRunning === 'number' ? { reportedRunning } : {}) };
    } finally {
      clearTimeout(timer);
    }
  }

  async function resolveDevice(
    member: ProviderGroupMember,
    deviceList: readonly DeviceLinkDeviceView[] | null,
    live = false,
  ): Promise<ResolvedProviderGroupMember> {
    const deviceId = member.agentDeviceId!;
    const device = deviceList?.find((d) => d.deviceId === deviceId);
    const label = device?.name || member.label || deviceId;
    const appVersion = readProviderGroupAppVersion(device?.appVersion);
    const version = appVersion ? { appVersion } : {};
    if (!device || !isControllable(device)) return { member, label, ...version, state: 'offline' };
    let catalog: ProviderGroupCatalogRead;
    try {
      catalog = await readCatalogState(deviceId, live);
    } catch {
      return { member, label, ...version, state: 'offline' };
    }
    const resolved = withView(member, label, undefined, catalog.views);
    const reportedRunning = resolved.view ? readProviderRunningTurns(resolved.view) : null;
    return { ...resolved, ...version, ...(reportedRunning === null ? {} : { reportedRunning }),
      ...memberContinuity(catalog) };
  }

  async function resolveShare(
    member: ProviderGroupMember,
    options?: { live: true },
  ): Promise<ResolvedProviderGroupMember> {
    const agentDeviceId = member.agentDeviceId!;
    const shareId = agentDeviceId.slice(PROVIDER_SHARE_AGENT_DEVICE_PREFIX.length);
    const share = deps.listReceivedShares().find((s) => s.shareId === shareId);
    if (!share) {
      const retained = deps.listReceivedShares({ retainUnavailable: true }).find((s) => s.shareId === shareId);
      const ownerName = retained?.owner.displayName;
      const known = ownerName ? { label: ownerName, ownerName } : { label: member.label ?? '' };
      if (options?.live) {
        return retained?.status === 'active'
          ? { member, ...known, state: 'offline' }
          : { member, label: '', state: 'unavailable', reason: 'share-removed' };
      }
      if (deps.receivedShareRemoved?.(shareId)) {
        return { member, ...known, state: 'unavailable', reason: 'share-removed' };
      }
      if (retained?.status === 'paused') return { member, ...known, state: 'unavailable', reason: 'share-paused' };
      return { member, ...known, state: 'offline' };
    }
    const ownerName = share.owner.displayName;
    const label = ownerName;
    if (share.status === 'paused') return { member, label, ownerName, state: 'unavailable', reason: 'share-paused' };
    noteShareOnline(shareId, share.hostOnline);
    let catalog: ProviderGroupCatalogRead;
    try {
      catalog = await readCatalogState(agentDeviceId, options?.live);
    } catch (error) {
      const reason = SHARE_REASON.exec(error instanceof Error ? error.message : '')?.[1];
      if (reason === 'PAUSED') return { member, label, ownerName, state: 'unavailable', reason: 'share-paused' };
      if (reason === 'REMOVED') return { member, label, ownerName, state: 'unavailable', reason: 'share-removed' };
      if (reason === 'UNAVAILABLE') return { member, label, ownerName, state: 'unavailable', reason: 'provider-off' };
      return { member, label, ownerName, state: 'offline' };
    }
    const resolved = withView(member, label, ownerName, catalog.views);
    const reportedRunning = resolved.view ? readProviderShareGuestRunning(resolved.view) : null;
    return { ...(reportedRunning === null ? resolved : { ...resolved, reportedRunning }), ...memberContinuity(catalog) };
  }

  function memberContinuity(catalog: ProviderGroupCatalogRead): { providerContinuity?: ProviderMetadataContinuity } {
    if (catalog.remainingMs === undefined) return {};
    return { providerContinuity: { stale: catalog.stale || catalog.remainingMs <= 0,
      remainingMs: Math.max(0, catalog.remainingMs) } };
  }

  function withView(
    member: ProviderGroupMember,
    label: string,
    ownerName: string | undefined,
    views: readonly ProviderView[],
  ): ResolvedProviderGroupMember {
    const base = { member, label, ...(ownerName ? { ownerName } : {}) };
    const view = member.providerId
      ? views.find((v) => v.id === member.providerId)
      : views.find((v) => v.connected && !v.suspended);
    if (!view) return { ...base, state: 'unavailable', reason: 'provider-off' };
    if (!view.connected || view.suspended) return { ...base, state: 'unavailable', reason: 'disconnected' };
    return { ...base, state: 'ok', view };
  }

  function pendingMember(member: ProviderGroupMember): ResolvedProviderGroupMember {
    const label = member.kind === 'share' ? '' : member.label || member.key;
    return { member, label, state: 'offline', pending: true };
  }

  async function settleQuickly(
    members: readonly ProviderGroupMember[],
    reads: readonly Promise<ResolvedProviderGroupMember>[],
    partialReads: readonly Promise<ResolvedProviderGroupMember>[],
    options: ResolveMembersOptions,
  ): Promise<ResolvedProviderGroupMember[]> {
    const settled: Array<ResolvedProviderGroupMember | undefined> = new Array(reads.length);
    const partial: Array<ResolvedProviderGroupMember | undefined> = new Array(partialReads.length);
    reads.forEach((read, index) => {
      void read.then((value) => {
        settled[index] = value;
      }, () => undefined);
    });
    partialReads.forEach((read, index) => {
      void read.then((value) => {
        partial[index] = value;
      }, () => undefined);
    });
    const all = Promise.all(reads);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), options.quickMs);
    });
    try {
      const done = await Promise.race([all, deadline]);
      if (done) return done;
    } finally {
      clearTimeout(timer);
    }
    const enough = options.enough;
    const resolved = members.map((member, index) => {
      if (settled[index]) return settled[index];
      if (options.liveShares && member.kind === 'share') return pendingMember(member);
      const value = partial[index];
      if (value?.state === 'ok' && member.kind !== 'share' && value.view
        && providerUsageReaderSource(value.view) === 'codex' && deps.peekCodexUsage) {
        return { ...value, codexUsage: deps.peekCodexUsage(member) };
      }
      return value ?? pendingMember(member);
    });
    if (!enough || !resolved.some(enough)) return all;
    return resolved;
  }

  return {
    async resolveMembers(_providerId, config, options) {
      if (isPluginGroupProviderId(_providerId)) {
        if (!pluginGroups) return unsupportedPluginGroupDirectory();
        if (options?.fresh) {
          devices = null;
          for (const member of config.members) if (member.agentDeviceId) pluginGroups.invalidate(member.agentDeviceId);
        }
        const peers = config.members.some(member => member.kind === 'device') ? await readDevices().catch(() => []) : [];
        return pluginGroups.resolve(_providerId, config, peers, options?.skipUsage === true, options?.pluginModel);
      }
      if (options?.fresh) {
        devices = null;
        for (const member of config.members) deps.invalidateUsage?.({
          agentDeviceId: member.agentDeviceId ?? '', providerIds: [member.providerId],
          ...(options.liveShares && member.kind === 'share' ? { preservePending: true } : {}),
        });
        for (const member of config.members) if (member.agentDeviceId) catalogs.delete(member.agentDeviceId);
      }
      const needsDevices = config.members.some((m) => m.kind === 'device');
      const deviceListPromise = needsDevices ? readDevices().catch(() => null) : Promise.resolve(null);
      const partialReads = config.members.map((member) => {
        if (member.kind === 'local') return resolveLocal(member);
        if (member.kind === 'share') {
          if (options?.liveShares && member.agentDeviceId) catalogs.delete(member.agentDeviceId);
          return resolveShare(member, options?.liveShares ? { live: true } : undefined);
        }
        return deviceListPromise.then((deviceList) => resolveDevice(member, deviceList));
      });
      if (options?.skipUsage) return Promise.all(partialReads);
      const reads = partialReads.map(async (read, index) => {
        const member = config.members[index]!;
        const resolved = await read;
        if (member.kind === 'share') {
          return resolved.state === 'ok' && deps.readShareQuota
            ? { ...resolved, shareQuota: await deps.readShareQuota(member, options?.acceptShareQuota).catch(() => null) } : resolved;
        }
        if (resolved.state !== 'ok' || !resolved.view?.auth) return resolved;
        const source = providerUsageReaderSource(resolved.view);
        if (source === 'codex' && deps.readCodexUsage) {
          return { ...resolved, codexUsage: await deps.readCodexUsage(member).catch(() => null) };
        }
        if (source === 'claude' && deps.readClaudeUsage) {
          return { ...resolved, claudeUsage: await deps.readClaudeUsage(member).catch(() => null) };
        }
        return resolved;
      });
      if (options?.quickMs === undefined) return Promise.all(reads);
      return settleQuickly(config.members, reads, partialReads, options);
    },

    async offlineForMs(agentDeviceId) {
      if (isProviderShareAgentDeviceId(agentDeviceId)) {
        const shareId = agentDeviceId.slice(PROVIDER_SHARE_AGENT_DEVICE_PREFIX.length);
        const share = deps.listReceivedShares().find((s) => s.shareId === shareId);
        if (!share) return null;
        noteShareOnline(shareId, share.hostOnline);
        const since = shareOfflineSince.get(shareId);
        return since === undefined ? null : Math.max(0, deps.now() - since);
      }
      const deviceList = await readDevices().catch(() => null);
      const device = deviceList?.find((d) => d.deviceId === agentDeviceId);
      if (!device || device.online || !device.lastSeenAt) return null;
      const lastSeen = Date.parse(device.lastSeenAt);
      return Number.isFinite(lastSeen) ? Math.max(0, deps.now() - lastSeen) : null;
    },

    async listCandidates(providerId, config, options) {
      if (isPluginGroupProviderId(providerId)) {
        if (!pluginGroups) return unsupportedPluginGroupDirectory();
        if (options?.fresh) { devices = null; pluginGroups.invalidate(); }
        return pluginGroups.candidates(providerId, config, await readDevices().catch(() => []), options?.fresh === true);
      }
      const isCurrent = deps.captureCandidateScope?.() ?? (() => true);
      const local = await localGroupProvider(providerId);
      if (!local || !isCurrent()) return [];
      const memberKeys = new Set(config?.members.map((m) => m.key) ?? []);
      const candidates: ProviderGroupCandidate[] = [];
      const candidateCatalog = (agentDeviceId: string) => {
        const linkStillOpen = deps.captureLinkCloseEpoch?.(agentDeviceId) ?? (() => true);
        return readCatalog(agentDeviceId)
          .catch((error: unknown) => {
            if (!isCurrent() || !isInterruptedCatalogRead(error) || !linkStillOpen()) throw error;
            return readCatalog(agentDeviceId, true);
          })
          .catch((error: unknown) => {
            if (isCurrent()) deps.onCandidateReadFailed?.(agentDeviceId, error);
            return [] as ProviderView[];
          });
      };
      const deviceList = await readDevices().catch(() => [] as readonly DeviceLinkDeviceView[]);
      if (!isCurrent()) return [];
      const deviceReads = deviceList.filter(isControllable).map(async (device) => {
        const views = await candidateCatalog(device.deviceId);
        for (const view of views) {
          if (!view.connected || view.suspended || view.subscriptionPoolAlias || !isSameProvider(local, view)) continue;
          const key = providerGroupMemberKey(device.deviceId, view.id);
          candidates.push({
            key,
            kind: 'device',
            agentDeviceId: device.deviceId,
            providerId: view.id,
            label: device.name || device.deviceId,
            providerName: view.name,
            ...(memberKeys.has(key) ? { blocked: 'member' as const } : {}),
          });
        }
      });
      const shareReads = deps.listReceivedShares().map(async (share) => {
        const agentDeviceId = `${PROVIDER_SHARE_AGENT_DEVICE_PREFIX}${share.shareId}`;
        const key = providerGroupMemberKey(agentDeviceId, share.providerId);
        const base = {
          key,
          kind: 'share' as const,
          agentDeviceId,
          providerId: share.providerId,
          label: share.owner.displayName,
          providerName: share.providerLabel,
          ownerName: share.owner.displayName,
          hostDeviceId: share.hostDeviceId,
        };
        if (memberKeys.has(key)) {
          candidates.push({ ...base, blocked: 'member' });
          return;
        }
        if (share.status !== 'active' || !share.hostOnline) return;
        const views = await candidateCatalog(agentDeviceId);
        const view = views.find((v) => v.id === share.providerId);
        if (!view || !view.connected || view.suspended || !isSameProvider(local, view)) return;
        candidates.push({ ...base, providerName: view.name });
      });
      await Promise.all([...deviceReads, ...shareReads]);
      if (!isCurrent()) return [];
      return candidates.sort((a, b) =>
        a.kind === b.kind ? a.label.localeCompare(b.label) : a.kind === 'device' ? -1 : 1);
    },

    readDeviceCatalog: readCatalog,
    readDeviceCatalogState: readCatalogState,

    async probe(agentDeviceId, providerId, options) {
      catalogs.delete(agentDeviceId);
      const share = isProviderShareAgentDeviceId(agentDeviceId);
      if (options?.agentKind === 'acp') {
        if (share) {
          const shareId = agentDeviceId.slice(PROVIDER_SHARE_AGENT_DEVICE_PREFIX.length);
          const received = deps.listReceivedShares().find((s) => s.shareId === shareId);
          if (!received) {
            const retained = deps.listReceivedShares({ retainUnavailable: true }).find((s) => s.shareId === shareId);
            return retained?.status === 'active' ? 'offline' : 'unavailable';
          }
          if (received.status === 'paused') return 'unavailable';
          noteShareOnline(shareId, received.hostOnline);
        } else {
          devices = null;
          const deviceList = await readDevices().catch(() => null);
          const device = deviceList?.find((d) => d.deviceId === agentDeviceId);
          if (device?.online && !isControllable(device)) return 'unavailable';
          if (!device || !isControllable(device)) return 'offline';
        }
        if (!deps.readDevicePluginEngines) return 'offline';
        try {
          const engines = await deps.readDevicePluginEngines(agentDeviceId, { live: true });
          const ready = (engine: PluginEngineView) =>
            !engine.suspended && engine.availability?.state !== 'unavailable';
          if (!providerId) return engines.some(ready) ? 'ok' : 'unavailable';
          return engines.some((engine) => ready(engine) && (engine.providerId === providerId || engine.key === providerId))
            ? 'ok'
            : 'unavailable';
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const code = (error as { code?: unknown } | null)?.code;
          const shareReason = SHARE_REASON.exec(message)?.[1];
          if (
            shareReason === 'PAUSED'
            || shareReason === 'REMOVED'
            || shareReason === 'UNAVAILABLE'
            || code === 'REMOTE_DISABLED'
            || code === 'ACCESS_REVOKED'
            || /\[(?:REMOTE_DISABLED|ACCESS_REVOKED|REMOTE_AGENT_ACCESS_DENIED|REMOTE_AGENT_PROVIDER_NOT_ALLOWED)\]/.test(message)
          ) {
            return 'unavailable';
          }
          return 'offline';
        }
      }
      if (!share && !providerId && options?.agentKind && options?.model) {
        devices = null;
        const deviceList = await readDevices().catch(() => null);
        const device = deviceList?.find((d) => d.deviceId === agentDeviceId);
        if (device?.online && !isControllable(device)) return 'unavailable';
        if (!device || !isControllable(device)) return 'offline';
        let catalog: ProviderGroupCatalogRead;
        try {
          catalog = await readCatalogState(agentDeviceId, true);
        } catch {
          return 'offline';
        }
        try {
          resolveRemoteProviderRoute(
            {
              agentDeviceId,
              agentKind: options.agentKind as AgentKind,
              providerId: null,
              model: options.model,
            },
            { views: catalog.views, stale: catalog.stale },
          );
          return 'ok';
        } catch {
          return 'unavailable';
        }
      }
      const member: ProviderGroupMember = {
        key: providerGroupMemberKey(agentDeviceId, providerId),
        kind: share ? 'share' : 'device',
        agentDeviceId,
        providerId,
        limit: 1,
        weight: 1,
        paused: false,
      };
      if (share) return (await resolveShare(member, { live: true })).state;
      devices = null;
      const deviceList = await readDevices().catch(() => null);
      const device = deviceList?.find((d) => d.deviceId === agentDeviceId);
      if (device?.online && !isControllable(device)) return 'unavailable';
      return (await resolveDevice(member, deviceList, true)).state;
    },

    memberLabel(member) {
      if (member.kind !== 'share') return member.label ?? member.key;
      const shareId = member.agentDeviceId?.slice(PROVIDER_SHARE_AGENT_DEVICE_PREFIX.length) ?? '';
      return deps.listReceivedShares().find((s) => s.shareId === shareId)?.owner.displayName ?? '';
    },

    invalidatePluginGroups(agentDeviceId) {
      pluginGroups?.invalidate(agentDeviceId);
    },

    invalidate(agentDeviceId, options) {
      pluginGroups?.invalidate(agentDeviceId);
      deps.invalidateUsage?.({ ...options, agentDeviceId });
      if (agentDeviceId === undefined) {
        catalogs.clear();
        devices = null;
        return;
      }
      catalogs.delete(agentDeviceId);
      if (agentDeviceId && !isProviderShareAgentDeviceId(agentDeviceId)) devices = null;
    },
  };
}
