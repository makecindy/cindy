// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../i18n/locales/en/common.json';

const {
  anyActivityBlockingRelaunch, relaunchToUpdate, openExternal, updateStatus, dismissState,
} = vi.hoisted(() => ({
  anyActivityBlockingRelaunch: vi.fn<() => Promise<boolean>>(),
  relaunchToUpdate: vi.fn(),
  openExternal: vi.fn(async () => ({ success: true })),
  updateStatus: {
    current: { status: 'ready', version: '1.2.3', errorCode: null } as {
      status: string;
      version?: string;
      errorCode: string | null;
    },
  },
  dismissState: { dismissed: false },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      const templates: Record<string, string> = {
        'update.banner.confirmBusyActivities': 'Restarting will stop {{activities}}.',
        'update.banner.confirmBusyResumable': en.update.banner.confirmBusyResumable,
        'update.banner.confirmBusyMixed': en.update.banner.confirmBusyMixed,
        'update.banner.activityJoiner': ', ',
        'update.banner.activityJoinerPair': ' and ',
        'update.banner.activityJoinerLast': ', and ',
        'update.banner.activityNameJoiner': ', ',
        'update.banner.activityNameJoinerPair': ' and ',
        'update.banner.activityNameJoinerLast': ', and ',
        'update.banner.activity.companion': "a teammate's reply",
        'update.banner.activity.companionOne': "{{names}}'s reply",
        'update.banner.activity.companionOther': "{{names}}'s replies",
        'update.banner.activity.conversation': 'a chat in progress',
        'update.banner.activity.backgroundCommand': 'a background command',
        'update.banner.activity.scheduledTask': 'a scheduled task',
        'update.banner.activity.generation': 'a generation',
        'update.banner.activity.subtask': 'a subtask',
      };
      const template = templates[key];
      if (!template) return key;
      if (!vars) return template;
      return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name] ?? ''));
    },
  }),
}));

const guideLocale = vi.hoisted(() => ({ value: 'en' }));
vi.mock('@/hooks/useLocale', () => ({
  useLocale: () => ({ locale: 'en', effectiveLocale: guideLocale.value, setLocale: vi.fn() }),
}));

vi.mock('@/hooks/useUpdateStatus', () => ({
  useUpdateStatus: () => updateStatus.current,
}));

vi.mock('@/hooks/useUpdateBannerDismiss', () => ({
  useUpdateBannerDismiss: () => ({
    dismissed: dismissState.dismissed,
    reason: dismissState.dismissed ? 'user' : null,
    dismiss: () => { dismissState.dismissed = true; },
    restore: () => { dismissState.dismissed = false; },
    deferBecauseBusy: vi.fn(),
    markAutoShown: vi.fn(),
    clearAutoDecision: vi.fn(),
    isDecidedFor: () => true,
    isNewUpdateAfterDismiss: () => false,
  }),
}));

vi.mock('@/hooks/useDeferUpdateBannerWhileBusy', () => ({
  useDeferUpdateBannerWhileBusy: () => false,
  UPDATE_BANNER_BUSY_POLL_MS: 2000,
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactNode }) => children,
}));

import { UpdateBanner } from '@/components/sidebar/UpdateBanner';
import { formatRelaunchActivityHint } from '../../shared/relaunchActivitySummary';

function deferredProbe(): (busy: boolean) => void {
  let settle!: (busy: boolean) => void;
  anyActivityBlockingRelaunch.mockImplementation(
    () => new Promise<boolean>((resolve) => { settle = resolve; }),
  );
  return (busy: boolean) => settle(busy);
}

beforeEach(() => {
  anyActivityBlockingRelaunch.mockReset();
  relaunchToUpdate.mockReset();
  openExternal.mockClear();
  guideLocale.value = 'en';
  updateStatus.current = { status: 'ready', version: '1.2.3', errorCode: null };
  dismissState.dismissed = false;
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      anyActivityBlockingRelaunch,
      relaunchToUpdate,
      openExternal,
      clientEndpoints: { websiteUrl: 'https://cindy.ai' },
    } as unknown as Window['electronAPI'],
  });
});

afterEach(cleanup);

