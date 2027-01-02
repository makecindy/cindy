import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import { PROVIDER_SHARE_IPC } from '@cindy/maker-shared/provider-share-host-contract';
import { invalidateProviderShareGuestPrefsCache } from '../../../desktop/src/main/device-link/providerShareGuestPrefs.js';
import { parseCutoverReleaseIdentity } from '../../../desktop/src/main/hostReleaseIdentityCore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { createShareActivation, decideShareSwitch } from '../agent/wave4/providerShareActivationCore.js';
import { hostPackagedReleaseIdentity } from '../runtime-layout.mjs';
import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';
import { createHostPartyUsageGrant } from './provider-share-attribution.js';
import { createHostShareOwnerCatalogPush } from './provider-share-catalog-push.js';
import { createHostShareCatalogWiring } from './provider-share-catalog-wiring.js';
import { wireHostShares } from './provider-share-command.js';
import {
  createHostProviderShareDirectory, type HostProviderShareDirectory, type HostProviderShareDirectoryDeps, type HostProviderShareDirectoryOwnerDeps,
} from './provider-share-directory.js';
import { createHostProviderShareEntry, type HostProviderShareEntrySources } from './provider-share-entry.js';
import { createHostProviderShareEvents, type HostProviderShareEventsDeps } from './provider-share-events.js';
import {
  createHostProviderShareLocalDomain, type HostProviderShareLocalDomain, type HostProviderShareLocalDomainSources,
} from './provider-share-local-domain.js';
import { createHostShareWriter, shareDeliveryScope, type HostShareWriter } from './provider-share-writer.js';

export const HOST_PROVIDER_SHARE_ACTIVATION_NOTES = {
  gate: 'Host 分享域唯一的启动和停止入口，只由分享切换装配加载。合同没有登记两条分享通道时 open 返回 null；登记了但证据不全时 open 拒绝，不启动任何东西。',
  group: '分享必须排在分组切换之后。合同里没有 provider-group:command，或 group() 还给不出分组属主，都按 group-not-switched 拒绝，不会带着空的分组属主启动。启动后分组属主变空，由分组来源按“还没就绪”拒绝，不当作没有分组。',
  evidence: '开关证据直接取自产品自己，调用方不能替它作答：是否登记看 HOST_IPC_ENTRIES；桌面版本看打包时写入的发布身份，有了它 Host 只接受同版本桌面接入，同版本桌面看到同一份合同，会在注册通道前退役旧分享运行时；旧的独立桌面看 profile 准入：独占时它进不来；附着租约下（桌面附着、独立运行、无人值守）它能进来，但一登记 Host 就停写，所以两种都另外要求此刻没有 hold。开发构建没有发布身份，会被拒绝。第二个参数只给测试换证据用。',
  use: '进程启动时建一次；directory() 不为 null 时交给 providerDirectoryFamily，entry 交给 createProviderShareFamily。每次账号运行时启动：先 await open(owner)，得到 null 就沿用现有接线，否则把 providerDirectory 交给 createHostDeviceLink，设备链路建好后再调 start()。属主退役调 retire()，进程关闭调 close()，lifecycle 可直接登记进 owner-lifecycle。',
  order: '启动：事件发布端、本机分享域、分享服务、分享目录，然后由调用方建设备链路，再是分享入口、分享服务开始读取，最后才放出两条通道。停止正好相反，也就是各件已写明的顺序：摘通道、入口、目录、设备链路、分享服务、本机分享域、事件，最后作废正在保存的来宾偏好。',
  link: '设备链路归调用方，它还承担远程控制等别的事。分享启动失败或自己发现换号时只收回分享，不停链路；此时目录已经收走，链路上的分享一律拒绝。只有调用方主动 retire 或 close 时，才在收走目录之后、关分享服务之前调一次 stopLink。分享自己先收回过的，之后再 retire 也不会补调 stopLink，所以调用方原有的停链路步骤要保留。启动失败后要重试，得随新的设备链路重新 open，因为链路在创建时就取走了目录。',
  handover: 'compose 是接属主接收合装和换手修复的位置：拿到 wire 后自己决定传哪些 guests、standby、proof，再返回带 current、start、close 的外层。wire 只能调一次，建出的服务无论如何都会由本入口收回，外层先关、服务后关。不传就直接用分享服务。',
  prefs: '来宾偏好沿用桌面的文件名和属主作用域，路径在每次读写时按当时账号算，换号后不会落到别人的目录。位置由主程序在进程启动时绑定，普通任务也要读，所以这里不绑也不撤；停止时只让在途的保存作废。免打扰窗口的位置由属主写闸自己配置，它和分组远程管理共用同一个文件，这里不撤。',
} as const;

