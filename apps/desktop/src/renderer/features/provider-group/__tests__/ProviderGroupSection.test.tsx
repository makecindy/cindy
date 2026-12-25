// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { createInstance } from 'i18next';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProviderGroupConfig, ProviderGroupView } from '../../../../shared/providerGroup';
import { toast } from '@/lib/toast';
import zhCN from '../../../i18n/locales/zh-CN/common.json';
import { memberStatusText, ProviderGroupSection } from '../ProviderGroupSection';
import { ProviderGroupAddDialog } from '../ProviderGroupAddDialog';
import { __testing as localGroupsTesting, useLocalProviderGroupsState } from '../useLocalProviderGroups';
import { __testing as groupViewTesting, useProviderGroup } from '../useProviderGroup';

let realLocale: ReturnType<typeof createInstance> | null = null;
const providerState = vi.hoisted(() => ({ providers: [
  { id: 'anthropic', connected: true, auth: { method: 'oauth', native: 'claude' } } as {
    id: string; connected: boolean; auth: { method: string; native: string }; subscriptionAccountKeys?: string[];
  },
] }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => realLocale ? { t: realLocale.t, i18n: realLocale } : ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && Object.keys(options).length > 0 ? `${key}:${JSON.stringify(options)}` : key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => providerState }));
let remoteCatalogs = new Map<string, { providers: Array<{ id: string; subscriptionAccountKeys?: string[] }> }>();
vi.mock('@/hooks/useDevicesProviders', () => ({ useDevicesProviders: () => remoteCatalogs }));
const confirmSpy = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: confirmSpy }) }));
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({
    children,
    onClick,
    disabled,
  }: {
    children: ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
}));
vi.mock('../GroupMemberQuota', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../GroupMemberQuota')>()),
  GroupMemberQuota: ({ id, target, offline }: { id: string; target: unknown; offline: boolean }) => (
    <div data-testid="member-quota" id={id}>
      {JSON.stringify({ target, offline })}
    </div>
  ),
}));
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock('lucide-react', () => ({
  Monitor: () => null,
  GripVertical: () => null,
  ChevronRight: () => null,
  MoreHorizontal: () => null,
  CircleMinus: () => null,
  Check: () => null,
  ChevronDown: () => null,
  ChevronUp: () => null,
  X: () => null,
  LoaderCircle: () => null,
}));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthDeviceId: () => null }));
const LOCAL = { key: 'local', kind: 'local' as const, agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false };
const MINI = {
  key: 'device:mini:anthropic-1a2b3c4d',
  kind: 'device' as const,
  agentDeviceId: 'mini',
  providerId: 'anthropic-1a2b3c4d',
  label: 'Mac mini',
  limit: 4,
  limitSet: true as const,
  weight: 1,
  paused: false,
};

let stored: ProviderGroupConfig | null = null;
let running: Record<string, number> | null = null;
const command = vi.fn();
const changed = vi.hoisted(() => ({ listener: null as null | ((event: { providerId?: string }) => void) }));

function viewOf(config: ProviderGroupConfig | null): ProviderGroupView {
  return {
    providerId: 'anthropic',
    config,
    members: (config?.members ?? []).map((m) => ({
      key: m.key,
      kind: m.kind,
      label: m.kind === 'local' ? 'Home Mac Studio' : m.label ?? m.key,
      state: m.paused ? 'paused' : m.kind === 'local' ? 'available' : 'cooling',
      running: running?.[m.key] ?? (m.kind === 'local' ? 1 : 0),
      limit: m.limit,
      weight: m.weight,
      paused: m.paused,
      ...(m.kind === 'local' ? {} : { coolingUntil: Date.UTC(2026, 9, 9, 7, 20) }),
    })),
  };
}

beforeEach(() => {
  realLocale = null;
  remoteCatalogs = new Map();
  providerState.providers = [{ id: 'anthropic', connected: true, auth: { method: 'oauth', native: 'claude' } }];
  stored = null;
  running = null;
  localGroupsTesting.reset();
  groupViewTesting.reset();
  confirmSpy.mockClear();
  changed.listener = null;
  command.mockReset();
  vi.mocked(toast.error).mockClear();
  command.mockImplementation(async (cmd: { action: string; config?: ProviderGroupConfig; expectedConfig?: ProviderGroupConfig | null }) => {
    if (cmd.action === 'list') return stored ? { anthropic: stored } : {};
    if (cmd.action === 'get') return viewOf(stored);
    if (cmd.action === 'candidates') {
      return [
        { key: MINI.key, kind: 'device', agentDeviceId: 'mini', providerId: MINI.providerId, label: 'Mac mini', providerName: 'Claude' },
        { key: 'share:s1:anthropic', kind: 'share', agentDeviceId: 'share:s1', providerId: 'anthropic', label: 'Studio-PC', providerName: 'Anthropic', ownerName: 'Kai', blocked: 'member' },
      ];
    }
    if (cmd.action === 'save-if-current' || cmd.action === 'delete-if-current') {
      if (JSON.stringify(cmd.expectedConfig) !== JSON.stringify(stored)) throw new Error('[PROVIDER_GROUP_CHANGED] changed elsewhere');
    }
    if (cmd.action === 'save-if-current') {
      stored = cmd.config ?? null;
      return viewOf(stored);
    }
    if (cmd.action === 'delete-if-current') {
      stored = null;
      return viewOf(null);
    }
    throw new Error(`unexpected ${cmd.action}`);
  });
  Object.assign(window, { electronAPI: { providerGroup: { command, onChanged: (listener: (event: { providerId?: string }) => void) => {
    changed.listener = listener;
    return () => { if (changed.listener === listener) changed.listener = null; };
  } } } });
});