describe('UpdateBanner relaunch entry', () => {
  it.each([false, true].flatMap(busy => [false, true].flatMap(hidden =>
    [false, true].map(collapsed => ({ busy, hidden, collapsed })),
  )))('keeps repeated Linux failures actionable ($busy/$hidden/$collapsed)', async ({ busy, hidden, collapsed }) => {
    updateStatus.current.errorCode = 'linux_installation_unsupported';
    dismissState.dismissed = hidden;
    anyActivityBlockingRelaunch.mockResolvedValue(busy);
    const { rerender } = render(<UpdateBanner isCollapsed={collapsed} />);
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      fireEvent.click(await screen.findByRole('button', { name: 'update.linuxInstallation.retry' }));
      if (busy) {
        fireEvent.click(await screen.findByRole('button', { name: 'update.banner.confirmAria' }));
      }
      await waitFor(() => expect(relaunchToUpdate).toHaveBeenCalledTimes(attempt));
      rerender(<UpdateBanner isCollapsed={collapsed} />);
      await screen.findByText('update.linuxInstallation.title');
      expect(screen.queryByRole('button', { name: 'update.banner.confirmAria' })).toBeNull();
    }
    updateStatus.current = { status: 'idle', errorCode: null };
    rerender(<UpdateBanner isCollapsed={collapsed} />);
    expect(screen.queryByText('update.linuxInstallation.title')).toBeNull();
  });

  it.each([false, true])('cancelling a Linux recheck ignores its late busy=%s result', async (busy) => {
    updateStatus.current.errorCode = 'linux_installation_unsupported';
    const settle = deferredProbe();
    render(<UpdateBanner isCollapsed={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'update.linuxInstallation.retry' }));
    fireEvent.click(screen.getByRole('button', { name: 'update.linuxInstallation.later' }));
    settle(busy);
    await Promise.resolve();
    await Promise.resolve();
    expect(relaunchToUpdate).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'update.banner.confirmAria' })).toBeNull();
  });

  it('checks active work again when retrying a Linux update after repairing dependencies', async () => {
    updateStatus.current.errorCode = 'linux_installation_unsupported';
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    render(<UpdateBanner isCollapsed={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'update.linuxInstallation.retry' }));
    await waitFor(() => expect(anyActivityBlockingRelaunch).toHaveBeenCalledTimes(1));
    expect(relaunchToUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ['light', 'https://cindy.app', 'en', 'https://cindy.app/docs/en/start/linux/'],
    ['dark', 'https://cindy.com.cn', 'en', 'https://cindy.cn/docs/zh-cn/start/linux/'],
    ['light', 'https://cindy.app', 'zh-TW', 'https://cindy.app/docs/zh-cn/start/linux/'],
  ])('opens the Linux guide in %s mode from %s (%s)', async (theme, website, language, expected) => {
    guideLocale.value = language;
    Object.assign(window.electronAPI.clientEndpoints, { websiteUrl: website });
    document.documentElement.classList.toggle('dark', theme === 'dark');
    updateStatus.current.errorCode = 'linux_installation_unsupported';
    render(<UpdateBanner isCollapsed={false} />);
    await screen.findByText('update.linuxInstallation.title');
    fireEvent.click(screen.getByRole('button', { name: 'update.linuxInstallation.later' }));
    await waitFor(() => expect(screen.queryByText('update.linuxInstallation.title')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'update.banner.ariaExpanded' }));
    await screen.findByText('update.linuxInstallation.title');
    fireEvent.click(screen.getByRole('button', { name: 'update.linuxInstallation.guide' }));
    expect(openExternal).toHaveBeenCalledWith(expected);
    expect(anyActivityBlockingRelaunch).not.toHaveBeenCalled();
    expect(relaunchToUpdate).not.toHaveBeenCalled();
    document.documentElement.classList.remove('dark');
  });

  it('prompts for the VC++ Runtime, keeps the banner, and rechecks on demand', async () => {
    updateStatus.current = {
      status: 'ready',
      version: '1.2.3',
      errorCode: 'windows_vc_runtime_missing',
    };
    anyActivityBlockingRelaunch.mockResolvedValue(false);
    render(<UpdateBanner isCollapsed={false} />);

    await screen.findByText('update.windowsRuntimeMissing.title');
    expect(screen.getByText('update.windowsRuntimeMissing.description')).toBeTruthy();
    expect(anyActivityBlockingRelaunch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'update.windowsRuntimeMissing.download' }));
    expect(openExternal).toHaveBeenCalledWith(
      'https://aka.ms/vs/17/release/vc_redist.x64.exe',
    );
    await waitFor(() => {
      expect(screen.queryByText('update.windowsRuntimeMissing.title')).toBeNull();
    });

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.ariaExpanded' }));
    await screen.findByText('update.windowsRuntimeMissing.title');
    expect(anyActivityBlockingRelaunch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'update.windowsRuntimeMissing.retry' }));
    await waitFor(() => expect(relaunchToUpdate).toHaveBeenCalledTimes(1));
    expect(anyActivityBlockingRelaunch).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'update.windowsRuntimeMissing.later' }));
    await waitFor(() => {
      expect(screen.queryByText('update.windowsRuntimeMissing.title')).toBeNull();
    });
    expect(screen.getByRole('button', { name: 'update.banner.ariaExpanded' })).toBeTruthy();
  });

  it('asks for confirmation instead of relaunching when a Windows runtime retry finds active work', async () => {
    updateStatus.current = {
      status: 'ready',
      version: '1.2.3',
      errorCode: 'windows_vc_runtime_missing',
    };
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    render(<UpdateBanner isCollapsed={false} />);

    await screen.findByText('update.windowsRuntimeMissing.title');
    fireEvent.click(screen.getByRole('button', { name: 'update.windowsRuntimeMissing.retry' }));

    expect(await screen.findByRole('button', { name: 'update.banner.confirmAria' })).toBeTruthy();
    expect(anyActivityBlockingRelaunch).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('update.windowsRuntimeMissing.title')).toBeNull();
    expect(screen.getByText('update.banner.confirmBusyHint')).toBeTruthy();
    expect(relaunchToUpdate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.confirmAria' }));
    expect(relaunchToUpdate).toHaveBeenCalledTimes(1);
  });

  it('treats a failed Windows busy probe as busy and asks for confirmation', async () => {
    updateStatus.current = {
      status: 'ready',
      version: '1.2.3',
      errorCode: 'windows_vc_runtime_missing',
    };
    anyActivityBlockingRelaunch.mockRejectedValue(new Error('ipc channel closed'));
    render(<UpdateBanner isCollapsed={false} />);

    await screen.findByText('update.windowsRuntimeMissing.title');
    fireEvent.click(screen.getByRole('button', { name: 'update.windowsRuntimeMissing.retry' }));

    expect(await screen.findByRole('button', { name: 'update.banner.confirmAria' })).toBeTruthy();
    expect(screen.queryByText('update.windowsRuntimeMissing.title')).toBeNull();
    expect(screen.getByText('update.banner.confirmBusyHint')).toBeTruthy();
    expect(relaunchToUpdate).not.toHaveBeenCalled();
  });

  it.each([false, true])('cancelling a Windows recheck ignores its late busy=%s result', async (busy) => {
    updateStatus.current = {
      status: 'ready',
      version: '1.2.3',
      errorCode: 'windows_vc_runtime_missing',
    };
    const settle = deferredProbe();
    render(<UpdateBanner isCollapsed={false} />);

    await screen.findByText('update.windowsRuntimeMissing.title');
    fireEvent.click(screen.getByRole('button', { name: 'update.windowsRuntimeMissing.retry' }));
    fireEvent.click(screen.getByRole('button', { name: 'update.windowsRuntimeMissing.later' }));
    settle(busy);
    await Promise.resolve();
    await Promise.resolve();
    expect(relaunchToUpdate).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'update.banner.confirmAria' })).toBeNull();
  });

  it.each([false, true])('opening the Windows runtime download during a recheck ignores its late busy=%s result', async (busy) => {
    updateStatus.current = {
      status: 'ready',
      version: '1.2.3',
      errorCode: 'windows_vc_runtime_missing',
    };
    const settle = deferredProbe();
    render(<UpdateBanner isCollapsed={false} />);

    await screen.findByText('update.windowsRuntimeMissing.title');
    fireEvent.click(screen.getByRole('button', { name: 'update.windowsRuntimeMissing.retry' }));
    fireEvent.click(screen.getByRole('button', { name: 'update.windowsRuntimeMissing.download' }));
    settle(busy);
    await Promise.resolve();
    await Promise.resolve();
    expect(openExternal).toHaveBeenCalledWith('https://aka.ms/vs/17/release/vc_redist.x64.exe');
    expect(relaunchToUpdate).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'update.banner.confirmAria' })).toBeNull();
  });

  it('warns about the interruption instead of relaunching when main reports live activity', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    render(<UpdateBanner isCollapsed={false} />);

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.ariaExpanded' }));

    const hint = await screen.findByText('update.banner.confirmBusyHint');
    expect(anyActivityBlockingRelaunch).toHaveBeenCalledTimes(1);
    expect(hint.className).toContain('text-[var(--warning-fg)]');
    expect(relaunchToUpdate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.confirmAria' }));
    expect(relaunchToUpdate).toHaveBeenCalledTimes(1);
  });

  it('relaunches on the first click when main reports nothing running', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(false);
    render(<UpdateBanner isCollapsed={false} />);

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.ariaExpanded' }));

    await waitFor(() => expect(relaunchToUpdate).toHaveBeenCalledTimes(1));
    expect(anyActivityBlockingRelaunch).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'update.banner.confirmAria' })).toBeNull();
    expect(screen.queryByText('update.banner.confirmBusyHint')).toBeNull();
  });

  it('falls back to the warning state when the busy probe throws synchronously', async () => {
    anyActivityBlockingRelaunch.mockImplementation(() => {
      throw new Error('electron bridge is not registered');
    });
    render(<UpdateBanner isCollapsed={false} />);

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.ariaExpanded' }));

    await screen.findByText('update.banner.confirmBusyHint');
    expect(relaunchToUpdate).not.toHaveBeenCalled();
  });

  it('falls back to the warning state when the busy probe rejects', async () => {
    anyActivityBlockingRelaunch.mockRejectedValue(new Error('ipc channel closed'));
    render(<UpdateBanner isCollapsed={false} />);

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.ariaExpanded' }));

    await screen.findByText('update.banner.confirmBusyHint');
    expect(relaunchToUpdate).not.toHaveBeenCalled();
  });

  it('ignores repeat clicks while the busy probe is still in flight', async () => {
    const settle = deferredProbe();
    render(<UpdateBanner isCollapsed={false} />);

    const entry = screen.getByRole('button', { name: 'update.banner.ariaExpanded' });
    fireEvent.click(entry);
    fireEvent.click(entry);
    fireEvent.click(entry);

    await waitFor(() => expect(anyActivityBlockingRelaunch).toHaveBeenCalledTimes(1));
    expect(relaunchToUpdate).not.toHaveBeenCalled();

    settle(false);
    await waitFor(() => expect(relaunchToUpdate).toHaveBeenCalledTimes(1));
  });

  it('applies the same judgement to the collapsed / rail entry', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(false);
    const { unmount } = render(<UpdateBanner isCollapsed />);

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.ariaCollapsed' }));
    await waitFor(() => expect(relaunchToUpdate).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: 'update.banner.confirmAria' })).toBeNull();

    unmount();
    relaunchToUpdate.mockClear();
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    render(<UpdateBanner isCollapsed />);

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.ariaCollapsed' }));
    await screen.findByRole('button', { name: 'update.banner.confirmAria' });
    expect(screen.getByRole('button', { name: 'update.banner.cancelAria' })).toBeTruthy();
    expect(relaunchToUpdate).not.toHaveBeenCalled();
  });

  it('discards the probe when the user dismisses the banner while it is in flight', async () => {
    const settle = deferredProbe();
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.ariaExpanded' }));
    await waitFor(() => expect(anyActivityBlockingRelaunch).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.dismissAria' }));
    rerender(<UpdateBanner isCollapsed={false} />);
    settle(false);

    await Promise.resolve();
    await Promise.resolve();
    expect(relaunchToUpdate).not.toHaveBeenCalled();
  });

  it('leaves no confirming state behind when dismissed mid-probe with a busy result', async () => {
    const settle = deferredProbe();
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.ariaExpanded' }));
    await waitFor(() => expect(anyActivityBlockingRelaunch).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.dismissAria' }));
    rerender(<UpdateBanner isCollapsed={false} />);
    expect(screen.queryByRole('button', { name: 'update.banner.ariaExpanded' })).toBeNull();

    settle(true);
    await Promise.resolve();
    await Promise.resolve();

    dismissState.dismissed = false;
    rerender(<UpdateBanner isCollapsed={false} />);

    expect(screen.getByRole('button', { name: 'update.banner.ariaExpanded' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'update.banner.confirmAria' })).toBeNull();
    expect(relaunchToUpdate).not.toHaveBeenCalled();
  });

  it('discards the probe when the ready patch gets superseded while it is in flight', async () => {
    const settle = deferredProbe();
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.ariaExpanded' }));
    await waitFor(() => expect(anyActivityBlockingRelaunch).toHaveBeenCalledTimes(1));

    updateStatus.current = { status: 'superseding', version: '1.2.3', errorCode: null };
    rerender(<UpdateBanner isCollapsed={false} />);
    settle(false);

    await Promise.resolve();
    await Promise.resolve();
    expect(relaunchToUpdate).not.toHaveBeenCalled();
    expect(screen.getByText('update.banner.preparingButton')).toBeTruthy();
  });

  it('discards the probe when the component unmounts while it is in flight', async () => {
    const settle = deferredProbe();
    const { unmount } = render(<UpdateBanner isCollapsed={false} />);

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.ariaExpanded' }));
    await waitFor(() => expect(anyActivityBlockingRelaunch).toHaveBeenCalledTimes(1));

    unmount();
    settle(false);

    await Promise.resolve();
    await Promise.resolve();
    expect(relaunchToUpdate).not.toHaveBeenCalled();
  });
});


