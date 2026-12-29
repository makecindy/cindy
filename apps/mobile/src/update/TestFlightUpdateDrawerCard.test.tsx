// @vitest-environment jsdom
import React, { type ReactNode } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => new Map<string, string>());

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      storage.set(key, value);
    }),
  },
}));

vi.mock('react-native', () => {
  const Box = ({
    children,
    testID,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    testID?: string;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <div
      aria-label={accessibilityLabel}
      data-testid={testID}
      onClick={onPress}
    >
      {children}
    </div>
  );
  return {
    View: Box,
    Pressable: Box,
    StyleSheet: {
      create: (value: unknown) => value,
      hairlineWidth: 1,
    },
  };
});

vi.mock('lucide-react-native', () => ({
  ChevronRight: () => null,
  Flame: () => null,
  X: () => null,
}));

vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));

vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: { statusAccent: '#EA6B17', textSecondary: '#4D4D4A', textTertiary: '#686864' } }),
  useThemedStyles: () => ({}),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, string>) =>
      vars?.version ? `${key}:${vars.version}` : key,
  }),
}));

import { TestFlightUpdateDrawerCard } from './TestFlightUpdateDrawerCard';
import {
  TestFlightSettingsUpdateDot,
  TestFlightUpdateBadge,
} from './TestFlightUpdateIndicators';
import { testFlightUpdateStore } from './testFlightUpdateStore';

describe('TestFlightUpdateDrawerCard & indicators', () => {
  beforeEach(() => {
    storage.clear();
    testFlightUpdateStore.resetForTest();
  });

  afterEach(() => {
    cleanup();
    testFlightUpdateStore.resetForTest();
  });

  it('renders drawer card for L2 native update, opens sheet on tap, and collapses to settings dot on dismiss', () => {
    const onOpen = vi.fn();
    testFlightUpdateStore.applyEvaluation({
      needsUpdate: true,
      forced: false,
      tier: 'recommended',
      nativeShellChanged: true,
      target: {
        tfVersion: '0.999.0',
        buildNumber: '2026120901',
        formalVersion: '0.1.57',
        nativeShellChanged: true,
        testflightUrl: 'https://testflight.apple.com/join/Nt5eWFqx',
      },
    }, null);

    const view = render(
      <>
        <TestFlightUpdateDrawerCard onOpen={onOpen} />
        <TestFlightSettingsUpdateDot />
        <TestFlightUpdateBadge />
      </>,
    );

    expect(view.queryByTestId('home.chromeDrawer.testFlightUpdate')).not.toBeNull();
    expect(view.queryByText('update.testFlight.nativeUpdateSubtitle:0.1.57')).not.toBeNull();
    expect(view.queryByTestId('home.chromeDrawer.settingsUpdateDot')).toBeNull();
    expect(view.queryByTestId('settings.about.updateBadge')).not.toBeNull();

    fireEvent.click(view.getByTestId('home.chromeDrawer.testFlightUpdate.action'));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen.mock.calls[0]?.[0]?.buildNumber).toBe('2026120901');

    fireEvent.click(view.getByTestId('home.chromeDrawer.testFlightUpdate.dismiss'));
    expect(view.queryByTestId('home.chromeDrawer.testFlightUpdate')).toBeNull();
    expect(view.queryByTestId('home.chromeDrawer.settingsUpdateDot')).not.toBeNull();
    expect(view.queryByTestId('settings.about.updateBadge')).not.toBeNull();
  });

  it('hides drawer card and drawer settings dot for L1 silent update while keeping settings badge', () => {
    testFlightUpdateStore.applyEvaluation({
      needsUpdate: true,
      forced: false,
      tier: 'silent',
      nativeShellChanged: false,
      target: {
        tfVersion: '0.999.0',
        buildNumber: '2026120901',
        formalVersion: '0.1.57',
        nativeShellChanged: false,
        testflightUrl: 'https://testflight.apple.com/join/Nt5eWFqx',
      },
    }, null);

    const view = render(
      <>
        <TestFlightUpdateDrawerCard onOpen={vi.fn()} />
        <TestFlightSettingsUpdateDot />
        <TestFlightUpdateBadge />
      </>,
    );

    expect(view.queryByTestId('home.chromeDrawer.testFlightUpdate')).toBeNull();
    expect(view.queryByTestId('home.chromeDrawer.settingsUpdateDot')).toBeNull();
    expect(view.queryByTestId('settings.about.updateBadge')).not.toBeNull();
  });
});
