// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { markMobileOnboardingEligible, readMobileOnboardingState } from '@/onboarding/mobileOnboardingStore';
import OnboardingScreen from '../../app/onboarding';

type HostProps = {
  children?: ReactNode;
  accessibilityRole?: string;
  accessibilityLabel?: string;
  onPress?: () => void;
};

const h = vi.hoisted(() => ({
  accountId: '',
  replace: vi.fn(),
  storage: new Map<string, string>(),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => h.storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      h.storage.set(key, value);
    }),
  },
}));
vi.mock('react-native', async () => {
  const { createElement: el } = await import('react');
  const host = ({ children, accessibilityRole, accessibilityLabel }: HostProps) =>
    el('div', { role: accessibilityRole, 'aria-label': accessibilityLabel }, children);
  return {
    View: host,
    Pressable: ({ onPress, ...rest }: HostProps) =>
      el('div', { role: rest.accessibilityRole, 'aria-label': rest.accessibilityLabel, onClick: onPress }, rest.children),
    Image: () => null,
    PanResponder: { create: () => ({ panHandlers: {} }) },
    StyleSheet: { create: (styles: unknown) => styles },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
    Animated: {
      Value: class { setValue() {} stopAnimation() {} },
      View: host,
      spring: () => ({ start() {} }),
    },
  };
});
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: ({ children }: { children: ReactNode }) => <main>{children}</main> }));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return {
    Stack: { Screen: () => null },
    Redirect: ({ href }: { href: string }) => { useEffect(() => h.replace(href), [href]); return null; },
    useRouter: () => ({ replace: h.replace }),
  };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('lucide-react-native', () => ({ ChevronRight: () => null, Moon: () => null, Sun: () => null }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span> }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: { id: h.accountId } }) }));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: {}, mode: 'light', setPreference: vi.fn() }),
  fontWeight: {}, iconSize: {}, iconStroke: {}, lineHeight: {}, radius: {}, typeScale: {},
}));

beforeEach(() => { h.replace.mockClear(); h.storage.clear(); });
afterEach(cleanup);

async function renderEligible(accountId: string) {
  h.accountId = accountId;
  await markMobileOnboardingEligible(accountId);
  render(<OnboardingScreen />);
}

async function expectLandingOnHomeOnce(accountId: string) {
  expect(h.replace).toHaveBeenCalledTimes(1);
  expect(h.replace).toHaveBeenLastCalledWith('/');
  expect(await readMobileOnboardingState(accountId)).toBe('completed');
  expect(vi.mocked(AsyncStorage.setItem)).toHaveBeenCalledWith(expect.stringContaining(encodeURIComponent(accountId)), 'completed');
}

it('finishes through Skip with a single redirect to home', async () => {
  await renderEligible('skip-account');
  await act(async () => { fireEvent.click(screen.getByLabelText('onboarding.cindy3d.skip')); });
  await expectLandingOnHomeOnce('skip-account');
});

it('finishes from the last page primary button with a single redirect to home', async () => {
  await renderEligible('start-account');
  fireEvent.click(screen.getAllByRole('tab')[3]);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'onboarding.cindy3d.start' })); });
  await expectLandingOnHomeOnce('start-account');
});
