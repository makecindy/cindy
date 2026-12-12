import { describe, it, expect } from 'vitest';

import { decideRemoteSessionExit } from '@/features/cc-agent/remoteSessionExit';

describe('decideRemoteSessionExit', () => {
  it('仍有 origin → 不退回', () => {
    expect(
      decideRemoteSessionExit({
        hasOrigin: true,
        wasRemote: true,
        reconnecting: false,
        sessionConfirmedMissing: false,
        deviceExplicitlyRemoved: false,
      }),
    ).toEqual({ exit: false, toastOffline: false });
  });

  it('从来不是远程会话 → 不退回(本机会话不受影响)', () => {
    expect(
      decideRemoteSessionExit({
        hasOrigin: false,
        wasRemote: false,
        reconnecting: false,
        sessionConfirmedMissing: false,
        deviceExplicitlyRemoved: false,
      }),
    ).toEqual({ exit: false, toastOffline: false });
  });

  it('[核心] 本机 relay 瞬时重连 → 不退回(保留视图,banner 显示重连中),即便镜像已清', () => {
    expect(
      decideRemoteSessionExit({
        hasOrigin: false,
        wasRemote: true,
        reconnecting: true,
        sessionConfirmedMissing: false,
        deviceExplicitlyRemoved: false,
      }),
    ).toEqual({ exit: false, toastOffline: false });
  });

  it('权威数据确认会话被删/移出 → 静默退回(不提示离线)', () => {
    expect(
      decideRemoteSessionExit({
        hasOrigin: false,
        wasRemote: true,
        reconnecting: false,
        sessionConfirmedMissing: true,
        deviceExplicitlyRemoved: false,
      }),
    ).toEqual({ exit: true, toastOffline: false });
  });

  it('[核心] relay 在线 + 整库 clear 清空(非显式 removeDevice)→ 不退回也不误报远端结束', () => {
    expect(
      decideRemoteSessionExit({
        hasOrigin: false,
        wasRemote: true,
        reconnecting: false,
        sessionConfirmedMissing: false,
        deviceExplicitlyRemoved: false,
      }),
    ).toEqual({ exit: false, toastOffline: false });
  });

  it('relay 在线 + 设备被明确移出镜像(撤销/关被控/删设备/共享结束)→ 退回并提示', () => {
    expect(
      decideRemoteSessionExit({
        hasOrigin: false,
        wasRemote: true,
        reconnecting: false,
        sessionConfirmedMissing: false,
        deviceExplicitlyRemoved: true,
      }),
    ).toEqual({ exit: true, toastOffline: true });
  });
});
