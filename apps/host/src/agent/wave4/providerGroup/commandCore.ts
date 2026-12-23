import { realpathSync, statSync } from 'node:fs';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { executeProviderGroupCommand, parseProviderGroupCommand, type ProviderGroupCommandDeps } from '../../../../../desktop/src/main/provider-group/ipcCore.js';
import { createProviderGroupStoreView } from '../../../../../desktop/src/main/provider-group/storeViewCore.js';
import { getUserDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import type { LocalProviderKeyChecks, ProviderGroupCommand } from '../../../../../desktop/src/shared/providerGroup.js';
import type { createHostConfirmations } from '../../../host-confirmations.js';
import { createProviderGroupAccountActions, type ProviderGroupAccountActionsPorts } from './accountActions.js';
import { createProviderGroupConfigWrites, type ProviderGroupConfigWritePorts } from './configWrites.js';
import { createProviderGroupRemoteManage, type ProviderGroupRemoteManageSources } from './remoteManage.js';

type Config = ProviderGroupConfigWritePorts;
type Accounts = ProviderGroupAccountActionsPorts;
type Remote = ProviderGroupRemoteManageSources;
type Context = HostIpcHandlerContext;
type Grant = Parameters<ReturnType<typeof createProviderGroupConfigWrites>['capture']>[1];

export const providerGroupActions = Object.freeze({
  list: 'read', get: 'read', candidates: 'read', 'session-group': 'read',
  'account-list': 'read', 'account-detail': 'read', 'rebalance-suggestion': 'read', 'remote-view': 'view',
  save: 'config', 'save-if-current': 'config', delete: 'config', 'delete-if-current': 'config',
  'account-allocation': 'config', 'account-remove': 'config',
  'account-test': 'account', 'account-merge': 'account', 'account-quota': 'account',
  'rebalance-decision': 'account', 'rebalance-preference': 'account', 'remote-manage': 'manage',
} as const satisfies Record<ProviderGroupCommand['action'], 'read' | 'view' | 'config' | 'account' | 'manage'>);

export interface ProviderGroupCommandPorts {
  captureDocument: ReturnType<typeof createHostConfirmations>['captureDocument'];
  writer(): { assertCurrent(): void; assertDeliveryCurrent(): void } | null;
  keyChecks(): LocalProviderKeyChecks[];
  reads: Required<Pick<ProviderGroupCommandDeps, 'router' | 'directory' | 'sessionGroup' | 'rebalanceSuggestion' | 'accountResult'>>;
  config: Omit<Config, 'router' | 'directory'> & Required<Pick<Config,
    'syncFastPolicy' | 'fastPolicyPending' | 'notifyShareCatalogChanged' | 'tapBroadcast'>> & {
      reshare: Required<NonNullable<Config['reshare']>>;
    };
  accounts: Required<Pick<Accounts, 'probeAccount' | 'refreshAccountQuota' | 'rebalanceDecision' | 'rebalancePreference' | 'changed'>> & Pick<Accounts, 'withWriter'>;
  remote: Omit<Remote, 'captureDocument' | 'readOwner' | 'isProfileHeld' | 'holdGeneration' | 'sessionControl' | 'ownerKey' | 'isBoundaryPending'> &
    Required<Pick<Remote, 'captureRemoteAccess' | 'revocation' | 'onApprovalWatchRegistered' | 'forgetWatchedRequest'>> & {
      shareGuest: NonNullable<Remote['shareGuest']>;
      shareDirectory: NonNullable<Remote['shareDirectory']>;
    };
}

const owners = new Set<string>();
function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider group command owner unavailable');
}

