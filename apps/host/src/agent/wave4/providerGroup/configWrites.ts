import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { supportsSubscriptionFastPolicy, type ProviderView } from '@cindy/model-providers';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { getActiveCatalog } from '../../../../../desktop/src/main/maker-host/active-catalog.js';
import { desktopMakerLogger } from '../../../../../desktop/src/main/maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../../../../../desktop/src/main/maker-host/override-settings-file.js';
import { MAKER_PUSH } from '../../../../../desktop/src/main/maker-ipc/channels.js';
import type { createProviderGroupBindings } from '../../../../../desktop/src/main/provider-group/bindings.js';
import { executeProviderGroupCommand, parseProviderGroupCommand, type ProviderGroupCommandDeps } from '../../../../../desktop/src/main/provider-group/ipcCore.js';
import { withProviderGroupMutation } from '../../../../../desktop/src/main/provider-group/managementScope.js';
import type { createProviderGroupStore, ProviderGroupBindingCleanup } from '../../../../../desktop/src/main/provider-group/storeCore.js';
import { migratedLocalAccountGroup } from '../../../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { getUserDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { isPluginGroupProviderId } from '../../../../../desktop/src/shared/pluginGroupIdentity.js';
import {
  PROVIDER_GROUP_IPC, isLocalProviderGroupId, normalizeLocalProviderGroupConfig, withLocalProviderGroupAccounts,
  type ProviderGroupConfig, type ProviderGroupLocalCommand,
} from '../../../../../desktop/src/shared/providerGroup.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../../assembly/domain-admission.js';
import type { RequestDocumentScope } from '../../../assembly/request-document.js';

export const PROVIDER_GROUP_CONFIG_WRITE_ACTIONS = ['save', 'save-if-current', 'delete', 'delete-if-current', 'account-allocation', 'account-remove'] as const;
export type ProviderGroupConfigWriteAction = (typeof PROVIDER_GROUP_CONFIG_WRITE_ACTIONS)[number];
type ConfigWriteCommand = Extract<ProviderGroupLocalCommand, { action: ProviderGroupConfigWriteAction }>;
type AdmissionLease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };
type RequestGrant = RequestDocumentScope & { assertBeforeCommit(): void };
type ProviderGroupStore = Pick<ReturnType<typeof createProviderGroupStore>, 'readProviderGroup' | 'listProviderGroups' | '__testing'>;
type ProviderGroupBindings = Pick<ReturnType<typeof createProviderGroupBindings>, 'pruneProviderGroupBindings'>;
interface ProviderGroupFile { groups: Record<string, ProviderGroupConfig>; bindingCleanups?: Record<string, ProviderGroupBindingCleanup>; reshareCleanups?: Record<string, string>; }
export interface ProviderGroupConfigWritePorts {
  profileDir: string;
  admission(): AdmissionLease | null;
  profileHoldGeneration(): number;
  isHeldForDesktop(): boolean;
  assertWritable(): void;
  groups: ProviderGroupStore;
  bindings: ProviderGroupBindings;
  withAvailabilityPolicyMutation<T>(providerId: string, work: () => Promise<T>): Promise<T>;
  router(): Pick<ProviderGroupCommandDeps['router'], 'view'> | null;
  directory(): Pick<ProviderGroupCommandDeps['directory'], 'listCandidates'> | null;
  listLocalAccounts(): Promise<ProviderView[]>;
  broadcast(channel: string, payload: unknown, ownerStamp: HostIpcOwnerStamp): void;
  tapBroadcast?(channel: string, payload: unknown, ownerStamp: HostIpcOwnerStamp): void;
  syncFastPolicy?(providerId: string, assertWritable: () => void): Promise<void>;
  fastPolicyPending?(providerId: string): boolean;
  supportsFastPolicy?(providerId: string): boolean;
  notifyShareCatalogChanged?(providerId: string): void;
  onGroupChanged?(providerId: string): void;
  reshare?: ProviderGroupCommandDeps['reshare'] & { kick?(reason: string): void };
}

export interface ProviderGroupLinkedWriteSource {
  readonly owner: HostIpcOwnerStamp;
  readonly signal: AbortSignal;
  assertCurrent(): void;
  assertBeforeCommit(): void;
}

