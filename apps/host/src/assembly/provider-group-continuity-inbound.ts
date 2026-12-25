import { isScopedPeer } from '@cindy/device-link';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import {
  createProviderGroupContinuityExecutorGate, PROVIDER_GROUP_CONTINUITY_EXECUTOR_NOTES, type ProviderGroupContinuityExecutorPorts,
} from '../agent/wave4/providerGroup/continuityExecutorGateCore.js';
import {
  createProviderGroupContinuityGrants, PROVIDER_GROUP_CONTINUITY_GRANT_NOTES, type ProviderGroupContinuityGate, type ProviderGroupContinuityPrepare,
  type ProviderGroupContinuityReply, type ProviderGroupContinuityWait,
} from '../agent/wave4/providerGroup/continuityGrantCore.js';

export const HOST_PROVIDER_GROUP_CONTINUITY_INBOUND_NOTES = {
  dormant: '休眠适配：生产代码尚未接入（provider-group-continuity-ports 同样保持休眠）。属主接线时调用一次 createHostProviderGroupContinuity 并 attach，把 prepareContinuity、continuity、runningTurns 原样并进 provider-group:remote 入站来源；分组变更、远端许可变更作废该分组，远端控制权变更作废该设备，hold 开始前（input-queue 的 beforeProfileHold，随 X3-1 提供）和换属主（属主键变化之前）作废全部；属主退役时先释放订阅，排空后 close。',
  retire: PROVIDER_GROUP_CONTINUITY_GRANT_NOTES.retire,
  grants: PROVIDER_GROUP_CONTINUITY_GRANT_NOTES.gate,
  executor: PROVIDER_GROUP_CONTINUITY_EXECUTOR_NOTES.gate,
  transport: '传输端口是专用的 invokeUncached：D7 用 Host 设备链接的 invokeRemoteWorker(peer, channel, args, preSend, true) 实现，preSend 由链接在写出前一刻调用，结果缓存必须关闭，旧回包不能冒充这次的确认；不接受不带这个开关的通用发送。',
  refuse: '缺依赖就不给对应端口：没有链接访问代次、远端许可纪元或快速策略判定时不给 prepareContinuity（pick 不带续接）；没有执行端 inspect / bindFast 时不给 continuity（continuity-* 由入站核心明确拒绝）。',
} as const;

export interface HostProviderGroupContinuityLink {
  getSelfDeviceId(): string | null | undefined;
  getRemoteLinkCloseEpoch(deviceId: string): number;
  invokeUncached(peer: string, channel: string, args: unknown[], preSend: () => void): Promise<unknown>;
}

export interface HostProviderGroupContinuityAccess {
  generation(): number;
  deviceGeneration(deviceId: string): number;
  isControllerAllowed(deviceId: string): boolean;
}

export interface HostProviderGroupContinuityInboundDeps {
  link(): HostProviderGroupContinuityLink | null;
  access?: HostProviderGroupContinuityAccess;
  providerAccessEpoch?(providerId: string): string | number;
  ownerKey(): string;
  holdGeneration(): number;
  isProfileHeld(): boolean;
  readGroup(group: string): ProviderGroupConfig | null;
  isRemoteAllowed(group: string): boolean;
  fastPolicyRequired?(group: string): boolean;
  executor?: Pick<ProviderGroupContinuityExecutorPorts, 'inspect' | 'bindFast'>;
  wall?(): number;
  mono?(): number;
  newId?(): string;
  wait?(ms: number): ProviderGroupContinuityWait;
}

export interface HostProviderGroupContinuityInbound {
  readonly prepareContinuity?: ProviderGroupContinuityPrepare;
  readonly continuity?: { handle(controller: string, raw: unknown, gate: ProviderGroupContinuityGate): Promise<unknown> };
  invalidateGroup(group: string): void;
  invalidateDevice(deviceId: string): void;
  invalidateAll(): void;
  retireStale(): void;
  close(): void;
}

function defaultWait(ms: number): ProviderGroupContinuityWait {
  const stop = new AbortController();
  return { done: delay(ms, undefined, { signal: stop.signal }).catch(() => undefined), cancel: () => stop.abort() };
}

