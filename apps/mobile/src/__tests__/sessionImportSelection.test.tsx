// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionImportSheet } from '@/session/SessionImportSheet';

const link = vi.hoisted(() => ({ invoke: vi.fn(), openLink: vi.fn() }));
vi.mock('@/device-link/useDeviceLinkActions', () => ({ useDeviceLinkActions: () => link }));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' }, Dimensions: { get: () => ({ width: 840, height: 720 }) },
  StyleSheet: { create: (value: unknown) => value },
  ActivityIndicator: () => null,
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children, onPress, disabled, accessibilityState, accessibilityRole, testID }: {
    children: ReactNode; onPress?(): void; disabled: boolean; testID: string;
    accessibilityRole: string; accessibilityState: { checked?: boolean; disabled?: boolean };
  }) => <button role={accessibilityRole} data-testid={testID} disabled={disabled} onClick={onPress}
    aria-disabled={accessibilityState.disabled} aria-checked={accessibilityState.checked}>
      {accessibilityRole === 'checkbox' ? null : children}
    </button>,
}));
vi.mock('@/session/CompanionSheet', () => ({
  CompanionSheet: ({ children, footer }: { children: ReactNode; footer: ReactNode }) => <>{children}{footer}</>,
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, accessibilityRole, accessibilityLiveRegion }: {
    children: ReactNode; accessibilityRole?: string; accessibilityLiveRegion?: 'polite';
  }) => <span role={accessibilityRole} aria-live={accessibilityLiveRegion}>{children}</span>,
  TextInput: () => null,
}));
vi.mock('@/components/QuietSyncIndicator', () => ({ QuietSyncIndicator: () => null }));
vi.mock('@/hooks/useLoopingAnimation', () => ({ useLoopingAnimation: () => false }));
vi.mock('@/components/MobileAgentMark', () => ({ MobileAgentMark: () => null }));
vi.mock('react-native-svg', () => ({ default: () => null, G: () => null, Path: () => null }));
vi.mock('lucide-react-native', () => ({ Check: () => null }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}), iconSize: {}, iconStroke: {} }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string, vars?: { count: number }) => `${key}:${vars?.count ?? ''}` }),
}));

afterEach(() => { cleanup(); vi.resetAllMocks(); });

async function selectAll(count: number) {
  const candidates = Array.from({ length: count }, (_, i) => ({
    key: `codex:${i}`, title: `Task ${i}`, source: 'codex', group: 'p', groupName: 'Project', sizeBytes: 64,
  }));
  link.invoke.mockResolvedValueOnce({ blocks: [] }).mockResolvedValueOnce({
    blocks: [{ primitive: 'session-import', data: { kind: 'scan', candidates, total: count } }],
  }).mockResolvedValue({ result: null });
  const view = render(<SessionImportSheet visible deviceId="host" deviceName="Laptop" online
    onClose={() => {}} onOpenSession={() => {}} />);
  await act(async () => {});
  const rows = [...view.container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')];
  expect(rows).toHaveLength(count);
  act(() => rows.forEach(row => row.click()));
  const start = view.getByTestId('sessionImport.start');
  const imports = () => link.invoke.mock.calls.map(call => call[2][0]).filter(request => request.actionId === 'import');
  return { view, rows, start, imports, keys: candidates.map(c => c.key) };
}

it('keeps all checked sessions instead of confirming 401 and silently importing only the first 400', async () => {
  const { view, rows, start, imports, keys } = await selectAll(401);
  await act(async () => start.click());
  await act(async () => start.click());
  expect(imports()).toHaveLength(0);
  expect(start.getAttribute('aria-disabled')).toBe('true');
  const warning = view.getByRole('alert');
  expect(warning.getAttribute('aria-live')).toBe('polite');
  expect(warning.textContent).toContain('groupTasks:400');
  expect(view.container.textContent).toContain('selected:401');
  expect(rows[400]!.getAttribute('aria-checked')).toBe('true');

  fireEvent.click(rows[0]!);
  expect(view.queryByRole('alert')).toBeNull();
  expect(start.getAttribute('aria-disabled')).toBe('false');
  fireEvent.click(start);
  expect(imports()).toHaveLength(0);
  expect(view.container.textContent).toContain('confirmBody:400');
  await act(async () => start.click());
  expect(imports().map(request => request.input.keys)).toEqual([keys.slice(1)]);
}, 15_000);

it('does not submit an earlier confirmation while checking the 401st task', async () => {
  const { view, rows, start, imports } = await selectAll(401);
  fireEvent.click(rows[400]!);
  fireEvent.click(start);
  expect(view.container.textContent).toContain('confirmBody:400');

  await act(async () => { rows[400]!.click(); start.click(); });
  expect(imports()).toHaveLength(0);
  expect(start.getAttribute('aria-disabled')).toBe('true');
  expect(view.container.textContent).toContain('selected:401');
}, 15_000);

it('still starts a small selection in one tap', async () => {
  const { start, imports, keys } = await selectAll(2);
  await act(async () => start.click());
  expect(imports().map(request => request.input.keys)).toEqual([keys]);
});