afterEach(() => cleanup());

describe('ProviderGroupSection', () => {
  it.each([
    { remoteKeys: ['c', 'd'], expanded: true },
    { remoteKeys: ['c', 'd', 'e'], expanded: false },
  ])('uses the local and remote account total to determine the initial expansion ($expanded)', async ({ remoteKeys, expanded }) => {
    providerState.providers[0].subscriptionAccountKeys = ['a', 'b'];
    remoteCatalogs.set('mini', { providers: [{ id: MINI.providerId, subscriptionAccountKeys: remoteKeys }] });
    stored = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, MINI] };
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    const rows = await screen.findAllByTestId('provider-group-member');
    expect(rows.map(row => within(row).getByRole('button', { expanded }))).toHaveLength(2);
    expect(screen.queryAllByTestId('member-quota')).toHaveLength(expanded ? 2 : 0);
  });

  it('counts separately configured local account IDs even before they are materialized as rows', async () => {
    const localIds = ['extra-a', 'extra-b', 'extra-c', 'extra-d'];
    providerState.providers.push(...localIds.map(id => ({ ...providerState.providers[0], id })));
    stored = { strategy: 'expiring', autoSwitch: true, members: [LOCAL], localAccountIds: localIds };
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    const row = await screen.findByTestId('provider-group-member');
    expect(within(row).getByRole('button', { expanded: false })).toBeTruthy();
    expect(within(row).queryByTestId('member-quota')).toBeNull();
  });

  it('preserves manual collapse on a refresh and resets it when switching to another group', async () => {
    stored = { strategy: 'expiring', autoSwitch: true, members: [LOCAL] };
    const { rerender } = render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    const row = await screen.findByTestId('provider-group-member');
    fireEvent.click(within(row).getByRole('button', { expanded: true }));
    await act(async () => changed.listener?.({ providerId: 'anthropic' }));
    expect(within(row).getByRole('button', { expanded: false })).toBeTruthy();

    rerender(<ProviderGroupSection providerId="other" providerName="Other" />);
    await waitFor(() => expect(within(screen.getByTestId('provider-group-member')).getByRole('button', { expanded: true })).toBeTruthy());
  });

  it('shows the version and sharing update hint alongside the owner’s normal availability', async () => {
    stored = { strategy: 'expiring', autoSwitch: true, members: [LOCAL] };
    const base = viewOf(stored);
    base.members[0] = { ...base.members[0], appVersion: '0.1.103', guestSupport: 'needs-update' };
    command.mockImplementation(async (cmd: { action: string }) => cmd.action === 'list' ? { anthropic: stored } : base);
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    await screen.findByText('v0.1.103');
    expect(screen.getByText('providerGroup.member.version.updateRequired')).toBeTruthy();
    expect(screen.getByTestId('provider-group-member').getAttribute('data-member-state')).toBe('available');
    expect(screen.getByText('providerGroup.member.runningCount:{"count":1}')).toBeTruthy();
  });

  it('creates a group with this computer plus the selected computers', async () => {
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    expect(await screen.findByText(/providerGroup\.section\.empty/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'providerGroup.section.addComputer' }));
    const dialog = await screen.findByTestId('provider-group-add-dialog');
    const candidates = await within(dialog).findAllByTestId('provider-group-candidate');
    expect(candidates).toHaveLength(2);
    expect((within(candidates[1]).getByRole('checkbox') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(candidates[0]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'providerGroup.add.confirm' }));
    await waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({ action: 'save-if-current', expectedConfig: null })));
    const saved = command.mock.calls.find(([cmd]) => cmd.action === 'save-if-current')![0].config as ProviderGroupConfig;
    expect(saved.members.map((m) => m.key)).toEqual(['local', MINI.key]);
    expect(saved).toMatchObject({ strategy: 'expiring', autoSwitch: true });
    expect(await screen.findAllByTestId('provider-group-member')).toHaveLength(2);
    expect(toast.success).toHaveBeenCalledWith('providerGroup.toast.added:{"count":1,"provider":"Anthropic"}');
  });

  it.each(['save', 'delete'] as const)('refreshes a stale view after a rejected %s without replaying the write', async (operation) => {
    const initial: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL] };
    stored = initial;
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    await screen.findByTestId('provider-group-member');
    await waitFor(() => expect((screen.getByRole('button', { name: 'providerGroup.section.delete' }) as HTMLButtonElement).disabled).toBe(false));
    const updated = { ...initial, members: [{ ...LOCAL, limit: 8 }, MINI] };
    stored = updated;
    if (operation === 'save') {
      fireEvent.click(within(screen.getByTestId('provider-group-member')).getByRole('switch'));
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'providerGroup.section.delete' }));
    }
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('ipcError.PROVIDER_GROUP_CHANGED'));
    expect(await screen.findAllByTestId('provider-group-member')).toHaveLength(2);
    expect(stored).toEqual(updated);
    const writes = command.mock.calls.filter(([cmd]) => cmd.action.endsWith('-if-current'));
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toMatchObject({ action: `${operation}-if-current`, expectedConfig: initial });
  });

  it('shows whether the owner of a shared-in computer agreed to the people this computer shares with', async () => {
    realLocale = createInstance();
    await realLocale.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } }, interpolation: { escapeValue: false } });
    const SHARED = { key: 'share:s1:anthropic', kind: 'share' as const, agentDeviceId: 'share:s1', providerId: 'anthropic', limit: 4, weight: 1, paused: false };
    stored = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, SHARED] };
    const view = viewOf(stored);
    view.members[1] = {
      ...view.members[1],
      state: 'available',
      ownerName: 'Kai',
      reshare: {
        support: 'supported',
        guests: [
          { memberId: 'c', displayName: 'Carol', avatarUrl: null, state: 'pending' },
          { memberId: 'd', displayName: 'Dave', avatarUrl: null, state: 'approved' },
        ],
      },
    };
    command.mockImplementation(async (cmd: { action: string }) => (cmd.action === 'list' ? { anthropic: stored } : view));
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    const rows = await screen.findAllByTestId('provider-group-member');
    await waitFor(() => expect(within(rows[1]).getByTestId('provider-group-member-reshare-summary').textContent)
      .toBe('1 位分享的人等待 Kai 同意'));
    expect(within(rows[0]).queryByTestId('provider-group-member-reshare-summary')).toBeNull();
    expect(screen.queryByTestId('provider-group-member-reshare')).toBeNull();
    fireEvent.click(rows[1].querySelector<HTMLButtonElement>('button[aria-expanded]')!);
    const list = within(rows[1]).getByTestId('provider-group-member-reshare');
    expect(list.textContent).toContain('需要 Kai 逐人同意');
    const guests = within(list).getAllByTestId('provider-group-member-reshare-guest');
    expect(guests.map((guest) => guest.textContent)).toEqual(['CCarol等待同意', 'DDave已同意']);
  });

  it('expands a computer to show the quota of its own account', async () => {
    stored = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, MINI] };
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    const rows = await screen.findAllByTestId('provider-group-member');
    expect(screen.queryByTestId('member-quota')).toBeNull();
    const toggle = rows[1].querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const quota = within(rows[1]).getByTestId('member-quota');
    expect(toggle.getAttribute('aria-controls')).toBe(quota.id);
    expect(JSON.parse(quota.textContent!)).toEqual({
      target: { kind: 'device', deviceId: 'mini', providerId: MINI.providerId },
      offline: false,
    });
    fireEvent.click(rows[0].querySelector<HTMLButtonElement>('button[aria-expanded]')!);
    expect(JSON.parse(within(rows[0]).getByTestId('member-quota').textContent!).target).toEqual({
      kind: 'local',
      providerId: 'anthropic',
    });
    fireEvent.click(toggle);
    expect(within(rows[1]).queryByTestId('member-quota')).toBeNull();
  });

  it('shows each computer with its state and lets the user pause one', async () => {
    stored = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, MINI] };
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    const rows = await screen.findAllByTestId('provider-group-member');
    expect(rows[0].getAttribute('data-member-state')).toBe('available');
    expect(within(rows[0]).getByText('providerGroup.member.runningCount:{"count":1}')).toBeTruthy();
    expect(within(rows[0]).getByText('providerGroup.member.limitUnlimited')).toBeTruthy();
    expect(within(rows[1]).getByText('providerGroup.member.limitOption:{"count":4}')).toBeTruthy();
    expect(within(rows[1]).queryByText(/providerGroup\.member\.runningCount/)).toBeNull();
    expect(rows[1].getAttribute('data-member-state')).toBe('cooling');
    expect(within(rows[1]).getByText(/providerGroup\.member\.status\.coolingUntil/)).toBeTruthy();
    const localSwitch = within(rows[0]).getByRole('switch', {
      name: 'providerGroup.member.assignLocalAria:{"name":"providerGroup.member.local"}',
    });
    expect(localSwitch).toBeTruthy();
    expect(within(rows[0]).queryByRole('button', { name: 'providerGroup.member.remove' })).toBeNull();
    const moreName = (name: string) => `providerGroup.member.moreAria:{"name":"${name}"}`;
    const localMore = within(rows[0]).getByRole('button', { name: moreName('providerGroup.member.local') });
    const remoteMore = within(rows[1]).getByRole('button', { name: moreName('Mac mini') });
    expect(localMore.getAttribute('aria-disabled')).toBe('true');
    expect(localMore.hasAttribute('aria-haspopup')).toBe(false);
    expect(remoteMore.getAttribute('aria-disabled')).toBeNull();
    for (const [row, more] of [[rows[0], localMore], [rows[1], remoteMore]] as const) {
      expect(within(row).getByRole('switch').compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    fireEvent.click(
      within(rows[1]).getByRole('switch', { name: 'providerGroup.member.assignAria:{"name":"Mac mini"}' }),
    );
    await waitFor(() => expect(stored?.members[1].paused).toBe(true));
    expect(await within(rows[1]).findByText('providerGroup.member.status.paused')).toBeTruthy();
    fireEvent.click(localSwitch);
    await waitFor(() => expect(stored?.members[0].paused).toBe(true));
    expect(await within(rows[0]).findByText('providerGroup.member.status.pausedLocal')).toBeTruthy();
    expect(within(rows[0]).getByText('providerGroup.member.runningCount:{"count":1}')).toBeTruthy();
    fireEvent.click(localSwitch);
    await waitFor(() => expect(stored?.members[0].paused).toBe(false));
    await waitFor(() => expect(within(rows[0]).queryByText('providerGroup.member.status.pausedLocal')).toBeNull());
  });

  it('says idle instead of staying silent when a computer is available with nothing running', async () => {
    running = { local: 0 };
    stored = { strategy: 'expiring', autoSwitch: true, members: [LOCAL] };
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    const rows = await screen.findAllByTestId('provider-group-member');
    expect(within(rows[0]).getByText('providerGroup.member.status.idle')).toBeTruthy();
    expect(within(rows[0]).queryByText(/providerGroup\.member\.runningCount/)).toBeNull();
  });

  it('shows quota exhaustion and its reset in the collapsed row alongside running tasks', async () => {
    realLocale = createInstance();
    await realLocale.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } }, interpolation: { escapeValue: false } });
    stored = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, MINI] };
    const view = viewOf(stored);
    view.members[1] = {
      ...view.members[1], running: 2,
      usageLimit: { resetAtMs: Date.now() + (6 * 24 + 1) * 3_600_000 },
    };
    command.mockImplementation(async (cmd: { action: string }) => cmd.action === 'list' ? { anthropic: stored } : view);
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    const rows = await screen.findAllByTestId('provider-group-member');
    expect(await within(rows[1]).findByText('配额已用完 · 6天 1小时后重置')).toBeTruthy();
    expect(within(rows[1]).getByText('2 个任务运行中')).toBeTruthy();
    expect(within(rows[1]).queryByText('空闲')).toBeNull();
    expect(screen.queryByTestId('member-quota')).toBeNull();
  });

  it('sets how the group assigns tasks on this page, and turns automatic switching off', async () => {
    stored = { strategy: 'rotate', autoSwitch: true, members: [LOCAL, MINI] };
    Element.prototype.scrollIntoView ??= () => undefined;
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    await screen.findAllByTestId('provider-group-member');
    fireEvent.click(screen.getByRole('switch', { name: 'providerGroup.autoSwitch.label' }));
    await waitFor(() => expect(stored?.autoSwitch).toBe(false));
    expect(stored?.strategy).toBe('rotate');
    const control = within(screen.getByTestId('route-strategy-control'));
    await waitFor(() => expect(control.getByRole('combobox', { name: 'modelGroups.settings.pick' })).toHaveProperty('disabled', false));
    fireEvent.click(control.getByRole('combobox', { name: 'modelGroups.settings.pick' }));
    expect((await screen.findAllByRole('option')).map((option) => option.textContent)).toEqual([
      'modelGroups.strategy.expiring.title', 'modelGroups.strategy.order.title', 'modelGroups.strategy.rotate.title',
    ]);
    fireEvent.click(screen.getByRole('option', { name: 'modelGroups.strategy.order.title' }));
    await waitFor(() => expect(stored?.strategy).toBe('order'));
  });

  it('offers the stale quota skip switch only to Claude groups and saves both ways', async () => {
    stored = { strategy: 'order', autoSwitch: true, members: [LOCAL, MINI] };
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    await screen.findAllByTestId('provider-group-member');
    const staleSwitch = screen.getByRole('switch', { name: 'providerGroup.staleQuota.label' });
    fireEvent.click(staleSwitch);
    await waitFor(() => expect(stored?.staleQuotaAction).toBe('skip'));
    fireEvent.click(staleSwitch);
    await waitFor(() => expect(stored?.staleQuotaAction).toBe('allow'));
    cleanup();
    render(<ProviderGroupSection providerId="openai" providerName="OpenAI" />);
    await screen.findAllByTestId('provider-group-member');
    expect(screen.queryByRole('switch', { name: 'providerGroup.staleQuota.label' })).toBeNull();
  });

  it('reorders the other computers from their rows, keeping this computer in place', async () => {
    const STUDIO = { ...MINI, key: 'device:studio:anthropic-9z', agentDeviceId: 'studio', providerId: 'anthropic-9z', label: 'Mac Studio' };
    stored = { strategy: 'order', autoSwitch: true, members: [LOCAL, MINI, STUDIO] };
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    expect(await screen.findAllByTestId('provider-group-member')).toHaveLength(3);
    const handles = screen.getAllByRole('button', { name: /^settings\.providers\.order\.handle/ });
    expect(handles.map((handle) => handle.getAttribute('aria-label'))).toEqual([
      expect.stringContaining('Mac mini'), expect.stringContaining('Mac Studio'),
    ]);
    await act(async () => { fireEvent.keyDown(handles[0]!, { key: 'ArrowUp' }); });
    expect(stored?.members.map((member) => member.key)).toEqual([LOCAL.key, MINI.key, STUDIO.key]);
    await act(async () => { fireEvent.keyDown(handles[0]!, { key: 'ArrowDown' }); });
    await waitFor(() => expect(stored?.members.map((member) => member.key)).toEqual([LOCAL.key, STUDIO.key, MINI.key]));
  });

  it('removes a computer after confirmation', async () => {
    stored = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, MINI] };
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    const rows = await screen.findAllByTestId('provider-group-member');
    fireEvent.click(within(rows[1]).getByRole('button', { name: 'providerGroup.member.remove' }));
    await waitFor(() => expect(stored?.members.map((m) => m.key)).toEqual(['local']));
    expect(confirmSpy).toHaveBeenCalledWith(expect.objectContaining({ confirmVariant: 'destructive' }));
  });

  it('lists several accounts of one computer under that computer, each with its own settings', async () => {
    const MINI_B = { ...MINI, key: 'device:mini:anthropic-b', providerId: 'anthropic-b', providerName: 'Claude B' };
    stored = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, { ...MINI, providerName: 'Claude A' }, MINI_B] };
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    const device = await screen.findByTestId('provider-group-device');
    expect(screen.getByRole('heading', { name: 'providerGroup.section.title' }).nextElementSibling?.textContent).toBe('2');
    const header = within(device).getByTestId('provider-group-device-header');
    expect(header.textContent).toContain('Mac mini');
    expect(header.textContent).toContain('providerGroup.member.sourceDevice');
    expect(header.textContent).toContain('providerGroup.member.accountCount:{"count":2}');
    const accounts = within(device).getAllByTestId('provider-group-member');
    expect(accounts.map((row) => row.textContent?.includes('Mac mini'))).toEqual([false, false]);
    expect(accounts[0].textContent).toContain('Claude A');
    expect(accounts[1].textContent).toContain('Claude B');
    const rows = screen.getAllByTestId('provider-group-member');
    expect(rows).toHaveLength(3);
    expect(rows[0].closest('[data-testid="provider-group-device"]')).toBeNull();
    fireEvent.click(within(accounts[1]).getByRole('switch', {
      name: 'providerGroup.member.assignAria:{"name":"Mac mini · Claude B"}',
    }));
    await waitFor(() => expect(stored?.members.map((m) => m.paused)).toEqual([false, false, true]));
    fireEvent.click(within(accounts[0]).getByRole('button', { name: 'providerGroup.member.remove' }));
    await waitFor(() => expect(stored?.members.map((m) => m.key)).toEqual(['local', MINI_B.key]));
    expect(confirmSpy).toHaveBeenCalledWith(expect.objectContaining({
      title: 'providerGroup.member.removeConfirm.title:{"name":"Mac mini · Claude A"}',
    }));
    await waitFor(() => expect(screen.queryByTestId('provider-group-device')).toBeNull());
  });

  it('offers the accounts of one computer under that computer when adding, and says how many accounts were added', async () => {
    const candidates = [
      { key: MINI.key, kind: 'device', agentDeviceId: 'mini', providerId: MINI.providerId, label: 'Mac mini', providerName: 'Claude A' },
      { key: 'device:mini:anthropic-b', kind: 'device', agentDeviceId: 'mini', providerId: 'anthropic-b', label: 'Mac mini', providerName: 'Claude B' },
      { key: 'device:studio:anthropic', kind: 'device', agentDeviceId: 'studio', providerId: 'anthropic', label: 'Studio', providerName: 'Claude' },
    ];
    const base = command.getMockImplementation()!;
    command.mockImplementation(async (cmd: { action: string }) => (cmd.action === 'candidates' ? candidates : base(cmd)));
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    await screen.findByText(/providerGroup\.section\.empty/);
    fireEvent.click(screen.getByRole('button', { name: 'providerGroup.section.addComputer' }));
    const dialog = await screen.findByTestId('provider-group-add-dialog');
    const device = await within(dialog).findByTestId('provider-group-candidate-device');
    expect(device.textContent).toContain('Mac mini');
    expect(device.textContent).toContain('providerGroup.member.accountCount:{"count":2}');
    const accounts = within(device).getAllByTestId('provider-group-candidate');
    expect(accounts.map((row) => row.textContent)).toEqual(['Claude A', 'Claude B']);
    const all = within(dialog).getAllByTestId('provider-group-candidate');
    expect(all).toHaveLength(3);
    expect(all[2].closest('[data-testid="provider-group-candidate-device"]')).toBeNull();
    expect(all[2].textContent).toContain('Studio');
    expect(all[2].textContent).toContain('Claude');
    fireEvent.click(accounts[0]);
    fireEvent.click(accounts[1]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'providerGroup.add.confirm' }));
    await waitFor(() => expect(stored?.members.map((m) => m.key)).toEqual(['local', MINI.key, 'device:mini:anthropic-b']));
    expect(stored?.members.map((m) => m.providerName)).toEqual(['Anthropic', 'Claude A', 'Claude B']);
    expect(toast.success).toHaveBeenCalledWith('providerGroup.toast.addedAccounts:{"count":2,"provider":"Anthropic"}');
  });

  it('lists several shares from the same computer of one person under that computer, in the group and when adding', async () => {
    realLocale = createInstance();
    await realLocale.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } }, interpolation: { escapeValue: false } });
    const share = (id: string, providerName: string) => ({
      key: `share:${id}:anthropic`, kind: 'share' as const, agentDeviceId: `share:${id}`, providerId: 'anthropic',
      providerName, hostDeviceId: 'kai-pc', limit: 4, weight: 1, paused: false,
    });
    stored = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, share('s1', 'Claude Pro'), share('s2', 'Claude Max')] };
    const view = viewOf(stored);
    view.members = view.members.map((m) => (m.kind === 'share' ? { ...m, ownerName: 'Kai', state: 'available' as const } : m));
    const candidates = [
      { key: 'share:s1:anthropic', kind: 'share', agentDeviceId: 'share:s1', providerId: 'anthropic', label: 'Kai', providerName: 'Claude Pro', ownerName: 'Kai', hostDeviceId: 'kai-pc', blocked: 'member' },
      { key: 'share:s2:anthropic', kind: 'share', agentDeviceId: 'share:s2', providerId: 'anthropic', label: 'Kai', providerName: 'Claude Max', ownerName: 'Kai', hostDeviceId: 'kai-pc', blocked: 'member' },
    ];
    command.mockImplementation(async (cmd: { action: string }) =>
      (cmd.action === 'list' ? { anthropic: stored } : cmd.action === 'candidates' ? candidates : view));
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    const device = await screen.findByTestId('provider-group-device');
    const header = within(device).getByTestId('provider-group-device-header');
    expect(header.textContent).toContain('Kai 的电脑');
    expect(header.textContent).toContain('来自 Kai 的分享');
    expect(header.textContent).toContain('2 个账号');
    const accounts = within(device).getAllByTestId('provider-group-member');
    expect(accounts[0].textContent).toContain('Claude Pro');
    expect(accounts[1].textContent).toContain('Claude Max');
    expect(screen.getByRole('heading', { name: '电脑组' }).nextElementSibling?.textContent).toBe('2');
    fireEvent.click(screen.getByRole('button', { name: '添加电脑' }));
    const dialog = await screen.findByTestId('provider-group-add-dialog');
    const offered = await within(dialog).findByTestId('provider-group-candidate-device');
    expect(offered.textContent).toContain('Kai 的电脑');
    expect(within(offered).getAllByTestId('provider-group-candidate').map((row) => row.textContent))
      .toEqual(['Claude Pro已在组里', 'Claude Max已在组里']);
  });

  it('keeps remote management and account quotas when grouping several accounts by computer', async () => {
    const MINI_B = { ...MINI, key: 'device:mini:anthropic-b', providerId: 'anthropic-b', providerName: 'Claude B' };
    const initial: ProviderGroupConfig = {
      strategy: 'expiring', autoSwitch: true,
      members: [LOCAL, { ...MINI, providerName: 'Claude A' }, MINI_B],
    };
    let finishRead!: (value: ProviderGroupView) => void;
    command.mockImplementation(async (cmd: { request: { command: { action: string; config?: ProviderGroupConfig } } }) => {
      const inner = cmd.request.command;
      if (inner.action === 'get') return new Promise<ProviderGroupView>((resolve) => { finishRead = resolve; });
      if (inner.action === 'save-if-current') return viewOf(inner.config!);
      throw new Error('unexpected remote command');
    });
    render(<ProviderGroupSection providerId="anthropic" providerName="Claude" deviceId="owner-computer" deviceName="Owner PC" initialConfig={initial} />);
    const devices = screen.getByTestId('provider-group-device');
    const accountRows = within(devices).getAllByTestId('provider-group-member');
    expect(accountRows).toHaveLength(2);
    expect((within(accountRows[1]).getByRole('switch') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => finishRead(viewOf(initial)));
    expect(within(devices).getByTestId('provider-group-device-header').textContent).toContain('Mac mini');
    fireEvent.click(accountRows[1].querySelector<HTMLButtonElement>('button[aria-expanded]')!);
    expect(JSON.parse(within(accountRows[1]).getByTestId('member-quota').textContent!).target).toEqual({
      kind: 'device', deviceId: 'mini', providerId: 'anthropic-b',
    });
    const ownerRow = screen.getAllByTestId('provider-group-member')[0];
    expect(ownerRow.textContent).toContain('Owner PC');
    fireEvent.click(ownerRow.querySelector<HTMLButtonElement>('button[aria-expanded]')!);
    expect(JSON.parse(within(ownerRow).getByTestId('member-quota').textContent!).target).toEqual({
      kind: 'device', deviceId: 'owner-computer', providerId: 'anthropic',
    });
    fireEvent.click(within(accountRows[1]).getByRole('switch'));
    await waitFor(() => expect(command).toHaveBeenCalledWith({
      action: 'remote-manage', deviceId: 'owner-computer',
      request: { action: 'manage-group', command: {
        action: 'save-if-current', providerId: 'anthropic', expectedConfig: initial,
        config: { ...initial, members: [initial.members[0], initial.members[1], { ...MINI_B, paused: true }] },
      } },
    }));
  });

  it.each([
    { kind: 'local', deviceId: undefined },
    { kind: 'remote', deviceId: 'owner-computer' },
  ])('shows a generic subscription quota hint for a $kind OpenAI group', async ({ deviceId }) => {
    realLocale = createInstance();
    await realLocale.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } }, interpolation: { escapeValue: false } });
    stored = { strategy: 'expiring', autoSwitch: true, members: [{ ...LOCAL, providerId: 'openai' }] };
    if (deviceId) command.mockResolvedValue(viewOf(stored));
    render(<ProviderGroupSection
      providerId="openai"
      providerName="OpenAI"
      deviceId={deviceId}
      initialConfig={stored}
    />);
    await screen.findAllByTestId('provider-group-member');
    expect(screen.getByText('优先使用剩余配额较多、离重置较近的订阅，也会考虑当前负载。部分分组也会选择配额未知的来源。')).toBeTruthy();
  });
});