function reply(value: unknown): ProviderGroupContinuityReply {
  const row = value as Partial<ProviderGroupContinuityReply> | null;
  return row && typeof row === 'object' && typeof row.ok === 'boolean'
    ? { ok: row.ok, ...('result' in row ? { result: row.result } : {}), ...(row.error ? { error: row.error } : {}) }
    : { ok: false, error: { code: 'INTERNAL', message: 'Invalid device link reply' } };
}

export function createHostProviderGroupContinuityInbound(deps: HostProviderGroupContinuityInboundDeps): HostProviderGroupContinuityInbound {
  const wall = deps.wall ?? Date.now;
  const mono = deps.mono ?? (() => performance.now());
  const access = deps.access;
  const epochOf = deps.providerAccessEpoch;

  const captureDevices = (devices: readonly string[]) => {
    const link = deps.link();
    if (!link || !access) return () => false;
    const epochs = devices.map(id => link.getRemoteLinkCloseEpoch(id));
    const generations = devices.map(id => access.deviceGeneration(id));
    return () => deps.link() === link
      && devices.every((id, index) => link.getRemoteLinkCloseEpoch(id) === epochs[index] && access.deviceGeneration(id) === generations[index]);
  };
  const captureProvider = (providerId: string) => {
    if (!epochOf) return () => false;
    const epoch = epochOf(providerId);
    return () => epochOf(providerId) === epoch;
  };

  const fastPolicyRequired = deps.fastPolicyRequired;
  const grants = access && epochOf && fastPolicyRequired ? createProviderGroupContinuityGrants({
    selfDeviceId: () => deps.link()?.getSelfDeviceId() ?? null,
    ownerKey: () => deps.ownerKey(),
    holdGeneration: () => deps.holdGeneration(),
    isProfileHeld: () => deps.isProfileHeld(),
    readGroup: group => deps.readGroup(group),
    isRemoteAllowed: group => deps.isRemoteAllowed(group),
    isScopedPeer: deviceId => isScopedPeer(deviceId),
    captureRoute(controller, target, group) {
      const devices = captureDevices([controller, target]);
      const provider = captureProvider(group);
      const control = target === deps.link()?.getSelfDeviceId() ? access.generation() : undefined;
      return () => devices() && provider() && access.isControllerAllowed(controller)
        && (control === undefined || control === access.generation());
    },
    captureDevice: deviceId => captureDevices([deviceId]),
    fastPolicyRequired: group => fastPolicyRequired(group),
    async invoke(target, channel, args, preSend) {
      const link = deps.link();
      if (!link) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Device link is not ready');
      return reply(await link.invokeUncached(target, channel, args, preSend));
    },
    wall, mono,
    newId: deps.newId ?? randomUUID,
    wait: deps.wait ?? defaultWait,
  }) : null;

  const executorPorts = deps.executor;
  const executor = access && epochOf && executorPorts ? createProviderGroupContinuityExecutorGate({
    ownerKey: () => deps.ownerKey(),
    holdGeneration: () => deps.holdGeneration(),
    isProfileHeld: () => deps.isProfileHeld(),
    captureRoute(origin, controller, providerId) {
      const devices = captureDevices([origin, controller]);
      const provider = captureProvider(providerId);
      const control = access.generation();
      return () => devices() && provider() && control === access.generation()
        && access.isControllerAllowed(origin) && access.isControllerAllowed(controller);
    },
    inspect: grant => executorPorts.inspect(grant),
    bindFast: (origin, grant, sessionId, current) => executorPorts.bindFast(origin, grant, sessionId, current),
    wall, mono,
  }) : null;

  return {
    ...(grants ? { prepareContinuity: grants.prepare } : {}),
    ...(executor ? { continuity: { handle: executor.handle } } : {}),
    invalidateGroup(group) { grants?.invalidateGroup(group); },
    invalidateDevice(deviceId) {
      grants?.invalidateDevice(deviceId);
      executor?.invalidateDevice(deviceId);
    },
    invalidateAll() {
      grants?.invalidateAll();
      executor?.invalidateAll();
    },
    retireStale() {
      grants?.retireStale();
      executor?.retireStale();
    },
    close() {
      grants?.close();
      executor?.close();
    },
  };
}