export function createProviderGroupCommandCore(ports: ProviderGroupCommandPorts) {
  const { config, reads, remote, accounts } = ports;
  const { router, directory } = reads;
  const profile = realpathSync.native(config.profileDir);
  const root = statSync(profile, { bigint: true });
  const slot = root.dev + ':' + root.ino;
  const owner = activeOwnerScopeKey();
  const db = getCurrentDbClientSnapshot() ?? unavailable();
  const lease = config.admission() ?? unavailable();
  const writer = ports.writer() ?? unavailable();
  const lifetime = remote.lifetime;
  let closing: Promise<void> | undefined;
  const grants = new WeakMap<object, Grant>();
  const pending = new Set<Promise<unknown>>();
  let tail = Promise.resolve();

  function current() {
    if (closing || lifetime.aborted || isAppSessionBoundaryPending() ||
        !db.userId || getActiveDataOwnerPushStamp().dataOwnerId !== db.userId || activeOwnerScopeKey() !== owner ||
        getCurrentDbClientSnapshot() !== db || config.admission() !== lease || lease.profile !== profile ||
        realpathSync.native(config.profileDir) !== profile || realpathSync.native(getUserDataDir()) !== profile ||
        ports.writer() !== writer || ports.config !== config || ports.remote !== remote || ports.accounts !== accounts ||
        ports.reads !== reads || reads.router !== router || reads.directory !== directory) unavailable();
    const now = statSync(profile, { bigint: true });
    if (now.ino !== root.ino || now.dev !== root.dev) unavailable();
    writer.assertDeliveryCurrent();
    (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease);
  }
  function assertWrite() {
    current();
    writer.assertCurrent();
    config.assertWritable();
    lease.assertCurrent();
    if (config.isHeldForDesktop()) unavailable();
  }

  current();
  if (!root.isDirectory() || !root.ino || owners.has(slot) ||
      [config.groups?.listProviderGroups, config.groups?.readProviderGroup, config.groups?.__testing?.normalize,
        config.bindings?.pruneProviderGroupBindings, config.listLocalAccounts, config.isHeldForDesktop,
        config.profileHoldGeneration, config.assertWritable, ports.captureDocument, ports.keyChecks, writer.assertCurrent, reads.accountResult, reads.sessionGroup,
        reads.rebalanceSuggestion, router.view, directory.listCandidates, config.syncFastPolicy, config.fastPolicyPending,
        config.reshare?.kick, config.reshare?.summary, config.reshare?.refreshIfStale, config.tapBroadcast,
        config.broadcast, config.notifyShareCatalogChanged, config.withAvailabilityPolicyMutation,
        accounts.probeAccount, accounts.refreshAccountQuota, accounts.rebalanceDecision, accounts.rebalancePreference,
        accounts.changed, remote.revocation, remote.captureRemoteAccess, remote.forgetWatchedRequest,
        remote.shareGuest?.state, remote.shareGuest?.list, remote.shareGuest?.accessEpoch,
        remote.shareDirectory?.captureShareGuestAccess, remote.shareDirectory?.readCatalog,
        remote.localDeviceId, remote.deviceLink, remote.readDeviceCatalog, remote.onApprovalWatchRegistered].some(fn => typeof fn !== 'function')) unavailable();

  const groups = createProviderGroupStoreView({ readProviderGroup: id => config.groups.readProviderGroup(id),
    listProviderGroups: () => config.groups.listProviderGroups(), writeProviderGroup: unavailable });
  const configWrites = createProviderGroupConfigWrites({ ...config, router: () => router, directory: () => directory, assertWritable: assertWrite });
  const accountActions = createProviderGroupAccountActions({
    probeAccount: accounts.probeAccount, refreshAccountQuota: accounts.refreshAccountQuota, changed: accounts.changed,
    rebalanceDecision: accounts.rebalanceDecision, rebalancePreference: accounts.rebalancePreference,
    ...(accounts.withWriter ? { withWriter: accounts.withWriter } : {}),
    profileDir: profile, lease: () => config.admission(), scope: ctx => grants.get(ctx) ?? null,
    isHeld: () => config.isHeldForDesktop(), holdGeneration: () => config.profileHoldGeneration(), assertWritable: assertWrite,
    listLocalAccounts: () => config.listLocalAccounts(), listGroups: groups.listProviderGroups, readGroup: groups.readProviderGroup,
  });
  const management = createProviderGroupRemoteManage({
    ...remote, revocation: () => remote.revocation() ?? unavailable(),
    captureRemoteAccess: id => remote.captureRemoteAccess(id) ?? unavailable(),
    readOwner: getActiveDataOwnerPushStamp, ownerKey: activeOwnerScopeKey, isBoundaryPending: isAppSessionBoundaryPending,
    sessionControl: { profile, current: () => config.admission() },
    isProfileHeld: () => config.isHeldForDesktop(), holdGeneration: () => config.profileHoldGeneration(),
    captureDocument: ctx => grants.get(ctx) ?? null,
  });
  const readDeps: ProviderGroupCommandDeps = {
    router, directory, sessionGroup: reads.sessionGroup, rebalanceSuggestion: reads.rebalanceSuggestion, accountResult: reads.accountResult,
    readGroup: groups.readProviderGroup, listGroups: groups.listProviderGroups,
    listLocalAccounts: () => config.listLocalAccounts(), mergeLocalAccounts: unavailable,
    migrateLocalAccounts: unavailable, ownerKey: activeOwnerScopeKey,
    localDeviceId: () => remote.localDeviceId(), reshare: config.reshare, fastPolicyPending: id => config.fastPolicyPending(id),
    allowsRepairWrites: () => false, writeGroup: unavailable, pruneBindings: unavailable, changed: unavailable,
    rebalanceDecision: unavailable, rebalancePreference: unavailable, remoteView: unavailable,
  };

  async function dispatch(ctx: Context, raw: unknown) {
    if (getDeviceLinkInvokeContext() || ctx.caller !== 'local') throwIpcError('PERMISSION_DENIED', 'Provider groups are local only');
    current();
    const doc = ports.captureDocument(ctx, getActiveDataOwnerPushStamp, { assertCurrent: current }) ?? unavailable();
    const command = parseProviderGroupCommand(structuredClone(raw));
    const kind = providerGroupActions[command.action];
    const generation = config.profileHoldGeneration();
    const connection = command.action === 'remote-manage' ? management.captureConnection(command.deviceId) : undefined;
    const delivery = () => {
      if (ctx.caller !== 'local' || ctx.callerDocument !== doc.registration.document || getDeviceLinkInvokeContext()) unavailable();
      doc.assertCurrent();
      connection?.();
    };
    const write = () => {
      delivery();
      assertWrite();
      if (!Number.isSafeInteger(generation) || generation < 0 || config.profileHoldGeneration() !== generation) unavailable();
    };
    const grant = { ...doc, assertCurrent: delivery, assertBeforeCommit: write };
    grants.set(ctx, grant);
    const run = async () => {
      if (kind === 'read' || kind === 'view') delivery();
      else write();
      switch (kind) {
        case 'view': return management.remoteView(command, ctx);
        case 'manage': return management.remoteManage(command, ctx);
        case 'account': return accountActions.execute(ctx, command);
        case 'config': return configWrites.capture(ctx, grant)(command);
        case 'read':
          if (command.action === 'remote-manage') unavailable();
          if (command.action === 'list' && command.includeKeyChecks) return { groups: groups.listProviderGroups(), keyChecks: ports.keyChecks() };
          return executeProviderGroupCommand(readDeps, command);
      }
    };
    try {
      if (kind === 'read' || kind === 'view') return await run();
      write();
      const task = tail.then(run);
      tail = task.then(() => {}, () => {});
      return await task;
    } finally {
      grants.delete(ctx);
      delivery();
    }
  }

  function command(ctx: Context, raw: unknown) {
    const task = Promise.withResolvers<unknown>();
    pending.add(task.promise);
    task.resolve(dispatch(ctx, raw));
    return task.promise.finally(() => pending.delete(task.promise));
  }
  function close() {
    return closing ??= Promise.resolve().then(async () => {
      lifetime.removeEventListener('abort', close);
      management.close();
      accountActions.close();
      await Promise.allSettled([...pending]);
      owners.delete(slot);
    });
  }
  owners.add(slot);
  lifetime.addEventListener('abort', close, { once: true });
  return { command, close, captureShareRecovery: () => management.captureShareRecovery() };
}