describe('ProviderGroupAddDialog share links', () => {
  it('guides remote managers to the group computer without starting a local share request', async () => {
    command.mockResolvedValue([]);
    render(<ProviderGroupAddDialog providerId="anthropic" providerName="Claude" deviceId="owner-computer" config={null} onSave={vi.fn()} onClose={vi.fn()} />);
    await waitFor(() => expect(command).toHaveBeenCalledWith({
      action: 'remote-manage', deviceId: 'owner-computer', request: { action: 'manage-group', command: { action: 'candidates', providerId: 'anthropic' } },
    }));
    fireEvent.click(screen.getByRole('radio', { name: 'providerGroup.add.tabLink' }));
    expect(screen.getByText('providerGroup.add.remoteLinkDescription')).toBeTruthy();
    const paste = screen.getByRole('button', { name: 'providerGroup.add.pasteLink' }) as HTMLButtonElement;
    expect(paste.disabled).toBe(true);
    fireEvent.click(paste);
    expect(screen.queryByTestId('provider-share-paste-dialog')).toBeNull();
  });

  it('keeps the share-link input available on the group computer', async () => {
    render(<ProviderGroupAddDialog providerId="anthropic" providerName="Claude" config={null} onSave={vi.fn()} onClose={vi.fn()} />);
    await screen.findAllByTestId('provider-group-candidate');
    fireEvent.click(screen.getByRole('radio', { name: 'providerGroup.add.tabLink' }));
    fireEvent.click(screen.getByRole('button', { name: 'providerGroup.add.pasteLink' }));
    expect(await screen.findByTestId('provider-share-paste-dialog')).toBeTruthy();
  });
});

