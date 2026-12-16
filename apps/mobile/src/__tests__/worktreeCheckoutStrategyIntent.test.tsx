// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { WorktreeCheckoutConflictSheet } from '@/session/WorktreeCheckoutConflictSheet';
import { useMobileCheckout, type MobileCheckoutController, type MobileCheckoutRequest, type MobileCheckoutStatus } from '@/session/useMobileCheckout';

vi.mock('react-native', () => ({
  Pressable: ({ children, onPress, accessibilityState, testID, disabled }: {
    children?: ReactNode; onPress(): void; accessibilityState?: { checked?: boolean }; testID?: string; disabled?: boolean;
  }) => <button onClick={onPress} aria-checked={accessibilityState?.checked} data-testid={testID} disabled={disabled}>{children}</button>,
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) => <div data-testid={testID}>{children}</div>,
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('lucide-react-native', () => Object.fromEntries(
  ['Archive', 'ArrowRight', 'ChevronDown', 'ChevronUp', 'GitBranch', 'Info'].map(name => [name, () => null]),
));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span> }));
vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: () => null }));
vi.mock('@/theme', () => ({
  iconSize: {}, iconStroke: {}, fontWeight: {}, lineHeight: {}, monoFont: '', radius: {}, spacing: {}, typeScale: {},
  useTheme: () => ({ colors: {} }), useThemedStyles: (make: (colors: object) => unknown) => make({}),
}));
vi.mock('@/session/SheetModal', () => ({
  SheetModal: ({ children, visible, onRequestClose }: {
    children: ReactNode; visible: boolean; onRequestClose(): void;
  }) => visible ? <><button data-testid="newSession.checkoutNativeCancel" onClick={onRequestClose}>cancel</button>{children}</> : null,
}));
vi.mock('@cindy/maker-shared/device-link-contract', () => ({ isDeviceUnresponsiveRemoteError: () => false }));
vi.mock('@/device-link/remoteRetry', () => ({ isTransientRemoteError: () => false }));
vi.mock('@/session/SheetSurface', () => ({
  SheetSurface: ({ children, footer, snap }: { children: ReactNode; footer: ReactNode; snap: string }) =>
    <section data-snap={snap}>{children}{footer}</section>,
}));
vi.mock('@/session/ContextSheet', () => ({
  ContextSheetFooterButton: ({ label, disabled, testID, onPress }: {
    label: string; disabled?: boolean; testID: string; onPress(): void;
  }) => <button disabled={disabled} data-testid={testID} onClick={onPress}>{label}</button>,
}));

