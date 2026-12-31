import type { HostReceivedShareAccess, HostShareAccess, HostShareDirectoryAccess } from './providerShareAccessCore.js';

type Unsubscribe = () => void;

export const PROVIDER_GUEST_CATALOG_SOURCE_NOTES = {
  borrowed: '目录复用分享运行时：每次操作开头取一次当时代次的已收分享和分享目录视图，此后都读这份视图；代次一换，视图抛 PRECONDITION_FAILED，state() 返回 unavailable，目录据此拒绝。',
  lifetime: '借用的运行时由分享生命周期启停：目录的 start/close 和文档退役只改目录自己的在用状态，不启动、不停止、不额外轮询借来的实例。',
  noFallback: '借用时没有当前代次（视图或目录为 null）一律拒绝，不回退到自建已收分享、自带设备链路或通用 invokeShare。',
  resume: '借用时目录从未在用转为在用，只有借来的视图尚未确认才补一次 refresh；已确认就直接读。',
} as const;

export type ProviderGuestCatalogSharedRuntime = Pick<HostShareAccess, 'receivedShares' | 'shareDirectory' | 'onReceivedChanged'>;

export interface GuestCatalogShares {
  state(): ReturnType<HostReceivedShareAccess['state']>;
  list: HostReceivedShareAccess['list'];
  accessEpoch(shareId: string): number;
  snapshot: HostReceivedShareAccess['snapshot'];
  requests(): ReturnType<HostReceivedShareAccess['requests']>;
  reads(): ReturnType<HostReceivedShareAccess['reads']>;
  refresh(reason: string): Promise<void>;
}

export interface GuestCatalogSource {
  readonly borrowed: boolean;
  shares(): GuestCatalogShares | null;
  directory(): HostShareDirectoryAccess | null;
  onChanged(listener: () => void): Unsubscribe;
  resume(shares: GuestCatalogShares): Promise<void>;
  active(shares: GuestCatalogShares | null, running: boolean): boolean;
  start(): void;
  stop(): void;
}

export interface OwnedGuestCatalogParts {
  shares: GuestCatalogShares;
  directory: HostShareDirectoryAccess | null;
  onChanged(listener: () => void): Unsubscribe;
  start(): void;
  stop(): void;
}

export function ownGuestCatalogSource(parts: OwnedGuestCatalogParts): GuestCatalogSource {
  return {
    borrowed: false,
    shares: () => parts.shares,
    directory: () => parts.directory,
    onChanged: listener => parts.onChanged(listener),
    resume: shares => shares.refresh('resume'),
    active: shares => shares?.snapshot().active === true,
    start: () => parts.start(),
    stop: () => parts.stop(),
  };
}

function pinShares(view: HostReceivedShareAccess): GuestCatalogShares {
  return {
    state: () => view.state(),
    list: view.list,
    accessEpoch: shareId => view.accessEpoch(shareId),
    snapshot: recovery => view.snapshot(recovery),
    requests: () => view.requests(),
    reads: () => view.reads(),
    refresh: reason => view.requests().refresh(reason),
  };
}

export function borrowGuestCatalogSource(shared: ProviderGuestCatalogSharedRuntime): GuestCatalogSource {
  return {
    borrowed: true,
    shares() {
      const view = shared.receivedShares();
      return view ? pinShares(view) : null;
    },
    directory: () => shared.shareDirectory(),
    onChanged: listener => shared.onReceivedChanged(listener),
    async resume(shares) {
      if (shares.state() !== 'confirmed') await shares.refresh('resume');
    },
    active: (shares, running) => running && shares?.snapshot().active === true,
    start() {},
    stop() {},
  };
}