describe('ProviderGroupSection reopened', () => {
  function holdNextGet() {
    command.mockImplementationOnce(() => new Promise(() => undefined));
  }

  it('shows the group it read last time right away while refreshing', async () => {
    stored = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, MINI] };
    const first = render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    expect(await screen.findAllByTestId('provider-group-member')).toHaveLength(2);
    first.unmount();

    holdNextGet();
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    const rows = screen.getAllByTestId('provider-group-member');
    expect(rows).toHaveLength(2);
    expect(rows[0].getAttribute('data-member-state')).toBe('available');
    expect(screen.queryByText('providerGroup.section.loading')).toBeNull();
  });

  it('lays out the computers from the local group settings before their live state arrives', async () => {
    stored = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, MINI] };
    const local = renderHook(() => useLocalProviderGroupsState());
    await waitFor(() => expect(local.result.current.ready).toBe(true));

    holdNextGet();
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    const rows = screen.getAllByTestId('provider-group-member');
    expect(rows).toHaveLength(2);
    expect(rows[1].getAttribute('data-member-state')).toBe('loading');
    expect(within(rows[1]).getByText('providerGroup.member.status.checking')).toBeTruthy();
    expect(screen.queryByText(/providerGroup\.section\.empty/)).toBeNull();
  });

  it('shows the empty state at once when the local settings say there is no group', async () => {
    const local = renderHook(() => useLocalProviderGroupsState());
    await waitFor(() => expect(local.result.current.ready).toBe(true));

    holdNextGet();
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    expect(screen.getByText(/providerGroup\.section\.empty/)).toBeTruthy();
    await act(async () => undefined);
  });
});

