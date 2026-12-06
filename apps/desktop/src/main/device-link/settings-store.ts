import type { withAvailabilityPolicyMutation } from './providerShareAvailabilityPolicy.js';
/**
 * device-link-settings-store —— 跨设备远程控制的 main 端持久化设置。
 *
 * 文件: <userData>/device-link-settings.json
 *
 * 字段:
 *  - remoteControlEnabled: 「允许同账号设备控制本机」全局开关,默认 false(授权语义:
 *    开关打开即授权,同账号设备无需逐次批准;详见 device-link 设计稿)
 *  - revokedControllers: 逐设备访问黑名单(被撤销访问权限的控制端 deviceId 列表)。
 *    全局开着时,名单内的设备单独被挡;持久化,被控端重启 / 离线后仍生效(恢复才解除)。
 *  - disabledControlDeviceIds: 本机不再主动控制的目标设备 deviceId 列表。它只影响本机
 *    控制其它设备的镜像 / 入口,不改变对方的被控授权。
 *  - lastKnownDeviceNames: 本机最后一次看见的有效设备名缓存。relay 离线后 Redis presence
 *    消失,DB 里只有用户手动重命名 name;未重命名设备会回落 unknown/no,这里用于本地补齐展示名。
 *
 * 模式对齐 maker-host/collaboration-settings-store.ts:同步 IO + tmp+rename 原子写 + 内存缓存。
 *
 * 多实例语义:多个实例共享同一 userData 时本文件也是共享的(device-link 单持有者
 * 仲裁场景,见 ./ownership.ts)。缓存按文件 mtime 失效——任何实例写入后,其它实例
 * 下一次 read 会检测到 mtime 变化并从盘上重载,保证被动实例改的授权(允许被控开关 /
 * 撤销控制端)能被持有 relay 连接的实例看到;持有者对变化的响应轮询在 index.ts。
 * 分享准入可显式复用最长 60 秒的文件检查窗口；普通读取与锁内写入仍即时检查。
 */

