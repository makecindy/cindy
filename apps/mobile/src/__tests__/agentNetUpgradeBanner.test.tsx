// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { AgentNetUpgradeBanner } from '@/device-link/AgentNetUpgradeBanner';

vi.mock('react-native', () => ({
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('div', { 'data-testid': testID }, children),
  Pressable: ({
    children,
    onPress,
    disabled,
    testID,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    testID?: string;
    accessibilityLabel?: string;
  }) =>
    createElement(
      'button',
      {
        type: 'button',
        disabled,
        onClick: onPress,
        'data-testid': testID,
        'aria-label': accessibilityLabel,
      },
      children,
    ),
  StyleSheet: { create: (styles: unknown) => styles },
}));

vi.mock('lucide-react-native', () => ({
  Waypoints: () => null,
  X: () => null,
}));

vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('span', { 'data-testid': testID }, children),
}));

vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({
      colors: tokens.lightColors,
    }),
    useThemedStyles: <T,>(factory: (colors: typeof tokens.lightColors) => T) =>
      factory(tokens.lightColors),
  };
});

describe('AgentNetUpgradeBanner', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await i18n.changeLanguage('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it.each(['card', 'bar'] as const)('keeps the latest %s result after a rename and retry', async (variant) => {
    let rejectFirst!: (error: Error) => void;
    const first = new Promise<void>((_, reject) => { rejectFirst = reject; });
    const onOpenSettings = vi.fn().mockReturnValueOnce(first).mockResolvedValue(undefined);
    const renderBanner = (deviceName: string) => act(() => {
      root.render(createElement(AgentNetUpgradeBanner, {
        mode: 'enable', variant, deviceName, canOpenSettings: true, onOpenSettings,
      }));
    });
    const open = () => container.querySelector<HTMLButtonElement>('[data-testid="agentNetUpgrade.openSettings"]')!.click();

    renderBanner('Old name');
    act(open);
    renderBanner('Office');
    await act(async () => open());
    expect(container.textContent).toContain('Opened Remote Connection settings on Office.');
    await act(async () => rejectFirst(new Error('timeout')));
    expect(container.textContent).toContain('Opened Remote Connection settings on Office.');
  });

  it.each(['card', 'bar'] as const)('reports a pending %s failure after a rename without retry', async (variant) => {
    let fail!: (error: Error) => void;
    const pending = new Promise<void>((_, reject) => { fail = reject; });
    const renderBanner = (deviceName: string) => act(() => {
      root.render(createElement(AgentNetUpgradeBanner, {
        mode: 'enable', variant, deviceName, canOpenSettings: true, onOpenSettings: () => pending,
      }));
    });

    renderBanner('Old name');
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="agentNetUpgrade.openSettings"]')!.click());
    renderBanner('Office');
    await act(async () => fail(new Error('timeout')));
    expect(container.textContent).toContain('Could not open settings on this computer. Open Settings → Remote Connection on the computer.');
  });

  it.each(['card', 'bar'] as const)('keeps the pending %s action across a remote control toggle and uses the current name', async (variant) => {
    let succeed!: () => void;
    const pending = new Promise<void>((resolve) => { succeed = resolve; });
    const renderBanner = (canOpenSettings: boolean, deviceName = 'Old name') => act(() => {
      root.render(createElement(AgentNetUpgradeBanner, {
        mode: 'enable', variant, deviceName, canOpenSettings, onOpenSettings: () => pending,
      }));
    });
    const button = () => container.querySelector<HTMLButtonElement>('[data-testid="agentNetUpgrade.openSettings"]')!;

    renderBanner(true);
    act(() => button().click());
    renderBanner(false);
    renderBanner(true);
    expect(button().disabled).toBe(true);
    renderBanner(true, 'Office');
    await act(async () => succeed());
    expect(container.textContent).toContain('Opened Remote Connection settings on Office.');
  });

  it('restores manual guidance when remote control is disabled after opening settings', async () => {
    const onOpenSettings = vi.fn().mockResolvedValue(undefined);
    const renderBar = (canOpenSettings: boolean) => act(() => {
      root.render(createElement(AgentNetUpgradeBanner, {
        mode: 'enable', variant: 'bar', deviceName: 'Office', canOpenSettings, onOpenSettings,
      }));
    });
    renderBar(true);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="agentNetUpgrade.openSettings"]')!.click();
    });
    expect(container.textContent).toContain('Opened Remote Connection settings on Office.');
    renderBar(false);
    expect(container.textContent).toContain('Settings → Remote Connection');
  });

  it('shows manual settings path guidance when remote navigation is unavailable', () => {
    for (const variant of ['card', 'bar'] as const) {
      act(() => {
        root.render(
          createElement(AgentNetUpgradeBanner, {
            mode: 'enable',
            variant,
            deviceName: 'Mac Studio',
            canOpenSettings: false,
          }),
        );
      });

      expect(container.textContent).toContain('Settings → Remote Connection');
      expect(container.querySelector('[data-testid="agentNetUpgrade.openSettings"]')).toBeNull();
    }
  });

  it.each([
    ['card', false, 'Settings → Remote Connection'],
    ['bar', false, 'Settings → Remote Connection'],
    ['bar', true, 'Opened Remote Connection settings on Mac Studio.'],
  ] as const)('shows %s feedback when remote navigation success is %s', async (variant, succeeded, feedback) => {
    const onOpenSettings = vi.fn().mockResolvedValue(undefined);
    if (!succeeded) onOpenSettings.mockRejectedValue(new Error('AGENT_NET_SETTINGS_TARGET_INVALID'));

    act(() => {
      root.render(
        createElement(AgentNetUpgradeBanner, {
          mode: 'enable',
          variant,
          deviceName: 'Mac Studio',
          canOpenSettings: true,
          onOpenSettings,
        }),
      );
    });

    const button = container.querySelector('[data-testid="agentNetUpgrade.openSettings"]') as HTMLButtonElement | null;
    expect(button).not.toBeNull();

    await act(async () => {
      button!.click();
    });

    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain(feedback);
  });
});