describe('memberStatusText', () => {
  const t = ((key: string, options?: Record<string, unknown>) =>
    options ? `${key}:${JSON.stringify(options)}` : key) as unknown as Parameters<typeof memberStatusText>[0];
  const cooling = (coolingUntil: number) => ({
    key: 'device:mini:anthropic', kind: 'device' as const, label: 'Mac mini', state: 'cooling' as const,
    running: 0, limit: 4, weight: 1, paused: false, coolingUntil,
  });

  it('shows only the time for a cooldown that ends today, and the date for a later one', () => {
    const now = new Date(2026, 9, 11, 9, 30).getTime();
    expect(memberStatusText(t, cooling(new Date(2026, 9, 11, 16, 0).getTime()), 'en-US', now))
      .toBe('providerGroup.member.status.coolingUntil:{"time":"16:00"}');
    expect(memberStatusText(t, cooling(new Date(2026, 9, 15, 16, 0).getTime()), 'en-US', now))
      .toBe('providerGroup.member.status.coolingUntil:{"time":"Oct 15 16:00"}');
  });

  it('does not invent a quota reset and keeps an elapsed observation pending', () => {
    const now = Date.UTC(2026, 9, 22);
    expect(memberStatusText(t, { ...cooling(now + 60_000), usageLimit: { resetAtMs: null } }, 'en', now))
      .toBe('providerGroup.member.status.quotaExhausted');
    expect(memberStatusText(t, { ...cooling(now + 60_000), usageLimit: { resetAtMs: now - 1 } }, 'en', now))
      .toBe('providerGroup.member.status.quotaExhausted · quotaCard.resetPending');
  });
});