import type { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

import { createLogger } from '../logger';
import { isPreservingUnreadableSettingsFilesByDefault } from '../maker-host/override-settings-file.js';

import { inspectSettingsFile, isSettingBoolean, isSettingStringList, isSettingsObject, validateOptionalSettingsFields } from '../maker-host/settings-inspection.js';

export interface DeviceLinkSettings {
  /** Device-local Agent-Net preference; defaults to true when absent. */
  agentNetEnabled?: boolean;
  agentNetOnlyEncrypted?: boolean;
  /** 同账号另一台电脑最近一次远程打开 / 关闭 Agent-Net(开关下面写「由谁在几点」);本机再改后清除。 */
  agentNetChangedBy?: { deviceId: string; deviceName: string; at: number; enabled: boolean } | null;
  /** 远程打开 Agent-Net 后等待确认的那一次;没确认前由被切的电脑自己兜底退回(agentNetRemoteSwitch.ts)。 */
  agentNetPendingSwitch?: { switchId: string; controllerId: string; previous: boolean; deadlineAt: number; pid: number; restoring?: boolean } | null;
  /**
   * 开关是因为这台电脑在账号里被移除过才自动关掉的（selfHostedRelayRuntime.ts，2026-11-26）；远程连接页据此提示重新打开即可重新加入，
   * 开关再变就清掉。只在为真时出现，旧文件与默认值的形状不变。
   */
  agentNetRemoved?: boolean;
  /** Full desktop viewing/input is a separate, local opt-in. */
  remoteDesktopEnabled: boolean;
  /** Interactive remote terminal (CLI) over Device Link is a separate, local opt-in (default false). */
  remoteTerminalEnabled?: boolean;
  remoteControlEnabled: boolean;
  /**
   * 「保持电脑唤醒」:开启后 main 用 powerSaveBlocker('prevent-app-suspension')
   * 阻止系统休眠(后台 agent 持续运行),但允许显示器熄屏 / 锁屏。默认 false。
   * 本机本地偏好,与被控授权无关。
   */
  keepAwake: boolean;
  /**
   * 「允许同账号设备远程休眠/重启本机」:默认关闭（省略或 false），防止意外断电或中断任务。
   * 仅由本机用户在设置中显式开启；唤醒（WOL）始终无需此开关。
   */
  remotePowerControlEnabled?: boolean;
  /**
   * 获本机显式授权接收原始 WOL 网卡档案（MAC/私网子网）的同账号代理设备 ID 映射：
   * 按账号哈希（hashWolAccountScope）隔离，绑定到账号与已认证设备身份（而非客户端自报 platform）；
   * 默认空（fail-closed）；为空时省略。
   */
  wolTrustedProxyDeviceIdsByAccount?: Record<string, string[]>;
  /** 被撤销访问权限的控制端 deviceId 列表(逐设备黑名单)。 */
  revokedControllers: string[];
  /** 本机主动关闭控制的目标设备 deviceId 列表(控制端本地偏好)。 */
  disabledControlDeviceIds: string[];
  /** deviceId → last known non-placeholder display name, local-only cache. */
  lastKnownDeviceNames: Record<string, string>;
  /** 逐设备的 Agent-Net 选路偏好覆盖（仅存非 auto 的手动选择；缺省或空时省略，保持旧文件形状不变）。 */
  peerPathPreferences?: Record<string, 'direct' | 'relay'>;
  /**
   * 「允许我的其他设备 SSH 到这台电脑」的本机选择（ssh-access/sshAccessTargetCore.ts）。只存用户明确的选择；缺省时
   * 跟随默认（Cindy 云电脑开、其它电脑关），恢复默认即删除。登录时不写入。
   */
  sshAccessEnabled?: boolean;
  /**
   * 跨实例全局远控撤销版本：在共享写锁内每次把 `remoteControlEnabled` 从 true 切到 false 时递增，
   * 使未观测到中间关闭快照的连接持有者实例也能识别“先关后开”并使旧授权失效。为 0 时省略。
   */
  remoteControlRevocationVersion?: number;
  /**
   * 逐设备撤销版本号的全局单调分配器：每次撤销控制端都分配严格更大的新序号，
   * 即使该设备此前曾因容量裁剪被淘汰也不会复用旧版本。为 0 时省略。
   */
  controllerRevocationSeq?: number;
  /**
   * 逐设备撤销历史裁剪水位：淘汰最旧记录时推进到被淘汰的最大版本号；
   * 未在 `controllerRevocationVersions` 中记录的设备按此水位计算有效版本，
   * 使裁剪前无法再逐一核验的旧授权自动 fail-closed 失效。为 0 时省略。
   */
  controllerRevocationFloor?: number;
  /**
   * 跨实例逐设备撤销版本（deviceId -> 由 `controllerRevocationSeq` 分配的单调递增版本号）：
   * 在共享写锁内每次把某设备加入 `revokedControllers` 时更新，并在恢复授权后保留。为空时省略。
   */
  controllerRevocationVersions?: Record<string, number>;
}

const DEFAULT_MAX_CONTROLLER_REVOCATION_VERSIONS = 4096;

/**
 * Computes the effective monotonic revocation version for a controller:
 * either its explicit persisted version, or the compaction floor when older
 * per-device history has been pruned (conservatively fencing pre-compaction grants).
 */
export function effectiveControllerRevocationVersion(
  settings: Pick<DeviceLinkSettings, 'controllerRevocationVersions' | 'controllerRevocationFloor'>,
  deviceId: string,
): number {
  if (!deviceId) return 0;
  return settings.controllerRevocationVersions?.[deviceId] ?? settings.controllerRevocationFloor ?? 0;
}

export interface DeviceLinkSettingsStorePorts {
getUserDataDir: () => string;
withAvailabilityPolicyMutation: typeof withAvailabilityPolicyMutation;
/** Optional cap on persisted per-controller revocation entries (defaults to 4096; override in tests). */
maxControllerRevocationVersions?: number;
}
export function createDeviceLinkSettingsStore(ports: DeviceLinkSettingsStorePorts) {
const { getUserDataDir, withAvailabilityPolicyMutation } = ports;
const maxControllerRevocationVersions =
  typeof ports.maxControllerRevocationVersions === 'number' &&
  Number.isSafeInteger(ports.maxControllerRevocationVersions) &&
  ports.maxControllerRevocationVersions >= 1
    ? ports.maxControllerRevocationVersions
    : DEFAULT_MAX_CONTROLLER_REVOCATION_VERSIONS;


const log = createLogger('device-link-settings');

/** 只读持久偏好，不探测设备、relay、powerSaveBlocker 或系统授权。 */
function inspectDeviceLinkSettings() {
  return inspectSettingsFile({ filePath: settingsFilePath, defaults: DEFAULTS, normalize, savedSource: 'unknown',
    validate: (raw) => validateOptionalSettingsFields(raw, {
      remoteDesktopEnabled: isSettingBoolean, remoteTerminalEnabled: isSettingBoolean, remoteControlEnabled: isSettingBoolean, keepAwake: isSettingBoolean,
      remotePowerControlEnabled: isSettingBoolean,
      wolTrustedProxyDeviceIdsByAccount: (value) =>
        isSettingsObject(value) && Object.values(value).every((list) => isSettingStringList(list)),
      sshAccessEnabled: isSettingBoolean,
      revokedControllers: isSettingStringList, disabledControlDeviceIds: isSettingStringList,
      lastKnownDeviceNames: (value) => isSettingsObject(value) && Object.values(value).every((name) => typeof name === 'string'),
      remoteControlRevocationVersion: (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
      controllerRevocationSeq: (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
      controllerRevocationFloor: (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
      controllerRevocationVersions: (value) =>
        isSettingsObject(value) &&
        Object.values(value).every((v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0),
    }),
  });
}

const DEFAULTS: DeviceLinkSettings = {
  agentNetEnabled: true,
  agentNetOnlyEncrypted: false,
  remoteDesktopEnabled: false,
  remoteTerminalEnabled: false,
  remoteControlEnabled: false,
  keepAwake: false,
  revokedControllers: [],
  disabledControlDeviceIds: [],
  lastKnownDeviceNames: {},
};

function settingsFilePath(): string {
  return path.join(getUserDataDir(), 'device-link-settings.json');
}

function normalize(raw: unknown): DeviceLinkSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  const {
    seq: controllerRevocationSeq,
    floor: controllerRevocationFloor,
    versions: controllerRevocationVersions,
  } = normalizeControllerRevocationState(
    r.controllerRevocationSeq,
    r.controllerRevocationFloor,
    r.controllerRevocationVersions,
  );
  return {
    agentNetEnabled: r.agentNetEnabled !== false,
    agentNetOnlyEncrypted: r.agentNetOnlyEncrypted === true,
    // 远程切换的两条记录只在发生过时出现，旧文件与默认值的形状不变。
    ...optional('agentNetChangedBy', normalizeAgentNetChange(r.agentNetChangedBy)),
    ...optional('agentNetPendingSwitch', normalizeAgentNetPendingSwitch(r.agentNetPendingSwitch)),
    ...(r.agentNetRemoved === true ? { agentNetRemoved: true } : {}),
    remoteDesktopEnabled: r.remoteDesktopEnabled === true,
    remoteTerminalEnabled: r.remoteTerminalEnabled === true,
    remoteControlEnabled: r.remoteControlEnabled === true,
    keepAwake: r.keepAwake === true,
    ...(r.remotePowerControlEnabled === true ? { remotePowerControlEnabled: true } : {}),
    ...optional('wolTrustedProxyDeviceIdsByAccount', normalizeAccountScopedDeviceIdLists(r.wolTrustedProxyDeviceIdsByAccount)),
    revokedControllers: Array.isArray(r.revokedControllers)
      ? r.revokedControllers.filter((x): x is string => typeof x === 'string')
      : [],
    disabledControlDeviceIds: normalizeStringList(r.disabledControlDeviceIds),
    lastKnownDeviceNames: normalizeDeviceNameMap(r.lastKnownDeviceNames),
    ...optional('peerPathPreferences', normalizePeerPathPreferences(r.peerPathPreferences)),
    ...(typeof r.sshAccessEnabled === 'boolean' ? { sshAccessEnabled: r.sshAccessEnabled } : {}),
    ...optional('remoteControlRevocationVersion', normalizeRevocationVersion(r.remoteControlRevocationVersion)),
    ...optional('controllerRevocationSeq', controllerRevocationSeq),
    ...optional('controllerRevocationFloor', controllerRevocationFloor),
    ...optional('controllerRevocationVersions', controllerRevocationVersions),
  };
}

function optional<
  K extends
    | 'agentNetChangedBy'
    | 'agentNetPendingSwitch'
    | 'peerPathPreferences'
    | 'wolTrustedProxyDeviceIdsByAccount'
    | 'remoteControlRevocationVersion'
    | 'controllerRevocationSeq'
    | 'controllerRevocationFloor'
    | 'controllerRevocationVersions',
>(key: K, value: DeviceLinkSettings[K]): Partial<Pick<DeviceLinkSettings, K>> {
  return value ? { [key]: value } as Partial<Pick<DeviceLinkSettings, K>> : {};
}

function normalizeAccountScopedDeviceIdLists(raw: unknown): Record<string, string[]> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string[]> = {};
  let count = 0;
  for (const [accountHash, list] of Object.entries(raw as Record<string, unknown>)) {
    const key = accountHash.trim();
    if (!key) continue;
    const normalized = normalizeStringList(list);
    if (normalized.length === 0) continue;
    out[key] = normalized;
    count += 1;
    if (count >= 64) break;
  }
  return count > 0 ? out : undefined;
}

function normalizeRevocationVersion(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) return undefined;
  return raw;
}

function normalizeControllerRevocationState(
  rawSeq: unknown,
  rawFloor: unknown,
  rawVersions: unknown,
): {
  seq: number | undefined;
  floor: number | undefined;
  versions: Record<string, number> | undefined;
} {
  let floor = normalizeRevocationVersion(rawFloor) ?? 0;
  const entries: Array<[string, number]> = [];
  if (rawVersions && typeof rawVersions === 'object' && !Array.isArray(rawVersions)) {
    for (const [deviceId, version] of Object.entries(rawVersions as Record<string, unknown>)) {
      if (!deviceId || typeof version !== 'number' || !Number.isSafeInteger(version) || version <= 0) continue;
      entries.push([deviceId, version]);
    }
  }
  entries.sort((a, b) => a[1] - b[1]);
  while (entries.length > maxControllerRevocationVersions) {
    const [, evictedVersion] = entries.shift()!;
    if (evictedVersion > floor) floor = evictedVersion;
  }
  let maxVersion = floor;
  const out = new Map<string, number>();
  for (const [deviceId, version] of entries) {
    if (version > maxVersion) maxVersion = version;
    out.set(deviceId, version);
  }
  const seq = Math.max(normalizeRevocationVersion(rawSeq) ?? 0, maxVersion);
  return {
    seq: seq > 0 ? seq : undefined,
    floor: floor > 0 ? floor : undefined,
    versions: out.size > 0 ? Object.fromEntries(out) : undefined,
  };
}

function normalizePeerPathPreferences(raw: unknown): Record<string, 'direct' | 'relay'> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, 'direct' | 'relay'> = {};
  let count = 0;
  for (const [deviceId, pref] of Object.entries(raw as Record<string, unknown>)) {
    const trimmed = deviceId.trim();
    if (!trimmed || (pref !== 'direct' && pref !== 'relay')) continue;
    out[trimmed] = pref;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

function normalizeAgentNetChange(raw: unknown): DeviceLinkSettings['agentNetChangedBy'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.deviceId !== 'string' || typeof r.deviceName !== 'string' || typeof r.at !== 'number' || typeof r.enabled !== 'boolean') return null;
  return { deviceId: r.deviceId, deviceName: r.deviceName.slice(0, 120), at: r.at, enabled: r.enabled };
}

function normalizeAgentNetPendingSwitch(raw: unknown): DeviceLinkSettings['agentNetPendingSwitch'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.switchId !== 'string' || typeof r.controllerId !== 'string' || typeof r.previous !== 'boolean'
    || typeof r.deadlineAt !== 'number' || typeof r.pid !== 'number') return null;
  return { switchId: r.switchId, controllerId: r.controllerId, previous: r.previous, deadlineAt: r.deadlineAt, pid: r.pid,
    ...(r.restoring === true ? { restoring: true } : {}) };
}

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeDeviceNameMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [deviceId, name] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof name !== 'string') continue;
    const normalizedName = normalizeCachedDeviceName(name);
    if (!deviceId.trim() || !normalizedName) continue;
    out[deviceId] = normalizedName;
  }
  return out;
}

