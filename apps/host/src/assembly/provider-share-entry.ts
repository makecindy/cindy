import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { PROVIDER_SHARE_HOST_COMMAND, PROVIDER_SHARE_HOST_EXPORT_ROSTER, PROVIDER_SHARE_IPC } from '@cindy/maker-shared/provider-share-host-contract';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import type { ProviderShareCommandAction } from '../../../desktop/src/main/device-link/providerShareManagementRuntimeCore.js';
import { PROVIDER_SHARE_COMMAND_CHANNEL } from '../agent/presweep/providerShareManagement.js';
import type { SessionControlAdmission } from '../agent/session-control-admission.js';
import { createProviderGuestCatalog, type ProviderGuestCatalogSources } from '../agent/wave4/providerGuestCatalog.js';
import { createShareEntryInstances } from '../agent/wave4/providerShareEntryCore.js';
import {
  createProviderShareIpc, createProviderShareStandaloneReads, type ProviderShareIpcInstance, type ProviderShareStandaloneReadSources,
} from '../agent/wave4/providerShareIpcCore.js';
import { requireHostWindowBinding } from '../ipc/document-lifetime.js';

export const HOST_PROVIDER_SHARE_ENTRY_NOTES = {
  dormant: 'H3 分享入口的休眠装配：只导出工厂，不被生产模块加载、不注册通道、不起计时器。返回的 entries 与 bindings 由切换单登记，登记前只有夹具把它们交给通道分发。',
  sources: 'lifecycle、events 必须就是交给本机分享域和分享服务的那一份，reads 是本机分享域给出的独立读取来源，service 是分享服务本身；账号、hold 与会话因此只有一个来源。sessionControl 是通用写入准入的租约，captureDocument 是窗口确认的那一份。',
  hold: 'hold 只让会话暂时不能写，不换会话：入口实例保留，期间的写由写入准入和代次拒绝，解除后同一窗口直接恢复。hold 前已落盘的可见性写照常送达回执；其余写按本机端口的统一写权，hold 一开始回执就作废，窗口要重读才知道已存下。',
  waiting: '来宾目录把一个实例里的命令排成一条队。已收分享的额度与用量要等对方电脑，额度查询要等供应商，两者只读，各用一个独立实例排队，对方不回应时不会堵住其他窗口的命令；同一种读取之间仍按先后。实例都在会话首次使用时一起建，因为新建会让正在保存的来宾偏好作废。',
  changed: '属主变更推送与桌面逐项一致：可见性、成员备注和转分享决定不改属主名单，提交后各推一次；其余属主写由名单变化推送，模型权限、额度与快速策略由各自的端口推送，这里再推就会推两次。',
  closing: '先摘通道，再 close() 本入口，然后等分享服务停下，最后关本机域。',
} as const;

const WAITS_ON_OTHERS = ['insights', 'quota-account'] as const satisfies readonly ProviderShareCommandAction[];
const PUSHED_ON_COMMIT: ReadonlySet<ProviderShareCommandAction> = new Set(['set-visibility', 'set-member-note', 'reshare-decide']);

export interface HostProviderShareEntrySession {
  readonly command: { readonly access: NonNullable<ProviderGuestCatalogSources['shared']>; readonly local: NonNullable<ProviderGuestCatalogSources['local']> };
  writable(): boolean;
}

export interface HostProviderShareEntrySources {
  service(): { current(): HostProviderShareEntrySession | undefined } | null;
  lifecycle: { readonly lists: ProviderGuestCatalogSources['received']; readonly owned: { profileHoldGeneration(): number } };
  events: { readonly roster: ProviderShareIpcInstance['roster']; readonly reshare: { changed(): unknown } };
  reads: ProviderShareStandaloneReadSources;
  sessionControl: SessionControlAdmission;
  captureDocument: ProviderGuestCatalogSources['captureDocument'];
}

export function createHostProviderShareEntry(sources: HostProviderShareEntrySources) {
  const { lists, owned } = sources.lifecycle;
  const standalone = createProviderShareStandaloneReads(sources.reads);
  let closed = false;

  const instances = createShareEntryInstances<HostProviderShareEntrySession, ProviderShareIpcInstance>({
    session: () => sources.service()?.current(),
    live: session => session.writable() || lists.isProfileHeld(),
    open(session, lifetime) {
      const openGuest = () => createProviderGuestCatalog({
        received: lists,
        lifetime: lifetime.signal,
        holdGeneration: () => owned.profileHoldGeneration(),
        sessionControl: {
          profile: sources.sessionControl.profile,
          current: () => lifetime.current() ? sources.sessionControl.current() : null,
        },
        captureDocument: (ctx, owner, delivery) => sources.captureDocument(ctx, owner, delivery),
        changed(_owner, action) {
          if (PUSHED_ON_COMMIT.has(action)) sources.events.reshare.changed();
        },
        shared: session.command.access,
        local: session.command.local,
      });
      const commands = openGuest();
      const waiting = new Map<unknown, typeof commands>(WAITS_ON_OTHERS.map(action => [action, openGuest()]));
      return {
        command(args, caller) {
          const guest = waiting.get((args[0] as { action?: unknown }).action) ?? commands;
          guest.start();
          return guest[PROVIDER_SHARE_COMMAND_CHANNEL](args, caller);
        },
        roster: sources.events.roster,
      };
    },
  });

  const ipc = createProviderShareIpc({
    instance: instances.current,
    reads: () => closed ? null : standalone,
    remote: () => getDeviceLinkInvokeContext() !== null,
    window: caller => { requireHostWindowBinding(caller); },
    owner: () => lists.isBoundaryPending() ? null : lists.ownerPushStamp(),
  });

  return {
    entries: PROVIDER_SHARE_IPC,
    bindings: {
      [PROVIDER_SHARE_HOST_COMMAND]: (args: readonly unknown[], caller: HostIpcHandlerContext) => ipc.command(args, caller),
      [PROVIDER_SHARE_HOST_EXPORT_ROSTER]: (args: readonly unknown[], caller: HostIpcHandlerContext) => ipc.exportRoster(args, caller),
    },
    close(): void {
      closed = true;
      instances.close();
    },
  };
}

export type HostProviderShareEntry = ReturnType<typeof createHostProviderShareEntry>;