describe('UpdateBanner relaunch activity summary', () => {
  function withDescribe(impl: () => Promise<unknown>) {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        anyActivityBlockingRelaunch,
        describeRelaunchBlockingActivity: impl,
        relaunchToUpdate,
        openExternal,
        clientEndpoints: { websiteUrl: 'https://cindy.ai' },
      },
    });
  }

  function deferredDescribe(): (value: unknown) => void {
    let settle!: (value: unknown) => void;
    withDescribe(() => new Promise((resolve) => { settle = resolve; }));
    return (value) => settle(value);
  }

  const namedHint = "After restarting, eligible work resumes automatically: Cindy and Mika's replies. Restarting stops a background command.";

  it('names every interrupting activity and can still be cancelled', async () => {
    withDescribe(async () => ({
      busy: true,
      categories: ['background-command', 'companion'],
      companionNames: ['Cindy', 'Mika'],
    }));
    render(<UpdateBanner isCollapsed={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'update.banner.ariaExpanded' }));
    expect(await screen.findByText(namedHint)).toBeTruthy();
    expect(screen.queryByText('update.banner.confirmBusyHint')).toBeNull();
    expect(anyActivityBlockingRelaunch).not.toHaveBeenCalled();
    expect(relaunchToUpdate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'update.banner.cancelAria' }));
    expect(relaunchToUpdate).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'update.banner.ariaExpanded' })).toBeTruthy();
    expect(screen.queryByText(namedHint)).toBeNull();
  });

  it('hides an unsafe name and still shows the category', async () => {
    withDescribe(async () => ({
      busy: true,
      categories: ['companion'],
      companionNames: ['3c4c962a-1111-4111-8111-111111111111'],
    }));
    render(<UpdateBanner isCollapsed={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'update.banner.ariaExpanded' }));
    const hint = "After restarting, eligible work resumes automatically: a teammate's reply.";
    expect(await screen.findByText(hint)).toBeTruthy();
    expect(screen.queryByText('3c4c962a-1111-4111-8111-111111111111')).toBeNull();
    expect(relaunchToUpdate).not.toHaveBeenCalled();
  });

  it('keeps the generic warning when the summary has no category', async () => {
    withDescribe(async () => ({ busy: true, categories: [], companionNames: [] }));
    render(<UpdateBanner isCollapsed={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'update.banner.ariaExpanded' }));
    expect(await screen.findByText('update.banner.confirmBusyHint')).toBeTruthy();
    expect(relaunchToUpdate).not.toHaveBeenCalled();
  });

  it('relaunches immediately when the summary says nothing is running', async () => {
    withDescribe(async () => ({ busy: false, categories: ['companion'], companionNames: ['Cindy'] }));
    render(<UpdateBanner isCollapsed={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'update.banner.ariaExpanded' }));
    await waitFor(() => expect(relaunchToUpdate).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: 'update.banner.confirmAria' })).toBeNull();
  });

  it('fails closed to the generic warning when the summary shape is unusable', async () => {
    withDescribe(async () => ({ categories: ['companion'] }));
    render(<UpdateBanner isCollapsed={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'update.banner.ariaExpanded' }));
    expect(await screen.findByText('update.banner.confirmBusyHint')).toBeTruthy();
    expect(relaunchToUpdate).not.toHaveBeenCalled();
  });

  it('fails closed when the summary probe rejects', async () => {
    withDescribe(() => Promise.reject(new Error('ipc channel closed')));
    render(<UpdateBanner isCollapsed={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'update.banner.ariaExpanded' }));
    expect(await screen.findByText('update.banner.confirmBusyHint')).toBeTruthy();
    expect(relaunchToUpdate).not.toHaveBeenCalled();
  });

  it('discards a late summary after the user dismisses the banner', async () => {
    const settle = deferredDescribe();
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'update.banner.ariaExpanded' }));
    fireEvent.click(screen.getByRole('button', { name: 'update.banner.dismissAria' }));
    rerender(<UpdateBanner isCollapsed={false} />);
    settle({ busy: false, categories: [], companionNames: [] });
    await Promise.resolve();
    await Promise.resolve();
    expect(relaunchToUpdate).not.toHaveBeenCalled();
  });

  it('discards a late summary when the ready patch is replaced', async () => {
    const settle = deferredDescribe();
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'update.banner.ariaExpanded' }));
    updateStatus.current = { status: 'superseding', version: '1.2.3', errorCode: null };
    rerender(<UpdateBanner isCollapsed={false} />);
    settle({ busy: false, categories: [], companionNames: [] });
    await Promise.resolve();
    await Promise.resolve();
    expect(relaunchToUpdate).not.toHaveBeenCalled();
    expect(screen.getByText('update.banner.preparingButton')).toBeTruthy();
  });
});

