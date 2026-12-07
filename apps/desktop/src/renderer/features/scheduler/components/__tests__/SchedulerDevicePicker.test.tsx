// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values?.device
        ? `${key}:${String(values.device)}`
        : values?.name
          ? `${key}:${String(values.name)}`
          : key,
  }),
}));

vi.mock('@/features/remote-device/DeviceIcon', () => ({
  DeviceIcon: ({ name }: { name?: string | null }) => (
    <span data-testid="device-icon">{name ?? 'icon'}</span>
  ),
}));

vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => (
    <div role="menu">{children}</div>
  ),
  DropdownMenuLabel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuItem: ({
    children,
    onSelect,
    'aria-expanded': ariaExpanded,
  }: {
    children: ReactNode;
    onSelect?: (event: { preventDefault: () => void }) => void;
    'aria-expanded'?: boolean;
  }) => (
    <button
      type="button"
      role="menuitem"
      aria-expanded={ariaExpanded}
      onClick={() => onSelect?.({ preventDefault: vi.fn() })}
    >
      {children}
    </button>
  ),
}));

const toastInfo = vi.fn();
vi.mock('@/lib/toast', () => ({
  toast: { info: (...args: unknown[]) => toastInfo(...args) },
}));

import { SchedulerDevicePicker } from '../SchedulerDevicePicker';
import { ALL_SCHEDULE_DEVICES, LOCAL_SCHEDULE_DEVICE } from '../../lib/schedulerTransport';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const localDevice = { deviceId: 'self-1', name: 'My Win PC', platform: 'win32' };

describe('SchedulerDevicePicker', () => {
  it('renders nothing when there are no remote devices and scope is local', () => {
    const { container } = render(
      <SchedulerDevicePicker
        scope={LOCAL_SCHEDULE_DEVICE}
        onSelect={vi.fn()}
        localDevice={localDevice}
        localCount={3}
        remoteDevices={[]}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('separates online and offline devices with offline collapsed by default and expandable', () => {
    const onSelect = vi.fn();
    render(
      <SchedulerDevicePicker
        scope={LOCAL_SCHEDULE_DEVICE}
        onSelect={onSelect}
        localDevice={localDevice}
        localCount={5}
        remoteDevices={[
          {
            deviceId: 'mac-1',
            name: 'MacBook Pro',
            platform: 'darwin',
            online: true,
            revoked: false,
            schedules: [{ id: 's1' } as never, { id: 's2' } as never],
            runtimeSnapshot: null,
            loading: false,
            loadedOnce: true,
            error: null,
          },
          {
            deviceId: 'linux-1',
            name: 'Cloud Linux',
            platform: 'linux',
            online: false,
            revoked: false,
            schedules: [],
            runtimeSnapshot: null,
            loading: false,
            loadedOnce: false,
            error: null,
          },
          {
            deviceId: 'revoked-1',
            name: 'Old Mac',
            platform: 'darwin',
            online: false,
            revoked: true,
            schedules: [],
            runtimeSnapshot: null,
            loading: false,
            loadedOnce: false,
            error: null,
          },
        ]}
      />,
    );

    // 默认态：显示 全部设备 + 本机 + 在线设备 + 离线设备折叠头；离线设备不展开。
    expect(screen.getByRole('menuitem', { name: /MacBook Pro/ })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /Cloud Linux/ })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /Old Mac/ })).toBeNull();

    const offlineToggle = screen.getByRole('menuitem', {
      name: /scheduler\.devicePicker\.offlineSection/,
    });
    expect(offlineToggle.getAttribute('aria-expanded')).toBe('false');

    // 点击在线项正常切换
    fireEvent.click(screen.getByRole('menuitem', { name: /scheduler\.devicePicker\.allDevices/ }));
    expect(onSelect).toHaveBeenCalledWith(ALL_SCHEDULE_DEVICES);

    fireEvent.click(screen.getByRole('menuitem', { name: /MacBook Pro/ }));
    expect(onSelect).toHaveBeenCalledWith('mac-1');

    // 点击离线设备分组头展开（不触发 onSelect）
    onSelect.mockClear();
    fireEvent.click(offlineToggle);
    expect(onSelect).not.toHaveBeenCalled();
    expect(offlineToggle.getAttribute('aria-expanded')).toBe('true');

    // 展开后可点击离线设备查看其离线/缓存态
    fireEvent.click(screen.getByRole('menuitem', { name: /Cloud Linux/ }));
    expect(onSelect).toHaveBeenCalledWith('linux-1');

    // 被拒设备仍弹提示不切入
    onSelect.mockClear();
    fireEvent.click(screen.getByRole('menuitem', { name: /Old Mac/ }));
    expect(onSelect).not.toHaveBeenCalled();
    expect(toastInfo).toHaveBeenCalledWith('scheduler.devicePicker.revokedHint:Old Mac');

    // 再次点击可重新折叠
    fireEvent.click(offlineToggle);
    expect(offlineToggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('menuitem', { name: /Cloud Linux/ })).toBeNull();
  });
});