let cached: DeviceLinkSettings | null = null;
/** Identity also detects atomic replacements whose mtime was preserved. Missing is null. */
let cachedIdentity: string | null = null;
let cachedPath: string | null = null;
let lastCheckedAt = -Infinity;
/**
 * Writes require a readable baseline after a filesystem failure or when the Host preserves
 * malformed JSON. Both cases use fail-closed defaults while the file is unreadable.
 */
let cachedUnreadable = false;
const READ_RETRY_DELAY_MS = 1_000;
let retryReadAt = 0;

function statFileIdentity(file: string): string | null {
  try {
    const stat = fs.statSync(file);
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Share admission may reuse a bounded file check; other readers and writers stay fresh. */
function readDeviceLinkSettings(forceRead = false, maxAgeMs = 0): DeviceLinkSettings {
  const file = settingsFilePath();
  if (cachedPath !== file) {
    cached = null;
    cachedIdentity = null;
    cachedUnreadable = false;
    retryReadAt = 0;
    cachedPath = file;
  }
  if (!forceRead && retryReadAt !== 0 && performance.now() < retryReadAt) return { ...DEFAULTS };
  const at = performance.now();
  if (!forceRead && cached && cachedPath === file && Number.isFinite(maxAgeMs)
    && at >= lastCheckedAt && at - lastCheckedAt < maxAgeMs) return cached;
  lastCheckedAt = at;
  let identity: string | null;
  let contents: string | undefined;
  try {
    identity = statFileIdentity(file);
    if (!forceRead && cached && identity === cachedIdentity) return cached;
    if (identity !== null) contents = fs.readFileSync(file, 'utf-8');
  } catch (error) {
    // An I/O error does not tell us whether the file is valid. Keep it intact, drop the
    // old grant, and let the next eligible read retry even if the mtime hasn't changed.
    const now = performance.now();
    if (now >= retryReadAt) {
      log.warn('device-link-settings.json read failed → falling back to defaults', {
        error: error instanceof Error ? error.message : String(error),
        path: file,
      });
      retryReadAt = now + READ_RETRY_DELAY_MS;
    }
    cached = null;
    cachedUnreadable = true;
    return { ...DEFAULTS };
  }
  retryReadAt = 0;
  try {
    if (contents !== undefined) {
      cached = normalize(JSON.parse(contents));
      cachedIdentity = identity;
      cachedUnreadable = false;
      return cached;
    }
  } catch (err) {
    log.warn('device-link-settings.json read failed → falling back to defaults', {
      error: err instanceof Error ? err.message : String(err),
      path: file,
    });
    if (isPreservingUnreadableSettingsFilesByDefault()) {
      cached = { ...DEFAULTS };
      cachedIdentity = identity;
      cachedUnreadable = true;
      return cached;
    }
    try { fs.unlinkSync(file); } catch { /* no-op */ }
  }
  cached = { ...DEFAULTS };
  cachedIdentity = null;
  cachedUnreadable = false;
  return cached;
}

// ── 跨进程写互斥(共享 userData 多实例)────────────────────────────────────────
//
// 写入是整文件替换(read-modify-write):没有互斥时,两个实例读到同一基线后
// 先后 rename,后者会把前者的改动整文件覆盖掉,丢失静默发生。这里用 O_EXCL
// 锁文件做真正的跨进程互斥:锁内完成 read-merge-write-rename(临界区全同步,
// 进程内不可分割)。锁等待是异步 setTimeout(不阻塞主进程 event loop),同进程
// 写者经 writeChain 先排队;持有者崩溃留下的陈旧锁按 mtime 阈值回收。

/**
 * 锁文件 mtime 超过该阈值视为持有者崩溃遗留,直接回收。临界区(一次小 JSON 的
 * read + write + rename)正常是 µs 级,取 10s 意味着只有持有者在单次 fs op 上
 * 停顿超过 10s(机器已处于病态)才可能被误判 —— 阈值刻意远大于任何可信的
 * AV 扫描 / 磁盘抖动 / GC 停顿,以保证"慢但活着的持有者"不会被回收破坏互斥。
 * 代价是崩溃遗留的锁最长挡写 10s:写操作是低频用户动作,可接受。
 */
const LOCK_STALE_MS = 10_000;
/**
 * 锁等待上限。必须 > LOCK_STALE_MS:活着的持有者会在期限内释放,死的会被陈旧
 * 回收 —— 两种情况在本上限内都能拿到锁。仍拿不到(fs 持续报错等病态情况)则
 * **失败抛错**,绝不做无锁写:无锁的整文件写会与真正的持有者互踩,静默丢授权
 * 比显式失败更糟。等待是异步 setTimeout,不阻塞主进程 event loop。
 */
const LOCK_WAIT_MS = 12_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
}

/** 获取写锁;成功返回释放函数,超时返回 null(调用方失败抛错,不做无锁写) */
async function acquireWriteLock(file: string): Promise<(() => void) | null> {
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    // 期限判定必须在环顶:open / stat 双双持续抛错(fs mock 不全、EPERM 等病态
    // 情况)时,任何 continue 路径都不能绕过它,否则退化成无限热自旋。
    if (Date.now() >= deadline) return null;
    try {
      const fd = fs.openSync(lock, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => {
        try {
          fs.unlinkSync(lock);
        } catch {
          /* no-op:已被陈旧回收也无妨 */
        }
      };
    } catch {
      /* 已被占用或 fs 异常:走下方陈旧检查 + 等待 */
    }
    try {
      const st = fs.statSync(lock);
      if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
        // 持有者崩溃遗留:回收后立刻重试(多个等待者并发 unlink 也安全,'wx' 保证只有一个建成)
        try {
          fs.unlinkSync(lock);
        } catch {
          /* no-op */
        }
        continue;
      }
    } catch {
      /* 锁刚被释放(下轮直接抢)或 stat 异常(不可热自旋):都小睡后重试 */
    }
    await sleep(25);
  }
}