const log = createLogger('provider-share:activation');

type PartyGrant = ReturnType<typeof createHostPartyUsageGrant>;
type Attribution = ReturnType<ReturnType<HostProviderShareLocalDomain['attribution']>>;
type Wire = typeof wireHostShares<HostShareWriter, PartyGrant, Attribution>;
type WireDeps = Parameters<Wire>[0];
type WireInputs = Parameters<Wire>[1];

export type HostShareService = ReturnType<Wire>;
export type HostShareServiceSlots = Pick<WireInputs, 'guests' | 'standby' | 'proof' | 'ready'> & Pick<WireDeps, 'agentNet' | 'availability'>;

export interface HostShareServiceRun extends Pick<HostShareService, 'current'> {
  start(): Promise<boolean>;
  close(): Promise<void>;
}

export interface HostProviderShareActivationOwner {
  readonly realm: HostProviderShareDirectoryOwnerDeps['realm'];
  passportId?: HostProviderShareDirectoryOwnerDeps['passportId'];
  directoryLink: HostProviderShareDirectoryOwnerDeps['link'];
  stopLink?(): void | Promise<void>;
  readonly domain: Omit<HostProviderShareLocalDomainSources, 'events'>;
  readonly authority: WireDeps['authority'];
  readonly attribution: Parameters<HostProviderShareLocalDomain['attribution']>[0];
  readonly vault: WireInputs['vault'];
  readonly entry: Pick<HostProviderShareEntrySources, 'sessionControl' | 'captureDocument'>;
  compose?(wire: (slots?: HostShareServiceSlots) => HostShareService): HostShareServiceRun;
}

export interface HostProviderShareActivationSources {
  readonly profile: string;
  admission(): DomainAdmissionLease | null;
  group(): object | null;
  publish: HostProviderShareEventsDeps['publish'];
  notifyRemotePush?(deviceId: string, channel: string): void;
  readonly directory: HostProviderShareDirectoryDeps;
}

export interface HostShareSwitchEvidence {
  readonly entries: ReadonlyArray<{ readonly channel: string }>;
  release(): unknown;
}

const GROUP_COMMAND = 'provider-group:command';
const PRODUCT_EVIDENCE: HostShareSwitchEvidence = { entries: HOST_IPC_ENTRIES, release: hostPackagedReleaseIdentity };

