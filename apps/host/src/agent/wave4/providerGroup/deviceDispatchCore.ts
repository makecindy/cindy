import { AsyncLocalStorage } from 'node:async_hooks';
import type { MakerDeps } from '@cindy/maker-core';
import type { ProviderGroupConfig } from '../../../../../desktop/src/shared/providerGroup.js';
import { providerShareIdOfAgentDeviceId } from '../../../../../desktop/src/shared/providerShare.js';
import type { ExecutionRoute, ExecutionTurn } from './executionCore.js';

export const PROVIDER_GROUP_DEVICE_DISPATCH_NOTES = {
  dormant: '分组远端设备分派适配：休眠，不注册通道、不进 IPC 入口表和 main.ts，不起定时器或轮询。接线时把 reserveTarget 交给 createProviderExecutionCore，在 dispatch 回调里用 runReserved 包住 Maker 建会话与首次发送，把 admitsDevice 并入现有拒绝点的放行条件，把 guardStarter 包在 Host 设备启动器和分享启动器外面。',
  reuse: '真实分派复用现有能力：会话仍由 Maker 带 agentDeviceId 创建，经 startDeviceAgentSession（Host 定时任务启动器）与 RemoteAgentRunClient 在设备上执行；设备授权取自 Device Link 的 captureRemoteAgentAccess。本适配只补预约、落路由和放行凭据，不另起远端协议。',
  member: '只认分组配置里的设备成员：路由的 memberKey、agentDeviceId、providerId 必须与该会话所属分组的同一设备成员一致，任意 agentDeviceId 一律拒绝；共享成员只在接线方给了 shareAccess、且能取到该分享的授权时预约，授权失效即拒绝；本机路由只能落在本机成员上。',
  reservation: '每个会话同一时刻只有一份预约，第二次预约直接拒绝。预约记下属主作用域、hold 代次、Device Link 对象、设备授权和执行核心的本轮检查；取消、hold、换号、换链路、授权变化任一发生 assertCurrent 即拒绝；进入分派、放行和启动前后还要过执行核心的本轮检查（分组、绑定、会话、目标链路），绑定写入途中不调用它。',
  route: '落路由用比较交换：比较值是执行核心随 reserveTarget 交来的、本轮最后核过的 providerId 与 agentDeviceId，只在核过的起始行、真正搬走并核过之后、落路由并复核之后更新，没搬成时只比对不更新，分派侧不另记；只有会话行仍是它、且没有 SSH 主机时才写，写前复核预约；别人改过会话行则拒绝，不覆盖。',
  admission: 'admitsDevice 只在 runReserved 进入的本轮异步上下文里、对已落路由、设备一致且仍有效的预约放行；本轮之外的调用方一律不放行，预约失效时直接抛错。',
  starter: 'guardStarter 对从未有过分组设备预约的会话原样转交，保持定时任务现有行为；有过分组设备预约的会话只能在本轮上下文里按预约的设备与 providerId 启动一次，预约释放后不再放行；任务离开分组（落路由时有绑定、现在已清，没有预约，也不在分组本轮里）后不再受限，可以按用户选的电脑或分享启动。启动前后都复核，启动后失效则立即关闭远端会话再报错，防止错投或重复分派。',
} as const;

type Check = () => void;
type DeviceStarter = NonNullable<MakerDeps['startDeviceAgentSession']>;
type Route = Readonly<ExecutionRoute>;

export type GroupDeviceAccess = () => void;

export interface GroupDeviceLink {
  captureRemoteAgentAccess(peer: string): GroupDeviceAccess;
}

export interface GroupRouteRow {
  providerId: string | null;
  agentDeviceId: string | null;
}

export interface GroupDeviceDispatchPorts {
  owner(): string | null;
  held(): boolean;
  holdGeneration(): number;
  link(): GroupDeviceLink | null;
  shareAccess?(shareId: string): GroupDeviceAccess | null;
  readGroup(providerId: string): Pick<ProviderGroupConfig, 'members'> | null;
  readBinding(sessionId: string): { providerId: string; groupDeviceId?: string | null } | null;
  writeRoute(sessionId: string, next: GroupRouteRow, expected: GroupRouteRow, beforeWrite: Check): Promise<boolean>;
}

export interface GroupDispatchTarget {
  assertCurrent(): void;
  persistRoute(check: Check): Promise<void>;
  release(): void;
}

interface Reservation {
  readonly sessionId: string;
  readonly route: Route;
  readonly device: boolean;
  persisted: boolean;
  started: boolean;
  released: boolean;
  assertCurrent(): void;
  assertDispatchable(): void;
}

function refused(reason: string): never {
  throw new Error(`[PERMISSION_DENIED] Provider group dispatch ${reason}`);
}

const rowOf = (row: { providerId?: string | null; agentDeviceId?: string | null }): GroupRouteRow =>
  ({ providerId: row.providerId ?? null, agentDeviceId: row.agentDeviceId ?? null });
const sameRow = (a: GroupRouteRow, b: GroupRouteRow) => a.providerId === b.providerId && a.agentDeviceId === b.agentDeviceId;

