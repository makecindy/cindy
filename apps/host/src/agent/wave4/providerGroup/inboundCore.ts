import { AsyncLocalStorage } from 'node:async_hooks';
import { PROVIDER_GROUP_REMOTE_CHANNEL } from '@cindy/device-link';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderGroupRemoteHandler } from '../../../../../desktop/src/main/device-link/dispatch.js';
import { getDeviceLinkInvokeContext, type DeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { parseProviderGroupCommand } from '../../../../../desktop/src/main/provider-group/ipcCore.js';
import {
  decorateProviderListWithGroups, handleProviderGroupRemote, sharedProviderGroupSize, type ProviderGroupRemoteHandlerDeps,
} from '../../../../../desktop/src/main/provider-group/remoteHandler.js';
import type { ProviderGroupOwnerScope } from '../../../../../desktop/src/main/provider-group/runtimeCore.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { isPluginGroupProviderId } from '../../../../../desktop/src/shared/pluginGroupIdentity.js';
import {
  parseProviderGroupRemoteRequest, publicProviderGroupConfig,
  type ProviderGroupConfig, type ProviderGroupRebalanceSuggestion, type ProviderGroupRemoteUsageRow, type ProviderGroupSessionGroup,
  type ProviderGroupView,
} from '../../../../../desktop/src/shared/providerGroup.js';
import { GROUP_CONTINUITY_MS, isGroupContinuityRequest } from '../../../../../desktop/src/shared/providerGroupContinuity.js';
import { isProviderManagementRequest, type ProviderGroupManagementCommand, type ProviderManagementReply } from '../../../../../desktop/src/shared/providerManagement.js';
import type { ProviderGroupLinkedAccountSource } from './accountActions.js';
import type { ProviderGroupLinkedWriteSource } from './configWrites.js';
import type { ProviderGroupContinuityGate, ProviderGroupContinuityOffer, ProviderGroupContinuityPrepare } from './continuityGrantCore.js';

export const PROVIDER_GROUP_INBOUND_NOTES = {
  scope: '分组对端设备入站：同账号电脑经 Device Link 发来的分组读写、改道、冷却、租约、挑选、查看和快速策略绑定。休眠，不登记处理器，不改 device-link.ts。',
  gates: '每个请求先核对真实的链接上下文（频道、控制端设备、同账号、不是本机），再捕获属主代次；每个 await 之后和每次提交前重新核对，断线、失权、换属主、hold、写权失效一律拒绝。',
  writes: '只有两条持久化写路径：分组配置的条件写走 configWrites.captureLinked，改道选择走 accountActions.executeLinked。两者与窗口路径共用同一个写者，窗口路径照旧拒绝一切 Device Link 上下文。',
  refusals: '白名单之外、分享生命周期、插件分组和缺少端口的动作都明确拒绝，不返回假成功。',
  continuity: '续接授权：pick 只在本次请求过 assertBeforeCommit 时才去准备，并把同一道门禁交给准备端口，端口在每次真正写出前现核；回来后再核，不过就不带续接信息。pick 属于新挑选而非已提交写入回执，返回前仍按 MEMORY_ACTIONS 复核链接与 hold，装配侧也不标 committed。continuity-prepare / admit 前后都过 assertBeforeCommit，revoke / inspect 只要求链接当前。bound-reserve 只读本次控制端的会话，前后核链接，非布尔结果按未知处理。交出去的门禁在本次请求的异步上下文快照里执行，传输把写出排队到别的上下文时，核的仍是这次请求的链接，失权照样拒绝。',
  usageAdmit: '成员报量交给 acceptReportedUsage 的 admit 在本次入站请求的 AsyncLocalStorage 快照里执行：写闸队列把落盘排到别的请求或队列自己的上下文里时，核的仍是这次请求的设备链接上下文、账号、控制端、hold 与写权，不会因换了上下文而误拒，也不会借用别的请求；契约要求实现必须在同一写队列内按控制端核序号，序号不大于已应用序号的旧报量或重复报量必须返回 false 且不写盘（与 B9 的 providerSharePartyUsageCore.acceptReport 一致）；仅当本次真正提交落盘（applied === true）时才按已提交回执走 assertReplyCurrent，重复或旧序号无副作用调用仍过完整时效检查。',
} as const;

const MANAGEMENT_READS = new Set(['get', 'candidates']);
const MANAGEMENT_WRITES = new Set(['save-if-current', 'delete-if-current']);
const MEMORY_ACTIONS = new Set(['pick', 'cool', 'cool-model', 'leases', 'usage', 'usage-part']);
const PERSISTED_ACTIONS = new Set(['rebalance-decision', 'rebalance-preference']);
const READ_ACTIONS = new Set(['view', 'bound-reserve', 'session-group', 'rebalance-suggestion']);
export const PROVIDER_GROUP_INBOUND_ACTIONS = Object.freeze([...READ_ACTIONS, ...MEMORY_ACTIONS, ...PERSISTED_ACTIONS].sort());
export const PROVIDER_GROUP_INBOUND_MANAGEMENT_ACTIONS = Object.freeze([...MANAGEMENT_READS, ...MANAGEMENT_WRITES].sort());

export interface ProviderGroupInboundLink extends ProviderGroupLinkedWriteSource, ProviderGroupLinkedAccountSource {
  readonly controller: string;
  readonly owner: HostIpcOwnerStamp;
}

export interface ProviderGroupInboundManagement {
  read(link: ProviderGroupInboundLink, command: Extract<ProviderGroupManagementCommand, { action: 'get' | 'candidates' }>): Promise<unknown>;
  write(link: ProviderGroupInboundLink, command: Extract<ProviderGroupManagementCommand, { action: 'save-if-current' | 'delete-if-current' }>): Promise<unknown>;
}

export interface ProviderGroupInboundUsageReport {
  seq: number;
  sinceDay: string | null;
  rows: ProviderGroupRemoteUsageRow[];
}

export interface ProviderGroupInboundSources {
  readonly lifetime: AbortSignal;
  localDeviceId(): string | null;
  sameAccount(controller: string): boolean;
  captureController(controller: string): (() => boolean) | null;
  readOwner(): HostIpcOwnerStamp | null;
  ownerKey(): string;
  isBoundaryPending(): boolean;
  isProfileHeld(): boolean;
  holdGeneration(): number;
  assertWritable(): void;
  isRemoteAllowed(providerId: string): boolean;
  readGroup(providerId: string): ProviderGroupConfig | null;
  runningTurns?(): Promise<ReadonlyMap<string, number> | null>;
  scope(): ProviderGroupOwnerScope | null;
  now(): number;
  acceptReportedUsage?(controller: string, report: ProviderGroupInboundUsageReport, admit: () => void): Promise<boolean>;
  sessionGroup(sessionId: string): Promise<ProviderGroupSessionGroup>;
  rebalanceSuggestion?(sessionId: string): Promise<ProviderGroupRebalanceSuggestion>;
  executeRebalance?(link: ProviderGroupInboundLink, command: unknown): Promise<unknown>;
  management: ProviderGroupInboundManagement;
  bindFastPolicy?(input: { group: string; deviceId?: string | null; sessionId: string; controllerDeviceId?: string }, link: ProviderGroupInboundLink): Promise<void>;
  readBoundReserve?: ProviderGroupRemoteHandlerDeps['readBoundReserve'];
  readLocalReservePercent?: ProviderGroupRemoteHandlerDeps['readLocalReservePercent'];
  prepareContinuity?: ProviderGroupContinuityPrepare;
  continuity?: { handle(controller: string, raw: unknown, gate: ProviderGroupContinuityGate): Promise<unknown> };
  warn?(code: 'PROVIDER_GROUP_INBOUND_REFUSED', detail: { action: string; reason: string }): void;
}

const denied = (message: string): never => throwIpcError('PERMISSION_DENIED', message);
const stale = (message = 'Provider group request is no longer current'): never => throwIpcError('PRECONDITION_FAILED', message);
const unsupported = (message: string): never => throwIpcError('UNSUPPORTED_CAPABILITY', message);

const sameStamp = (a: HostIpcOwnerStamp, b: HostIpcOwnerStamp | null) => !!b && matchesHostIpcOwnerStamp(a, b);
function gateOf(link: ProviderGroupInboundLink): ProviderGroupContinuityGate {
  const inRequest = AsyncLocalStorage.snapshot();
  return Object.freeze({
    signal: link.signal,
    assertCurrent: () => inRequest(link.assertCurrent),
    assertBeforeSend: () => inRequest(link.assertBeforeCommit),
  });
}
const CONTINUITY_READS = new Set(['continuity-revoke', 'continuity-inspect']);

function continuityOffer(value: ProviderGroupContinuityOffer): ProviderGroupContinuityOffer {
  if (!value || typeof value !== 'object') return undefined;
  const { id, remainingMs, config } = value;
  return typeof id === 'string' && id.length > 0 && id.length <= 128 && Number.isFinite(remainingMs) && remainingMs > 0
    && remainingMs <= GROUP_CONTINUITY_MS && !!config && typeof config === 'object' ? { id, remainingMs, config } : undefined;
}

export function createProviderGroupInbound(sources: ProviderGroupInboundSources) {
  let closed = false;
  const lifetime = new AbortController();
  const stop = () => { closed = true; lifetime.abort(); };
  if (sources.lifetime.aborted) stop();
  else sources.lifetime.addEventListener('abort', stop, { once: true });
  const pending = new Set<Promise<unknown>>();
  const replyChecks = new WeakMap<ProviderGroupInboundLink, () => void>();
  const assertReplyCurrent = (link: ProviderGroupInboundLink) => (replyChecks.get(link) ?? link.assertCurrent)();

  function captureLink(controller: string): ProviderGroupInboundLink {
    if (closed) stale('Provider group inbound is closed');
    const context: DeviceLinkInvokeContext | null | undefined = getDeviceLinkInvokeContext();
    if (!context || context.channel !== PROVIDER_GROUP_REMOTE_CHANNEL || !controller || context.controllerDeviceId !== controller) {
      denied('Provider group requests must arrive over a verified device link');
    }
    const self = sources.localDeviceId();
    if (!self || controller === self) denied('Provider group requests must come from another computer');
    const alive = sources.captureController(controller) ?? stale('The requesting computer is not connected');
    const owner = sources.readOwner();
    if (!owner?.dataOwnerId) stale('Active account authority is unavailable');
    const stamp: HostIpcOwnerStamp = Object.freeze({ dataOwnerId: owner!.dataOwnerId, ownerGeneration: owner!.ownerGeneration });
    const ownerKey = sources.ownerKey(), holdGeneration = sources.holdGeneration();
    if (!Number.isSafeInteger(holdGeneration) || holdGeneration < 0) stale();
    const { signal } = lifetime;

    const assertDelivery = () => {
      if (getDeviceLinkInvokeContext() !== context) stale();
      if (sources.isBoundaryPending() || !sameStamp(stamp, sources.readOwner()) || sources.ownerKey() !== ownerKey) stale('Account changed during the provider group request');
      if (!sources.sameAccount(controller)) denied('The requesting computer is no longer on this account');
      if (!alive()) stale('The requesting computer disconnected');
    };
    const assertCurrent = () => {
      if (closed || signal.aborted) stale();
      assertDelivery();
    };
    const assertBeforeCommit = () => {
      assertCurrent();
      if (sources.isProfileHeld() || sources.holdGeneration() !== holdGeneration) stale('Profile is held for desktop');
      sources.assertWritable();
    };
    assertCurrent();
    const link: ProviderGroupInboundLink = { controller, owner: stamp, signal, assertCurrent, assertBeforeCommit };
    replyChecks.set(link, assertDelivery);
    return link;
  }

  const refuse = (action: string, reason: string, code: 'PERMISSION_DENIED' | 'UNSUPPORTED_CAPABILITY', message: string): never => {
    sources.warn?.('PROVIDER_GROUP_INBOUND_REFUSED', { action, reason });
    return throwIpcError(code, message);
  };

  function parseManagement(raw: unknown): { command: ProviderGroupManagementCommand } {
    const request = raw as { action: string; command: unknown };
    if (request.action !== 'manage-group') {
      return refuse('manage-share', 'share-lifecycle', 'PERMISSION_DENIED', 'Share management is not available through provider group requests');
    }
    const command = parseProviderGroupCommand(request.command);
    if ('providerId' in command && isPluginGroupProviderId(command.providerId)) {
      refuse(command.action, 'plugin-group', 'UNSUPPORTED_CAPABILITY', 'Plugin engine groups are local computer groups');
    }
    if (command.action === 'save' || command.action === 'delete') {
      refuse(command.action, 'unconditional-write', 'UNSUPPORTED_CAPABILITY', 'Update the managing computer to save provider groups with conflict checks');
    }
    if (!MANAGEMENT_READS.has(command.action) && !MANAGEMENT_WRITES.has(command.action)) {
      refuse(command.action, 'not-allowlisted', 'PERMISSION_DENIED', 'This group operation is not available through management');
    }
    return { command: command as ProviderGroupManagementCommand };
  }

  async function manage(link: ProviderGroupInboundLink, raw: unknown): Promise<ProviderManagementReply> {
    const { command } = parseManagement(raw);
    link.assertCurrent();
    const write = MANAGEMENT_WRITES.has(command.action);
    const result = write
      ? await sources.management.write(link, command as never)
      : await sources.management.read(link, command as never);
    if (write) assertReplyCurrent(link);
    else link.assertCurrent();
    if (command.action === 'candidates') return { result, respondedAt: sources.now() };
    const view = result as ProviderGroupView;
    if (!view || typeof view !== 'object') stale('Invalid provider group result');
    return { result: { ...view, config: view.config ? publicProviderGroupConfig(view.config) : null }, respondedAt: sources.now() };
  }

  function guardedScope(link: ProviderGroupInboundLink, scope: ProviderGroupOwnerScope, action: string): ProviderGroupOwnerScope {
    const writable = () => link.assertBeforeCommit();
    const router = Object.create(scope.router) as ProviderGroupOwnerScope['router'];
    router.markCooling = (...args) => { writable(); scope.router.markCooling(...args); };
    const externalLoad = Object.create(scope.externalLoad) as ProviderGroupOwnerScope['externalLoad'];
    externalLoad.recordPick = (...args) => { writable(); scope.externalLoad.recordPick(...args); };
    externalLoad.replaceLeases = (...args) => { writable(); return scope.externalLoad.replaceLeases(...args); };
    return { router, externalLoad: action === 'usage' || action === 'usage-part' ? scope.externalLoad : externalLoad, isCurrent() { try { link.assertCurrent(); } catch { return false; } return scope.isCurrent(); } };
  }

  function remoteDeps(
    link: ProviderGroupInboundLink,
    readScope: () => ProviderGroupOwnerScope,
    action: string,
    onUsageCommitted?: () => void,
  ): ProviderGroupRemoteHandlerDeps {
    const readGroup = (providerId: string) => { link.assertCurrent(); return sources.readGroup(providerId); };
    const run = <T>(work: () => Promise<T>) => async () => { link.assertCurrent(); const out = await work(); link.assertCurrent(); return out; };
    const rebalance = sources.executeRebalance;
    const choose = async (command: unknown): Promise<boolean> => {
      if (!rebalance) return unsupported('Host cannot record rebalance choices for linked computers yet');
      const reply = await rebalance(link, command) as { ok?: unknown } | null;
      assertReplyCurrent(link);
      const ok = reply?.ok;
      return typeof ok === 'boolean' ? ok : stale('Invalid rebalance result');
    };
    return {
      scope: () => guardedScope(link, readScope(), action),
      readGroup,
      isRemoteAllowed: providerId => { link.assertCurrent(); return sources.isRemoteAllowed(providerId); },
      now: sources.now,
      ...(sources.acceptReportedUsage ? {
        acceptReportedUsage: async (controller, report) => {
          if (controller !== link.controller) denied('Usage report belongs to the requesting computer');
          const currentScope = readScope();
          if (!currentScope.isCurrent()) stale('Provider group routing is not ready');
          link.assertBeforeCommit();
          const inRequest = AsyncLocalStorage.snapshot();
          const applied = await sources.acceptReportedUsage!(controller, report, () => {
            inRequest(link.assertBeforeCommit);
            const liveScope = sources.scope();
            if (
              !liveScope
              || !currentScope.isCurrent()
              || !liveScope.isCurrent()
              || liveScope.router !== currentScope.router
              || liveScope.externalLoad !== currentScope.externalLoad
            ) {
              stale('Provider group routing is not ready');
            }
          });
          if (applied) onUsageCommitted?.();
          return applied;
        },
      } : {}),
      sessionGroup: sessionId => run(() => sources.sessionGroup(sessionId))(),
      ...(sources.rebalanceSuggestion ? { rebalanceSuggestion: (sessionId: string) => run(() => sources.rebalanceSuggestion!(sessionId))() } : {}),
      rebalanceDecision: (sessionId, memberKey, remember, clientId) =>
        choose({ action: 'rebalance-decision', sessionId, memberKey, remember, ...(clientId === undefined ? {} : { clientId }) }),
      rebalancePreference: (sessionId, enabled) => choose({ action: 'rebalance-preference', sessionId, enabled }),
      ...(action === 'pick' ? {
        bindFastPolicy: (input: Parameters<NonNullable<ProviderGroupRemoteHandlerDeps['bindFastPolicy']>>[0]) =>
          sources.bindFastPolicy ? run(() => sources.bindFastPolicy!(input, link))() : unsupported('Host cannot bind the fast policy for linked computers yet'),
      } : {}),
      ...(sources.readBoundReserve ? {
        readBoundReserve: async (controller: string, request: Parameters<NonNullable<ProviderGroupRemoteHandlerDeps['readBoundReserve']>>[1]) => {
          if (controller !== link.controller) denied('Bound reserve belongs to the requesting computer');
          link.assertCurrent();
          const effectiveReserve = Math.max(
            request.reservePercent,
            sources.readLocalReservePercent?.(request.providerId) ?? 0,
          );
          const belowReserve = await sources.readBoundReserve!(controller, { ...request, reservePercent: effectiveReserve });
          return typeof belowReserve === 'boolean' ? belowReserve : undefined;
        },
      } : {}),
      ...(sources.readLocalReservePercent ? {
        readLocalReservePercent: (providerId: string) => {
          link.assertCurrent();
          return sources.readLocalReservePercent!(providerId);
        },
      } : {}),
      ...(action === 'pick' && sources.prepareContinuity ? {
        prepareContinuity: async (controller: string, request: Parameters<ProviderGroupContinuityPrepare>[1], member: Parameters<ProviderGroupContinuityPrepare>[2]) => {
          if (controller !== link.controller) return undefined;
          link.assertBeforeCommit();
          const offer = continuityOffer(await sources.prepareContinuity!(controller, request, member, gateOf(link)));
          link.assertBeforeCommit();
          return offer;
        },
      } : {}),
    };
  }

  async function remote(link: ProviderGroupInboundLink, raw: unknown): Promise<unknown> {
    const request = parseProviderGroupRemoteRequest(raw);
    const { action } = request;
    if (!READ_ACTIONS.has(action) && !MEMORY_ACTIONS.has(action) && !PERSISTED_ACTIONS.has(action)) {
      return refuse(action, 'not-allowlisted', 'PERMISSION_DENIED', 'This provider group action is not available to linked computers');
    }
    if (PERSISTED_ACTIONS.has(action)) link.assertBeforeCommit();
    else if (MEMORY_ACTIONS.has(action)) { link.assertCurrent(); if (sources.isProfileHeld()) stale('Profile is held for desktop'); sources.assertWritable(); }
    else link.assertCurrent();
    if (action === 'pick' && !sources.bindFastPolicy) unsupported('Host cannot bind the fast policy for linked computers yet');
    if (PERSISTED_ACTIONS.has(action) && !sources.executeRebalance) unsupported('Host cannot record rebalance choices for linked computers yet');
    if ((action === 'usage' || action === 'usage-part') && !sources.acceptReportedUsage) unsupported('Usage reports are not accepted on this computer');
    const readScope = () => sources.scope() ?? stale('Provider group routing is not ready');
    if ((action === 'usage' || action === 'usage-part') && !readScope().isCurrent()) stale('Provider group routing is not ready');
    let usageCommitted = false;
    const result = await handleProviderGroupRemote(
      remoteDeps(link, readScope, action, () => { usageCommitted = true; }),
      link.controller,
      raw,
    );
    if (PERSISTED_ACTIONS.has(action) || usageCommitted) assertReplyCurrent(link);
    else {
      link.assertCurrent();
      if (MEMORY_ACTIONS.has(action) && sources.isProfileHeld()) stale('Profile is held for desktop');
    }
    return result;
  }

  async function dispatch(controller: string, raw: unknown): Promise<unknown> {
    const link = captureLink(controller);
    if (isGroupContinuityRequest(raw)) {
      if (!sources.continuity) return refuse('continuity', 'no-port', 'UNSUPPORTED_CAPABILITY', 'Host cannot continue group sessions for linked computers yet');
      const check = CONTINUITY_READS.has(raw.action) ? link.assertCurrent : link.assertBeforeCommit;
      check();
      const reply = await sources.continuity.handle(controller, raw, gateOf(link));
      check();
      return reply;
    }
    if (isProviderManagementRequest(raw)) return manage(link, raw);
    if (raw && typeof raw === 'object' && (raw as { action?: unknown }).action === 'receive-share') {
      return refuse('receive-share', 'share-lifecycle', 'PERMISSION_DENIED', 'Share links are not accepted through provider group requests');
    }
    return remote(link, raw);
  }

  const handler: ProviderGroupRemoteHandler = {
    handle(controller, raw) {
      const task = Promise.withResolvers<unknown>();
      pending.add(task.promise);
      task.resolve(Promise.resolve().then(() => dispatch(controller, raw)));
      return task.promise.finally(() => pending.delete(task.promise));
    },
    async decorateProviderList(result) {
      if (closed) return result;
      return decorateProviderListWithGroups(result, providerId => sources.readGroup(providerId), (await sources.runningTurns?.().catch(() => null)) ?? null);
    },
    sharedGroupSize: providerId => closed ? null : sharedProviderGroupSize({ readGroup: sources.readGroup, isRemoteAllowed: sources.isRemoteAllowed }, providerId),
  };

  return {
    handler,
    live: () => !closed,
    async close() {
      sources.lifetime.removeEventListener('abort', stop);
      stop();
      await Promise.allSettled([...pending]);
    },
  };
}

export type ProviderGroupInbound = ReturnType<typeof createProviderGroupInbound>;