describe('ProviderGroupSection status source', () => {
  it('does not present a stale source as live member status', async () => {
    stored = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, MINI] };
    const stale = viewOf(stored);
    stale.members[1] = { ...stale.members[1], usageLimit: { resetAtMs: null } };
    stale.providerContinuity = { stale: true, remainingMs: 60_000 };
    command.mockImplementation(async (cmd: { action: string }) => cmd.action === 'get' ? stale : { anthropic: stored });
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    const rows = await screen.findAllByTestId('provider-group-member');
    expect(rows.every((row) => row.getAttribute('data-member-state') === 'loading')).toBe(true);
    expect(screen.queryByText('providerGroup.member.status.quotaExhausted')).toBeNull();
    expect(screen.queryByText('providerGroup.member.runningCount:{"count":1}')).toBeNull();
  });

  it('drops live member status after a failed reload', async () => {
    stored = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, MINI] };
    render(<ProviderGroupSection providerId="anthropic" providerName="Anthropic" />);
    await screen.findByText('providerGroup.member.runningCount:{"count":1}');
    command.mockImplementation(async (cmd: { action: string }) => {
      if (cmd.action === 'list') return { anthropic: stored };
      if (cmd.action === 'get') throw new Error('directory unavailable');
      throw new Error(`unexpected ${cmd.action}`);
    });
    await act(async () => { changed.listener?.({ providerId: 'anthropic' }); });
    await waitFor(() => expect(screen.queryByText('providerGroup.member.runningCount:{"count":1}')).toBeNull());
    expect(screen.getAllByTestId('provider-group-member').every((row) => row.getAttribute('data-member-state') === 'loading')).toBe(true);
  });

  it('retires the live member status when the forwarded view budget ends', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      stored = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, MINI] };
      const view = viewOf(stored);
      view.providerContinuity = { stale: false, remainingMs: 1_000 };
      const currentView = view;
      let resolveReopen!: (value: ProviderGroupView) => void;
      command.mockImplementation(async (cmd: { action: string }) => {
        if (cmd.action === 'list') return { anthropic: stored };
        if (cmd.action === 'get') return currentView;
        throw new Error(`unexpected ${cmd.action}`);
      });
      const { result, rerender, unmount } = renderHook(() => useProviderGroup('anthropic'));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(result.current.view?.providerContinuity).toMatchObject({ stale: false, remainingMs: 1_000 });
      expect(result.current.expired).toBe(false);
      const wallBase = Date.now();
      vi.setSystemTime(wallBase + 2_000);
      await act(async () => { rerender(); });
      expect(result.current.expired).toBe(true);
      vi.setSystemTime(wallBase - 1_000);
      await act(async () => { rerender(); });
      expect(result.current.expired).toBe(true);
      unmount();
      command.mockImplementation((cmd: { action: string }) => {
        if (cmd.action === 'list') return Promise.resolve({ anthropic: stored });
        if (cmd.action === 'get') return new Promise<ProviderGroupView>((resolve) => { resolveReopen = resolve; });
        throw new Error(`unexpected ${cmd.action}`);
      });
      const reopened = renderHook(() => useProviderGroup('anthropic'));
      await act(async () => { await Promise.resolve(); });
      expect(reopened.result.current.view?.providerContinuity?.stale).toBe(true);
      expect(reopened.result.current.expired).toBe(true);
      await act(async () => {
        resolveReopen({ ...view, providerContinuity: { stale: false, remainingMs: 1_000 } });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(reopened.result.current.expired).toBe(false);
      reopened.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});