/** 进程内写序列化:异步 acquire 之间可能交错,同进程写者先排队再抢跨进程锁 */
let writeChain: Promise<unknown> = Promise.resolve();
const settingsChangeListeners = new Set<(key: keyof DeviceLinkSettings) => void>();
function onDeviceLinkSettingChanged(listener: (key: keyof DeviceLinkSettings) => void): () => void {
  settingsChangeListeners.add(listener);
  return () => { settingsChangeListeners.delete(listener); };
}

/**
 * 锁内单次写:取盘上最新基线 → 在最新值上跑 updater → 整文件写回。
 * updater 必须在这里(拿到锁 / 每轮重试后)执行,不能由调用方在锁外预计算整值:
 * 数组 / map 类 key 的预计算值基于旧读,锁只能序列化写入顺序,救不回"第二个
 * 写者用旧数组整体覆盖第一个写者刚加进去的元素"。返回本次实际写入的值。
 */
function writeMergedOnce<K extends keyof DeviceLinkSettings>(
  file: string,
  key: K,
  updater: (current: DeviceLinkSettings[K]) => DeviceLinkSettings[K],
  tag: string,
): DeviceLinkSettings[K] {
  // 强制丢缓存取盘上最新基线(mtime 粒度粗时缓存可能骗过 read)
  const current = readDeviceLinkSettings(true);
  if (cachedUnreadable) throw new Error('device-link settings file is unreadable; refusing to overwrite it');
  const nextValue = updater(current[key]);
  const next: DeviceLinkSettings = { ...current, [key]: nextValue };
  if (key === 'remoteControlEnabled') {
    if (current.remoteControlEnabled && nextValue === false) {
      next.remoteControlRevocationVersion = (current.remoteControlRevocationVersion ?? 0) + 1;
    }
  } else if (key === 'revokedControllers') {
    const prevRevoked = new Set(current.revokedControllers);
    const nextRevoked = Array.isArray(nextValue)
      ? nextValue.filter((x): x is string => typeof x === 'string')
      : [];
    const added = [...new Set(nextRevoked)].filter((id) => id && !prevRevoked.has(id));
    if (added.length > 0) {
      const sortedExisting = Object.entries(current.controllerRevocationVersions ?? {}).sort(
        (a, b) => a[1] - b[1],
      );
      const versions = new Map<string, number>(sortedExisting);
      let floor = current.controllerRevocationFloor ?? 0;
      let seq = Math.max(current.controllerRevocationSeq ?? 0, floor);
      for (const v of versions.values()) {
        if (v > seq) seq = v;
      }
      for (const deviceId of added) {
        seq += 1;
        versions.delete(deviceId);
        while (versions.size >= maxControllerRevocationVersions) {
          const [evictedId, evictedVersion] = versions.entries().next().value!;
          versions.delete(evictedId);
          if (evictedVersion > floor) floor = evictedVersion;
        }
        versions.set(deviceId, seq);
      }
      next.controllerRevocationSeq = seq;
      if (floor > 0) next.controllerRevocationFloor = floor;
      if (versions.size > 0) {
        next.controllerRevocationVersions = Object.fromEntries(versions);
      }
    }
  }
  const tmp = `${file}.${process.pid}.${tag}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf-8');
  fs.renameSync(tmp, file);
  // 不把 next 记入缓存:rename 与下一次 stat 之间理论上仍可能被替换(锁外读者),
  // 直接失效缓存,下一次 read 从盘上重载。
  cached = null;
  cachedIdentity = null;
  return nextValue;
}

/**
 * 以 updater 形式更新某个 key:updater 在写锁内基于盘上最新值执行。
 * 数组 / map 类 key(revokedControllers / disabledControlDeviceIds /
 * lastKnownDeviceNames)的增删改**必须**走本函数,不要在锁外算好整值再
 * writeDeviceLinkSetting(见 writeMergedOnce 注释)。返回最终写入的值。
 */
function updateDeviceLinkSetting<K extends keyof DeviceLinkSettings>(
  key: K,
  updater: (current: DeviceLinkSettings[K]) => DeviceLinkSettings[K],
): Promise<DeviceLinkSettings[K]> {
  // 同进程写者先排队(异步 acquire 之间会交错),队内再抢跨进程锁
  const write = async () => {
    const file = settingsFilePath();
    const unlock = await acquireWriteLock(file);
    if (!unlock) {
      // 等待上限内活持有者必已释放、死持有者必已可陈旧回收,走到这里只剩 fs
      // 持续报错等病态情况。显式失败(调用方 IPC 会把错误如实带给 UI),不做
      // 无锁写:无锁整文件写会与真正持有者互踩,静默丢授权比显式失败更糟。
      log.error('device-link settings write lock unavailable, refusing unlocked write', { key });
      throw new Error(`device-link settings write lock unavailable (key=${String(key)})`);
    }
    let written: DeviceLinkSettings[K];
    try {
      // 临界区保持全同步(无 await):进程内不可分割,跨进程由锁保护
      written = writeMergedOnce(file, key, updater, 'locked');
    } finally {
      unlock();
    }
    log.info('device-link setting written', { key, value: written });
    for (const listener of settingsChangeListeners) {
      try { listener(key); }
      catch (error) { log.warn('device-link setting listener failed', { error: String(error) }); }
    }
    return written;
  };
  const task = writeChain.then(() => ['remoteControlEnabled', 'disabledControlDeviceIds', 'revokedControllers', 'wolTrustedProxyDeviceIdsByAccount'].includes(key)
    ? withAvailabilityPolicyMutation(undefined, write) : write());
  writeChain = task.catch(() => undefined); // 队列不因单次失败断链
  return task;
}

/** 整值覆盖写(布尔开关等标量 key 用;数组 / map 增删改请用 updateDeviceLinkSetting) */
function writeDeviceLinkSetting<K extends keyof DeviceLinkSettings>(
  key: K,
  value: DeviceLinkSettings[K],
): Promise<void> {
  return updateDeviceLinkSetting(key, () => value).then(() => undefined);
}

function readLastKnownDeviceNames(): Record<string, string> {
  const names = { ...readDeviceLinkSettings().lastKnownDeviceNames };
  for (const [deviceId, pending] of pendingLastKnownDeviceNameByDevice) {
    if (pending.name === null) delete names[deviceId];
    else names[deviceId] = pending.name;
  }
  return names;
}

function writeLastKnownDeviceNames(names: Record<string, string>): Promise<void> {
  return writeDeviceLinkSetting('lastKnownDeviceNames', { ...names });
}

/** 同一设备的名称判重与写入必须同序，避免旧删除覆盖紧随其后的同名恢复。 */
const lastKnownDeviceNameMutationByDevice = new Map<string, Promise<unknown>>();
/**
 * presence 已生效、但设置文件写入仍在队列/跨实例锁中等待时的同步覆盖层。
 * relay 重连 seed 必须先看到这里的最新意图，不能用旧磁盘快照覆盖当前提示。
 */
const pendingLastKnownDeviceNameByDevice = new Map<
  string,
  { name: string | null }
>();

function enqueueLastKnownDeviceNameMutation<T>(
  deviceId: string,
  pendingName: string | null,
  mutation: () => Promise<T>,
): Promise<T> {
  const pending = { name: pendingName };
  pendingLastKnownDeviceNameByDevice.set(deviceId, pending);
  const previous = lastKnownDeviceNameMutationByDevice.get(deviceId) ?? Promise.resolve();
  const task = previous.catch(() => undefined).then(mutation);
  lastKnownDeviceNameMutationByDevice.set(deviceId, task);
  const cleanup = (): void => {
    if (lastKnownDeviceNameMutationByDevice.get(deviceId) === task) {
      lastKnownDeviceNameMutationByDevice.delete(deviceId);
    }
    if (pendingLastKnownDeviceNameByDevice.get(deviceId) === pending) {
      pendingLastKnownDeviceNameByDevice.delete(deviceId);
    }
  };
  void task.then(cleanup, cleanup);
  return task;
}

async function setDeviceControlEnabled(
  deviceId: string,
  enabled: boolean,
): Promise<string[]> {
  const normalizedDeviceId = deviceId.trim();
  const current = readDeviceLinkSettings().disabledControlDeviceIds;
  if (!normalizedDeviceId) return current;
  // 无变化直接返回(免写盘);有变化走锁内 updater,增删基于盘上最新数组
  const wouldChange = enabled
    ? current.includes(normalizedDeviceId)
    : !current.includes(normalizedDeviceId);
  if (!wouldChange) return current;
  return updateDeviceLinkSetting('disabledControlDeviceIds', (latest) => {
    const exists = latest.includes(normalizedDeviceId);
    if (enabled && exists) return latest.filter((id) => id !== normalizedDeviceId);
    if (!enabled && !exists) return [...latest, normalizedDeviceId];
    return latest;
  });
}

async function rememberLastKnownDeviceName(deviceId: string, name: string): Promise<boolean> {
  const normalizedName = normalizeCachedDeviceName(name);
  if (!deviceId.trim() || !normalizedName) return false;
  return enqueueLastKnownDeviceNameMutation(deviceId, normalizedName, async () => {
    const settings = readDeviceLinkSettings();
    if (settings.lastKnownDeviceNames[deviceId] === normalizedName) return false;
    try {
      // 锁内基于盘上最新 map 合并单条,避免用旧 map 整体覆盖并发写入的其它条目
      await updateDeviceLinkSetting('lastKnownDeviceNames', (latest) =>
        latest[deviceId] === normalizedName ? latest : { ...latest, [deviceId]: normalizedName },
      );
    } catch (err) {
      log.warn('remember last-known device name failed, continuing without cache update', {
        deviceId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
    return true;
  });
}

async function forgetLastKnownDeviceName(deviceId: string): Promise<boolean> {
  const normalizedDeviceId = deviceId.trim();
  if (!normalizedDeviceId) return false;
  return enqueueLastKnownDeviceNameMutation(normalizedDeviceId, null, async () => {
    let removed = false;
    try {
      await updateDeviceLinkSetting('lastKnownDeviceNames', (latest) => {
        if (!(normalizedDeviceId in latest)) return latest;
        const next = { ...latest };
        delete next[normalizedDeviceId];
        removed = true;
        return next;
      });
    } catch (err) {
      log.warn('forget last-known device name failed, continuing with in-memory fallback', {
        deviceId: normalizedDeviceId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
    return removed;
  });
}

function normalizeCachedDeviceName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed || isPlaceholderDeviceName(trimmed)) return null;
  return trimmed;
}

function isPlaceholderDeviceName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return normalized === 'unknown' || normalized === 'no';
}

async function setPeerPathPreference(
  deviceId: string,
  preference: 'auto' | 'direct' | 'relay',
): Promise<Record<string, 'direct' | 'relay'>> {
  const trimmed = deviceId.trim();
  if (!trimmed) return readDeviceLinkSettings().peerPathPreferences ?? {};
  // 不在写队列外拿磁盘旧值判重：快速连点（如 auto → relay → auto）必须按队列内最新值串行落地，防止先入队的旧写覆盖最后选择。
  const next = await updateDeviceLinkSetting('peerPathPreferences', (latest) => {
    const copy: Record<string, 'direct' | 'relay'> = { ...(latest ?? {}) };
    if (preference === 'auto') delete copy[trimmed];
    else copy[trimmed] = preference;
    return Object.keys(copy).length > 0 ? copy : undefined;
  });
  return next ?? {};
}

const __testing = { normalize };
return { inspectDeviceLinkSettings, readDeviceLinkSettings, onDeviceLinkSettingChanged, updateDeviceLinkSetting, writeDeviceLinkSetting, readLastKnownDeviceNames, writeLastKnownDeviceNames, setDeviceControlEnabled, setPeerPathPreference, rememberLastKnownDeviceName, forgetLastKnownDeviceName, normalizeCachedDeviceName, isPlaceholderDeviceName, __testing };
}