export function createHostProviderShareActivation(
  sources: HostProviderShareActivationSources,
  evidence: HostShareSwitchEvidence = PRODUCT_EVIDENCE,
) {
  let directory: HostProviderShareDirectory | null = null;
  const shareDirectory = () => directory ??= createHostProviderShareDirectory(sources.directory);

  const activation = createShareActivation({
    decide: () => decideShareSwitch({
      channels: PROVIDER_SHARE_IPC.map(entry => entry.channel),
      declared: channel => evidence.entries.some(entry => entry.channel === channel),
      assertGroupSwitched() {
        if (!evidence.entries.some(entry => entry.channel === GROUP_COMMAND) || !sources.group()) throw new Error('Provider groups have not moved to this Host');
      },
      assertClientsMatchRelease() {
        if (!parseCutoverReleaseIdentity(evidence.release())) throw new Error('This Host is not bound to a desktop release');
      },
      assertDesktopRetired() {
        captureDomainAdmission(sources.profile, sources.admission());
        if (sources.directory.services.hostWriteRefusal()) throw new Error('The desktop holds this profile');
      },
    }),
    scope({ realm, domain }: HostProviderShareActivationOwner) {
      const { lists, owned } = domain.lifecycle;
      const pinned = { ...lists.ownerPushStamp() };
      const device = owned.selfDeviceId();
      return () => {
        const now = lists.ownerPushStamp();
        return pinned.dataOwnerId !== null && now.dataOwnerId === pinned.dataOwnerId && now.ownerGeneration === pinned.ownerGeneration
          && lists.authRealm() === realm && owned.selfDeviceId() === device;
      };
    },
    watch: (owner, changed) => owner.domain.lifecycle.onBoundary(changed),
    prepare(owner, run) {
      const { lifecycle, relay } = owner.domain;
      run.onRelease(invalidateProviderShareGuestPrefsCache);
      let publishing = true;
      const events = createHostProviderShareEvents({
        publish(event) { if (publishing && run.inScope()) sources.publish(event); },
        ownerStamp: lifecycle.lists.ownerPushStamp,
        selfDeviceId: () => lifecycle.owned.selfDeviceId() ?? null,
      });
      const catalogWiring = createHostShareCatalogWiring({
        createEvents: () => events,
        createCatalogPush: () => createHostShareOwnerCatalogPush({
          publish(event) { if (publishing && run.inScope()) sources.publish(event); },
          ownerStamp: lifecycle.lists.ownerPushStamp,
          ...(sources.notifyRemotePush ? { notifyRemotePush: sources.notifyRemotePush } : {}),
        }),
        ownerStamp: lifecycle.lists.ownerPushStamp,
        authRealm: lifecycle.lists.authRealm,
        isHeld: lifecycle.lists.isProfileHeld,
        isWritable: () => run.live(),
        onInvalidated: lifecycle.onBoundary,
      });
      run.onRelease(() => {
        catalogWiring.detach();
        publishing = false;
      });
      const wiredEvents = {
        ...events,
        attach: catalogWiring.shareEvents.attach,
        guestEventsFor: catalogWiring.shareEvents.guestEventsFor,
      };

      const domain = createHostProviderShareLocalDomain({ ...owner.domain, events: wiredEvents });
      run.onRelease(() => domain.close());

      const wired: { service?: HostShareService } = {};
      function wire({ agentNet, availability, ...slots }: HostShareServiceSlots = {}): HostShareService {
        if (wired.service) throw new Error('The share service is already wired');
        const service = wired.service = wireHostShares<HostShareWriter, PartyGrant, Attribution>({
          lifecycle, relay, ...domain.share,
          ...(agentNet ? { agentNet } : {}),
          ...(availability ? { availability } : {}),
          authority: { ...owner.authority, lease: () => run.live() ? owner.authority.lease() : null },
        }, {
          admission: () => run.live() ? sources.admission() : null,
          deliveryScope: shareDeliveryScope,
          partyGrant: createHostPartyUsageGrant,
          writer: createHostShareWriter,
          ...domain.inputs,
          attribution: domain.attribution(owner.attribution),
          vault: owner.vault,
          ...slots,
        });
        run.onRelease(() => service.close());
        return service;
      }
      const shares: HostShareServiceRun = owner.compose ? owner.compose(wire) : wire();
      const { service } = wired;
      if (!service) throw new Error('The share service was not wired');
      if (owner.compose) run.onRelease(() => shares.close());

      run.onRelease(asked => asked ? owner.stopLink?.() : undefined);
      const opened = shareDirectory().openOwner({
        realm: owner.realm,
        link: owner.directoryLink,
        domain: () => domain,
        ...(owner.passportId ? { passportId: owner.passportId } : {}),
        isCurrent: run.live,
        isHeld: () => lifecycle.lists.isProfileHeld(),
      });
      run.onRelease(() => opened.retire());

      return {
        providerDirectory: opened.providerDirectory,
        shareSession: opened.shareSession,
        sharePeerPush: catalogWiring,
        events, shares, service,
        remoteManage: domain.remoteManage,
        crossRegion: domain.crossRegion,
        session: domain.session,
        reads: domain.reads,
      };
    },
    async start({ events, shares, reads }, owner, run) {
      const entry = createHostProviderShareEntry({
        ...owner.entry, lifecycle: owner.domain.lifecycle, events, reads,
        service: () => run.live() ? shares : null,
      });
      run.onRelease(() => entry.close());
      return { reconciled: await shares.start(), bindings: entry.bindings };
    },
    closed: () => directory?.close(),
    warn: (message, error) => { log.warn(message, { error: error instanceof Error ? error.message : String(error) }); },
  });

  return {
    decide: activation.decide,
    open: activation.open,
    directory: (): HostProviderShareDirectory | null => activation.decide().state === 'off' ? null : shareDirectory(),
    entry: () => activation.ready(),
    retire: activation.retire,
    close: activation.close,
    lifecycle: { retire: activation.retire, close: activation.close },
  };
}

export type HostProviderShareActivation = ReturnType<typeof createHostProviderShareActivation>;
