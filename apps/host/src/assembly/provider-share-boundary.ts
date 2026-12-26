import path from 'node:path';
import {
  activeOwnerScopeKey, getActiveAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime, isAppSessionBoundaryPending,
  onAppSessionCommitted, onAppSessionInvalidated, onAppSessionStable,
} from '../../../desktop/src/main/appSessionState.js';
import { controlFileVersion } from '../../../desktop/src/main/device-link/controlCommitCore.js';
import { DEVICE_LINK_SETTINGS_FILE } from '../../../desktop/src/main/device-link/newProfileDefaults.js';
import type { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { createShareBoundary, type ShareBoundaryLink } from '../agent/wave4/providerShareBoundaryCore.js';
import { readAuthEndpoints } from '../auth/endpoints.mjs';

const log = createLogger('provider-share:boundary');

export const HOST_PROVIDER_SHARE_BOUNDARY_NOTES = {
  dormant: '休眠供给：把 Host 现有的变化通知汇成分享域要的 onBoundary。只导出工厂，不被生产模块加载、不起计时器、不轮询。',
  use: '和设备链路的持有者建在一起，进程里建一份、各属主共用，进程关闭时在分享启动入口关完之后调 close()。lifecycle 展开进启动入口的 owner.domain.lifecycle，lists 补 serverApi，owned 补 remoteControlEnabled 与 providerRemote，其余 effects、directory、userDataDir、onMembershipChange 照旧由属主提供；relay 直接填 owner.domain.relay。',
  signals: '断开和恢复都通知：设备链路上线状态、换号和退出登录的三个会话事件、进入 hold 的 profileHolds、解除 hold 的 profileWritableListeners、两项加密设置。auth_changed 每次刷新登录都会发，所以只在登录、大区、端点、设备号或账号作用域真的变了时才算一次变化，否则在用的分享会被无故打断。',
  ports: '三个出口里有两个 Host 已经提供。链路上的 settings：createHostDeviceLink 的返回值自带，就是它自己那份设置库，把链路直接交给 deviceLink 即可，Host 自己写设置时靠它。onDesktopSettingsCommitted：填 settingsObservationRuntimeFor(...).onDesktopSettingsCommitted，附着的桌面自己写设置文件时 Host 的设置库收不到通知，靠它转发：每次确认的提交带文件版本；桌面主窗口连上（不论有没有打开观察）、确认交接、观察中断或收回时发 undefined，表示中间可能漏过；订阅晚于主窗口时立刻补发一次。onDeviceLinkReplaced 仍要接线方在 main 里补：给 deviceLink 赋值和清空之后各发一次，漏接时没跟上的链路一律按离线处理。',
  policy: 'sharingPolicyGeneration 在 Host 里原来没有来源，由这里计数：Host 每写一次两项加密设置加一；桌面提交时，文件正是那一版而且两项都没变才忽略，否则也加一，所以来回改回原值也算新一代。桌面没被观察着时改了文件，靠文件版本发现：每次读代次都核对一遍，版本不是已核实的那一版就加一，并在这次读取之后补发一次通知，让分享重新打开。在桌面第一次确认提交之前，或收到 undefined 之后，Host 自己写任何一项设置都算一代，因为证明不了这次写入之前桌面没改过。加密要求与桌面一致，两项都开才算；没有链路或设置文件读不出来时按要求加密处理。',
  close: '关闭先退订全部来源，再最后通知一次，让还在用的分享立刻收回；关闭后 connected 恒为 false，再订阅会报错，不会留下永远收不到通知的订阅者。',
} as const;

type Region = 'cn' | 'global';
type SettingsStore = ReturnType<typeof createDeviceLinkSettingsStore>;

export interface HostShareBoundaryLink extends ShareBoundaryLink {
  readonly settings: Pick<SettingsStore, 'inspectDeviceLinkSettings' | 'onDeviceLinkSettingChanged'>;
}

export interface HostProviderShareBoundarySources {
  readonly services: {
    readonly profileDir: string;
    readonly account: { readonly authenticated?: boolean; readonly realm?: string | null };
    readonly currentDeviceId: string | null;
    readonly eventHub: { subscribe(listener: (event: { type?: string }) => void): () => unknown };
    readonly profileHolds: { subscribe(listener: () => void): () => unknown };
    readonly profileWritableListeners: Pick<Set<() => void>, 'add' | 'delete'>;
    readonly inputQueue: { isHeldForDesktop(): boolean; profileHoldGeneration(): number };
  };
  deviceLink(): HostShareBoundaryLink | null;
  onDeviceLinkReplaced(listener: () => void): () => unknown;
  onDesktopSettingsCommitted(listener: (version: string | undefined) => void): () => unknown;
}

export function createHostProviderShareBoundary(sources: HostProviderShareBoundarySources) {
  const { services } = sources;
  const endpoints = new Map<Region, string>();
  const realm = (): Region | null => {
    const value = services.account.realm;
    return value === 'cn' || value === 'global' ? value : null;
  };
  const endpoint = () => {
    const region = realm();
    if (!region) return '';
    let url = endpoints.get(region);
    if (url === undefined) endpoints.set(region, url = readAuthEndpoints(region).deviceLinkApiBaseUrl ?? '');
    return url;
  };
  const selfDeviceId = () => services.currentDeviceId;
  const isAuthenticated = () => services.account.authenticated === true && realm() !== null && !!getActiveAppSession().dataOwnerId;

  const settingsFile = path.join(services.profileDir, DEVICE_LINK_SETTINGS_FILE);
  let inspected: { settings: HostShareBoundaryLink['settings']; version: string; value: readonly [boolean, boolean] } | undefined;
  const encryption = (): readonly [enabled: boolean, only: boolean] | null => {
    const settings = sources.deviceLink()?.settings;
    if (!settings) return null;
    const version = controlFileVersion(settingsFile);
    if (version !== undefined && inspected?.settings === settings && inspected.version === version) return inspected.value;
    const read = settings.inspectDeviceLinkSettings();
    if (read.status !== 'ready') return null;
    const value = [read.value.agentNetEnabled === true, read.value.agentNetOnlyEncrypted === true] as const;
    inspected = version !== undefined && controlFileVersion(settingsFile) === version ? { settings, version, value } : undefined;
    return value;
  };

  const boundary = createShareBoundary({
    edges: [
      onAppSessionInvalidated, onAppSessionCommitted, onAppSessionStable,
      listener => services.profileHolds.subscribe(listener),
      listener => {
        services.profileWritableListeners.add(listener);
        return () => services.profileWritableListeners.delete(listener);
      },
    ],
    login: {
      onChanged: listener => services.eventHub.subscribe(event => { if (event.type === 'auth_changed') listener(); }),
      facts: () => JSON.stringify([isAuthenticated(), realm(), endpoint(), selfDeviceId(), activeOwnerScopeKey(), getDataOwnerLifetime()]),
    },
    link: () => sources.deviceLink(),
    onLinkReplaced: listener => sources.onDeviceLinkReplaced(listener),
    desktopWrites: {
      onCommitted: listener => sources.onDesktopSettingsCommitted(listener),
      fileVersion: () => controlFileVersion(settingsFile),
      encryption: () => JSON.stringify(encryption()),
    },
    warn: (message, error) => { log.warn(message, { error: error instanceof Error ? error.message : String(error) }); },
  });

  const lists = {
    endpoint,
    authorityOwnerKey: () => JSON.stringify([getDataOwnerLifetime(), getActiveAppSession().dataOwnerId, realm(), endpoint(), selfDeviceId()]),
    ownerScopeKey: activeOwnerScopeKey,
    ownerLifetime: getDataOwnerLifetime,
    ownerPushStamp: getActiveDataOwnerPushStamp,
    shareOwnerKey: () => `${getActiveAppSession().mode}:${getActiveAppSession().dataOwnerId ?? 'none'}`,
    isAuthenticated,
    isBoundaryPending: isAppSessionBoundaryPending,
    isProfileHeld: () => services.inputQueue.isHeldForDesktop(),
    authRealm: (): Region => realm() ?? 'global',
    encryptedSharing: () => {
      const settings = encryption();
      return !settings || (settings[0] && settings[1]);
    },
    sharingPolicyGeneration: boundary.policyGeneration,
  };

  return {
    lifecycle: {
      connected: boundary.online,
      onBoundary: boundary.onBoundary,
      lists,
      owned: { selfDeviceId, profileHoldGeneration: () => services.inputQueue.profileHoldGeneration() },
    },
    relay: { online: boundary.online, onChanged: boundary.onRelayChanged },
    close: boundary.close,
  };
}

export type HostProviderShareBoundary = ReturnType<typeof createHostProviderShareBoundary>;
