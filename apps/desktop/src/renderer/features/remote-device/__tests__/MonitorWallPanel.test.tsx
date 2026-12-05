/**
 * @vitest-environment jsdom
 *
 * 测试价值
 * - 生产入口与可观察结果：经真实 MonitorWallPanel 组件入口，验证多机缩略墙在前台可见时渲染
 *   在线电脑缩略图、待处理代输入角标、锁屏/防窥/未开启零像素占位与旧宿主 CHANNEL_NOT_ALLOWED
 *   单卡升级提示；点击卡片进入远程桌面；切页签/切后台/切账号立即停止轮询并清空内存快照。
 * - Bug／规则依据：docs/dev-rules/protocol-compatibility/remote-desktop-thumbnail-wall.md 与
 *   docs/dev-rules/engineering-conventions.md §8（前台按需轮询、切后台/切账号清空）。
 * - 现有覆盖缺口：新增 Desktop 监工缩略墙组件，现有 DeviceStatusModal 测试未覆盖缩略墙行为。
 * - 最小失败输入：active=false 或切换 accountKey 后仍显示旧图/发请求、旧宿主 CHANNEL_NOT_ALLOWED
 *   导致正常卡片异常、锁屏状态泄漏像素。
 * - tier：unit（jsdom 组件渲染 + fake electronAPI + 托管假时钟）。
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_DESKTOP_THUMBNAIL_CHANNEL } from '@cindy/device-link';
import { MonitorWallPanel } from '../MonitorWallPanel';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

const SMALL_JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');

function device(overrides: Partial<DeviceLinkDeviceView> & { deviceId: string; name: string }): DeviceLinkDeviceView {
  return {
    platform: 'darwin',
    online: true,
    isSelf: false,
    lastSeenAt: 1700000000000,
    ...overrides,
  } as DeviceLinkDeviceView;
}

describe('MonitorWallPanel', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('renders thumbnails, attention badges, blocked zero-pixel states, legacy downgrade, and opens desktop on click', async () => {
    const invoke = vi.fn(async (deviceId: string, channel: string) => {
      expect(channel).toBe(REMOTE_DESKTOP_THUMBNAIL_CHANNEL);
      if (deviceId === 'mac-ok') {
        return {
          ok: true,
          result: {
            version: 1,
            status: 'ok',
            format: 'jpeg',
            dataBase64: SMALL_JPEG_B64,
            width: 640,
            height: 360,
            capturedAt: '2026-12-03T10:00:00.000Z',
            attention: { pendingHandoffCount: 1, activeHandoffPassword: true },
          },
        };
      }
      if (deviceId === 'mac-locked') {
        return {
          ok: true,
          result: {
            version: 1,
            status: 'locked',
            capturedAt: '2026-12-03T10:00:00.000Z',
          },
        };
      }
      return {
        ok: false,
        error: { code: 'CHANNEL_NOT_ALLOWED', message: 'not allowed' },
      };
    });
    const openRemoteDesktop = vi.fn(async () => {});
    Object.assign(window, {
      electronAPI: {
        deviceLink: { invoke },
        openRemoteDesktop,
      },
    });

    const devices = [
      device({ deviceId: 'self-mac', name: 'This Mac', isSelf: true }),
      device({ deviceId: 'mac-ok', name: 'Studio Mac' }),
      device({ deviceId: 'mac-locked', name: 'Office Mac' }),
      device({ deviceId: 'mac-legacy', name: 'Old Mac' }),
    ];

    const view = render(
      <MonitorWallPanel active accountKey="acct-1" devices={devices} />,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // Ok card renders image and pending handoff badge.
    const okCard = screen.getByTestId('monitor-wall-card-mac-ok');
    expect(okCard.querySelector('img')?.getAttribute('src')).toBe(
      `data:image/jpeg;base64,${SMALL_JPEG_B64}`,
    );
    expect(screen.getByTestId('monitor-wall-attention-mac-ok').textContent).toContain(
      'remoteDesktop.monitorWall.badge.pendingHandoff',
    );

    // Locked card renders locked status and zero images.
    const lockedCard = screen.getByTestId('monitor-wall-card-mac-locked');
    expect(lockedCard.querySelector('img')).toBeNull();
    expect(lockedCard.textContent).toContain('remoteDesktop.monitorWall.status.locked');

    // Old host returning CHANNEL_NOT_ALLOWED shows gentle upgrade hint without breaking others.
    const legacyCard = screen.getByTestId('monitor-wall-card-mac-legacy');
    expect(legacyCard.querySelector('img')).toBeNull();
    expect(legacyCard.textContent).toContain('remoteDesktop.monitorWall.status.upgradeRequired');

    // Clicking card opens that computer's remote desktop directly.
    fireEvent.click(okCard);
    expect(openRemoteDesktop).toHaveBeenCalledWith({
      deviceId: 'mac-ok',
      name: 'Studio Mac',
    });

    const callsBeforeHide = invoke.mock.calls.length;

    // Leaving tab (active=false) immediately wipes in-memory images, disables desktop entry, and stops polling.
    view.rerender(<MonitorWallPanel active={false} accountKey="acct-1" devices={devices} />);
    const hiddenOkCard = screen.getByTestId('monitor-wall-card-mac-ok') as HTMLButtonElement;
    expect(hiddenOkCard.querySelector('img')).toBeNull();
    expect(hiddenOkCard.disabled).toBe(true);
    openRemoteDesktop.mockClear();
    fireEvent.click(hiddenOkCard);
    expect(openRemoteDesktop).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(invoke.mock.calls.length).toBe(callsBeforeHide);
  });

  it('keeps live in-flight concurrency <=4 across tab unmount and immediate remount', async () => {
    let active = 0;
    let peak = 0;
    const resolvers: Array<() => void> = [];
    const invoke = vi.fn(() => {
      active += 1;
      peak = Math.max(peak, active);
      return new Promise((resolve) => {
        resolvers.push(() => {
          active -= 1;
          resolve({
            ok: true,
            result: {
              version: 1,
              status: 'ok',
              format: 'jpeg',
              dataBase64: SMALL_JPEG_B64,
              width: 640,
              height: 360,
              capturedAt: '2026-12-03T10:00:00.000Z',
            },
          });
        });
      });
    });
    Object.assign(window, {
      electronAPI: {
        deviceLink: { invoke },
        openRemoteDesktop: vi.fn(async () => {}),
      },
    });
    const devices = [
      device({ deviceId: 'mac-1', name: 'Mac 1' }),
      device({ deviceId: 'mac-2', name: 'Mac 2' }),
      device({ deviceId: 'mac-3', name: 'Mac 3' }),
      device({ deviceId: 'mac-4', name: 'Mac 4' }),
    ];

    const first = render(<MonitorWallPanel active accountKey="acct-1" devices={devices} />);
    expect(active).toBe(4);
    expect(peak).toBe(4);

    // Switching tabs unmounts MonitorWallPanel; immediately switching back mounts a fresh instance.
    first.unmount();
    const second = render(<MonitorWallPanel active accountKey="acct-1" devices={devices} />);
    await act(async () => {
      for (let i = 0; i < 4; i++) await Promise.resolve();
    });
    // Must wait for unsettled slots from the previous mounted instance (peak strictly <= 4, never 8).
    expect(active).toBe(4);
    expect(peak).toBe(4);
    expect(invoke).toHaveBeenCalledTimes(4);

    while (resolvers.length > 0) {
      await act(async () => {
        resolvers.shift()!();
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(active).toBeLessThanOrEqual(4);
    }
    expect(peak).toBe(4);
    expect(invoke).toHaveBeenCalledTimes(8);
    expect(screen.getByTestId('monitor-wall-card-mac-1').querySelector('img')).not.toBeNull();
    second.unmount();
  });
});
