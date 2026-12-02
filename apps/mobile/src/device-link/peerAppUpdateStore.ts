/**
 * peerAppUpdateStore —— 移动端按需探测并触发电脑端 Cindy 更新(与桌面 peerAppUpdate.ts 同协议同语义)。
 * -----------------------------------------------------------------------------------------------
 * - 非 dev 版本、在线可控的桌面版 Cindy 才探测。
 * - 不常驻轮询:仅在聚焦/手动刷新时按需探测一次(15s 冷却 + 单飞去重);老版本返回 CHANNEL_NOT_ALLOWED 时
 *   静默记为 unsupported,不展示更新入口。
 * - 触发更新前必须经用户二次确认;确认后状态保存在模块级 store,离开详情页返回列表仍可看到进度,
 *   后台下载/重启期间按有界间隔观察(downloading 3s×60 / relaunching 4s×5),账号切换时立即清空。
 */
import {
  DeviceLinkError,
  PEER_APP_UPDATE_CHANNEL,
  parsePeerAppUpdateInstallAccepted,
  parsePeerAppUpdateStatus,
  peerAppUpdateErrorCode,
  type DeviceView,
  type PeerAppUpdateErrorCode,
  type PeerAppUpdateRequest,
  type PeerAppUpdateStatus,
} from '@cindy/device-link';
import { isCindyApp } from '@cindy/maker-shared/device-list';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import type { DeviceLinkInvokeOptions } from './DeviceLinkContext';
import { isDesktopDevicePlatform } from './machineStatusPresentation';

export type PeerUpdateEntry =
  | { kind: 'checking' }
  | {
      kind: 'available';
      currentVersion: string;
      targetVersion: string;
      busy: boolean;
      platform?: string;
      ready: boolean;
    }
  | {
      kind: 'updating';
      phase: 'downloading' | 'relaunching';
      currentVersion: string;
      targetVersion: string;
    }
  | { kind: 'up-to-date'; currentVersion: string }
  | { kind: 'unsupported' }
  | { kind: 'unavailable' };

export interface PeerUpdateConfirmTarget {
  deviceId: string;
  deviceName: string;
  currentVersion: string;
  targetVersion: string;
  busy: boolean;
  platform?: string;
}

export type StartPeerUpdateResult =
  | { ok: true; state: 'downloading' | 'relaunching'; targetVersion: string }
  | { ok: false; code: PeerAppUpdateErrorCode | 'UNREACHABLE' };

export type PeerAppUpdateInvoker = <T = unknown>(
  deviceId: string,
  channel: string,
  args?: unknown[],
  opts?: DeviceLinkInvokeOptions,
) => Promise<T>;

const SEMVER_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const DEV_PRERELEASE_PATTERN = /(?:^|[.-])dev(?:[.-]|$)/i;

/** 非 dev / 非占位版本才展示与探测更新入口(与桌面端完全一致)。 */
export function isNonDevAppVersion(version: string | null | undefined): boolean {
  if (typeof version !== 'string') return false;
  const trimmed = version.trim();
  if (!trimmed || trimmed === '0.0.0' || trimmed.startsWith('0.0.0-')) return false;
  if (!SEMVER_PATTERN.test(trimmed)) return false;
  const dash = trimmed.indexOf('-');
  if (dash !== -1) {
    const prerelease = trimmed.slice(dash + 1).split('+')[0] ?? '';
    if (DEV_PRERELEASE_PATTERN.test(prerelease)) return false;
  }
  return true;
}

/** 该远端设备是否允许探测并触发电脑版 Cindy 更新。 */
export function canProbeMobilePeerUpdate(
  device: Pick<DeviceView, 'app' | 'appVersion' | 'online' | 'platform' | 'remoteControlEnabled' | 'isSelf'>,
  canOpen: boolean,
): boolean {
  return (
    canOpen
    && !device.isSelf
    && device.online
    && device.remoteControlEnabled
    && isCindyApp(device.app)
    && isDesktopDevicePlatform(device.platform)
    && isNonDevAppVersion(device.appVersion)
  );
}

export const PEER_UPDATE_PROBE_COOLDOWN_MS = 15_000;
const MAX_CONCURRENT_PROBES = 4;
const WATCH_DOWNLOAD_INTERVAL_MS = 3_000;
const WATCH_RELAUNCH_INTERVAL_MS = 4_000;
const MAX_DOWNLOAD_TICKS = 60;
const MAX_RELAUNCH_TICKS = 5;

interface Snapshot {
  entries: ReadonlyMap<string, PeerUpdateEntry>;
}