describe('formatRelaunchActivityHint builds a complete sentence', () => {
  function translate(dict: Record<string, string>) {
    return (key: string, vars?: Record<string, string>) => {
      const template = dict[key] ?? key;
      if (!vars) return template;
      return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => vars[name] ?? '');
    };
  }

  const shared = {
    'update.banner.activityJoiner': ', ',
    'update.banner.activityJoinerPair': ' and ',
    'update.banner.activityJoinerLast': ', and ',
    'update.banner.activityNameJoiner': ', ',
    'update.banner.activityNameJoinerPair': ' and ',
    'update.banner.activityNameJoinerLast': ', and ',
  };

  it('uses full English sentences distinguishing resumable, non-resumable, and mixed activities', () => {
    const t = translate({
      ...shared,
      'update.banner.confirmBusyActivities': 'Restarting will stop {{activities}}.',
      'update.banner.confirmBusyResumable': en.update.banner.confirmBusyResumable,
      'update.banner.confirmBusyMixed': en.update.banner.confirmBusyMixed,
      'update.banner.activity.companion': "a teammate's reply",
      'update.banner.activity.companionOne': "{{names}}'s reply",
      'update.banner.activity.companionOther': "{{names}}'s replies",
      'update.banner.activity.backgroundCommand': 'a background command',
      'update.banner.activity.conversation': 'a chat in progress',
    });
    expect(formatRelaunchActivityHint(t, {
      categories: ['background-command'],
      companionNames: [],
    })).toBe('Restarting will stop a background command.');
    expect(formatRelaunchActivityHint(t, {
      categories: ['companion'],
      companionNames: ['Cindy'],
    })).toBe("After restarting, eligible work resumes automatically: Cindy's reply.");
    expect(formatRelaunchActivityHint(t, {
      categories: ['companion', 'background-command'],
      companionNames: ['Cindy', 'Mika'],
    })).toBe("After restarting, eligible work resumes automatically: Cindy and Mika's replies. Restarting stops a background command.");
    expect(formatRelaunchActivityHint(t, {
      categories: ['companion', 'conversation', 'background-command'],
      companionNames: [],
    })).toBe("After restarting, eligible work resumes automatically: a teammate's reply and a chat in progress. Restarting stops a background command.");
    expect(formatRelaunchActivityHint(t, {
      categories: ['companion'],
      companionNames: ['Ada', 'Bea', 'Cleo', 'Dora'],
    })).toBe("After restarting, eligible work resumes automatically: a teammate's reply.");
  });

  it('builds Japanese sentences for resumable and non-resumable activities', () => {
    const t = translate({
      'update.banner.confirmBusyActivities': '再起動すると、{{activities}}は停止されます。',
      'update.banner.confirmBusyResumable': '再起動後、{{activities}}は自動的に再開されます。',
      'update.banner.confirmBusyMixed': '再起動後、{{resumable}}は自動で再開されますが、{{nonResumable}}は停止されます。',
      'update.banner.activityJoiner': '、',
      'update.banner.activityJoinerPair': '、',
      'update.banner.activityJoinerLast': '、',
      'update.banner.activityNameJoiner': '、',
      'update.banner.activityNameJoinerPair': 'と',
      'update.banner.activityNameJoinerLast': '、',
      'update.banner.activity.companionOne': '仲間 {{names}}の返信',
      'update.banner.activity.companionOther': '仲間 {{names}}の返信',
      'update.banner.activity.backgroundCommand': 'バックグラウンドコマンド',
    });
    expect(formatRelaunchActivityHint(t, {
      categories: ['background-command'],
      companionNames: [],
    })).toBe('再起動すると、バックグラウンドコマンドは停止されます。');
    expect(formatRelaunchActivityHint(t, {
      categories: ['companion'],
      companionNames: ['Cindy'],
    })).toBe('再起動後、仲間 Cindyの返信は自動的に再開されます。');
    expect(formatRelaunchActivityHint(t, {
      categories: ['companion'],
      companionNames: ['Cindy', 'Mika'],
    })).toBe('再起動後、仲間 CindyとMikaの返信は自動的に再開されます。');
  });

  it('keeps the Chinese summary clear for resumable, non-resumable, and mixed activities', () => {
    const t = translate({
      'update.banner.confirmBusyActivities': '重启会中止{{activities}}。',
      'update.banner.confirmBusyResumable': '重启后会自动继续{{activities}}。',
      'update.banner.confirmBusyMixed': '重启后会自动继续{{resumable}}，但会中止{{nonResumable}}。',
      'update.banner.activityJoiner': '、',
      'update.banner.activityJoinerPair': '、',
      'update.banner.activityJoinerLast': '、',
      'update.banner.activityNameJoiner': '、',
      'update.banner.activityNameJoinerPair': '、',
      'update.banner.activityNameJoinerLast': '、',
      'update.banner.activity.companionOne': '伙伴 {{names}} 的回复',
      'update.banner.activity.companionOther': '伙伴 {{names}} 的回复',
      'update.banner.activity.conversation': '正在进行的对话',
      'update.banner.activity.backgroundCommand': '后台命令',
    });
    expect(formatRelaunchActivityHint(t, {
      categories: ['companion', 'conversation'],
      companionNames: ['Cindy', 'Mika'],
    })).toBe('重启后会自动继续伙伴 Cindy、Mika 的回复、正在进行的对话。');
    expect(formatRelaunchActivityHint(t, {
      categories: ['companion', 'conversation', 'background-command'],
      companionNames: ['Cindy', 'Mika'],
    })).toBe('重启后会自动继续伙伴 Cindy、Mika 的回复、正在进行的对话，但会中止后台命令。');
  });
});
