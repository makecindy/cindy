// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { __test_internals } from '@/session/expandedBlockMemory';
import { MobileTurnChangesCard } from '@/session/MobileTurnChangesCard';
import type { MobileTurnChanges } from '@/session/mobileTurnChanges';

type NodeProps = {
  accessibilityLabel?: string;
  accessibilityState?: { expanded?: boolean };
  onPress?: () => void;
  testID?: string;
  children?: ReactNode;
};

vi.mock('react-native', () => ({
  View: ({ children, testID }: NodeProps) => <div data-testid={testID}>{children}</div>,
  Pressable: ({ accessibilityLabel, accessibilityState, onPress, testID, children }: NodeProps) => (
    <button aria-expanded={accessibilityState?.expanded} aria-label={accessibilityLabel} data-testid={testID} onClick={onPress}>{children}</button>
  ),
  Animated: { View: ({ children }: NodeProps) => <div>{children}</div>, Value: class { setValue() {} } },
  Easing: {},
  Platform: { select: (options: Record<string, unknown>) => options.ios },
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, values?: object) => [key.split('.').at(-1), ...Object.values(values ?? {})].join(' ') }),
}));
vi.mock('lucide-react-native', () => ({
  ChevronDown: () => null, ChevronRight: () => null, ChevronUp: () => null, FileDiff: () => null,
}));
vi.mock('@/components/FileTypeIcon', () => ({ FileTypeIcon: () => null }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: NodeProps) => <span>{children}</span> }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/platform/haptics', () => ({ playHaptic: () => {} }));

const summary = (fileCount: number, listed = fileCount): MobileTurnChanges => ({
  id: 'turn', anchorClientId: 'u1', fileCount, additions: 504, deletions: 136, partial: false,
  files: Array.from({ length: listed }, (_, index) => ({ name: `file-${index}.ts`, additions: index, deletions: 0 })),
});
const names = () => screen.queryAllByText(/^file-\d+\.ts$/).length;

afterEach(() => {
  cleanup();
  __test_internals.reset();
});

it('stays one line until opened, then lists every file in two steps and closes from the end', () => {
  render(<MobileTurnChangesCard summary={summary(60, 50)} />);
  const header = screen.getByTestId('message.turnChanges.toggle');
  expect(header.textContent).toBe('title 60+504 −136');
  expect(header.getAttribute('aria-expanded')).toBe('false');
  expect(names()).toBe(0);

  fireEvent.click(header);
  expect(header.getAttribute('aria-expanded')).toBe('true');
  expect(names()).toBe(8);
  expect(screen.queryByText('moreFiles 10')).toBeNull();

  fireEvent.click(screen.getByText('showAll'));
  expect(names()).toBe(50);
  expect(screen.getByText('moreFiles 10')).toBeTruthy();

  fireEvent.click(screen.getByText('showLess'));
  expect(names()).toBe(0);
  fireEvent.click(header);
  expect(names()).toBe(8);
});

it('reads the incomplete-record note in the button label for screen readers', () => {
  render(<MobileTurnChangesCard summary={{ ...summary(3), partial: true }} />);
  expect(screen.getByTestId('message.turnChanges.toggle').getAttribute('aria-label')).toBe('title 3 · +504 −136 · partial');
});

it('names a single changed file in the title instead of hiding it behind a tap', () => {
  render(<MobileTurnChangesCard summary={summary(1)} />);
  expect(screen.getByText('single file-0.ts')).toBeTruthy();
  expect(screen.queryByTestId('message.turnChanges.toggle')).toBeNull();
});
