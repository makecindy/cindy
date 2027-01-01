import { describe, expect, it } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import {
  isBlockingConnectionIssue,
  isOptimisticConnectionError,
  resolveConnectionBannerSyncActionVisibility,
  resolveConnectionBannerVisibility,
  resolveEffectiveConnectionError,
  resolveHomeDeviceDisconnected,
  resolveVisibleConnectionError,
} from '@/components/connectionBannerVisibility';

const base = {
  offline: false,
  offlineLongEnough: false,
  hasError: false,
  hasIssue: false,
  hasUnstableIssue: false,
  deviceUnresponsive: false,
};

it('does not infer shared task disconnection from the account device list', () => {
  const guest = { deviceId: sharedTaskHostPeer('shared', 'desktop'), sessionCount: 1, available: false };
  const host = { deviceId: 'my-computer', sessionCount: 2, available: false };
  expect(resolveHomeDeviceDisconnected([guest], null, false)).toBe(false);
  expect(resolveHomeDeviceDisconnected([guest, host], guest.deviceId, false)).toBe(false);
  expect(resolveHomeDeviceDisconnected([guest, host], null, false)).toBe(true);
  expect(resolveHomeDeviceDisconnected([guest, host], host.deviceId, false)).toBe(true);
  expect(resolveHomeDeviceDisconnected([guest, { ...host, available: true }], null, false)).toBe(false);
  expect(resolveHomeDeviceDisconnected([host], null, true)).toBe(false);
});

describe('resolveConnectionBannerVisibility', () => {
  it('stays quiet during own-network reconnect/stopped, unstable flaps, and unresponsive probes', () => {
    const connecting = { ...base, offline: true, connecting: true, offlineLongEnough: true };
    expect(resolveConnectionBannerVisibility(connecting)).toBe(false);
    expect(resolveConnectionBannerVisibility({ ...connecting, hasError: true })).toBe(false);
    expect(resolveConnectionBannerVisibility({ ...connecting, hasIssue: true })).toBe(true);
    expect(resolveConnectionBannerVisibility({ ...connecting, deviceUnresponsive: true })).toBe(false);
    expect(resolveConnectionBannerVisibility({ ...connecting, hasUnstableIssue: true })).toBe(false);
    expect(resolveConnectionBannerVisibility({ ...connecting, connecting: false })).toBe(false);
    expect(resolveConnectionBannerVisibility(base)).toBe(false);
  });

  it('连接正常且无错误时不显示(不渲染常驻状态条)', () => {
    expect(resolveConnectionBannerVisibility(base)).toBe(false);
  });

  it('链路在线时的非网络请求级 error 允许显示', () => {
    expect(resolveConnectionBannerVisibility({ ...base, hasError: true })).toBe(true);
  });

  it('目标设备熔断 open(电脑端未响应)与手机弱网黑洞不可区分，保持乐观静默', () => {
    expect(resolveConnectionBannerVisibility({ ...base, deviceUnresponsive: true })).toBe(false);
  });

  it('普通弱网断线与服务重连保持乐观，不弹浮窗打扰用户', () => {
    expect(resolveConnectionBannerVisibility({ ...base, offline: true })).toBe(false);
    expect(resolveConnectionBannerVisibility({ ...base, offline: true, offlineLongEnough: true })).toBe(false);
  });

  it('阻塞类连接问题(鉴权失效 / 设备被移出 / 版本不匹配 / 连接数上限)在断线时显示', () => {
    expect(resolveConnectionBannerVisibility({ ...base, offline: true, hasIssue: true })).toBe(true);
  });

  it('unstable 链路波动保持乐观静默', () => {
    expect(resolveConnectionBannerVisibility({ ...base, hasUnstableIssue: true })).toBe(false);
  });
});