export function createProviderGroupDeviceDispatch(ports: GroupDeviceDispatchPorts) {
  const reservations = new Map<string, Reservation>();
  const fenced = new Map<string, { bound: boolean }>();
  const scope = new AsyncLocalStorage<Reservation>();

  function memberFor(turn: ExecutionTurn, route: Route) {
    const groupProviderId = ports.readBinding(turn.sessionId)?.providerId ?? turn.row.providerId;
    const config = groupProviderId ? ports.readGroup(groupProviderId) : null;
    if (!config) refused('has no group for this task');
    const member = config.members.find(item => item.key === route.memberKey);
    if (!member) refused('names a computer outside the group');
    return member;
  }

  async function reserveTarget(turn: ExecutionTurn, route: Route, check: Check, confirmed: GroupRouteRow): Promise<GroupDispatchTarget | null> {
    check();
    turn.signal.throwIfAborted();
    const id = turn.sessionId;
    if (reservations.has(id)) return null;
    const owner = ports.owner();
    if (!owner || ports.held()) return null;
    const generation = ports.holdGeneration();
    const deviceId = route.agentDeviceId;
    const member = deviceId || route.memberKey ? memberFor(turn, route) : null;
    let link: GroupDeviceLink | null = null;
    let access: GroupDeviceAccess | null = null;
    if (deviceId && member?.kind === 'share') {
      const shareId = providerShareIdOfAgentDeviceId(deviceId);
      if (member.agentDeviceId !== deviceId || member.providerId !== route.providerId || !shareId) refused('names a computer outside the group');
      access = ports.shareAccess?.(shareId) ?? null;
      if (!access) return null;
    } else if (deviceId) {
      if (member?.kind !== 'device' || member.agentDeviceId !== deviceId
        || member.providerId !== route.providerId) refused('names a computer outside the group');
      link = ports.link();
      if (!link) return null;
      access = link.captureRemoteAgentAccess(deviceId);
    } else if (member && (member.kind !== 'local' || member.providerId !== route.providerId)) {
      refused('lost the selected computer');
    }
    check();
    const reservation: Reservation = {
      sessionId: id, route, device: !!deviceId, persisted: false, started: false, released: false,
      assertCurrent() {
        if (reservation.released) refused('was released');
        turn.signal.throwIfAborted();
        if (ports.owner() !== owner || ports.held() || ports.holdGeneration() !== generation) refused('lost its owner');
        if (access) {
          if (link && ports.link() !== link) refused('lost its computer link');
          access();
        }
      },
      assertDispatchable() {
        reservation.assertCurrent();
        check();
      },
    };
    let expected = rowOf(confirmed);
    reservations.set(id, reservation);
    if (deviceId) fenced.set(id, { bound: false });
    return {
      assertCurrent: reservation.assertCurrent,
      async persistRoute(beforeWrite) {
        const guard = () => { reservation.assertCurrent(); beforeWrite(); };
        guard();
        const next: GroupRouteRow = { providerId: route.providerId, agentDeviceId: deviceId };
        if (!sameRow(expected, next) && !await ports.writeRoute(id, next, expected, guard)) refused('found the task route changed');
        expected = next;
        guard();
        const fence = fenced.get(id);
        if (fence && ports.readBinding(id)) fence.bound = true;
        reservation.persisted = true;
      },
      release() {
        reservation.released = true;
        if (reservations.get(id) === reservation) reservations.delete(id);
      },
    };
  }

  function live(sessionId: string) {
    const reservation = reservations.get(sessionId);
    return reservation && reservation.device && reservation.persisted && !reservation.released ? reservation : null;
  }

  function runReserved<T>(sessionId: string, fn: () => T): T {
    const reservation = live(sessionId);
    if (!reservation) refused('has no route ready for this computer');
    reservation.assertDispatchable();
    return scope.run(reservation, fn);
  }

  function admitsDevice(sessionId: string, agentDeviceId: string | null | undefined): boolean {
    const reservation = scope.getStore();
    if (!reservation || reservation.sessionId !== sessionId || live(sessionId) !== reservation
      || !agentDeviceId || reservation.route.agentDeviceId !== agentDeviceId) return false;
    reservation.assertDispatchable();
    return true;
  }

  function guardStarter(starter: DeviceStarter): DeviceStarter {
    return async input => {
      const id = input.options.sessionId;
      const reservation = scope.getStore();
      if (id && !reservation && !reservations.has(id) && fenced.get(id)?.bound && !ports.readBinding(id)) fenced.delete(id);
      if (!id || (!fenced.has(id) && !reservations.has(id))) return starter(input);
      if (!reservation || reservation.sessionId !== id || live(id) !== reservation
        || reservation.route.agentDeviceId !== input.deviceId || input.options.providerId !== reservation.route.providerId) {
        refused('names a different computer');
      }
      if (reservation.started) refused('already started this turn');
      reservation.assertDispatchable();
      reservation.started = true;
      const handle = await starter(input);
      try {
        reservation.assertDispatchable();
      } catch (error) {
        await handle.close({ reason: 'account-boundary' }).catch(() => undefined);
        throw error;
      }
      return handle;
    };
  }

  return {
    reserveTarget,
    runReserved,
    admitsDevice,
    guardStarter,
    reserved: (sessionId: string) => reservations.get(sessionId)?.route ?? null,
  };
}

export type ProviderGroupDeviceDispatch = ReturnType<typeof createProviderGroupDeviceDispatch>;
