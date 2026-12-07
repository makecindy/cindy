import { isSharedTaskPeer, type DeviceLinkConnectionIssue } from '@cindy/device-link';
import {
  isDeviceUnresponsiveRemoteError,
  isTransientRemoteError,
} from '@cindy/maker-shared/device-link-contract';
import { isExpoAndroidDnsFailure } from '@/api/expoAndroidDnsFailure';

/**
 * 只有无法自动恢复、必须用户介入的连接级问题(登录失效、设备被移出、连接数上限、版本不匹配)
 * 才具备打断用户的资格；unstable / replaced 属于链路波动或自动重连，保持乐观静默。
 */
export function isBlockingConnectionIssue(
  issue: Pick<DeviceLinkConnectionIssue, 'kind'> | null | undefined,
): boolean {
  return issue != null && issue.kind !== 'unstable' && issue.kind !== 'replaced';
}

/**
 * 手机侧弱网、断网、瞬时传输失败、同步超时或熔断探测期(与弱网黑洞不可区分)都按乐观处理：
 * 底层继续静默重连 / 自动恢复 / 持有 outbox，不弹浮窗或错误文案打扰用户。
 */
export function isOptimisticConnectionError(error: string | null | undefined): boolean {
  if (!error) return false;
  return error.includes('SESSION_REFERENCE_OFFLINE')
    || error.includes('REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE')
    || error.includes('SYNC_TIMEOUT')
    || error.includes('MODEL_VISIBILITY_NOT_READY')
    || isExpoAndroidDnsFailure(error)
    || isTransientRemoteError(error)
    || isDeviceUnresponsiveRemoteError(error);
}

/**
 * connectionBannerVisibility.ts — ConnectionBanner 可见性判定的决策核。
 * 纯函数(不依赖 React / react-native),node 可单测;useShowConnectionBanner
 * 只负责传入状态,浮窗统一经过三秒防闪延迟:
 *  - 手机自身断网、connecting / stopped 普通断线、链路抖动(unstable / replaced)、
 *    瞬时网络错误与熔断未响应(与手机弱网不可区分)→ 乐观静默，不打扰用户；
 *  - 不可自动恢复的连接级 issue(鉴权失效、设备被移出、连接数上限、版本不匹配)→ 允许弹浮窗；
 *  - 链路在线时的确定性非网络错误(撤权、关闭远控、认证缺失、服务端业务失败等)→ 允许弹浮窗；
 *  - 确认对方电脑离线由调用方通过 cachedOnly / selectedDeviceDisconnected 显式传入。
 */
export function resolveConnectionBannerVisibility(input: {
  offline: boolean;
  connecting?: boolean;
  offlineLongEnough: boolean;
  hasError: boolean;
  hasIssue: boolean;
  hasUnstableIssue: boolean;
  deviceUnresponsive: boolean;
}): boolean {
  return (input.offline && input.hasIssue)
    || (!input.offline && input.hasError);
}

/**
 * 连接类恢复全部由系统处理，不给用户一个与自动重连并行的“同步”按钮。
 * 只有链路已在线、没有连接级 issue，且确实是非自动恢复的请求级同步失败时，
 * 才保留手动重试入口。
 */
export function resolveConnectionBannerSyncActionVisibility(input: {
  online: boolean;
  hasActiveIssue: boolean;
  deviceUnresponsive: boolean;
  hasRequestError: boolean;
  requestErrorAutoRecovering: boolean;
}): boolean {
  return input.online
    && !input.hasActiveIssue
    && !input.deviceUnresponsive
    && input.hasRequestError
    && !input.requestErrorAutoRecovering;
}

/**
 * 屏幕层持有的请求级 error 是快照:熔断 open 期间的重试失败会把
 * DEVICE_UNRESPONSIVE 文案存进去,而探测成功自动关熔断只翻转
 * deviceUnresponsive,不会替屏幕清 error(review P1)。熔断已关时这类
 * 错误必然是陈旧的——它描述的状态(未响应 + 自动重试中)已不成立,
 * 按 null 处理,让 banner 随恢复自动消失;熔断仍 open 时保留原样
 * (供内部 outbox hold / 自动重试保护逻辑读取)。
 */
export type HomeDeviceFailure = { deviceId: string; deviceName: string; error: string };
export type HomeConnectionError = string | HomeDeviceFailure | HomeDeviceFailure[] | null;

/** Shared task peers have scoped membership checks, not account device presence. */
export function resolveHomeDeviceDisconnected(
  devices: readonly { deviceId: string | null; sessionCount: number; available: boolean }[],
  selectedDeviceId: string | null,
  connecting: boolean,
): boolean {
  if (connecting) return false;
  const scoped = devices.filter((device) => device.deviceId !== null
    && !isSharedTaskPeer(device.deviceId)
    && (!selectedDeviceId || device.deviceId === selectedDeviceId));
  return scoped.some((device) => device.sessionCount > 0)
    && !scoped.some((device) => device.available);
}

/** A recovering device must not mask another device's actionable failure on Home. */
export function resolveHomeConnectionFeedback(
  error: HomeConnectionError,
  recoveringDeviceIds: ReadonlySet<string>,
  describe: (error: string) => string | null = (error) => error,
) {
  const failures = error === null ? [] : typeof error === 'string'
    ? [{ deviceId: '', deviceName: '', error }] : Array.isArray(error) ? error : [error];
  // Classify only the raw error's leading code, before adding user-controlled names.
  // Transient/network/unresponsive failures and recovering devices stay optimistic on Home.
  const manualFailures = failures.filter((failure) => !recoveringDeviceIds.has(failure.deviceId)
    && !isOptimisticConnectionError(failure.error));
  return {
    error: manualFailures.slice(0, 2).map((failure) => {
      const message = describe(failure.error);
      return failure.deviceName ? `${failure.deviceName}: ${message}` : message;
    }).join('；') || null,
    deviceRecovery: recoveringDeviceIds.size > 0 && manualFailures.length === 0,
  };
}

export function resolveEffectiveConnectionError(
  error: string | null,
  deviceUnresponsive: boolean,
): string | null {
  if (error && !deviceUnresponsive && error.includes('DEVICE_UNRESPONSIVE')) return null;
  return error;
}

/**
 * 面向 UI 展示的请求级错误：在保留 resolveEffectiveConnectionError 供内部
 * outbox hold / 自动重试状态机使用的前提下，过滤掉手机弱网、瞬时断线与熔断无响应错误，
 * 只向用户展示真正需要知晓或介入的远端错误。
 */
export function resolveVisibleConnectionError(
  error: string | null,
  deviceUnresponsive: boolean,
): string | null {
  const effective = resolveEffectiveConnectionError(error, deviceUnresponsive);
  if (!effective || isOptimisticConnectionError(effective)) return null;
  return effective;
}
