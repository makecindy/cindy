// @vitest-environment jsdom
import { act, useRef, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import zhSession from '@/i18n/locales/zh-CN/session.json';
import { useNewSessionWorktreeBranchList, type WorktreeBranchListSnapshot } from '@/session/useNewSessionWorktreeBranchList';
import { clearWorktreeRepoCache } from '@/session/worktreeRepoCache';

const native = vi.hoisted(() => ({ changeText: null as null | ((text: string) => void) }));

vi.mock('react-native', () => {
  const Box = ({ children, testID }: { children?: ReactNode; testID?: string }) => <div data-testid={testID}>{children}</div>;
  return {
    ActivityIndicator: () => null,
    Platform: { OS: 'android', select: () => undefined },
    PlatformColor: (name: string) => name,
    Pressable: ({ accessibilityLabel, accessibilityRole, children, disabled, onPress, testID }: {
      accessibilityLabel?: string; accessibilityRole?: string; children?: ReactNode; disabled?: boolean; onPress?: () => void; testID?: string;
    }) => (
      <div aria-disabled={disabled} aria-label={accessibilityLabel} data-testid={testID} onClick={disabled ? undefined : onPress} role={accessibilityRole}>
        {children}
      </div>
    ),
    StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
    Text: Box,
    TextInput: ({ onChangeText }: { onChangeText?: (text: string) => void }) => {
      native.changeText = onChangeText ?? null;
      return null;
    },
    View: Box,
  };
});

vi.mock('@expo/ui/swift-ui', () => {
  type Modifier = { name: string; value: unknown };
  const Box = ({ children, testID }: { children?: ReactNode; testID?: string }) => <div data-testid={testID}>{children}</div>;
  const TextField = ({ onTextChange }: { onTextChange?: (text: string) => void }) => {
    native.changeText = onTextChange ?? null;
    return null;
  };
  return {
    Button: ({ children, modifiers = [], onPress, testID }: {
      children?: ReactNode; modifiers?: Modifier[]; onPress?: () => void; testID?: string;
    }) => {
      const value = (name: string) => modifiers.find((modifier) => modifier.name === name)?.value;
      const disabled = value('disabled') === true;
      return (
        <div aria-disabled={disabled} aria-label={value('accessibilityLabel') as string} data-testid={testID} onClick={disabled ? undefined : onPress} role="button">
          {children}
        </div>
      );
    },
    HStack: Box,
    Image: () => null,
    Picker: Box,
    ProgressView: () => null,
    Spacer: () => null,
    Text: Box,
    TextField: Object.assign(TextField, { Placeholder: Box }),
    VStack: Box,
    useNativeState: () => ({ set: () => {} }),
  };
});

vi.mock('@expo/ui/swift-ui/modifiers', () => {
  const names = [
    'accessibilityAddTraits', 'accessibilityLabel', 'autocorrectionDisabled', 'background', 'buttonBorderShape', 'buttonStyle',
    'contentShape', 'controlSize', 'disabled', 'fixedSize', 'font', 'foregroundStyle', 'frame', 'labelsHidden', 'lineLimit',
    'listRowInsets', 'onSubmit', 'padding', 'pickerStyle', 'submitLabel', 'tag', 'textFieldStyle', 'textInputAutocapitalization',
  ];
  return {
    ...Object.fromEntries(names.map((name) => [name, (value: unknown) => ({ name, value })])),
    shapes: { rectangle: () => null, roundedRectangle: () => null },
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const value = key.replace(/^session\./, '').split('.').reduce<unknown>(
        (node, part) => (node as Record<string, unknown> | undefined)?.[part], zhSession,
      );
      return typeof value === 'string' ? value : key;
    },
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
vi.mock('@/components/NativeErrorNotice.ios', () => ({ NativeErrorNotice: () => null }));
vi.mock('@/session/FileBrowserSegmentedControl', () => ({ FileBrowserSegmentedControl: () => null }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/session/SheetSurface', () => ({ SheetSurface: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/session/useMobileCheckout', () => ({ formatMobileCheckoutError: () => 'blocked' }));
vi.mock('@/session/ComposerSheet', () => ({
  ComposerSheet: ({ children, nativeHeader }: { children: ReactNode; nativeHeader?: ReactNode }) => <>{nativeHeader}{children}</>,
}));
vi.mock('@/session/ComposerNativeRow', () => import('@/session/ComposerNativeRow.ios'));
vi.mock('@/session/ComposerNativeSection', () => ({
  ComposerNativeSection: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('@/session/composerSectionHeader', async () => {
  const { createContext } = await import('react');
  return { ComposerSectionSettingsHeader: createContext(false) };
});

import { WorktreeBranchSheet as DefaultSheet, type WorktreeBranchSheetProps } from '@/session/WorktreeBranchSheet';
import { WorktreeBranchSheet as IosSheet } from '@/session/WorktreeBranchSheet.ios';

const EMPTY = '暂无可选分支，点按刷新';
const FAILED = '无法读取分支，点按重试';
const LOADING = '正在读取分支…';
const NO_MATCH = '无匹配分支';
const RETRY = 'newSession.worktreeBranchSheet.retry';
const REMOTE = 'refs/remotes/origin/demo';
const noop = async () => {};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  native.changeText = null;
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
});

describe.each([['default', DefaultSheet], ['ios', IosSheet]] as const)('%s branch status', (_name, Sheet) => {
  async function draw(overrides: Partial<WorktreeBranchSheetProps> = {}) {
    const props: WorktreeBranchSheetProps = {
      visible: true,
      onClose: () => {},
      heights: { half: 400, full: 800 },
      snap: 'half',
      onSnapChange: () => {},
      bottomInset: 0,
      worktreeEnabled: true,
      activeBranch: 'HEAD',
      branches: [],
      loading: false,
      failed: false,
      sync: { busy: false, unsupported: false, disabled: false, details: '', hint: '', refresh: noop, sync: noop },
      checkout: {
        busy: false,
        refresh: async () => undefined,
        pick: noop,
        confirmSwitch: noop,
        closeDialog: () => {},
        undo: noop,
        restoreStash: noop,
        dismissNotice: () => {},
        usedWorktree: () => {},
      },
      onRetryBranches: () => {},
      onSelectBranch: () => {},
      ...overrides,
    };
    await act(async () => root.render(<Sheet {...props} />));
  }

  const retry = () => host.querySelector<HTMLElement>(`[data-testid="${RETRY}"]`);

  it.each([
    ['a successful empty list', false, EMPTY],
    ['a failed request', true, FAILED],
  ])('offers a labelled refresh button for %s', async (_case, failed, copy) => {
    const onRetryBranches = vi.fn();
    await draw({ failed, onRetryBranches });
    expect(retry()?.textContent).toBe(copy);
    expect(retry()?.getAttribute('aria-label')).toBe(copy);
    expect(retry()?.getAttribute('role')).toBe('button');
    expect(onRetryBranches).not.toHaveBeenCalled();
    await act(async () => retry()?.click());
    expect(onRetryBranches).toHaveBeenCalledOnce();
  });

  it('keeps the failure copy when a failed request still carries remote branches', async () => {
    await draw({ failed: true, remoteBranches: [REMOTE] });
    expect(retry()?.textContent).toBe(FAILED);
  });

  it.each([false, true])('shows only the loading copy while loading with failed=%s', async (failed) => {
    await draw({ loading: true, failed });
    expect(host.textContent).toContain(LOADING);
    expect(retry()).toBeNull();
  });

  it('lists remote branches when there is no local branch', async () => {
    await draw({ remoteBranches: [REMOTE] });
    expect(host.textContent).toContain('origin/demo');
    expect(retry()).toBeNull();
  });

  it('keeps the no-match copy when the search filters every branch out', async () => {
    await draw({ branches: Array.from({ length: 7 }, (_, index) => `demo-${index}`) });
    await act(async () => native.changeText?.('absent'));
    expect(host.textContent).toContain(NO_MATCH);
    expect(retry()).toBeNull();
  });

  it('follows the request through empty, loading, failed and loaded without requesting by itself', async () => {
    const onRetryBranches = vi.fn();
    await draw({ onRetryBranches });
    expect(retry()?.textContent).toBe(EMPTY);
    await draw({ onRetryBranches, visible: false });
    await draw({ onRetryBranches });
    expect(retry()?.textContent).toBe(EMPTY);
    await draw({ onRetryBranches, loading: true });
    expect(retry()).toBeNull();
    await draw({ onRetryBranches, failed: true });
    expect(retry()?.textContent).toBe(FAILED);
    await draw({ onRetryBranches, branches: ['main'] });
    expect(host.textContent).toContain('main');
    expect(retry()).toBeNull();
    expect(onRetryBranches).not.toHaveBeenCalled();
  });
});

const ELIGIBILITY = { status: 'eligible' as const, baseRepo: '/repo', sourceBranch: 'main' };
const openLink = async () => {};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  await act(async () => {
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
  });
}

async function renderPage(
  Sheet: typeof DefaultSheet,
  listBranches: (baseRepo: string) => Promise<{ branches: string[]; current: string }>,
) {
  const controls = { open: () => {}, close: () => {} };
  function Page() {
    const [worktreeBranchList, setWorktreeBranchList] = useState<WorktreeBranchListSnapshot | null>(null);
    const [visible, setVisible] = useState(false);
    const worktreeBranchListSeqRef = useRef(0);
    const worktreeBranchTargetRef = useRef({ deviceId: 'dev-1', workingDir: '/repo' });
    const loadWorktreeBranches = useNewSessionWorktreeBranchList({
      selectedDeviceId: 'dev-1',
      workingDir: '/repo',
      worktreeEligibility: ELIGIBILITY,
      maker: { worktree: { listBranches } },
      openLink,
      worktreeBranchList,
      setWorktreeBranchList,
      worktreeBranchListSeqRef,
      worktreeBranchTargetRef,
    });
    controls.open = () => {
      setVisible(true);
      loadWorktreeBranches(false);
    };
    controls.close = () => setVisible(false);
    return (
      <Sheet
        visible={visible}
        onClose={() => setVisible(false)}
        heights={{ half: 400, full: 800 }}
        snap="half"
        onSnapChange={() => {}}
        bottomInset={0}
        worktreeEnabled
        activeBranch="main"
        remoteDefaultBranch={worktreeBranchList?.remoteDefaultBranch}
        remoteBranches={worktreeBranchList?.remoteBranches}
        branches={worktreeBranchList?.branches ?? []}
        loading={Boolean(worktreeBranchList?.loading)}
        failed={Boolean(worktreeBranchList?.failed)}
        sync={{ busy: false, unsupported: false, disabled: false, details: '', hint: '', refresh: noop, sync: noop }}
        checkout={{
          busy: false,
          refresh: async () => undefined,
          pick: noop,
          confirmSwitch: noop,
          closeDialog: () => {},
          undo: noop,
          restoreStash: noop,
          dismissNotice: () => {},
          usedWorktree: () => {},
        }}
        onRetryBranches={() => loadWorktreeBranches(true)}
        onSelectBranch={() => {}}
      />
    );
  }
  root = createRoot(host);
  await act(async () => root.render(<Page />));
  return controls;
}

describe.each([['default', DefaultSheet], ['ios', IosSheet]] as const)('%s new session branch list cache', (_name, Sheet) => {
  beforeEach(() => {
    setMobileAuthOwner('branch-list-test');
    clearWorktreeRepoCache();
  });

  const retry = () => host.querySelector<HTMLElement>(`[data-testid="${RETRY}"]`);

  async function seedCachedBranches() {
    await act(async () => root.unmount());
    const firstLoad = deferred<{ branches: string[]; current: string }>();
    const first = await renderPage(Sheet, () => firstLoad.promise);
    act(() => first.open());
    expect(host.textContent).toContain(LOADING);
    await act(async () => {
      firstLoad.resolve({ branches: ['feature', 'main'], current: 'main' });
      await firstLoad.promise;
    });
    await flushMicrotasks();
    expect(host.textContent).toContain('feature');
    expect(retry()).toBeNull();
    await act(async () => root.unmount());
  }

  it('shows the retry entry instead of cached branches when refresh fails', async () => {
    await seedCachedBranches();
    const failedRefresh = deferred<{ branches: string[]; current: string }>();
    const page = await renderPage(Sheet, () => failedRefresh.promise);
    act(() => page.open());
    expect(host.textContent).toContain(LOADING);
    await act(async () => {
      failedRefresh.reject(new Error('[INTERNAL] branch-sync:git'));
      await failedRefresh.promise.catch(() => undefined);
    });
    await flushMicrotasks();
    expect(retry()?.textContent).toBe(FAILED);
    expect(host.textContent).not.toContain('feature');
  });

  it('requests branches again on reopen after failure and loads on retry', async () => {
    await seedCachedBranches();
    const firstFailure = deferred<{ branches: string[]; current: string }>();
    const secondFailure = deferred<{ branches: string[]; current: string }>();
    const retryLoad = deferred<{ branches: string[]; current: string }>();
    const listBranches = vi.fn()
      .mockImplementationOnce(() => firstFailure.promise)
      .mockImplementationOnce(() => secondFailure.promise)
      .mockImplementationOnce(() => retryLoad.promise);
    const page = await renderPage(Sheet, listBranches);
    act(() => page.open());
    expect(host.textContent).toContain(LOADING);
    await act(async () => {
      firstFailure.reject(new Error('[INTERNAL] branch-sync:git'));
      await firstFailure.promise.catch(() => undefined);
    });
    await flushMicrotasks();
    expect(retry()?.textContent).toBe(FAILED);
    expect(listBranches).toHaveBeenCalledTimes(1);

    act(() => page.close());
    act(() => page.open());
    await flushMicrotasks();
    expect(listBranches).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain(LOADING);
    await act(async () => {
      secondFailure.reject(new Error('[INTERNAL] branch-sync:git'));
      await secondFailure.promise.catch(() => undefined);
    });
    await flushMicrotasks();
    expect(retry()?.textContent).toBe(FAILED);

    await act(async () => retry()?.click());
    await flushMicrotasks();
    expect(listBranches).toHaveBeenCalledTimes(3);
    expect(host.textContent).toContain(LOADING);
    await act(async () => {
      retryLoad.resolve({ branches: ['feature', 'main', 'release'], current: 'main' });
      await retryLoad.promise;
    });
    await flushMicrotasks();
    expect(host.textContent).toContain('release');
    expect(retry()).toBeNull();
  });
});