let root: Root;
let host: HTMLDivElement;
const confirmSwitch = vi.fn(async (_strategy: string) => undefined);
const onWorktree = vi.fn();
const usedWorktree = vi.fn();
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  confirmSwitch.mockClear(); onWorktree.mockClear(); usedWorktree.mockClear();
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));
const find = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="newSession.${id}"]`)!;
const press = (id: string) => act(() => find(id).click());
const checked = (strategy: string) => find('checkoutStrategy.' + strategy)?.getAttribute('aria-checked');
function render(branch: string | null, carryAllowed: boolean, fingerprint = 'first', worktree = true) {
  const checkout = {
    busy: false, closeDialog: vi.fn(), confirmSwitch, usedWorktree,
    dialog: branch === null ? undefined : { branch, status: { current: 'main', carryAllowed, fingerprint, files: ['dirty.txt'], sessions: [] } },
  } as unknown as MobileCheckoutController;
  act(() => root.render(<WorktreeCheckoutConflictSheet checkout={checkout} bottomInset={0}
    heights={{ half: 200, full: 280 }} onUseWorktree={worktree ? onWorktree : undefined} />));
}
it('preserves explicit Stash and the expanded files after a same-target recoverable status update', () => {
  render('feature', true);
  press('checkoutStrategy.stash');
  press('checkoutToggleFiles');
  press('checkoutConflictConfirm');
  render('feature', true, 'host-refresh');
  expect(checked('stash')).toBe('true');
  expect(host.querySelector('section')?.getAttribute('data-snap')).toBe('full');
  expect(Boolean(find('checkoutFilesList'))).toBe(true);
  press('checkoutConflictConfirm');
  expect(confirmSwitch.mock.calls).toEqual([['stash'], ['stash']]);
});
it('invalidates explicit Carry rather than silently retrying a different strategy', () => {
  render('feature', true);
  press('checkoutStrategy.carry');
  render('feature', false, 'host-refresh');
  expect(checked('carry')).toBe('false');
  expect(checked('stash')).toBe('false');
  expect(find('checkoutConflictConfirm').disabled).toBe(true);
  press('checkoutConflictConfirm');
  expect(confirmSwitch.mock.calls).toEqual([]);
  render('feature', true, 'another-host-refresh');
  expect(find('checkoutConflictConfirm').disabled).toBe(true);
  press('checkoutStrategy.stash');
  press('checkoutConflictConfirm');
  expect(confirmSwitch.mock.calls).toEqual([['stash']]);
});
it('does not silently replace an explicit Worktree choice that becomes unavailable', () => {
  render('feature', true);
  press('checkoutStrategy.worktree');
  render('feature', true, 'host-refresh', false);
  expect(find('checkoutConflictConfirm').disabled).toBe(true);
  press('checkoutConflictConfirm');
  expect(onWorktree.mock.calls).toEqual([]);
  expect(confirmSwitch.mock.calls).toEqual([]);
});
it('resets choices and expanded content for another target or a newly reopened dialog', () => {
  render('feature', true);
  press('checkoutStrategy.stash');
  press('checkoutToggleFiles');
  render('different-branch', true);
  expect(checked('carry')).toBe('true');
  expect(host.querySelector('section')?.getAttribute('data-snap')).toBe('half');
  press('checkoutStrategy.stash');
  render(null, true);
  render('different-branch', true);
  expect(checked('carry')).toBe('true');
});

const integrationStatus = (fingerprint: string): MobileCheckoutStatus => ({
  current: 'main', head: 'main-revision', carryAllowed: true, fingerprint,
  files: ['dirty.txt'], occupied: [], sessions: [], stashes: [],
});
const invoke = vi.fn(async (_device: string, _channel: string, [request]: [MobileCheckoutRequest]) => ({
  status: integrationStatus(request.baseRepo),
}));
function HookBackedSheet({ deviceId, baseRepo, expose }: {
  deviceId: string; baseRepo: string; expose(checkout: MobileCheckoutController): void;
}) {
  const checkout = useMobileCheckout({
    invoke: async <T,>(deviceId: string, channel: string, args: unknown[]): Promise<T> => {
      const [request] = args as [MobileCheckoutRequest];
      return await invoke(deviceId, channel, [request]) as unknown as T;
    },
    deviceId, baseRepo, supported: true, autoRefresh: false,
  });
  expose(checkout);
  return <WorktreeCheckoutConflictSheet checkout={checkout} bottomInset={0} heights={{ half: 200, full: 280 }} />;
}

it('clears a same-named branch selection across device, repo, and explicit cancel/reopen', async () => {
  invoke.mockClear();
  let current!: MobileCheckoutController;
  const expose = (checkout: MobileCheckoutController) => { current = checkout; };
  const show = (deviceId: string, baseRepo: string) =>
    act(() => root.render(<HookBackedSheet deviceId={deviceId} baseRepo={baseRepo} expose={expose} />));
  const open = async () => { await act(async () => { await current.pick('feature'); }); };
  show('synthetic-a', '/repo/alpha');
  await open();
  press('checkoutStrategy.stash');
  press('checkoutToggleFiles');

  show('synthetic-b', '/repo/alpha');
  expect(current.dialog).toBe(undefined);
  expect(Boolean(find('checkoutConflictConfirm'))).toBe(false);
  expect(invoke.mock.calls.length).toBe(1);
  await open();
  expect(checked('carry')).toBe('true');
  expect(host.querySelector('section')?.getAttribute('data-snap')).toBe('half');
  press('checkoutStrategy.stash');

  show('synthetic-b', '/repo/beta');
  expect(current.dialog).toBe(undefined);
  expect(Boolean(find('checkoutConflictConfirm'))).toBe(false);
  expect(invoke.mock.calls.length).toBe(2);
  await open();
  expect(checked('carry')).toBe('true');
  press('checkoutStrategy.stash');
  press('checkoutNativeCancel');
  expect(current.dialog).toBe(undefined);
  expect(Boolean(find('checkoutConflictConfirm'))).toBe(false);
  expect(invoke.mock.calls.length).toBe(3);
  await open();
  expect(checked('carry')).toBe('true');
  expect(invoke.mock.calls.map(([device, channel, [request]]) => [device, channel, request])).toEqual([
    ['synthetic-a', 'worktree:checkout', { action: 'status', baseRepo: '/repo/alpha', branch: 'feature' }],
    ['synthetic-b', 'worktree:checkout', { action: 'status', baseRepo: '/repo/alpha', branch: 'feature' }],
    ['synthetic-b', 'worktree:checkout', { action: 'status', baseRepo: '/repo/beta', branch: 'feature' }],
    ['synthetic-b', 'worktree:checkout', { action: 'status', baseRepo: '/repo/beta', branch: 'feature' }],
  ]);
});