const entries = new Map<string, PeerUpdateEntry>();
const probedAt = new Map<string, number>();
const probing = new Map<string, Promise<PeerUpdateEntry>>();
/** 进行中的查询是按哪个上报版本发起的;版本变化时据此作废旧查询。 */
const probingVersion = new Map<string, string>();
const watchAbort = new Map<string, () => void>();

function dropInflightProbe(deviceId: string): void {
  probing.delete(deviceId);
  probingVersion.delete(deviceId);
}
let snapshot: Snapshot = { entries: new Map() };
const listeners = new Set<() => void>();

function publish(): void {
  snapshot = { entries: new Map(entries) };
  for (const listener of listeners) listener();
}

function setEntry(deviceId: string, entry: PeerUpdateEntry | null): void {
  if (entry) entries.set(deviceId, entry);
  else entries.delete(deviceId);
  publish();
}

function clearAllState(): void {
  for (const stop of watchAbort.values()) stop();
  watchAbort.clear();
  entries.clear();
  probedAt.clear();
  probing.clear();
  probingVersion.clear();
  publish();
}

subscribeMobileAuthOwner(() => {
  clearAllState();
});

export const peerAppUpdateStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  getSnapshot(): Snapshot {
    return snapshot;
  },
  resetForTests(): void {
    clearAllState();
  },
};

function entryFromStatus(status: PeerAppUpdateStatus): PeerUpdateEntry {
  switch (status.state) {
    case 'available':
    case 'ready':
      if (!status.targetVersion) return { kind: 'unavailable' };
      return {
        kind: 'available',
        currentVersion: status.currentVersion,
        targetVersion: status.targetVersion,
        busy: status.busy === true,
        platform: status.platform,
        ready: status.state === 'ready',
      };
    case 'downloading':
    case 'relaunching':
      if (!status.targetVersion) return { kind: 'unavailable' };
      return {
        kind: 'updating',
        phase: status.state,
        currentVersion: status.currentVersion,
        targetVersion: status.targetVersion,
      };
    case 'up-to-date':
      return { kind: 'up-to-date', currentVersion: status.currentVersion };
    case 'unsupported':
      return { kind: 'unsupported' };
    case 'failed':
      return { kind: 'unavailable' };
  }
}

function isUnsupportedChannelError(error: unknown): boolean {
  const code = error instanceof DeviceLinkError
    ? String(error.code)
    : (error as { code?: unknown } | null)?.code;
  return code === 'CHANNEL_NOT_ALLOWED' || code === 'UNSUPPORTED_CAPABILITY';
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : '';
}

async function askPeerUpdate(
  invoke: PeerAppUpdateInvoker,
  deviceId: string,
  request: PeerAppUpdateRequest,
): Promise<{ ok: true; result: unknown } | { ok: false; unsupported: boolean; message: string }> {
  try {
    const result = await invoke<unknown>(deviceId, PEER_APP_UPDATE_CHANNEL, [request], {
      background: true,
      noResultCache: true,
    });
    return { ok: true, result };
  } catch (error) {
    return {
      ok: false,
      unsupported: isUnsupportedChannelError(error),
      message: errorMessageOf(error),
    };
  }
}

/**
 * 设备上报的版本变化时校正缓存:正好升到目标版本 → 立即记为 up-to-date;
 * 变成其他版本(经别的途径更新或跳到更新的版本)→ 丢弃旧缓存并解除冷却,下一次 probe 重新查询。
 */
export function syncMobilePeerUpdateVersion(deviceId: string, observedVersion: string | null | undefined): void {
  const clean = typeof observedVersion === 'string' ? observedVersion.trim() : '';
  if (!clean) return;
  // 按另一个版本发起、尚未返回的查询结果可能是旧状态:作废它,后续查询重新发起,旧结果不写缓存。
  const inflightVersion = probingVersion.get(deviceId);
  if (probing.has(deviceId) && inflightVersion !== undefined && inflightVersion !== clean) {
    dropInflightProbe(deviceId);
  }
  const current = entries.get(deviceId);
  if (!current || !('currentVersion' in current) || current.currentVersion === clean) return;
  watchAbort.get(deviceId)?.();
  dropInflightProbe(deviceId);
  if ((current.kind === 'updating' || current.kind === 'available') && current.targetVersion === clean) {
    probedAt.set(deviceId, Date.now());
    setEntry(deviceId, { kind: 'up-to-date', currentVersion: clean });
    return;
  }
  probedAt.delete(deviceId);
  setEntry(deviceId, null);
}

