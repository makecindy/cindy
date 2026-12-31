import type { ProviderShareGuestInvoke } from '../../../desktop/src/main/device-link/providerShareGuestReadCore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderGroupRemoteLinkPort, ProviderGroupRemoteManageSources } from '../agent/wave4/providerGroup/remoteManage.js';
import {
  collectSubscriptions, createShareSessionSlot, createStableShareGroupOwner, createWatchedShareReader, isSameRegionShare, type ShareGroupOwner,
} from '../agent/wave4/providerShareSessionHooksCore.js';
import { createHostProviderGroupFastPolicyNotify, type HostProviderGroupFastPolicyNotifySources } from './provider-group-fast-policy-notify.js';
import type { HostProviderShareCommand, HostProviderShareCommandDeps } from './provider-share-command.js';
import { createHostCrossRegionShareInsightsInvoke, createRoutedShareInsightsInvoke } from './provider-share-cross-region-insights.js';
import type { HostProviderShareEvents } from './provider-share-events.js';
import type { createHostProviderShareGuestCrossRegionLive } from './provider-share-guest-cross-region-live.js';
import { createHostProviderShareWatch, type HostProviderShareWatchBaseDeps } from './provider-share-watch.js';

export const HOST_PROVIDER_SHARE_SESSION_HOOKS_NOTES = {
  oneLifetime: '事件实例、关注请求和分享会话同生同灭：挂接先接事件再开关注读取，摘除先停关注读取再摘事件。会话内部断线重连只换代次，不重新订阅；停掉重开时旧订阅已全部撤掉，仍在时限内的关注从免打扰窗口文件恢复。hold、代次、上线状态和属主戳都读交给分享会话的那一份 lifecycle 与 relay。',
  insights: '已收分享的额度与用量按归属分流：跨区走本次会话自己的跨区实例，不另建链路；同区走 sameRegionInsights 给的受控读取。去向在每次读取开始时定一次，跨区停止、hold、失权、换账号或晚到都报错，不改走同区。没有跨区实例时跨区分享一律拒绝。',
  crossRegion: '跨区实例经 openCrossRegion 建立，每个会话在挂接前打开一次，随后的 events.attach 把它归入该会话；openCrossRegion 可直接作为分享装配的 cross 入口。',
  fastPolicy: 'ownerView.fastPolicy 换掉属主本地端口直接写存储的保存口，底下仍是唯一的 providerFastPolicy：保存确实改变了生效值才通知分组一次。本机推送与桌面一致，每次保存成功都推；任何一处推送或分组通知失败只记日志，不让已落盘的保存变成报错，也不重写、不重放。分组在落盘之后、通知之前换掉或消失时没人能收到，和写入途中换掉一样报错：值已在盘上，后来打开的分组直接读到新值，重试会成功。',
  wiring: 'remoteManage() 要给出分组远程管理的 captureConnection，给不出时关注读取一律跳过。groupOwner() 要给已经就绪的属主，不能在这里现开，否则一次保存前后读到的属主不同，保存会被拒绝；identity 用随分组属主一起重建的那个对象，不用寿命更长的外层对象。events 可以是目录接线包装过 attach 的同一实例。',
  closing: '先摘通道，再停分享会话，最后 close()；close() 先于会话停止也安全，之后不再接受挂接，快速策略的保存会被拒绝而不是绕过通知。',
} as const;

const log = createLogger('provider-share:session-hooks');

type Lifecycle = HostProviderShareCommandDeps['lifecycle'];
type RemoteManageHooks = Required<Pick<ProviderGroupRemoteManageSources, 'onApprovalWatchRegistered' | 'forgetWatchedRequest'>>;

export interface HostProviderShareSessionHooksSources {
  events: Pick<HostProviderShareEvents, 'attach' | 'guestEventsFor' | 'watchedObserver' | 'forgetWatched' | 'watchedRequests'> & {
    reshare: Pick<HostProviderShareEvents['reshare'], 'changed'>;
  };
  session: {
    lifecycle: Pick<Lifecycle, 'onBoundary'> & {
      lists: Pick<Lifecycle['lists'], 'isProfileHeld' | 'ownerPushStamp' | 'ownerScopeKey' | 'authRealm'>;
      owned: Pick<Lifecycle['owned'], 'profileHoldGeneration'>;
    };
    relay: Pick<HostProviderShareCommandDeps['relay'], 'online' | 'onChanged'>;
  };
  deviceLink(): Pick<ProviderGroupRemoteLinkPort, 'invokeRemote' | 'invokeBackground'> | null;
  remoteManage(): { captureConnection(deviceId: string): () => void } | null;
  sameRegionInsights(): ProviderShareGuestInvoke | null;
  groupOwner(): ShareGroupOwner | null;
  pushes: { providerChanged(): void; catalogChanged(providerId: string): void };
  fastPolicyStore?: HostProviderGroupFastPolicyNotifySources['store'];
  windows?: HostProviderShareWatchBaseDeps['windows'];
  now?: HostProviderShareWatchBaseDeps['now'];
}

