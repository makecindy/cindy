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

      expect(container.textContent).toContain('Settings → Remote Control');
      expect(container.querySelector('[data-testid="agentNetUpgrade.openSettings"]')).toBeNull();
    }
  });

  it('shows manual open fallback feedback when remote settings navigation fails', async () => {
    const onOpenSettings = vi.fn(async () => {
      throw new Error('AGENT_NET_SETTINGS_TARGET_INVALID');
    });

    act(() => {
      root.render(
        createElement(AgentNetUpgradeBanner, {
          mode: 'enable',
          variant: 'card',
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
    expect(container.querySelector('[data-testid="agentNetUpgrade.feedback"]')?.textContent).toContain(
      'Settings → Remote Control',
    );
  });
});