export async function probeMobilePeerUpdate(
  invoke: PeerAppUpdateInvoker,
  deviceId: string,
  options: { force?: boolean; observedVersion?: string | null; now?: () => number } = {},
): Promise<PeerUpdateEntry> {
  const now = options.now ?? Date.now;
  syncMobilePeerUpdateVersion(deviceId, options.observedVersion);
  const existing = entries.get(deviceId);

  // 只有仍在跟踪的更新才跳过普通 probe;跟踪已结束(到达次数上限或首次 probe 就遇到下载中)
  // 的 updating 缓存照常查询,否则下载失败或下载完未安装时会一直卡在「更新中」。
  if (existing?.kind === 'updating' && watchAbort.has(deviceId) && !options.force) {
    return existing;
  }

  const last = probedAt.get(deviceId) ?? 0;
  if (!options.force && existing && existing.kind !== 'checking' && now() - last < PEER_UPDATE_PROBE_COOLDOWN_MS) {
    return existing;
  }

  const inflight = probing.get(deviceId);
  if (inflight) return inflight;

  const owner = getMobileAuthOwner();
  if (!existing) {
    setEntry(deviceId, { kind: 'checking' });
  }

  const req = askPeerUpdate(invoke, deviceId, { action: 'status' }).then((reply) => {
    const stillCurrent = probing.get(deviceId) === req;
    if (stillCurrent) dropInflightProbe(deviceId);
    if (!isMobileAuthOwnerCurrent(owner)) {
      return { kind: 'unavailable' } as PeerUpdateEntry;
    }
    // 已被版本变化作废(或被更新的查询取代):结果可能对应旧版本,不写缓存、不重置冷却。
    if (!stillCurrent) {
      return entries.get(deviceId) ?? ({ kind: 'unavailable' } as PeerUpdateEntry);
    }
    let next: PeerUpdateEntry;
    if (!reply.ok) {
      next = reply.unsupported ? { kind: 'unsupported' } : { kind: 'unavailable' };
    } else {
      const parsed = parsePeerAppUpdateStatus(reply.result);
      next = parsed ? entryFromStatus(parsed) : { kind: 'unavailable' };
    }
    if (entries.get(deviceId)?.kind === 'updating' && watchAbort.has(deviceId) && next.kind !== 'updating') {
      return entries.get(deviceId)!;
    }
    probedAt.set(deviceId, now());
    setEntry(deviceId, next);
    // 电脑端已在下载/重启(例如由另一台设备发起)而本机没有跟踪时,接上同一套有界跟踪。
    if (next.kind === 'updating' && !watchAbort.has(deviceId)) {
      watchUpdatingPeer(invoke, deviceId, next.targetVersion, next.phase, owner);
    }
    return next;
  });

  probing.set(deviceId, req);
  const observed = typeof options.observedVersion === 'string' ? options.observedVersion.trim() : '';
  if (observed) probingVersion.set(deviceId, observed);
  else probingVersion.delete(deviceId);
  return req;
}

export async function probeMobilePeerUpdates(
  invoke: PeerAppUpdateInvoker,
  targets: readonly { deviceId: string; observedVersion?: string | null }[],
  options: { force?: boolean; now?: () => number; shouldContinue?: () => boolean } = {},
): Promise<void> {
  if (targets.length === 0) return;
  // 整批固定在发起时的账号;页面失焦/切后台(shouldContinue=false)或换账号后不再领取剩余设备,
  // 已发出的请求照常结束。
  const owner = getMobileAuthOwner();
  const canContinue = () => isMobileAuthOwnerCurrent(owner) && (options.shouldContinue?.() ?? true);
  let cursor = 0;
  const workerCount = Math.min(MAX_CONCURRENT_PROBES, targets.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < targets.length && canContinue()) {
      const target = targets[cursor++];
      if (target) {
        await probeMobilePeerUpdate(invoke, target.deviceId, {
          force: options.force,
          observedVersion: target.observedVersion,
          now: options.now,
        });
      }
    }
  });
  await Promise.all(workers);
}

