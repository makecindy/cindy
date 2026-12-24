// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { resolvedLanguage: 'en' },
  }),
}));

vi.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/', search: '' }),
  useNavigate: () => vi.fn(),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { name: 'Vincent', avatar: null },
    mode: 'local',
    dataOwnerId: null,
    isCanary: false,
    listAccounts: vi.fn(async () => ({ accounts: [], mutationAllowed: true })),
    syncAccounts: vi.fn(async () => ({ accounts: [], mutationAllowed: true })),
    switchAccount: vi.fn(async () => {}),
  }),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useOptionalConfirmDialog: () => null,
}));

vi.mock('@/hooks/useUpdateStatus', () => ({
  useUpdateStatus: () => ({ status: 'idle' }),
}));

vi.mock('@/hooks/useUpdateBannerDismiss', () => ({
  useUpdateBannerDismiss: () => ({ dismissed: false, restore: vi.fn() }),
}));

vi.mock('@/hooks/useBetaChannelSettings', () => ({
  useBetaChannelSettings: () => ({ state: { loading: false, enableBeta: false } }),
}));

vi.mock('@/features/remote-device/DeviceConnectionIndicator', () => ({
  DeviceConnectionIndicator: () => null,
  useRemoteDeviceSummary: () => ({
    available: false,
    onlineCount: 0,
    totalCount: 0,
    controlledBy: [],
    executingBy: [],
    viewingBy: [],
    hasNewArrival: false,
  }),
}));

vi.mock('@/components/sidebar/MobileDownloadDialog', () => ({
  MobileDownloadDialog: () => null,
}));

import { UserInfoSection } from '@/components/sidebar/UserInfoSection';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('UserInfoSection privacy screen quick button', () => {
  it('renders and triggers one-click privacy screen in expanded and rail modes on macOS 14+', async () => {
    const activateAwayGuard = vi.fn(async () => ({ ok: true as const }));
    vi.stubGlobal('electronAPI', {
      platform: 'darwin',
      osRelease: '24.0.0',
      appDisplayVersion: '0.1.0',
      appDisplayVersionDetail: '0.1.0',
      windowBehavior: { activateAwayGuard },
    });
    const user = userEvent.setup();

    const expanded = render(<UserInfoSection isCollapsed={false} />);
    await user.click(screen.getByRole('button', { name: 'awayGuard.quickAction.label' }));
    expect(activateAwayGuard).toHaveBeenCalledTimes(1);
    expanded.unmount();

    render(<UserInfoSection isCollapsed />);
    await user.click(screen.getByRole('button', { name: 'awayGuard.quickAction.label' }));
    expect(activateAwayGuard).toHaveBeenCalledTimes(2);
  });

  it('hides the privacy screen quick button on unsupported platforms', () => {
    vi.stubGlobal('electronAPI', {
      platform: 'darwin',
      osRelease: '22.6.0',
      appDisplayVersion: '0.1.0',
      appDisplayVersionDetail: '0.1.0',
      windowBehavior: { activateAwayGuard: vi.fn() },
    });
    render(<UserInfoSection isCollapsed={false} />);
    expect(screen.queryByRole('button', { name: 'awayGuard.quickAction.label' })).toBeNull();
  });
});
