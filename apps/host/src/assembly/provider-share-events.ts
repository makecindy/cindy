import { readProviderShareApprovalWindows } from '../../../desktop/src/main/device-link/providerShareApprovalWindows.js';
import { providerShareMemberNotes } from '../../../desktop/src/main/device-link/providerShareMemberNotes.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import type { HostShareAccess } from '../agent/wave4/providerShareAccessCore.js';
import { createShareEvents, type ShareEventsSources } from '../agent/wave4/providerShareEventsCore.js';
import { createShareRoster, type ShareRosterOwner } from '../agent/wave4/providerShareRosterCore.js';

export const HOST_PROVIDER_SHARE_EVENTS_NOTES = {
  dormant: '7b B5 休眠前置：不被生产模块加载、不进 Host 通道登记、不起定时器；第 7 单在分享合装建好后 attach，并在 openSnapshot 里用该代次的 lifecycle.current 调 guestEventsFor，交给本代来宾运行时。',
  generation: '事件只在同一属主戳、同一分享运行时代次（lifecycle.runtimeKey）内算差分，发出前再核两者；同一账号退代（断线、hold）时补发 OWNED_CHANGED 与 RECEIVED_CHANGED []，与桌面 stop 一致；新代次再各补发一次，已见过的请求不再提醒；换号时旧账号不再发任何事件。',
  firstSeen: '请求首见按属主戳记账（换号清空，重连和 hold 不清），与桌面 knownRequests 一致；免打扰读同一份 provider-share-approval-windows.json，读不到当作不免打扰，静默请求仍发 REQUESTED（quiet: true）但不带提醒。某条发布失败时不记为见过、继续发本轮其余请求和 OWNED_CHANGED，失败的那条在下次 owned 变化或远端读取时重发，不另起定时器。',
  received: '已收列表与待启用邀请只在本代次至少完成一次刷新后发；未确认且可见列表与邀请均为空时不发（未知不当空），同一代次、同一列表、邀请集合与确认状态只发一次；首见邀请附带单条或聚合提醒。',
  settled: '结算按 requestId+状态去重；guestEventsFor 绑定创建来宾运行时那一刻的账号和该代次的 current()，来宾请求 Core 在 await 刷新后才回调 settled，代次或账号已变就整条丢弃，预览与提醒照桌面原样发：批准或拒绝没有预览时也提醒，名字和模型为空。远端 watch 结果同理用 watchedObserver 在发起读取前钉住代次。',
  notes: 'NOTES_CHANGED 继续由 wave4-model-providers 按戳发布，这里不重复发。',
  roster: '名单导出读口只读同代次已结清的 complete()、本机 hostDeviceId 和成员备注 readStrict，读前刷新一次，每次 await 后核调用方、统一写权与代次；complete() 在备注读完并核过之后才取，到组装结果之间不再 await，备注读取期间的成员变动或名单失效都能被看到；CSV 和保存框归桌面壳。',
} as const;

export interface HostShareEventsTarget {
  access: Pick<HostShareAccess, 'ownedShares' | 'onOwnedChanged' | 'receivedShares' | 'onReceivedChanged'>;
  lifecycle: { runtimeKey(): string | null; owner(): ShareRosterOwner | null };
  owner: { capture(): () => void };
}

export interface HostProviderShareEventsDeps {
  publish(event: { type: 'plugin_push'; channel: string; payload: unknown; ownerStamp: DataOwnerPushStamp }): void;
  ownerStamp(): DataOwnerPushStamp | null;
  selfDeviceId(): string | null;
  approvalWindows?: ShareEventsSources['windows'];
  memberNotes?: { readStrict(): Promise<Record<string, string>> };
  now?(): number;
}

export function createHostProviderShareEvents(deps: HostProviderShareEventsDeps) {
  let target: HostShareEventsTarget | null = null;
  const events = createShareEvents({
    generation: () => target?.lifecycle.runtimeKey() ?? null,
    ownerStamp: deps.ownerStamp,
    owned: () => target?.access.ownedShares() ?? null,
    received() {
      const shares = target?.access.receivedShares();
      if (!shares) return null;
      try {
        return {
          list: shares.list(),
          invitations: shares.snapshot().invitations ?? [],
          confirmed: shares.state() === 'confirmed',
          sequence: shares.reads().changeSequence(),
        };
      } catch {
        return null;
      }
    },
    onOwnedChanged: listener => target?.access.onOwnedChanged(listener) ?? (() => {}),
    onReceivedChanged: listener => target?.access.onReceivedChanged(listener) ?? (() => {}),
    windows: deps.approvalWindows ?? readProviderShareApprovalWindows,
    publish: (channel, payload, ownerStamp) => deps.publish({ type: 'plugin_push', channel, payload, ownerStamp }),
    now: deps.now ?? Date.now,
  });
  const notes = deps.memberNotes ?? providerShareMemberNotes;
  const roster = createShareRoster({
    owner: () => target?.lifecycle.owner() ?? null,
    generation: () => target?.lifecycle.runtimeKey() ?? null,
    selfDeviceId: deps.selfDeviceId,
    notes: () => notes.readStrict(),
    capture: () => target?.owner.capture() ?? throwIpcError('PRECONDITION_FAILED', 'The current member roster is unavailable'),
  });
  return {
    guestEventsFor: events.guestEventsFor,
    reshare: events.reshare,
    watchedObserver: events.watchedObserver,
    forgetWatched: events.forgetWatched,
    quietRequestIds: events.quietRequestIds,
    watchedRequests: events.watchedRequests,
    roster,
    attach(next: HostShareEventsTarget): () => void {
      if (target) throw new Error('Provider share events are already attached');
      target = next;
      events.start();
      return () => {
        if (target !== next) return;
        events.stop();
        target = null;
      };
    },
  };
}

export type HostProviderShareEvents = ReturnType<typeof createHostProviderShareEvents>;