describe('isBlockingConnectionIssue / isOptimisticConnectionError / resolveVisibleConnectionError', () => {
  it('only treats non-self-healing connection issues as blocking', () => {
    expect(isBlockingConnectionIssue(null)).toBe(false);
    expect(isBlockingConnectionIssue({ kind: 'unstable' })).toBe(false);
    expect(isBlockingConnectionIssue({ kind: 'replaced' })).toBe(false);
    expect(isBlockingConnectionIssue({ kind: 'auth-failed' })).toBe(true);
    expect(isBlockingConnectionIssue({ kind: 'device-removed' })).toBe(true);
    expect(isBlockingConnectionIssue({ kind: 'too-many-connections' })).toBe(true);
    expect(isBlockingConnectionIssue({ kind: 'version-mismatch' })).toBe(true);
  });

  it('suppresses own-network, transient, timeout, and unresponsive errors from visible banners', () => {
    for (const error of [
      '[NOT_CONNECTED] offline',
      '[LINK_NOT_OPEN] link closed',
      '[INVOKE_TIMEOUT] timed out',
      '[REQUEST_TIMEOUT] timed out',
      '[NETWORK_UNAVAILABLE] offline',
      '[DEVICE_UNRESPONSIVE] circuit open',
      '[DEVICE_OFFLINE] unavailable',
      '[SYNC_TIMEOUT] timed out',
      'Network request failed',
      'fetch failed: java.net.UnknownHostException: Unable to resolve host "api.example.com": No address associated with hostname',
    ]) {
      expect(isOptimisticConnectionError(error)).toBe(true);
      expect(resolveVisibleConnectionError(error, true)).toBeNull();
      expect(resolveVisibleConnectionError(error, false)).toBeNull();
    }
  });

  it('shows that the app on the other computer is not running but stays quiet while it upgrades', () => {
    for (const error of ['[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED', 'CINDY_UPSTREAM_DISCONNECTED']) {
      expect(resolveVisibleConnectionError(error, false)).toBe(error);
    }
    for (const error of ['[IPC_ERROR] CINDY_APP_UPGRADING', '[IPC_ERROR] CINDY_DAEMON_UPGRADING']) {
      expect(resolveVisibleConnectionError(error, false)).toBeNull();
    }
  });

  it('preserves permanent and actionable remote errors for visible banners', () => {
    for (const error of [
      '[ACCESS_REVOKED] access revoked by target device',
      '[REMOTE_DISABLED] remote control disabled',
      '[CHANNEL_NOT_ALLOWED] unsupported channel',
      '[VERSION_MISMATCH] upgrade required',
      '[INTERNAL] database error',
      'claude-code not authenticated: no_key',
      'request failed',
    ]) {
      expect(isOptimisticConnectionError(error)).toBe(false);
      expect(resolveVisibleConnectionError(error, false)).toBe(error);
    }
  });
});

describe('resolveEffectiveConnectionError', () => {
  it('熔断已关后残留的 DEVICE_UNRESPONSIVE 错误按陈旧丢弃(review P1)', () => {
    expect(
      resolveEffectiveConnectionError('[DEVICE_UNRESPONSIVE] circuit open', false),
    ).toBeNull();
  });

  it('熔断仍 open 时保留原文(banner 的 unresponsive 分支优先,error 不会被展示)', () => {
    expect(
      resolveEffectiveConnectionError('[DEVICE_UNRESPONSIVE] circuit open', true),
    ).toBe('[DEVICE_UNRESPONSIVE] circuit open');
  });

  it('其他错误与空值原样透传', () => {
    expect(resolveEffectiveConnectionError('[NOT_CONNECTED] offline', false)).toBe('[NOT_CONNECTED] offline');
    expect(resolveEffectiveConnectionError(null, false)).toBeNull();
    expect(resolveEffectiveConnectionError(null, true)).toBeNull();
  });
});

describe('resolveConnectionBannerSyncActionVisibility', () => {
  const actionBase = {
    online: true,
    hasActiveIssue: false,
    deviceUnresponsive: false,
    hasRequestError: true,
    requestErrorAutoRecovering: false,
  };

  it('普通请求级同步失败仍可手动重试', () => {
    expect(resolveConnectionBannerSyncActionVisibility(actionBase)).toBe(true);
  });

  it('断线、连接 issue、熔断与瞬时请求错误都交给系统自动恢复', () => {
    expect(resolveConnectionBannerSyncActionVisibility({ ...actionBase, online: false })).toBe(false);
    expect(resolveConnectionBannerSyncActionVisibility({ ...actionBase, hasActiveIssue: true })).toBe(false);
    expect(resolveConnectionBannerSyncActionVisibility({ ...actionBase, deviceUnresponsive: true })).toBe(false);
    expect(resolveConnectionBannerSyncActionVisibility({
      ...actionBase,
      requestErrorAutoRecovering: true,
    })).toBe(false);
  });

  it('没有请求错误时不造一个常驻同步入口', () => {
    expect(resolveConnectionBannerSyncActionVisibility({
      ...actionBase,
      hasRequestError: false,
    })).toBe(false);
  });
});