function watchUpdatingPeer(
  invoke: PeerAppUpdateInvoker,
  deviceId: string,
  expectedVersion: string,
  initialPhase: 'downloading' | 'relaunching',
  owner: MobileAuthOwnerGeneration,
  onBackgroundError?: (errorCode: string) => void,
): void {
  watchAbort.get(deviceId)?.();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let phase: 'downloading' | 'relaunching' = initialPhase;
  let ticks = 0;

  const stop = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    if (watchAbort.get(deviceId) === stop) watchAbort.delete(deviceId);
  };
  watchAbort.set(deviceId, stop);

  const schedule = () => {
    if (stopped || !isMobileAuthOwnerCurrent(owner)) {
      stop();
      return;
    }
    const maxTicks = phase === 'downloading' ? MAX_DOWNLOAD_TICKS : MAX_RELAUNCH_TICKS;
    if (ticks >= maxTicks) {
      // 跟踪次数用完仍没有终态(例如下载卡住):设备一直在线时不会再有别的查询触发,
      // 留着 updating 会一直显示「更新中」。丢掉缓存并解除冷却,下一次查询重新取状态。
      stop();
      probedAt.delete(deviceId);
      if (entries.get(deviceId)?.kind === 'updating') setEntry(deviceId, null);
      return;
    }
    const delay = phase === 'downloading' ? WATCH_DOWNLOAD_INTERVAL_MS : WATCH_RELAUNCH_INTERVAL_MS;
    timer = setTimeout(async () => {
      timer = null;
      if (stopped || !isMobileAuthOwnerCurrent(owner)) {
        stop();
        return;
      }
      ticks += 1;
      const reply = await askPeerUpdate(invoke, deviceId, { action: 'status' });
      if (stopped || !isMobileAuthOwnerCurrent(owner)) {
        stop();
        return;
      }
      if (!reply.ok) {
        // relaunching 期间断开属于预期行为(目标电脑正在重启);停止轮询,待重连后版本号同步。
        if (phase === 'relaunching') {
          stop();
          return;
        }
        schedule();
        return;
      }
      const status = parsePeerAppUpdateStatus(reply.result);
      if (!status) {
        schedule();
        return;
      }
      const next = entryFromStatus(status);
      if (status.state === 'downloading' || status.state === 'relaunching') {
        if (status.state === 'relaunching' && phase !== 'relaunching') {
          phase = 'relaunching';
          ticks = 0;
        }
        // 缺少 targetVersion 时 next 退化为 unavailable；保留已知 updating 状态等下一轮轮询。
        if (next.kind === 'updating') {
          setEntry(deviceId, next);
        }
        schedule();
        return;
      }
      probedAt.set(deviceId, Date.now());
      setEntry(deviceId, next);
      stop();
      // 终态失败由 status.errorCode 表示;lastErrorCode 只是附在正常状态上的近期后台失败。
      const failureCode = status.state === 'failed'
        ? status.errorCode ?? status.lastErrorCode ?? 'PEER_APP_UPDATE_FAILED'
        : status.lastErrorCode;
      if (failureCode && status.currentVersion !== expectedVersion) {
        onBackgroundError?.(failureCode);
      }
    }, delay);
  };

  schedule();
}

/**
 * 失败原因是确认框里的目标版本已过期(版本变了或已无可装更新)。
 * startMobilePeerUpdate 已强制重新探测,调用方应关闭旧确认框,而不是让用户原样重试旧版本。
 */
export function isStalePeerUpdateTarget(result: Extract<StartPeerUpdateResult, { ok: false }>): boolean {
  return result.code === 'PEER_APP_UPDATE_VERSION_CHANGED' || result.code === 'PEER_APP_UPDATE_NO_UPDATE';
}

/** 二次确认后触发目标电脑的 Cindy 内置更新。 */
export async function startMobilePeerUpdate(
  invoke: PeerAppUpdateInvoker,
  deviceId: string,
  expectedVersion: string,
  currentVersion: string,
  onBackgroundError?: (errorCode: string) => void,
): Promise<StartPeerUpdateResult> {
  const owner = getMobileAuthOwner();
  const reply = await askPeerUpdate(invoke, deviceId, { action: 'install', expectedVersion });
  if (!isMobileAuthOwnerCurrent(owner)) {
    return { ok: false, code: 'UNREACHABLE' };
  }
  if (!reply.ok) {
    const code = peerAppUpdateErrorCode(reply.message);
    if (code === 'PEER_APP_UPDATE_VERSION_CHANGED' || code === 'PEER_APP_UPDATE_NO_UPDATE') {
      // 目标版本已过期:作废可能还在途的旧查询,确保恢复探测发出新请求而不是复用旧 Promise。
      dropInflightProbe(deviceId);
      void probeMobilePeerUpdate(invoke, deviceId, { force: true });
    }
    return { ok: false, code: code ?? 'UNREACHABLE' };
  }
  const accepted = parsePeerAppUpdateInstallAccepted(reply.result);
  if (!accepted) return { ok: false, code: 'UNREACHABLE' };

  dropInflightProbe(deviceId);
  setEntry(deviceId, {
    kind: 'updating',
    phase: accepted.state,
    currentVersion,
    targetVersion: accepted.targetVersion,
  });
  watchUpdatingPeer(invoke, deviceId, accepted.targetVersion, accepted.state, owner, onBackgroundError);
  return { ok: true, state: accepted.state, targetVersion: accepted.targetVersion };
}
