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
import { createProviderGroupConfigWrites, type ProviderGroupConfigWritePorts, type ProviderGroupLinkedWriteSource } from './configWrites.js';
import type { ProviderGroupLinkedAccountSource } from './accountActions.js';
import type { ProviderGroupInboundLink } from './inboundCore.js';
import {
  createProviderGroupInboundFastPolicy, type ProviderGroupFastPolicyBinding, type ProviderGroupInboundFastPolicyPorts,
} from './inboundFastPolicyCore.js';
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

export const PROVIDER_GROUP_LINKED_COMMAND_NOTES = {
  narrow: '同账号电脑经 Device Link 进来的分组请求只拿到三样：条件写（save-if-current、delete-if-current）、改道选择（rebalance-decision、rebalance-preference）和只读命令（get、candidates、session-group、rebalance-suggestion）。不暴露 configWrites、accountActions 本身。',
  pending: '入站请求计入同一个 pending，close() 等它们结束；关闭后新请求直接拒绝。',
  fastPolicy: '快速策略绑定（对端 pick 与本机派到别的电脑）用 D8 的绑定逻辑：写入取本 bundle 的写者并同时过链接检查与 Host 写权、hold 检查；向别的电脑发送时不占写者锁；计入 pending、不排 tail。',
  confirmed: '每次绑定单独组合一份 D8 绑定逻辑，在本组合的 store 口记下是否确认：本机成员是策略落到本机库，别的电脑成员是 send 回 true 且确认落盘；本机派发据此决定同设备续轮是否还要再绑。对端 pick 只要结果，不看确认。',
  tail: '入站请求不排 tail：窗口发起的 remote-manage 会占着 tail 等对端回应，两台电脑互相管理时入站再排 tail 就会互等。并发写由 captureLinked 的条件写判定胜负。',
} as const;

export const PROVIDER_GROUP_SHARE_WATCH_NOTES = {
  narrow: '分享关注读取只拿到一个检查函数：captureShareWatchConnection 复用本组合唯一那份远控管理的 captureConnection，钉住当时的链接、断链代次、对端授权和撤权依据，再叠上本组合自己的属主、库、准入与写者检查。不给出远控管理对象，也不给出任何发送口。',
} as const;

export const PROVIDER_GROUP_LINKED_READS = Object.freeze(['candidates', 'get', 'rebalance-suggestion', 'session-group'] as const);
export const PROVIDER_GROUP_LINKED_WRITES = Object.freeze(['delete-if-current', 'save-if-current'] as const);

export interface ProviderGroupLinkedCommands {
  conditionalWrite(link: ProviderGroupLinkedWriteSource, raw: unknown): Promise<unknown>;
  rebalance(link: ProviderGroupLinkedAccountSource, raw: unknown): Promise<unknown>;
  read(link: { assertCurrent(): void } | null, raw: unknown): Promise<unknown>;
  bindFastPolicy(link: ProviderGroupInboundLink, input: ProviderGroupFastPolicyBinding): Promise<void>;
}

export interface ProviderGroupDispatchFastPolicy {
  (input: ProviderGroupFastPolicyBinding, source: { readonly signal: AbortSignal; assertCurrent(): void }): Promise<boolean>;
}