type CrossRegion = Pick<ReturnType<typeof createHostProviderShareGuestCrossRegionLive>, 'live' | 'ports'>;
type SessionCommand = Pick<HostProviderShareCommand, 'access' | 'owner'> & {
  lifecycle: Pick<HostProviderShareCommand['lifecycle'], 'runtimeKey' | 'owner' | 'onRuntimeChanged'>;
};

export function createHostProviderShareSessionHooks<C extends SessionCommand = HostProviderShareCommand>(
  sources: HostProviderShareSessionHooksSources,
) {
  const { lifecycle, relay } = sources.session;
  const held = () => lifecycle.lists.isProfileHeld();
  const holdGeneration = () => lifecycle.owned.profileHoldGeneration();
  const failed = (step: string) => (error: unknown) => {
    log.warn('share session side effect failed', { step, error: error instanceof Error ? error.message : String(error) });
  };
  const quietly = (step: string, run: () => unknown) => {
    try { run(); } catch (error) { failed(step)(error); }
  };

  const slot = createShareSessionSlot<C, {
    watch: ReturnType<typeof createHostProviderShareWatch>;
    crossRegion: CrossRegion | null;
    insights(sameRegion: () => ProviderShareGuestInvoke | null): ProviderShareGuestInvoke;
  }>(failed('release'));

  function insightsFor(command: C, crossRegion: CrossRegion | null) {
    const current = () => slot.current()?.command === command && command.lifecycle.runtimeKey() !== null;
    const assertWritable = () => {
      if (!current()) throwIpcError('PRECONDITION_FAILED', 'Provider share scope changed');
      command.owner.assertCurrent();
    };
    const sameRegionShare = (shareId: string) => {
      try {
        return isSameRegionShare(command.access.receivedShares()?.list() ?? [], shareId, lifecycle.lists.authRealm());
      } catch {
        return false;
      }
    };
    if (!crossRegion) {
      return (sameRegion: () => ProviderShareGuestInvoke | null) =>
        createRoutedShareInsightsInvoke({ sameRegion, isSameRegionShare: sameRegionShare, assertWritable });
    }
    return createHostCrossRegionShareInsightsInvoke({
      live: crossRegion.live, current, assertWritable, holdGeneration, isSameRegionShare: sameRegionShare,
      ownerScopeKey: () => JSON.stringify([lifecycle.lists.ownerScopeKey(), command.lifecycle.runtimeKey()]),
      extraChanges: [lifecycle.onBoundary, command.lifecycle.onRuntimeChanged, command.access.onReceivedChanged],
    }).routed;
  }

  let opened: { crossRegion: CrossRegion; release(): void } | null = null;
  const takeOpened = () => {
    const taken = opened;
    opened = null;
    return taken;
  };

  function openCrossRegion<I extends { onScopeChange(listener: () => void): () => void }, R extends CrossRegion>(input: I, create: (input: I) => R): R {
    slot.assertOpen();
    takeOpened()?.release();
    const scope = collectSubscriptions(listener => input.onScopeChange(listener), failed('release'));
    try {
      const crossRegion = create({ ...input, onScopeChange: scope.subscribe });
      opened = { crossRegion, release: scope.release };
      return crossRegion;
    } catch (error) {
      scope.release();
      throw error;
    }
  }

  const attach = (command: C) => slot.attach(command, hold => {
    const cross = takeOpened();
    const crossRegion = cross?.crossRegion ?? null;
    if (cross) hold(cross.release);
    hold(sources.events.attach(command));
    const watch = createHostProviderShareWatch({
      events: sources.events,
      lifecycle: {
        runtimeKey: command.lifecycle.runtimeKey,
        onRuntimeChanged: command.lifecycle.onRuntimeChanged,
        onOwnedChanged: command.access.onOwnedChanged,
        markActive: durationMs => command.lifecycle.owner()?.markActive(durationMs),
      },
      ownerStamp: lifecycle.lists.ownerPushStamp,
      isProfileHeld: held,
      holdGeneration,
      online: () => relay.online(),
      onBoundary: listener => lifecycle.onBoundary(listener),
      onOnlineChanged: listener => relay.onChanged(listener),
      capturePeerAccess: deviceId => sources.remoteManage()?.captureConnection(deviceId) ?? null,
      readWatchedShares,
      ...(sources.windows ? { windows: sources.windows } : {}),
      ...(sources.now ? { now: sources.now } : {}),
    });
    hold(watch.stop);
    watch.start();
    return { watch, crossRegion, insights: insightsFor(command, crossRegion) };
  });

  const readWatchedShares = createWatchedShareReader({
    link: () => sources.deviceLink(),
    capturePeer: deviceId => sources.remoteManage()?.captureConnection(deviceId) ?? null,
    captureSession() {
      const session = slot.current(), key = session?.command.lifecycle.runtimeKey() ?? null, generation = holdGeneration();
      return () => {
        if (!session || !key || slot.current() !== session || session.command.lifecycle.runtimeKey() !== key
          || held() || holdGeneration() !== generation) {
          throwIpcError('PRECONDITION_FAILED', 'Provider share scope changed');
        }
      };
    },
  });

  const groupOwner = createStableShareGroupOwner(() => sources.groupOwner());
  const notifier = createHostProviderGroupFastPolicyNotify({
    ...(sources.fastPolicyStore ? { store: sources.fastPolicyStore } : {}),
    isProfileHeld: held,
    holdGeneration,
    groupOwner,
    onNotifyError: failed('group-fast-policy'),
  });

  const savedUnder = new WeakMap<() => void, { readonly group: ReturnType<typeof groupOwner> }>();
  const fastPolicy: typeof notifier.fastPolicy = {
    allows: notifier.fastPolicy.allows,
    async save(providerId, allowFast, assertScope) {
      const group = groupOwner();
      await notifier.fastPolicy.save(providerId, allowFast, assertScope);
      savedUnder.set(assertScope, { group });
    },
  };

  async function fastPolicyChanged(providerId: string, assertScope: () => void): Promise<void> {
    assertScope();
    const saved = savedUnder.get(assertScope);
    savedUnder.delete(assertScope);
    if (slot.current()) quietly('owned-changed', () => sources.events.reshare.changed());
    quietly('provider-changed', () => sources.pushes.providerChanged());
    quietly('catalog-changed', () => sources.pushes.catalogChanged(providerId));
    if (saved && groupOwner() !== saved.group) throwIpcError('PRECONDITION_FAILED', 'Subscription Fast policy scope changed');
    await notifier.fastPolicyChanged(providerId, assertScope);
  }

  const remoteManage: RemoteManageHooks = {
    onApprovalWatchRegistered(registered) {
      quietly('watch-registered', () => slot.current()?.state.watch.remoteManage.onApprovalWatchRegistered({
        ...registered, readShares: () => readWatchedShares(registered.hostDeviceId),
      }));
    },
    forgetWatchedRequest(requestId) {
      quietly('watch-forgotten', () => slot.current()?.state.watch.remoteManage.forgetWatchedRequest(requestId));
    },
  };

  return {
    events: { attach, guestEventsFor: sources.events.guestEventsFor },
    session: (): C | null => slot.current()?.command ?? null,
    openCrossRegion,
    crossRegion: (): CrossRegion | null => slot.current()?.state.crossRegion ?? null,
    remoteManage,
    ownerView: { fastPolicy, fastPolicyChanged } satisfies Pick<NonNullable<HostProviderShareCommandDeps['ownerView']>, 'fastPolicy' | 'fastPolicyChanged'>,
    guestRead: { invokeShare: () => slot.current()?.state.insights(sources.sameRegionInsights) ?? null } satisfies HostProviderShareCommandDeps['guestRead'],
    watching: () => slot.current()?.state.watch.activeHosts() ?? [],
    close(): void {
      slot.close();
      takeOpened()?.release();
      notifier.close();
    },
  };
}

export type HostProviderShareSessionHooks = ReturnType<typeof createHostProviderShareSessionHooks>;