const log = desktopMakerLogger.child('provider-group-config-writes');
function unavailable(message = 'Provider group write authority changed'): never { throwIpcError('PRECONDITION_FAILED', message); }
function unsupported(): never { throwIpcError('UNSUPPORTED_CAPABILITY', 'Action is not a provider group config write'); }
export const isProviderGroupConfigWriteAction = (action: unknown): action is ProviderGroupConfigWriteAction =>
  typeof action === 'string' && (PROVIDER_GROUP_CONFIG_WRITE_ACTIONS as readonly string[]).includes(action);

function visibleGroup(providerId: string, config: ProviderGroupConfig | null): ProviderGroupConfig | null {
  if (!config?.localAccountIds?.length || !migratedLocalAccountGroup(providerId)) return config;
  if (!config.members.some(member => member.kind !== 'local')) return null;
  const { localAccountIds: _a, localAccountSettings: _s, ...rest } = config;
  return rest;
}

const sharedDevices = (groups: Record<string, ProviderGroupConfig>) => new Set(Object.values(groups).flatMap(config =>
  config.members.filter(member => member.kind === 'share' && member.agentDeviceId).map(member => member.agentDeviceId!)));

export function createProviderGroupConfigWrites(ports: ProviderGroupConfigWritePorts) {
  const settingsStore = createOverrideSettingsFile<ProviderGroupFile>({
    filePath: () => ownerScopedUserDataPath('provider-group-prefs.json'), scopeKey: activeOwnerScopeKey,
    defaults: { groups: {} }, normalize: raw => ports.groups.__testing.normalize(raw),
    log, label: 'provider-group', maxBytes: 1024 * 1024, preserveUnreadableFile: true, logLoadedValue: false,
  });

  interface WriteSource {
    readonly stamp: HostIpcOwnerStamp;
    readonly signal: AbortSignal;
    readonly linked: boolean;
    finished(): boolean;
    assertDelivery(): void;
    assertBeforeCommit(): void;
  }

  function begin(source: WriteSource) {
    const { stamp, signal, linked } = source;
    const ownerScope = activeOwnerScopeKey(), ownerDir = ownerScopedUserDataPath(), profile = realpathSync.native(ports.profileDir);
    if (realpathSync.native(getUserDataDir()) !== profile) unavailable();
    const lease = ports.admission() ?? unavailable();
    if (ports.isHeldForDesktop()) unavailable('Profile is held for desktop');
    ports.assertWritable();
    const assertLeaseWrite = captureDomainAdmission(ports.profileDir, lease);
    const db = getCurrentDbClientSnapshot();
    if (!db || db.userId !== stamp.dataOwnerId) unavailable();
    const router = ports.router() ?? unavailable(), directory = ports.directory() ?? unavailable();
    const holdGeneration = ports.profileHoldGeneration();
    const holdRefusals = new WeakSet<object>();

    const assertDelivery = () => {
      if (source.finished() || signal.aborted) unavailable();
      source.assertDelivery();
      const activeOwner = getActiveDataOwnerPushStamp(), currentDb = getCurrentDbClientSnapshot();
      if (!!getDeviceLinkInvokeContext() !== linked || isAppSessionBoundaryPending()
        || !matchesHostIpcOwnerStamp(stamp, activeOwner) || activeOwnerScopeKey() !== ownerScope
        || ownerScopedUserDataPath() !== ownerDir || realpathSync.native(ports.profileDir) !== profile
        || realpathSync.native(getUserDataDir()) !== profile || !currentDb || currentDb !== db || currentDb.client !== db.client
        || currentDb.clientEpoch !== db.clientEpoch || currentDb.userId !== stamp.dataOwnerId || ports.admission() !== lease
        || lease.profile !== profile || ports.router() !== router || ports.directory() !== directory) unavailable();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    const assertWrite = () => {
      assertDelivery();
      try {
        source.assertBeforeCommit();
        if (ports.isHeldForDesktop() || ports.profileHoldGeneration() !== holdGeneration) throwIpcError('PRECONDITION_FAILED', 'Profile is held for desktop');
        ports.assertWritable();
        assertLeaseWrite();
      } catch (error) {
        if (error && typeof error === 'object') holdRefusals.add(error);
        throw error;
      }
    };
    const canWrite = () => { try { assertWrite(); return true; } catch { return false; } };
    const isHoldRefusal = (error: unknown) => Boolean(error && typeof error === 'object' && holdRefusals.has(error));
    return { stamp, router, directory, assertDelivery, assertWrite, canWrite, isHoldRefusal };
  }

  function capture(request: HostIpcHandlerContext, grant: RequestGrant) {
    if (getDeviceLinkInvokeContext() || request.caller !== 'local') throwIpcError('PERMISSION_DENIED', 'Provider groups are local only');
    const { registration, signal } = grant;
    const { document, owner, connection } = registration;
    const { registerReplyCheck, assertCallerAuthorized, onReplyFinished } = request;
    if (!document || !owner.dataOwnerId || !registerReplyCheck || !assertCallerAuthorized || !onReplyFinished
      || request.callerDocument !== document) unavailable('Original provider group document required');
    const stamp: HostIpcOwnerStamp = Object.freeze({ ...owner });
    let replyDone = false;
    const env = begin({
      stamp, signal, linked: false, finished: () => replyDone || request.signal.aborted || registration.signal.aborted,
      assertDelivery() {
        grant.assertCurrent();
        assertCallerAuthorized();
        if (grant.signal !== signal || grant.registration !== registration || registration.connection !== connection
          || registration.document !== document || request.callerDocument !== document
          || !matchesHostIpcOwnerStamp(stamp, request.owner) || !matchesHostIpcOwnerStamp(stamp, registration.owner)) unavailable();
      },
      assertBeforeCommit: () => grant.assertBeforeCommit(),
    });
    env.assertWrite();
    onReplyFinished(() => { replyDone = true; });
    registerReplyCheck(() => { try { env.assertDelivery(); return true; } catch { return false; } });
    return runner(env);
  }

  function captureLinked(link: ProviderGroupLinkedWriteSource) {
    const stamp: HostIpcOwnerStamp = Object.freeze({ ...link.owner });
    if (!stamp.dataOwnerId) unavailable('Linked provider group write needs an owner');
    const env = begin({
      stamp, signal: link.signal, linked: true, finished: () => false,
      assertDelivery: () => link.assertCurrent(), assertBeforeCommit: () => link.assertBeforeCommit(),
    });
    env.assertWrite();
    return runner(env);
  }

  function runner(env: ReturnType<typeof begin>) {
    const { stamp, router, directory, assertDelivery, assertWrite, canWrite, isHoldRefusal } = env;
    let used = false;
    return async (raw: unknown) => {
      if (used) unavailable('Provider group write request already used');
      used = true;
      assertWrite();
      const parsed = parseProviderGroupCommand(raw);
      if (!isProviderGroupConfigWriteAction(parsed.action)) unsupported();
      const command = parsed as ConfigWriteCommand;
      let committed = false, broadcasted = false;

      const deferOnHold = async (work: () => Promise<void>) => {
        assertDelivery();
        try { assertWrite(); await work(); }
        catch (error) { assertDelivery(); if (committed && isHoldRefusal(error)) return; throw error; }
      };

      const writeGroup = async (providerId: string, config: unknown, expectedConfig?: ProviderGroupConfig | null): Promise<ProviderGroupConfig | null> => {
        assertWrite();
        if (!isLocalProviderGroupId(providerId)) throw new Error('Invalid provider id');
        const normalized = config === null ? null : normalizeLocalProviderGroupConfig(config, providerId);
        if (isPluginGroupProviderId(providerId) && config !== null && !normalized) throwIpcError('INVALID_PARAMS', 'Invalid plugin engine group configuration');
        const expected = expectedConfig === undefined ? undefined : normalizeLocalProviderGroupConfig(expectedConfig, providerId);
        const next = await ports.withAvailabilityPolicyMutation(providerId, () => withProviderGroupMutation(async () => {
          assertWrite();
          const updated = await settingsStore.updateAtomic(({ value }) => {
            assertWrite();
            const rawCurrent = value.groups[providerId] ?? null;
            if (expected !== undefined && !isDeepStrictEqual(visibleGroup(providerId, rawCurrent), expected)) {
              throwIpcError('PROVIDER_GROUP_CHANGED', 'The provider group changed while it was being edited');
            }
            const groups = { ...value.groups };
            if (normalized) groups[providerId] = normalized;
            else delete groups[providerId];
            const remaining = sharedDevices(groups);
            const reshareCleanups = { ...value.reshareCleanups };
            for (const device of sharedDevices(value.groups)) if (!remaining.has(device)) reshareCleanups[device] = randomUUID();
            const bindingCleanups = { ...value.bindingCleanups };
            const keep = normalized ? withLocalProviderGroupAccounts(normalized, providerId).members.map(member => member.key) : null;
            if (keep === null || (rawCurrent && withLocalProviderGroupAccounts(rawCurrent, providerId).members.some(member => !keep.includes(member.key)))) {
              const prevKeep = bindingCleanups[providerId]?.keepMemberKeys;
              bindingCleanups[providerId] = {
                token: randomUUID(), at: Date.now(),
                keepMemberKeys: prevKeep === null || keep === null ? null : prevKeep === undefined ? keep : keep.filter(key => prevKeep.includes(key)),
              };
            }
            return { groups, reshareCleanups, bindingCleanups };
          }, { assertWritable: assertWrite });
          committed = true;
          return updated;
        }, { assertWritable: assertWrite }));
        assertDelivery();
        return visibleGroup(providerId, next.groups[providerId] ?? null);
      };

      const commandDeps: ProviderGroupCommandDeps = {
        listLocalAccounts: async () => { assertWrite(); const views = await ports.listLocalAccounts(); assertWrite(); return views; },
        ...(ports.syncFastPolicy ? { syncFastPolicy: providerId => deferOnHold(() => ports.syncFastPolicy!(providerId, assertWrite)) } : {}),
        ...(ports.fastPolicyPending ? { fastPolicyPending: ports.fastPolicyPending } : {}),
        router: { view: async (providerId, options) => { assertDelivery(); const view = await router.view(providerId, options); assertDelivery(); return view; } } as ProviderGroupCommandDeps['router'],
        directory: { listCandidates: async (providerId, config, options) => { assertWrite(); const list = await directory.listCandidates(providerId, config, options); assertWrite(); return list; } } as ProviderGroupCommandDeps['directory'],
        readGroup: providerId => visibleGroup(providerId, ports.groups.readProviderGroup(providerId)),
        writeGroup,
        pruneBindings: (providerId, keep) => deferOnHold(() => ports.bindings.pruneProviderGroupBindings(providerId, keep, undefined, { assertWritable: assertWrite })),
        ownerKey: activeOwnerScopeKey, remoteView: unsupported, localDeviceId: () => null,
        listGroups: () => Object.fromEntries(Object.entries(ports.groups.listProviderGroups()).flatMap(([id, config]) => {
          const visible = visibleGroup(id, config);
          return visible ? [[id, visible]] : [];
        })),
        sessionGroup: unsupported, rebalanceSuggestion: unsupported, rebalanceDecision: unsupported, rebalancePreference: unsupported,
        changed: providerId => {
          if (!committed || broadcasted) return;
          assertDelivery();
          broadcasted = true;
          const fastPolicy = ports.supportsFastPolicy ? ports.supportsFastPolicy(providerId)
            : supportsSubscriptionFastPolicy(getActiveCatalog().providers.find(provider => provider.id === providerId));
          if (canWrite()) { ports.reshare?.kick?.('group'); ports.onGroupChanged?.(providerId); if (fastPolicy) ports.notifyShareCatalogChanged?.(providerId); }
          try {
            ports.broadcast(PROVIDER_GROUP_IPC.CHANGED, { providerId }, stamp);
            if (fastPolicy) ports.broadcast(MAKER_PUSH.PROVIDER_CHANGED, {}, stamp);
            ports.tapBroadcast?.(PROVIDER_GROUP_IPC.CHANGED, { refreshProviders: true }, stamp);
          } catch (error) { log.warn('provider group broadcast failed', { error: String(error) }); }
        },
        ...(ports.reshare ? { reshare: ports.reshare } : {}),
        allowsRepairWrites: canWrite,
      };

      const result = await executeProviderGroupCommand(commandDeps, command);
      assertDelivery();
      return result;
    };
  }

  return { canHandle: isProviderGroupConfigWriteAction, capture, captureLinked };
}