export interface ProviderGroupCommandPorts {
  captureDocument: ReturnType<typeof createHostConfirmations>['captureDocument'];
  writer(): { assertCurrent(): void; assertDeliveryCurrent(): void } | null;
  keyChecks(): LocalProviderKeyChecks[];
  fastPolicy?: ProviderGroupInboundFastPolicyPorts;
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
function createUnavailable(): unknown {
  try { return unavailable(); } catch (error) { return error; }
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
  function tracked<T>(viaLink: boolean, work: () => Promise<T>): Promise<T> {
    if (closing) return Promise.reject(createUnavailable());
    const task = Promise.withResolvers<T>();
    pending.add(task.promise);
    task.resolve(Promise.resolve().then(() => {
      if (viaLink && !getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Linked provider group requests must arrive over a device link');
      current();
      return work();
    }));
    return task.promise.finally(() => pending.delete(task.promise));
  }
  const linked = <T>(work: () => Promise<T>) => tracked(true, work);
  function bindFast(input: ProviderGroupFastPolicyBinding, source: ProviderGroupInboundLink): Promise<boolean> {
    const fast = ports.fastPolicy;
    if (!fast) throwIpcError('UNSUPPORTED_CAPABILITY', 'Host cannot bind the fast policy yet');
    const generation = config.profileHoldGeneration();
    const guarded: ProviderGroupInboundLink = {
      controller: source.controller, owner: source.owner, signal: source.signal,
      assertCurrent() { source.assertCurrent(); current(); },
      assertBeforeCommit() {
        source.assertBeforeCommit();
        assertWrite();
        if (config.profileHoldGeneration() !== generation) unavailable();
      },
    };
    let confirmed = false;
    const store = fast.store;
    const once = createProviderGroupInboundFastPolicy({ ...fast, store: {
      prepare: (...args) => store.prepare(...args),
      async receive(...args) { const state = await store.receive(...args); confirmed = true; return state; },
      async acknowledge(...args) { await store.acknowledge(...args); confirmed = true; },
    } });
    return once.bind(structuredClone(input), guarded).then(() => confirmed);
  }
  const dispatchFastPolicy: ProviderGroupDispatchFastPolicy = (input, source) => tracked(false, () => {
    const stamp = getActiveDataOwnerPushStamp();
    return bindFast(input, { controller: '', owner: { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration },
      signal: source.signal, assertCurrent: () => source.assertCurrent(), assertBeforeCommit: () => source.assertCurrent() });
  });
  const linkedReads: ReadonlySet<string> = new Set(PROVIDER_GROUP_LINKED_READS);
  const linkedWrites: ReadonlySet<string> = new Set(PROVIDER_GROUP_LINKED_WRITES);
  const inbound: ProviderGroupLinkedCommands = Object.freeze({
    conditionalWrite: (link: ProviderGroupLinkedWriteSource, raw: unknown) => linked(() => {
      const command = parseProviderGroupCommand(structuredClone(raw));
      if (!linkedWrites.has(command.action)) throwIpcError('UNSUPPORTED_CAPABILITY', 'Linked computers can only save provider groups with conflict checks');
      return configWrites.captureLinked(link)(command);
    }),
    rebalance: (link: ProviderGroupLinkedAccountSource, raw: unknown) => linked(() => accountActions.executeLinked(link, structuredClone(raw))),
    bindFastPolicy: (link: ProviderGroupInboundLink, input: ProviderGroupFastPolicyBinding) => linked(async () => { await bindFast(input, link); }),
    read: (link: { assertCurrent(): void } | null, raw: unknown) => linked(async () => {
      link?.assertCurrent();
      const command = parseProviderGroupCommand(structuredClone(raw));
      if (!linkedReads.has(command.action)) throwIpcError('UNSUPPORTED_CAPABILITY', 'This provider group read is not available to linked computers');
      const result = await executeProviderGroupCommand(readDeps, command as Parameters<typeof executeProviderGroupCommand>[1]);
      current();
      link?.assertCurrent();
      return result;
    }),
  });
  function close() {
    return closing ??= Promise.resolve().then(async () => {
      lifetime.removeEventListener('abort', close);
      management.close();
      accountActions.close();
      await Promise.allSettled([...pending]);
      owners.delete(slot);
    });
  }
  function captureShareWatchConnection(deviceId: string): () => void {
    current();
    const connection = management.captureConnection(deviceId);
    return () => { current(); connection(); };
  }
  owners.add(slot);
  lifetime.addEventListener('abort', close, { once: true });
  return { command, inbound, dispatchFastPolicy, close, captureShareRecovery: () => management.captureShareRecovery(), captureShareWatchConnection };
}
