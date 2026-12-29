// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const OPTION = 'newSession.worktreeBranchSheet.option';
const SYNC_STATUS = 'newSession.worktreeBranchSyncStatus';
const LOCAL = Array.from({ length: 30 }, (_, index) => `feature/row-${String(index).padStart(2, '0')}`);
const REMOTE_LABELS = Array.from({ length: 30 }, (_, index) => `origin/remote-${String(index).padStart(2, '0')}`);

const native = vi.hoisted(() => ({
  rowRenders: 0,
  changeText: null as null | ((text: string) => void),
}));

vi.mock('react-native', () => ({
  ActivityIndicator: () => null,
  Platform: { OS: 'android', select: () => undefined },
  Pressable: ({ children, disabled, onPress, testID }: {
    children?: ReactNode; disabled?: boolean; onPress?: () => void; testID?: string;
  }) => {
    if (testID === OPTION) native.rowRenders += 1;
    return <button data-disabled={disabled ? 'true' : undefined} data-testid={testID} onClick={onPress}>{children}</button>;
  },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  Text: ({ children, testID }: { children?: ReactNode; testID?: string }) => <span data-testid={testID}>{children}</span>,
  TextInput: ({ onChangeText, testID, value }: { onChangeText?: (text: string) => void; testID?: string; value?: string }) => {
    native.changeText = onChangeText ?? null;
    return <input data-testid={testID} readOnly value={value ?? ''} />;
  },
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) => <div data-testid={testID}>{children}</div>,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { branch?: string }) => (values?.branch ? `${key}:${values.branch}` : key),
  }),
}));

vi.mock('lucide-react-native', () => ({
  AlertTriangle: () => null,
  Check: () => null,
  GitBranch: () => null,
  Info: () => null,
  RefreshCw: () => null,
  RotateCcw: () => null,
  Search: () => null,
  X: () => null,
}));

vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: () => null }));
vi.mock('@/session/FileBrowserSegmentedControl', () => ({ FileBrowserSegmentedControl: () => null }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/session/SheetSurface', () => ({ SheetSurface: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/session/useMobileCheckout', () => ({ formatMobileCheckoutError: () => 'blocked' }));

import type { MobileBranchSyncState } from '@/session/useMobileBranchSync';
import type { MobileCheckoutStatus } from '@/session/useMobileCheckout';
import { WorktreeBranchSheet, type WorktreeBranchSheetProps } from '@/session/WorktreeBranchSheet';

type Overrides = Partial<WorktreeBranchSheetProps>;

function checkout(): WorktreeBranchSheetProps['checkout'] {
  return {
    busy: false,
    refresh: async () => {},
    pick: async () => {},
    confirmSwitch: async () => {},
    closeDialog: () => {},
    undo: async () => {},
    restoreStash: async () => {},
    dismissNotice: () => {},
    usedWorktree: () => {},
  };
}

function sync(busy: boolean, hint: string): MobileBranchSyncState {
  return {
    busy,
    unsupported: false,
    disabled: false,
    details: '',
    hint,
    refresh: async () => {},
    sync: async () => {},
  };
}

function status(occupied: string[]): MobileCheckoutStatus {
  return {
    current: LOCAL[0],
    head: 'abc',
    files: [],
    fingerprint: 'fp',
    sessions: [],
    occupied,
    carryAllowed: true,
    stashes: [],
  };
}

function sheetProps(overrides: Overrides = {}): WorktreeBranchSheetProps {
  return {
    visible: true,
    onClose: () => {},
    heights: { half: 400, full: 800 },
    snap: 'half',
    onSnapChange: () => {},
    bottomInset: 0,
    worktreeEnabled: true,
    activeBranch: LOCAL[0],
    remoteBranches: REMOTE_LABELS.map((label) => `refs/remotes/${label}`),
    branches: LOCAL,
    loading: false,
    failed: false,
    sync: sync(false, 'up to date'),
    checkout: checkout(),
    onRetryBranches: () => {},
    onSelectBranch: () => {},
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  native.rowRenders = 0;
  native.changeText = null;
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
});

async function draw(overrides: Overrides = {}) {
  await act(async () => root.render(<WorktreeBranchSheet {...sheetProps(overrides)} />));
}

async function type(text: string) {
  const changeText = native.changeText;
  if (!changeText) throw new Error('search input is not rendered');
  await act(async () => changeText(text));
}

function options() {
  return Array.from(host.querySelectorAll<HTMLButtonElement>(`[data-testid="${OPTION}"]`));
}

const labels = () => options().map((option) => option.textContent ?? '');
const disabled = () => options().map((option) => option.dataset.disabled === 'true');
const syncStatus = () => host.querySelector(`[data-testid="${SYNC_STATUS}"]`)?.textContent ?? '';

async function press(index: number) {
  await act(async () => options()[index].click());
}

it('does not re-render the rows that stay mounted while the search query changes', async () => {
  await draw();
  expect(labels()).toEqual([...REMOTE_LABELS, ...LOCAL]);
  const mounted = native.rowRenders;
  expect(mounted).toBe(60);

  await type('e');
  expect(labels()).toHaveLength(60);
  expect(native.rowRenders).toBe(mounted);

  await type('row-1');
  expect(labels()).toEqual(LOCAL.slice(10, 20));
  expect(native.rowRenders).toBe(mounted);

  await type('row-12');
  expect(labels()).toEqual([LOCAL[12]]);
  expect(native.rowRenders).toBe(mounted);

  await type('');
  expect(labels()).toHaveLength(60);
});

it('keeps rows untouched when the parent re-renders with new callbacks and refreshed status', async () => {
  const first = vi.fn();
  const latest = vi.fn();
  await draw({ onSelectBranch: first, sync: sync(false, 'up to date'), checkout: checkout() });
  const mounted = native.rowRenders;
  expect(mounted).toBe(60);

  await draw({ onSelectBranch: latest, sync: sync(true, 'fetching'), checkout: checkout() });
  expect(syncStatus()).toBe('fetching');
  expect(native.rowRenders).toBe(mounted);

  await draw({ onSelectBranch: latest, activeBranch: LOCAL[1], sync: sync(true, 'fetching'), checkout: checkout() });
  expect(native.rowRenders).toBe(mounted + 2);

  await type('row-1');
  expect(labels()).toEqual(LOCAL.slice(10, 20));
  await press(0);
  expect(latest).toHaveBeenCalledExactlyOnceWith(LOCAL[10]);
  expect(first).not.toHaveBeenCalled();
  expect(labels()).toHaveLength(60);
});

it('re-renders only the rows whose occupancy changed after a status refresh', async () => {
  const onSelectBranch = vi.fn();
  const checkoutMode = { worktreeEnabled: false, onSelectBranch } as const;
  await draw({ ...checkoutMode, checkout: { ...checkout(), status: status([LOCAL[1]]) } });
  const mounted = native.rowRenders;
  expect(mounted).toBe(60);
  expect(disabled().slice(30, 33)).toEqual([false, true, false]);

  await draw({ ...checkoutMode, checkout: { ...checkout(), status: status([LOCAL[2]]) } });
  expect(native.rowRenders).toBe(mounted + 2);
  expect(disabled().slice(30, 33)).toEqual([false, false, true]);

  await press(32);
  expect(onSelectBranch).not.toHaveBeenCalled();
  await press(31);
  expect(onSelectBranch).toHaveBeenCalledExactlyOnceWith(LOCAL[1]);
});
