// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import { toast } from '@/lib/toast';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

import type { ProviderGroupConfig } from '../../../../shared/providerGroup';
import type { ProviderOwnUsageView, ProviderShareOwnerState, ProviderUsageHistoryView } from '../../../../shared/providerShare';
import { __testing as localGroupsTesting } from '../../provider-group/useLocalProviderGroups';
import { ProviderShareVisibilitySection } from '../ProviderShareVisibilitySection';
import { ProviderShareManagePage } from '../ProviderShareManagePage';
import { SubscriptionFastSetting } from '../SubscriptionFastSetting';
import { ShareAccountStrategySection } from '../ShareAccountStrategySection';
import {
  getProviderSharePendingRequests,
  getProviderSharePendingReshares,
  publishProviderShareOwnerState,
  resetProviderShareStoreForTests,
} from '../providerShareStore';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && Object.keys(options).length > 0 ? `${key}:${JSON.stringify(options)}` : key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('../ShareAccountStrategySection', () => ({ ShareAccountStrategySection: vi.fn(() => null) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => [
    { deviceId: 'self', name: "Magi's Mac Mini", isSelf: true },
    { deviceId: 'studio', name: 'Studio', isSelf: false },
  ],
}));
const localCatalog = vi.hoisted(() => ({
  providers: [] as Array<{ id: string; source: string; auth: { method: string; native?: string } }>,
}));
const remoteCatalog = vi.hoisted(() => ({
  providers: [] as Array<{ id: string; source: string; auth: { method: string; native?: string } }>,
  loading: false,
  error: null as string | null,
}));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => localCatalog }));
vi.mock('@/hooks/useDeviceProviders', () => ({ useDeviceProviders: () => remoteCatalog }));
vi.mock('@/contexts/AuthContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/contexts/AuthContext')>()),
  useOptionalAuthUser: () => ({ name: 'Magi', avatar: null }),
}));
const confirmSpy = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: confirmSpy }) }));
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children, onClick, disabled }: { children: ReactNode; onClick?: () => void; disabled?: boolean }) => (
    <button type="button" onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
}));

const owned = (): ProviderShareOwnerState => ({
  ready: true,
  shares: [
    {
      shareId: 'share-1',
      providerId: 'xd',
      providerLabel: 'Cindy AI',
      createdAt: '2026-09-01T00:00:00Z',
      requests: [
        {
          requestId: 'req-1',
          displayName: 'Wang Yi',
          avatarUrl: null,
          region: 'global',
          pairingCode: '4827',
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
      ],
      members: [
        {
          memberId: 'mem-1',
          displayName: 'Lizi',
          avatarUrl: null,
          region: 'global',
          status: 'active',
          joinedAt: '2026-09-28T00:00:00Z',
          lastUsedAt: Date.now() - 60_000,
          runningTasks: 1,
          models: [
            {
              kind: 'claude-code',
              providerId: 'xd',
              memberKey: 'device:studio:xd-2',
              model: 'claude-opus-5-5',
              turns: 96,
              inputTokens: 1_310_000,
              outputTokens: 188_000,
              cacheReadTokens: 0,
              cacheCreateTokens: 0,
              amount: { amount: 31.2, currency: 'USD' },
            },
          ],
        },
      ],
    },
    { shareId: 'share-2', providerId: 'openai', providerLabel: 'OpenAI', createdAt: '2026-09-01T00:00:00Z', requests: [], members: [] },
  ],
});

const usageModel = (model: string, inputTokens: number, amount: number, memberKey: string | null = 'local') => ({
  kind: 'claude-code',
  providerId: 'xd',
  memberKey,
  model,
  turns: 3,
  inputTokens,
  outputTokens: 1_000,
  cacheReadTokens: 0,
  cacheCreateTokens: 0,
  amount: { amount, currency: 'USD' as const },
});

const ownUsage = (): ProviderOwnUsageView => ({
  providerId: 'xd',
  local: { deviceId: null, deviceName: null, lastUsedAt: Date.now() - 120_000, models: [usageModel('claude-sonnet-5', 41_000, 2.5)] },
  devices: [
    {
      deviceId: 'studio',
      deviceName: 'Old Studio Name',
      lastUsedAt: Date.now() - 3_600_000,
      models: [usageModel('claude-fable-5-1', 9_000, 1.25, 'device:studio:xd-2')],
    },
  ],
  relays: [],
});

const TODAY = '2026-10-17';
const usageDay = (day: string, model: string, inputTokens: number, amount: number, memberKey: string | null = 'local') => ({
  ...usageModel(model, inputTokens, amount, memberKey),
  day,
});

const usageHistory = (): ProviderUsageHistoryView => ({
  providerId: 'xd',
  todayKey: TODAY,
  coverageStart: null,
  self: {
    lastUsedAt: Date.now() - 120_000,
    days: [
      usageDay(TODAY, 'claude-sonnet-5', 41_000, 2.5),
      usageDay('2026-10-16', 'claude-fable-5-1', 9_000, 1.25, 'device:studio:xd-2'),
    ],
  },
  relays: [],
  members: [{
    shareId: 'share-1',
    memberId: 'mem-1',
    lastUsedAt: Date.now() - 60_000,
    days: [{ ...usageDay('2026-10-15', 'claude-opus-5-5', 1_310_000, 31.2, 'device:studio:xd-2'), turns: 96, outputTokens: 188_000 }],
  }],
});

const usageRowText = (index: number) => screen.getAllByTestId('provider-usage-row')[index]!.textContent ?? '';
const pickUsageBreakdown = (dimension: 'party' | 'computer' | 'model') =>
  fireEvent.click(within(screen.getByRole('tablist', { name: 'providerGroup.usage.title' }))
    .getByRole('tab', { name: `providerGroup.usage.stack.${dimension}` }));

const xdGroup: ProviderGroupConfig = {
  strategy: 'expiring',
  autoSwitch: true,
  members: [
    { key: 'local', kind: 'local', agentDeviceId: null, providerId: 'xd', limit: 4, weight: 1, paused: false },
    { key: 'device:studio:xd-2', kind: 'device', agentDeviceId: 'studio', providerId: 'xd-2', limit: 4, weight: 1, paused: false },
    { key: 'share:share-9:xd', kind: 'share', agentDeviceId: 'share:share-9', providerId: 'xd', limit: 4, weight: 1, paused: false },
  ],
};
let localGroups: Record<string, ProviderGroupConfig> = {};

const command = vi.fn();

beforeEach(() => {
  resetProviderShareStoreForTests();
  localGroupsTesting.reset();
  localGroups = {};
  localCatalog.providers = [{ id: 'xd', source: 'builtin', auth: { method: 'apiKey' } }];
  remoteCatalog.providers = [];
  remoteCatalog.loading = false;
  remoteCatalog.error = null;
  confirmSpy.mockClear();
  vi.mocked(toast.success).mockClear();
  command.mockReset();
  command.mockImplementation(async (cmd: { action: string }) => {
    if (cmd.action === 'get-model-access') return { version: 1, models: null, providerModels: null, availableModels: [] };
    if (cmd.action === 'get-visibility') return { quota: false, usage: false };
    if (cmd.action === 'owned') return owned();
    if (cmd.action === 'own-usage') return ownUsage();
    if (cmd.action === 'usage-history') return usageHistory();
    if (cmd.action === 'received') return [];
    if (cmd.action === 'get-run-limits') return {
      value: { perDevice: 16, total: 64 }, defaults: { perDevice: 16, total: 64 },
      isCustomized: false, customizedKeys: [], usage: { total: 0, devices: 0, largestDevice: 0 },
    };
    if (cmd.action === 'received-snapshot') return { ownerStamp: { dataOwnerId: null, ownerGeneration: 0 }, received: [], confirmedRegions: [] };
    if (cmd.action === 'set-member' || cmd.action === 'approve' || cmd.action === 'reject') return { ok: true };
    throw new Error(`unexpected ${cmd.action}`);
  });
  Object.assign(window, {
    electronAPI: {
      providerShare: { command, exportRoster: vi.fn(), onOwnedChanged: () => () => undefined, onReceivedChanged: () => () => undefined },
      providerGroup: {
        command: async (cmd: {
          action: string;
          providerId?: string;
          request?: { action: string; command?: { action: string } };
        }) => {
          if (cmd.action === 'list') return localGroups;
          if (cmd.action === 'remote-manage') {
            const action = cmd.request?.command?.action;
            if (action === 'owned') return owned();
            if (action === 'own-usage') return ownUsage();
            if (action === 'usage-history') return usageHistory();
            if (action === 'get-run-limits' || action === 'get-visibility') return command(cmd.request?.command);
            if (action === 'approve' || action === 'reject') return { ok: true };
          }
          return { providerId: cmd.providerId, config: null, members: [] };
        },
        onChanged: () => () => undefined,
      },
    },
  });
});

afterEach(() => cleanup());

describe('SubscriptionFastSetting save feedback', () => {
  const subscription = (id = 'openai', allowFast = true) => ({
    id, subscriptionFastPolicy: { allowFast },
  } as ProviderView);

  it('keeps the native failure warning after the committed catalog value arrives', async () => {
    vi.mocked(toast.error).mockClear();
    let reject!: (error: Error) => void;
    command.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    const view = render(<SubscriptionFastSetting provider={subscription()} />);
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('switch'));
    expect(command).toHaveBeenCalledWith({ action: 'set-fast-policy', providerId: 'openai', allowFast: false });
    view.rerender(<SubscriptionFastSetting provider={subscription('openai', false)} />);
    await act(async () => { reject(new Error('native busy')); });
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
    expect(vi.mocked(toast.error)).toHaveBeenCalledExactlyOnceWith('subscriptionFastPolicy.saveFailed');
    expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(false);
  });

  it.each(['provider', 'device', 'owner', 'unmount'])('discards a late failure across the %s boundary', async boundary => {
    vi.mocked(toast.error).mockClear();
    setDataOwnerGeneration('fast-owner-a');
    let reject!: (error: Error) => void;
    command.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    const view = render(<SubscriptionFastSetting provider={subscription()} />);
    fireEvent.click(screen.getByRole('switch'));
    if (boundary === 'provider') view.rerender(<SubscriptionFastSetting provider={subscription('anthropic')} />);
    if (boundary === 'device') view.rerender(<SubscriptionFastSetting provider={subscription()} deviceId="other-computer" />);
    if (boundary === 'owner') setDataOwnerGeneration('fast-owner-b');
    if (boundary === 'unmount') view.unmount();
    await act(async () => { reject(new Error('old native busy')); });
    expect(vi.mocked(toast.error)).not.toHaveBeenCalled();
  });
});

async function findMemberRow(memberId = 'mem-1'): Promise<HTMLElement> {
  return waitFor(() => {
    const row = screen.getAllByTestId('provider-usage-row')
      .find((item) => item.getAttribute('data-usage-party') === `member:${memberId}`);
    if (!row) throw new Error(`no usage row for ${memberId}`);
    return row;
  });
}

function renderPage(
  gate: 'on' | 'remote-off' | 'invocation-off' = 'on',
  options: { deviceId?: string; remoteProvider?: ProviderView } = {},
) {
  const onBack = vi.fn();
  const view = render(
    <ProviderShareManagePage
      providerId="xd"
      providerName="Cindy AI"
      providerIcon={null}
      gate={gate}
      deviceId={options.deviceId}
      remoteProvider={options.remoteProvider}
      onBack={onBack}
    />,
  );
  return { onBack, ...view };
}

describe('ProviderShareManagePage', () => {
  it.each([
    ['an existing account pool', { subscriptionAccountPool: 'openai' }, 'openai'],
    ['a newly created account pool', { subscriptionPool: 'anthropic' }, 'anthropic'],
    ['a connection merged into another pool', { subscriptionPool: 'openai', subscriptionPoolAlias: true }, undefined],
    ['a connection without accounts', {}, undefined],
  ])('offers the account choice for %s', async (_name, pool, poolKind) => {
    const section = vi.mocked(ShareAccountStrategySection);
    section.mockClear();
    const previous = localCatalog.providers;
    localCatalog.providers = [{ id: 'xd', source: 'builtin', auth: { method: 'oauth' }, ...pool }];
    try {
      renderPage();
      await findMemberRow();
      if (poolKind) expect(section.mock.lastCall?.[0]).toMatchObject({ providerId: 'xd', poolKind });
      else expect(section).not.toHaveBeenCalled();
    } finally {
      localCatalog.providers = previous;
    }
  });

  it('requests a local roster save and reports a native save failure', async () => {
    const save = vi.mocked(window.electronAPI.providerShare.exportRoster);
    save.mockRejectedValueOnce(new Error('fixture write failure'));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'providerShare.manage.exportRoster' }));
    expect(save).toHaveBeenCalledWith('xd', expect.objectContaining({ ownerGeneration: expect.any(Number) }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('providerShare.manage.exportRosterFailed'));
  });

  it('opens and saves the selected person’s model grant from their row menu', async () => {
    const respond = command.getMockImplementation()!;
    const models = { version: 1, models: null, providerModels: null,
      availableModels: [{ id: 'small', name: 'Small' }, { id: 'large', name: 'Large' }] };
    command.mockImplementation(async (cmd) => {
      if (cmd.action === 'get-model-access' || cmd.action === 'set-model-access') return models;
      return respond(cmd);
    });
    renderPage();
    fireEvent.click(within(await findMemberRow()).getByRole('button', { name: 'providerShare.modelAccess.memberTitle' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: 'Large' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(command).toHaveBeenCalledWith({
      action: 'set-model-access', providerId: 'xd', memberId: 'mem-1', models: ['small'],
    }));
  });

  it.each([undefined, 'studio'])('sets and clears a member 30d token limit from their row menu (%s)', async (deviceId) => {
    let storedLimit: { basis: 'member-input-output-30d'; enabled: boolean; maxTokens: number } | null = null;
    const defaultCommand = command.getMockImplementation()!;
    command.mockImplementation(async (cmd) => {
      if (cmd.action === 'owned') {
        const next = owned();
        next.shares[0]!.members[0]!.tokenLimit = storedLimit
          ? {
              state: 'recorded',
              enabled: true,
              windowStart: '2026-09-29',
              windowEnd: '2026-10-28',
              nextWindowAt: 1,
              usedTokens: 120_000_000,
              limitTokens: storedLimit.maxTokens,
              wouldBlock: 120_000_000 >= storedLimit.maxTokens,
              blocked: 120_000_000 >= storedLimit.maxTokens,
            }
          : null;
        return next;
      }
      if (cmd.action === 'get-member-token-limit') {
        return {
          version: 1,
          providerName: 'Cindy AI',
          tokenLimit: storedLimit,
          status: {
            state: 'recorded',
            enabled: storedLimit !== null,
            windowStart: '2026-09-29',
            windowEnd: '2026-10-28',
            nextWindowAt: 1,
            usedTokens: 120_000_000,
            limitTokens: storedLimit?.maxTokens ?? null,
            wouldBlock: storedLimit !== null && 120_000_000 >= storedLimit.maxTokens,
            blocked: storedLimit !== null && 120_000_000 >= storedLimit.maxTokens,
          },
        };
      }
      if (cmd.action === 'set-member-token-limit') {
        storedLimit = cmd.tokenLimit;
        return {
          version: 1,
          providerName: 'Cindy AI',
          tokenLimit: storedLimit,
          status: {
            state: 'recorded',
            enabled: storedLimit !== null,
            windowStart: '2026-09-29',
            windowEnd: '2026-10-28',
            nextWindowAt: 1,
            usedTokens: 120_000_000,
            limitTokens: storedLimit?.maxTokens ?? null,
            wouldBlock: storedLimit !== null && 120_000_000 >= storedLimit.maxTokens,
            blocked: storedLimit !== null && 120_000_000 >= storedLimit.maxTokens,
          },
        };
      }
      return defaultCommand(cmd);
    });
    const remoteCommand = vi.spyOn(window.electronAPI.providerGroup, 'command');
    if (deviceId) remoteCommand.mockImplementation(async (cmd) => {
      if (cmd.action === 'remote-manage' && cmd.request.action === 'manage-share') return command(cmd.request.command);
      return { providerId: 'xd', config: null, members: [] };
    });

    renderPage('on', { deviceId });
    fireEvent.click(within(await findMemberRow()).getByRole('button', { name: 'providerShare.memberTokenLimit.menuItem' }));
    const dialog = await screen.findByRole('dialog');
    const toggle = await within(dialog).findByRole('checkbox', { name: 'providerShare.memberTokenLimit.enable' }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    const input = within(dialog).getByLabelText('providerShare.memberTokenLimit.maxTokens');
    fireEvent.change(input, { target: { value: '100' } });
    expect(within(dialog).getByText('providerShare.memberTokenLimit.pausedOnSave')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(command).toHaveBeenCalledWith({
      action: 'set-member-token-limit',
      providerId: 'xd',
      memberId: 'mem-1',
      tokenLimit: { basis: 'member-input-output-30d', enabled: true, maxTokens: 100_000_000 },
    }));
    await waitFor(async () => {
      const row = await findMemberRow();
      expect(within(row).getByText('providerShare.memberTokenLimit.statusBlocked')).toBeTruthy();
    });

    fireEvent.click(within(await findMemberRow()).getByRole('button', { name: 'providerShare.memberTokenLimit.menuItem' }));
    const reopened = await screen.findByRole('dialog');
    const reopenedToggle = await within(reopened).findByRole('checkbox', { name: 'providerShare.memberTokenLimit.enable' }) as HTMLInputElement;
    expect(reopenedToggle.checked).toBe(true);
    expect((within(reopened).getByLabelText('providerShare.memberTokenLimit.maxTokens') as HTMLInputElement).value).toBe('100');
    fireEvent.click(reopenedToggle);
    fireEvent.click(within(reopened).getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(command).toHaveBeenCalledWith({
      action: 'set-member-token-limit',
      providerId: 'xd',
      memberId: 'mem-1',
      tokenLimit: null,
    }));
  });

  it.each([undefined, 'studio'])('sets and clears a member note through the managed computer (%s)', async (deviceId) => {
    const snapshot = owned();
    const staleSnapshot = owned();
    let holdNextRead = false;
    let finishOldRead!: (value: ProviderShareOwnerState) => void;
    const oldRead = new Promise<ProviderShareOwnerState>((resolve) => { finishOldRead = resolve; });
    let ownedChanged: () => void = () => undefined;
    window.electronAPI.providerShare.onOwnedChanged = (listener) => { ownedChanged = listener; return () => undefined; };
    const defaultCommand = command.getMockImplementation()!;
    command.mockImplementation(async (cmd) => {
      if (cmd.action === 'owned') {
        if (holdNextRead) { holdNextRead = false; return oldRead; }
        return snapshot;
      }
      if (cmd.action === 'set-member-note') {
        snapshot.shares[0]!.members[0]!.note = cmd.note || null;
        return { ok: true };
      }
      return defaultCommand(cmd);
    });
    const remoteCommand = vi.spyOn(window.electronAPI.providerGroup, 'command');
    if (deviceId) remoteCommand.mockImplementation(async (cmd) => {
      if (cmd.action === 'remote-manage' && cmd.request.action === 'manage-share') return command(cmd.request.command);
      return { providerId: 'xd', config: null, members: [] };
    });
    renderPage('on', { deviceId });
    fireEvent.click(within(await findMemberRow()).getByText('providerShare.manage.memberNote.add'));
    const input = await screen.findByLabelText('providerShare.manage.memberNote.label');
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: ' Alice ' } });
    holdNextRead = true;
    ownedChanged();
    fireEvent.click(screen.getByText('providerShare.manage.memberNote.save'));
    await waitFor(() => expect(within(screen.getAllByTestId('provider-usage-row')[1]!).getByRole('button', { name: 'Alice' })).toBeTruthy());
    await act(async () => { finishOldRead(staleSnapshot); });
    const row = await findMemberRow();
    expect(row.textContent).toContain('providerShare.manage.memberNote.username:{"name":"Lizi"}');
    const noteCommand = { action: 'set-member-note', memberId: 'mem-1', note: 'Alice' };
    if (deviceId) expect(remoteCommand).toHaveBeenCalledWith({
      action: 'remote-manage', deviceId, request: { action: 'manage-share', command: noteCommand },
    });
    else expect(command).toHaveBeenCalledWith(noteCommand);
    fireEvent.click(within(row).getByRole('button', { name: 'Alice' }));
    expect(screen.getByRole('combobox', { name: 'providerGroup.usage.filter.partyAria' }).textContent).toContain('Alice');
    fireEvent.click(within(row).getByText('providerShare.manage.memberNote.edit'));
    const editInput = await screen.findByLabelText('providerShare.manage.memberNote.label');
    expect((editInput as HTMLInputElement).value).toBe('Alice');
    fireEvent.change(editInput, { target: { value: '   ' } });
    fireEvent.click(screen.getByText('providerShare.manage.memberNote.save'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await findMemberRow()).textContent).not.toContain('providerShare.manage.memberNote.username');
    expect(screen.getByRole('combobox', { name: 'providerGroup.usage.filter.partyAria' }).textContent).toContain('Lizi');
  });

  it.each([undefined, 'studio'])('keeps the note draft when saving fails (%s)', async (deviceId) => {
    const defaultCommand = command.getMockImplementation()!;
    command.mockImplementation(async (cmd) => {
      if (cmd.action === 'set-member-note') throw new Error(deviceId ? '[UNSUPPORTED_CAPABILITY] Unknown command' : 'disk unavailable');
      return defaultCommand(cmd);
    });
    if (deviceId) vi.spyOn(window.electronAPI.providerGroup, 'command').mockImplementation(async (cmd) => {
      if (cmd.action === 'remote-manage' && cmd.request.action === 'manage-share') return command(cmd.request.command);
      return { providerId: 'xd', config: null, members: [] };
    });
    renderPage('on', { deviceId });
    fireEvent.click(within(await findMemberRow()).getByText('providerShare.manage.memberNote.add'));
    const input = await screen.findByLabelText('providerShare.manage.memberNote.label');
    fireEvent.change(input, { target: { value: 'Alice' } });
    fireEvent.click(screen.getByText('providerShare.manage.memberNote.save'));
    expect((await screen.findByRole('alert')).textContent).toContain(deviceId ? 'providerGroup.management.unsupported' : 'providerShare.manage.memberNote.saveFailed');
    expect((input as HTMLInputElement).value).toBe('Alice');
    expect((await findMemberRow()).textContent).not.toContain('Alice');
    fireEvent.click(screen.getByText('settings.providers.button.cancel'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toContain('members.moreAria'));
    expect(command.mock.calls.filter(([cmd]) => cmd.action === 'set-member-note')).toHaveLength(1);
  });

  it('lists pending requests and members for this provider only, and publishes pending requests', async () => {
    renderPage();
    await findMemberRow();
    const rows = screen.getAllByTestId('provider-usage-row');
    expect(rows.filter((row) => row.getAttribute('data-usage-party')?.startsWith('member:'))).toHaveLength(1);
    expect(screen.getAllByTestId('provider-share-pending-row')).toHaveLength(1);
    expect(command).toHaveBeenCalledWith({ action: 'owned', range: 'all' });
    expect(getProviderSharePendingRequests().map((item) => item.request.requestId)).toEqual(['req-1']);
    expect(screen.getByText(/providerShare\.manage\.members\.statusRunning/)).toBeTruthy();
  });

  it('keeps the managed computer on pending approvals', async () => {
    renderPage('on', { deviceId: 'studio' });
    await screen.findByTestId('provider-share-pending-row');
    expect(getProviderSharePendingRequests()[0]?.hostDeviceId).toBe('studio');
  });

  it("does not import another computer's watched approval into the managed computer snapshot", () => {
    const snapshot = {
      ...owned(),
      watchedRequests: [{
        request: {
          requestId: 'watched-on-other-host',
          displayName: 'Other',
          avatarUrl: null,
          region: 'global' as const,
          pairingCode: '1234',
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
        share: { shareId: 'other-share', providerId: 'xd', providerLabel: 'Cindy AI' },
        hostDeviceId: 'other-host',
      }],
    };
    publishProviderShareOwnerState(snapshot, { hostDeviceId: 'studio' });
    publishProviderShareOwnerState(snapshot, { hostDeviceId: 'studio' });
    expect(getProviderSharePendingRequests().map((item) => [item.request.requestId, item.hostDeviceId])).toEqual([['req-1', 'studio']]);
  });

  it('keeps back, title and link creation outside the scroll area, with pending requests above the usage list', async () => {
    renderPage();
    const usageRow = (await screen.findAllByTestId('provider-usage-row'))[0]!;
    const page = screen.getByRole('region', { name: 'providerGroup.page.title:{"provider":"Cindy AI"}' });
    const scroll = within(page).getByTestId('provider-share-scroll');
    for (const fixed of [
      within(page).getByRole('heading', { level: 2, name: 'Cindy AI' }),
      within(page).getByRole('button', { name: 'settings.imBot.nav.backTo:{"page":"Cindy AI"}' }),
      within(page).getByRole('button', { name: 'providerShare.manage.createLink' }),
    ]) expect(scroll.contains(fixed)).toBe(false);
    expect(scroll.contains(usageRow)).toBe(true);
    const pending = screen.getAllByTestId('provider-share-pending-row')[0]!;
    expect(pending.compareDocumentPosition(usageRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText(/providerShare\.manage\.description/)).toBeNull();
  });

  it('shows each person’s share status and actions on their usage row instead of a separate list', async () => {
    renderPage();
    const member = await findMemberRow();
    expect(member.textContent).toContain('Lizi');
    expect(member.textContent).toContain('providerShare.manage.members.statusRunning:{"count":1}');
    expect(member.textContent).toContain('providerShare.manage.members.joined');
    await waitFor(() => expect(usageRowText(1)).toContain('1.5M'));
    expect(within(member).getByRole('button', { name: /providerShare\.manage\.members\.moreAria.*Lizi/ })).toBeTruthy();
    expect(within(member).getByRole('button', { name: 'providerShare.manage.members.pause' })).toBeTruthy();
    expect(within(member).getByRole('button', { name: 'providerShare.manage.members.remove' })).toBeTruthy();
    const self = screen.getAllByTestId('provider-usage-row')[0]!;
    expect(within(self).getByRole('button', { name: /members\.moreAria/ })).toBeTruthy();
    expect(self.textContent).not.toMatch(/members\.(statusActive|joined)/);
    expect(screen.queryByTestId('provider-share-member-row')).toBeNull();
    expect(screen.queryByText('providerShare.manage.members.title')).toBeNull();
  });

  it('dims a paused member and offers to resume sharing', async () => {
    command.mockImplementation(async (cmd: { action: string }) => {
      if (cmd.action === 'owned') {
        const state = owned();
        state.shares[0]!.members[0]!.status = 'paused';
        return state;
      }
      if (cmd.action === 'usage-history') return usageHistory();
      if (cmd.action === 'received') return [];
      if (cmd.action === 'set-member') return { ok: true };
      throw new Error(`unexpected ${cmd.action}`);
    });
    renderPage();
    const member = await findMemberRow();
    expect(member.textContent).toContain('providerShare.manage.members.statusPaused');
    fireEvent.click(within(member).getByRole('button', { name: 'providerShare.manage.members.resume' }));
    await waitFor(() =>
      expect(command).toHaveBeenCalledWith({ action: 'set-member', memberId: 'mem-1', status: 'resume' }),
    );
  });

  it('lists usage by person: you first (this computer and your other computers together), then the people shared with', async () => {
    renderPage();
    await findMemberRow();
    const rows = screen.getAllByTestId('provider-usage-row');
    expect(rows.map((row) => row.getAttribute('data-usage-party'))).toEqual(['self', 'member:mem-1']);
    expect(command).toHaveBeenCalledWith({ action: 'usage-history', providerId: 'xd' });
    expect(command).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'own-usage' }));
    await waitFor(() => expect(usageRowText(0)).toContain('52.0k'));
    expect(usageRowText(0)).toContain('Magi');
    expect(usageRowText(0)).toContain('providerGroup.usage.selfTag');
    expect(usageRowText(0)).toContain('$3.75');
    expect(usageRowText(1)).toContain('1.5M');
    expect(usageRowText(1)).toMatch(/members\.statusRunning/);
  });

  it('searches names, notes and account identifiers while keeping the original share and member actions', async () => {
    const snapshot = owned();
    const member = snapshot.shares[0]!.members[0]!;
    member.note = 'Support Desk';
    snapshot.shares[0]!.members.unshift({ ...member, memberId: 'mem-2', displayName: 'other@example.org', note: null });
    const defaultCommand = command.getMockImplementation()!;
    command.mockImplementation(async (cmd) => {
      if (cmd.action === 'owned') return snapshot;
      if (cmd.action === 'set-member') member.status = 'paused';
      return defaultCommand(cmd);
    });
    renderPage();
    await findMemberRow();
    const search = screen.getByRole('searchbox', { name: 'providerGroup.usage.search.party' }) as HTMLInputElement;
    await waitFor(() => expect(usageRowText(2)).toContain('96.6%'));
    const summary = screen.getByTestId('provider-usage-summary').textContent;
    const original = usageRowText(2);
    const reads = command.mock.calls.length;
    fireEvent.change(search, { target: { value: '   ' } });
    expect(screen.getAllByTestId('provider-usage-row')).toHaveLength(3);
    fireEvent.change(search, { target: { value: '@EXAMPLE.ORG' } });
    expect(screen.getByTestId('provider-usage-row').dataset.usageParty).toBe('member:mem-2');
    for (const value of ['MEM-1', '  liZI ', '  dEsK  ']) {
      fireEvent.change(search, { target: { value } });
      expect(screen.getByTestId('provider-usage-row').textContent).toBe(original);
    }
    expect(screen.getByTestId('provider-usage-summary').textContent).toBe(summary);
    expect(command).toHaveBeenCalledTimes(reads);
    const row = screen.getByTestId('provider-usage-row');
    fireEvent.click(within(row).getByRole('button', { name: 'Support Desk' }));
    expect(row.dataset.selected).toBe('true');
    fireEvent.click(within(row).getByRole('button', { name: 'providerShare.manage.members.pause' }));
    await waitFor(() => expect(screen.getByTestId('provider-usage-row').textContent).toContain('providerShare.manage.members.statusPaused'));
    expect(command).toHaveBeenCalledWith({ action: 'set-member', memberId: 'mem-1', status: 'pause' });
    expect(search.value).toBe('  dEsK  ');
    fireEvent.click(within(screen.getByTestId('provider-usage-row')).getByText('providerShare.manage.memberNote.edit'));
    expect((await screen.findByLabelText('providerShare.manage.memberNote.label') as HTMLInputElement).value).toBe('Support Desk');
  });

  it('keeps headers on no match and restores rows and focus when clearing the search', async () => {
    renderPage();
    await findMemberRow();
    const search = screen.getByRole('searchbox') as HTMLInputElement;
    const panel = within(screen.getByRole('tabpanel'));
    fireEvent.change(search, { target: { value: 'no-match' } });
    expect(panel.queryByTestId('provider-usage-row')).toBeNull();
    expect(panel.getByRole('columnheader', { name: 'usageHistory.byAgent.col.share' })).toBeTruthy();
    expect(panel.getByRole('status').textContent).toBe('providerGroup.usage.search.empty');
    fireEvent.click(panel.getByRole('button', { name: 'commonUi.clearSearch' }));
    expect(document.activeElement).toBe(search);
    expect(search.value).toBe('');
    expect(panel.getAllByTestId('provider-usage-row')).toHaveLength(2);
    fireEvent.change(search, { target: { value: 'lizi' } });
    fireEvent.click(screen.getByRole('button', { name: 'commonUi.clearSearch' }));
    expect(search.value).toBe('');
    fireEvent.change(search, { target: { value: 'lizi' } });
    fireEvent.keyDown(search, { key: 'Escape', isComposing: true });
    expect(search.value).toBe('lizi');
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(search.value).toBe('');
    expect(panel.getAllByTestId('provider-usage-row')).toHaveLength(2);
  });

  it('keeps independent queries for people, computer aliases and model names or IDs', async () => {
    localGroups = { xd: { ...xdGroup, members: [xdGroup.members[0]!, { ...xdGroup.members[1]!, label: 'Office' }] } };
    renderPage();
    await findMemberRow();
    const search = (dimension: string) => screen.getByRole('searchbox', { name: `providerGroup.usage.search.${dimension}` }) as HTMLInputElement;
    fireEvent.change(search('party'), { target: { value: 'Lizi' } });
    pickUsageBreakdown('computer');
    expect(search('computer').value).toBe('');
    for (const value of ['studio', ' OFFICE ']) {
      fireEvent.change(search('computer'), { target: { value } });
      expect(screen.getByTestId('provider-usage-computer').dataset.computerKey).toBe('device:studio');
    }
    pickUsageBreakdown('model');
    expect(search('model').value).toBe('');
    for (const value of ['OPUS 5.5', 'claude-opus-5-5']) {
      fireEvent.change(search('model'), { target: { value } });
      expect(screen.getByTestId('provider-usage-model').textContent).toContain('96.6%');
    }
    pickUsageBreakdown('party');
    expect(search('party').value).toBe('Lizi');
    expect(screen.getByTestId('provider-usage-row').dataset.usageParty).toBe('member:mem-1');
  });

  it('switches one breakdown card between people, current computers and models without losing historical totals', async () => {
    localGroups = { xd: { ...xdGroup, members: [xdGroup.members[0]!] } };
    renderPage();
    await waitFor(() => expect(usageRowText(0)).toContain('52.0k'));
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1);
    expect(screen.queryByTestId('provider-usage-computer')).toBeNull();
    expect(screen.queryByTestId('provider-usage-model')).toBeNull();

    const summary = screen.getByTestId('provider-usage-summary').textContent;
    await within(screen.getByRole('tablist', { name: 'providerGroup.usage.title' }))
      .findByRole('tab', { name: 'providerGroup.usage.stack.computer' });
    pickUsageBreakdown('computer');
    expect(screen.queryByTestId('provider-usage-row')).toBeNull();
    expect(screen.getAllByTestId('provider-usage-computer').map((row) => row.getAttribute('data-computer-key')))
      .toEqual(['local', '']);
    expect(screen.queryByText('providerGroup.usage.removedMember')).toBeNull();
    expect(screen.getAllByTestId('provider-usage-computer')[1]!.textContent).toContain('1.5M');
    pickUsageBreakdown('model');
    expect(screen.queryByTestId('provider-usage-computer')).toBeNull();
    expect(screen.getAllByTestId('provider-usage-model').map((row) => row.textContent))
      .toEqual(expect.arrayContaining([expect.stringContaining('Opus 5.5')]));
    expect(screen.getByTestId('provider-usage-summary').textContent).toBe(summary);
    const stack = screen.getByRole('radiogroup', { name: 'providerGroup.usage.stack.aria' });
    fireEvent.click(within(stack).getByRole('radio', { name: 'providerGroup.usage.stack.computer' }));
    for (const day of ['2026-10-16', '2026-10-15']) {
      const bar = document.querySelector<HTMLElement>(`[data-day="${day}"]`);
      const descriptionId = bar?.getAttribute('aria-describedby');
      const description = descriptionId ? document.getElementById(descriptionId)?.textContent : null;
      expect(description).toContain('providerGroup.usage.unattributed');
      expect(description).not.toContain('Studio');
    }
    pickUsageBreakdown('party');
    expect(usageRowText(0)).toContain('52.0k');
    expect(usageRowText(1)).toContain('1.5M');
  });

  it('counts cache-only usage in the overview, breakdowns and daily chart without losing estimated cost', async () => {
    localGroups = { xd: xdGroup };
    const history = usageHistory();
    history.self.days = [
      { ...usageDay(TODAY, 'claude-sonnet-5', 0, 2.5), outputTokens: 0, cacheReadTokens: 100 },
      { ...usageDay('2026-10-16', 'claude-fable-5-1', 0, 1.25, 'device:studio:xd-2'), outputTokens: 0, cacheCreateTokens: 200 },
    ];
    history.members[0]!.days = [
      { ...usageDay(TODAY, 'claude-opus-5-5', 0, 31.2, 'device:studio:xd-2'), outputTokens: 0, cacheReadTokens: 1_000 },
    ];
    history.relays = [{
      deviceId: 'cost-only', deviceName: null, lastUsedAt: 1,
      days: [{ ...usageDay(TODAY, 'claude-sonnet-5', 0, 0.5, 'share:share-9:xd'), outputTokens: 0, turns: 0 }],
    }];
    const respond = command.getMockImplementation()!;
    command.mockImplementation(async (cmd: { action: string }) => cmd.action === 'usage-history' ? history : respond(cmd));

    renderPage();
    await findMemberRow();
    const summary = within(screen.getByTestId('provider-usage-summary'));
    expect(summary.getByText('1.1k')).toBeTruthy();
    expect(summary.getByText('1.3k')).toBeTruthy();
    expect(summary.getByText('$35.45')).toBeTruthy();
    expect(usageRowText(0)).toContain('300');
    expect(usageRowText(1)).toContain('1.0k');
    expect(usageRowText(1)).toContain('76.9%');
    const memberCells = within(screen.getAllByTestId('provider-usage-row')[1]!).getAllByRole('cell').map((cell) => cell.textContent);
    expect(memberCells[7]).toBe('1');
    expect(memberCells[4]).toBe('100%');
    expect(memberCells[6]).toBe('$31200.00');
    expect(usageRowText(2)).toContain('$0.50');
    expect(within(screen.getAllByTestId('provider-usage-row')[2]!).getAllByRole('cell')[6]!.textContent).toBe('—');

    pickUsageBreakdown('computer');
    const computers = screen.getAllByTestId('provider-usage-computer');
    expect(computers[0]!.textContent).toContain('100');
    expect(computers[1]!.textContent).toContain('1.2k');
    expect(within(computers[1]!).getAllByRole('cell')[7]!.textContent).toBe('2');
    expect(computers[2]!.textContent).toContain('$0.50');

    pickUsageBreakdown('model');
    const models = screen.getAllByTestId('provider-usage-model');
    expect(models.map((row) => within(row).getAllByRole('cell')[1]!.textContent)).toEqual(['1.0k', '200', '100']);
    expect(within(models[0]!).getAllByRole('cell').map((cell) => cell.textContent))
      .toEqual(expect.arrayContaining(['1.0k', '76.9%', '0', '0', '1.0k', '0', '100%', '$31.20', '$31200.00']));
    const dailyBar = document.querySelector<HTMLElement>(`[data-day="${TODAY}"]`);
    expect(dailyBar?.getAttribute('aria-label')).toContain('"tokens":"1.1k"');
  });

  it('keeps amount-only records visible in model and earlier-computer breakdowns', async () => {
    localGroups = { xd: xdGroup };
    const history = usageHistory();
    history.self.days = [{
      ...usageDay(TODAY, 'claude-haiku-4-5', 0, 0.5, 'device:retired:xd-2'),
      outputTokens: 0, turns: 0,
    }];
    history.members = [];
    const respond = command.getMockImplementation()!;
    command.mockImplementation(async (cmd: { action: string }) => cmd.action === 'usage-history' ? history : respond(cmd));

    renderPage();
    await waitFor(() => expect(screen.getByTestId('provider-usage-summary').textContent).toContain('$0.50'));
    expect(usageRowText(0)).toContain('$0.50');

    pickUsageBreakdown('computer');
    const earlier = screen.getAllByTestId('provider-usage-computer').find((row) => row.getAttribute('data-computer-key') === '');
    expect(earlier?.textContent).toContain('$0.50');

    pickUsageBreakdown('model');
    const model = screen.getAllByTestId('provider-usage-model').find((row) => row.textContent?.includes('Haiku 4.5'));
    expect(model).toBeTruthy();
    const cells = within(model!).getAllByRole('cell').map((cell) => cell.textContent);
    expect(cells[1]).toBe('—');
    expect(cells[8]).toBe('$0.50');
  });

  it('splits usage by computer in the group and narrows everything to one person when their row is picked', async () => {
    localGroups = { xd: xdGroup };
    const history = usageHistory();
    history.relays = [
      { deviceId: 'studio', deviceName: null, lastUsedAt: Date.now() - 600_000, days: [usageDay(TODAY, 'claude-sonnet-5', 4_000, 0.5)] },
    ];
    history.members[0]!.days.push(usageDay('2026-10-01', 'claude-sonnet-5', 2_000, 0.1, null));
    command.mockImplementation(async (cmd: { action: string }) => {
      if (cmd.action === 'owned') return owned();
      if (cmd.action === 'usage-history') return history;
      if (cmd.action === 'received') return [];
      throw new Error(`unexpected ${cmd.action}`);
    });
    renderPage();
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'providerGroup.usage.filter.computerAria' })).toBeTruthy());
    expect(screen.queryByText(/providerGroup\.usage\.description/)).toBeNull();
    await waitFor(() => expect(screen.getAllByTestId('provider-usage-row').map((row) => row.getAttribute('data-usage-party')))
      .toEqual(['self', 'member:mem-1', 'relay:studio']));
    expect(usageRowText(2)).toContain('providerGroup.usage.relayName:{"device":"Studio"}');

    fireEvent.click(screen.getByRole('button', { name: 'Lizi' }));
    expect(screen.getByRole('button', { name: 'Lizi' }).getAttribute('aria-pressed')).toBe('true');
    pickUsageBreakdown('computer');
    const computers = () => screen.getAllByTestId('provider-usage-computer');
    expect(computers().map((row) => row.getAttribute('data-computer-key'))).toEqual([
      'local',
      'device:studio',
      'share:share:share-9',
      '',
    ]);
    expect(computers()[0]!.textContent).toContain('providerGroup.member.local');
    expect(computers()[0]!.textContent).toContain("Magi's Mac Mini");
    expect(computers()[1]!.textContent).toContain('Studio');
    expect(computers()[2]!.textContent).toContain('providerGroup.member.shareComputerUnknown');
    expect(computers()[2]!.textContent).not.toContain('%');
    expect(computers()[3]!.textContent).toContain('providerGroup.usage.unattributed');
    expect(computers()[0]!.textContent).not.toContain('%');
    expect(computers()[1]!.textContent).toContain('%');
    pickUsageBreakdown('party');
    fireEvent.click(screen.getByRole('button', { name: 'Lizi' }));
    expect(screen.getByRole('button', { name: 'Lizi' }).getAttribute('aria-pressed')).toBe('false');
    pickUsageBreakdown('computer');
    expect(computers()[0]!.textContent).toContain('%');
  });

  it('counts usage from multiple accounts on one physical computer once', async () => {
    localGroups = {
      xd: {
        ...xdGroup,
        members: [
          { ...xdGroup.members[0]! },
          { ...xdGroup.members[1]! },
          { ...xdGroup.members[2]!, hostDeviceId: 'kai-pc' },
          {
            ...xdGroup.members[2]!,
            key: 'share:share-10:xd',
            agentDeviceId: 'share:share-10',
            hostDeviceId: 'kai-pc',
          },
        ],
      },
    };
    const history = usageHistory();
    history.self.days.push(
      usageDay(TODAY, 'claude-sonnet-5', 2_000, 0.2, 'share:share-9:xd'),
      usageDay(TODAY, 'claude-sonnet-5', 3_000, 0.3, 'share:share-10:xd'),
    );
    command.mockImplementation(async (cmd: { action: string }) => {
      if (cmd.action === 'owned') return owned();
      if (cmd.action === 'usage-history') return history;
      if (cmd.action === 'received') return [];
      throw new Error('unexpected action');
    });

    renderPage();
    await findMemberRow();
    pickUsageBreakdown('computer');
    await waitFor(() => expect(screen.getAllByTestId('provider-usage-computer').map((row) => row.getAttribute('data-computer-key')))
      .toEqual(['local', 'device:studio', 'share-host:kai-pc']));
    expect(screen.getAllByTestId('provider-usage-computer')[2]!.textContent).toContain('7.0k');
  });

  it('filters by a picked day on the same daily data without reading it again', async () => {
    renderPage();
    await waitFor(() => expect(usageRowText(0)).toContain('52.0k'));
    const reads = () => command.mock.calls.filter(([cmd]) => (cmd as { action: string }).action === 'usage-history').length;
    const before = reads();
    fireEvent.change(screen.getByLabelText('usageHistory.range.date'), { target: { value: '2026-10-16' } });
    await waitFor(() => expect(usageRowText(0)).toContain('10.0k'));
    expect(usageRowText(1)).not.toContain('1.5M');
    expect(reads()).toBe(before);
  });

  it('shows a provider without a group as a group of just this computer', async () => {
    renderPage();
    await findMemberRow();
    expect(screen.queryByRole('tab', { name: 'providerGroup.usage.stack.computer' })).toBeNull();
    pickUsageBreakdown('model');
    await waitFor(() => expect(screen.getAllByTestId('provider-usage-model').length).toBeGreaterThan(0));
    expect(screen.getByTestId('provider-usage-summary')).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'providerGroup.usage.filter.computerAria' })).toBeNull();
    expect(screen.queryByTestId('provider-usage-computer')).toBeNull();
    expect(screen.getAllByTestId('provider-usage-model').map((row) => row.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining('Opus 5.5')]),
    );
    expect(screen.getAllByText('$31.20').length).toBeGreaterThan(0);
    expect(screen.getByText('providerShare.manage.members.estimateNote')).toBeTruthy();
  });

  it.each(['on', 'remote-off'] as const)('says that the background service cannot share out yet instead of asking to wait (gate: %s)', async gate => {
    const respond = command.getMockImplementation()!;
    command.mockImplementation(async (cmd: { action: string }) =>
      cmd.action === 'owned' ? { ready: false, unsupported: true, shares: [] } : respond(cmd));
    renderPage(gate);
    expect((await screen.findByText('hostClient.shareOut')).getAttribute('role')).toBe('status');
    expect(screen.queryByText('providerShare.manage.notReady')).toBeNull();
    expect(screen.queryByText('providerShare.manage.gateRemoteControl')).toBeNull();
    expect((screen.getByRole('button', { name: 'providerShare.manage.createLink' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('does not show zero when usage could not be read', async () => {
    const respond = command.getMockImplementation()!;
    command.mockImplementation(async (cmd: { action: string }) => {
      if (cmd.action === 'usage-history') throw new Error('boom');
      return respond(cmd);
    });
    renderPage();
    expect((await screen.findByRole('alert')).textContent).toBe('providerGroup.usage.loadFailed');
    const rows = screen.getAllByTestId('provider-usage-row');
    expect(rows[0]!.getAttribute('data-usage-party')).toBe('self');
    expect(rows[0]!.textContent).not.toMatch(/\d(\.\d)?[kM]/);
  });

  it('falls back to all-time totals when the provider computer has not been updated', async () => {
    const legacyOwn = ownUsage();
    legacyOwn.local!.models[0]!.cacheReadTokens = 100_000;
    legacyOwn.local!.models[0]!.cacheCreateTokens = 20_000;
    const legacyOwned = owned();
    legacyOwned.shares[0]!.members[0]!.models[0]!.cacheReadTokens = 2_000_000;
    legacyOwned.shares[0]!.members[0]!.models[0]!.cacheCreateTokens = 100_000;
    const remoteCommand = vi.spyOn(window.electronAPI.providerGroup, 'command');
    remoteCommand.mockImplementation(async (cmd) => {
      if (cmd.action === 'remote-manage' && cmd.request.action === 'manage-share') {
        const action = cmd.request.command.action;
        if (action === 'usage-history') throw new Error('[UNSUPPORTED_CAPABILITY] Provider management requires an update');
        if (action === 'own-usage') return legacyOwn;
        if (action === 'owned') return legacyOwned;
        return command(cmd.request.command);
      }
      return { providerId: 'xd', config: null, members: [] };
    });
    renderPage('on', { deviceId: 'studio' });
    await waitFor(() => expect(remoteCommand).toHaveBeenCalledWith({
      action: 'remote-manage',
      deviceId: 'studio',
      request: { action: 'manage-share', command: { action: 'own-usage', providerId: 'xd', range: 'all' } },
    }));
    expect(await screen.findByText(/providerGroup\.usage\.legacyNote/)).toBeTruthy();
    await waitFor(() => expect(usageRowText(0)).toContain('172.0k'));
    expect(usageRowText(0)).toContain('$3.75');
    expect(usageRowText(1)).toContain('3.6M');
    expect(usageRowText(1)).toContain('$31.20');
    expect(screen.queryByRole('combobox', { name: 'usageHistory.range.ariaLabel' })).toBeNull();
    expect(screen.queryByLabelText('usageHistory.range.date')).toBeNull();
    expect(screen.queryByText('usageHistory.daily.title')).toBeNull();
  });

  it('pauses and removes a member after confirmation', async () => {
    renderPage();
    const member = await findMemberRow();
    fireEvent.click(within(member).getByRole('button', { name: 'providerShare.manage.members.pause' }));
    await waitFor(() =>
      expect(command).toHaveBeenCalledWith({ action: 'set-member', memberId: 'mem-1', status: 'pause' }),
    );
    fireEvent.click(within(await findMemberRow()).getByRole('button', { name: 'providerShare.manage.members.remove' }));
    await waitFor(() =>
      expect(command).toHaveBeenCalledWith({ action: 'set-member', memberId: 'mem-1', status: 'remove' }),
    );
    expect(confirmSpy).toHaveBeenCalledWith(expect.objectContaining({ confirmVariant: 'destructive' }), expect.any(AbortSignal));
  });

  it.each([
    { deviceId: undefined, note: undefined },
    { deviceId: undefined, note: 'Alice' },
    { deviceId: 'studio', note: 'Alice' },
  ])('handles reshare decisions on the provider’s computer ($deviceId, $note)', async ({ deviceId, note }) => {
    const ownerName = note ?? 'Lizi';
    command.mockImplementation(async (cmd: { action: string }) => {
      if (cmd.action === 'owned') {
        const state = owned();
        state.shares[0]!.members[0]!.note = note;
        state.shares[0]!.members[0]!.reshares = [
          { id: 'rs-pending', name: 'Carol', avatarUrl: null, state: 'pending', requestedAt: Date.now() - 1_000, decidedAt: null },
          { id: 'rs-approved', name: 'Dave', avatarUrl: null, state: 'approved', requestedAt: Date.now() - 9_000, decidedAt: Date.now() - 5_000 },
          { id: 'rs-rejected', name: 'Erin', avatarUrl: null, state: 'rejected', requestedAt: Date.now() - 9_000, decidedAt: Date.now() - 5_000 },
        ];
        return state;
      }
      if (cmd.action === 'usage-history') return usageHistory();
      if (cmd.action === 'received') return [];
      if (cmd.action === 'reshare-decide') return { ok: true };
      throw new Error(`unexpected ${cmd.action}`);
    });
    remoteCatalog.providers = [{ id: 'xd', source: 'builtin', auth: { method: 'apiKey' } }];
    const remoteCommand = vi.spyOn(window.electronAPI.providerGroup, 'command');
    if (deviceId) {
      remoteCommand.mockImplementation(async (cmd) => {
        if (cmd.action === 'remote-manage' && cmd.request.action === 'manage-share') {
          if (cmd.request.command.action === 'reshare-decide') return { ok: true };
          return command(cmd.request.command);
        }
        return { providerId: 'xd', config: null, members: [] };
      });
    }
    const expectDecision = async (id: string, decision: 'approve' | 'reject') => {
      const decidedCommand = { action: 'reshare-decide', id, decision };
      if (deviceId) {
        await waitFor(() => expect(remoteCommand).toHaveBeenCalledWith({
          action: 'remote-manage', deviceId, request: { action: 'manage-share', command: decidedCommand },
        }));
        expect(command).not.toHaveBeenCalledWith(decidedCommand);
      } else {
        await waitFor(() => expect(command).toHaveBeenCalledWith(decidedCommand));
      }
    };
    renderPage('on', { deviceId });
    const pending = await screen.findByTestId('provider-share-reshare-row');
    expect(pending.textContent).toContain('Carol');
    expect(pending.textContent).toContain(`providerShare.manage.reshare.applying:${JSON.stringify({ owner: ownerName })}`);
    expect(pending.textContent).toContain(`providerShare.manage.reshare.usageHint:${JSON.stringify({ name: 'Carol', owner: ownerName })}`);
    expect(getProviderSharePendingReshares().map((item) => item.reshare.id)).toEqual(deviceId ? [] : ['rs-pending']);
    fireEvent.click(within(pending).getByRole('button', { name: 'providerShare.manage.reshare.approve' }));
    await expectDecision('rs-pending', 'approve');
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(
      `providerShare.manage.reshare.toastApproved:${JSON.stringify({ name: 'Carol', owner: ownerName, provider: 'Cindy AI' })}`,
    ));

    await findMemberRow();
    const extra = document.querySelector('[data-usage-party-extra="member:mem-1"]') as HTMLElement;
    const decided = within(extra).getAllByTestId('provider-share-reshare-item');
    expect(decided.map((item) => item.textContent)).toEqual([
      expect.stringContaining('Dave'),
      expect.stringContaining('Erin'),
    ]);
    fireEvent.click(within(decided[0]!).getByRole('button', { name: /providerShare\.manage\.reshare\.revokeAria/ }));
    await expectDecision('rs-approved', 'reject');
    fireEvent.click(within(decided[1]!).getByRole('button', { name: /providerShare\.manage\.reshare\.approveAria/ }));
    await expectDecision('rs-rejected', 'approve');
  });

  it('disables link creation and explains why when sharing is gated', async () => {
    renderPage('invocation-off');
    await findMemberRow();
    const create = screen.getByRole('button', { name: 'providerShare.manage.createLink' }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    expect(screen.getByRole('status').textContent).toBe('providerShare.manage.gateInvocation');
  });

  it('shows the Claude subscription email notice on the management page', async () => {
    localCatalog.providers = [{ id: 'xd', source: 'builtin', auth: { method: 'oauth', native: 'claude' } }];
    renderPage();
    await screen.findAllByTestId('provider-share-pending-row');
    expect(screen.getByTestId('provider-share-claude-email-callout').textContent).toContain(
      'providerShare.approve.calloutClaudeEmail',
    );
    expect((screen.getByRole('button', { name: 'providerShare.approve.approve' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('does not show the Claude subscription email notice for a non-Claude provider', async () => {
    localCatalog.providers = [{ id: 'xd', source: 'builtin', auth: { method: 'apiKey' } }];
    renderPage();
    await screen.findAllByTestId('provider-share-pending-row');
    expect(screen.queryByTestId('provider-share-claude-email-callout')).toBeNull();
    expect((screen.getByRole('button', { name: 'providerShare.approve.approve' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it.each(['empty', 'unrelated'])('blocks a local management approval when its provider directory is %s', async (catalog) => {
    localCatalog.providers = catalog === 'empty' ? [] : [{ id: 'openai', source: 'builtin', auth: { method: 'oauth' } }];
    renderPage();
    await screen.findAllByTestId('provider-share-pending-row');
    const approve = screen.getByRole('button', { name: 'providerShare.approve.approve' }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    fireEvent.click(approve);
    expect(command).not.toHaveBeenCalledWith({ action: 'approve', requestId: 'req-1' });
    const reject = screen.getByRole('button', { name: 'providerShare.approve.reject' }) as HTMLButtonElement;
    expect(reject.disabled).toBe(false);
    fireEvent.click(reject);
    await waitFor(() => expect(command).toHaveBeenCalledWith({ action: 'reject', requestId: 'req-1' }));
  });

  it.each(['empty', 'unrelated', 'loading', 'failed'])(
    'blocks a remote management approval when its provider directory is %s, even with an earlier provider snapshot',
    async (catalog) => {
      remoteCatalog.providers = catalog === 'empty' ? [] : [{
        id: catalog === 'unrelated' ? 'openai' : 'xd', source: 'builtin', auth: { method: 'oauth', native: 'claude' },
      }];
      remoteCatalog.loading = catalog === 'loading';
      remoteCatalog.error = catalog === 'failed' ? 'directory unavailable' : null;
      const remoteCommand = vi.spyOn(window.electronAPI.providerGroup, 'command');
      renderPage('on', {
        deviceId: 'studio',
        remoteProvider: {
          id: 'xd', name: 'Cindy AI', source: 'builtin', agents: ['claude-code'],
          auth: { method: 'oauth', native: 'claude' }, routing: {}, models: {}, connected: true,
        },
      });
      await screen.findAllByTestId('provider-share-pending-row');
      const approve = screen.getByRole('button', { name: 'providerShare.approve.approve' }) as HTMLButtonElement;
      expect(approve.disabled).toBe(true);
      fireEvent.click(approve);
      expect(remoteCommand).not.toHaveBeenCalledWith({
        action: 'remote-manage',
        deviceId: 'studio',
        request: { action: 'manage-share', command: { action: 'approve', requestId: 'req-1' } },
      });
      const reject = screen.getByRole('button', { name: 'providerShare.approve.reject' }) as HTMLButtonElement;
      expect(reject.disabled).toBe(false);
      fireEvent.click(reject);
      await waitFor(() => expect(remoteCommand).toHaveBeenCalledWith({
        action: 'remote-manage',
        deviceId: 'studio',
        request: { action: 'manage-share', command: { action: 'reject', requestId: 'req-1' } },
      }));
    },
  );

  it('blocks approval on a remote management page until the provider directory is ready', async () => {
    remoteCatalog.loading = true;
    const view = renderPage('on', { deviceId: 'studio' });
    await screen.findAllByTestId('provider-share-pending-row');
    expect((screen.getByRole('button', { name: 'providerShare.approve.approve' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'providerShare.approve.reject' }) as HTMLButtonElement).disabled).toBe(false);

    remoteCatalog.loading = false;
    remoteCatalog.providers = [{ id: 'xd', source: 'builtin', auth: { method: 'oauth', native: 'claude' } }];
    view.rerender(
      <ProviderShareManagePage
        providerId="xd"
        providerName="Cindy AI"
        providerIcon={null}
        gate="on"
        deviceId="studio"
        onBack={view.onBack}
      />,
    );
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'providerShare.approve.approve' }) as HTMLButtonElement).disabled).toBe(false),
    );
    expect(screen.getByTestId('provider-share-claude-email-callout')).toBeTruthy();
  });

  it('lists unused share links and revokes them from both the manage page and link dialog', async () => {
    const linkA = 'a'.repeat(64);
    const linkB = 'b'.repeat(64);
    const createdAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    let links = [{ linkId: linkA, createdAt, expiresAt }];
    const defaultCommand = command.getMockImplementation()!;
    command.mockImplementation(async (cmd) => {
      if (cmd.action === 'owned') {
        const snapshot = owned();
        snapshot.shares[0].requests = [];
        snapshot.shares[0].links = [...links];
        return snapshot;
      }
      if (cmd.action === 'create-link') {
        links = [{ linkId: linkB, createdAt, expiresAt }, ...links];
        return { link: 'https://cindy.app/provider-share/join#secret', linkId: linkB, expiresAt };
      }
      if (cmd.action === 'revoke-link') {
        links = links.filter((item) => item.linkId !== cmd.linkId);
        return { ok: true };
      }
      return defaultCommand(cmd);
    });

    renderPage();
    const row = await screen.findByTestId('provider-share-unused-link-row');
    expect(within(row).getByText(/providerShare\.link\.expiresInHours/)).toBeTruthy();

    fireEvent.click(within(row).getByRole('button', { name: 'providerShare.manage.unusedLinks.revoke' }));
    await waitFor(() => expect(command).toHaveBeenCalledWith({ action: 'revoke-link', linkId: linkA }));
    expect(toast.success).toHaveBeenCalledWith('providerShare.toast.linkRevoked');
    await waitFor(() => expect(screen.queryByTestId('provider-share-unused-link-row')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'providerShare.manage.createLink' }));
    const dialog = await screen.findByTestId('provider-share-link-dialog');
    await waitFor(() => expect(within(dialog).getByTestId('provider-share-link-countdown').textContent).toContain('providerShare.link.expiresInHours'));
    const dialogRow = await within(dialog).findByTestId('provider-share-dialog-unused-link-row');
    fireEvent.click(within(dialogRow).getByRole('button', { name: 'providerShare.manage.unusedLinks.revoke' }));
    await waitFor(() => expect(command).toHaveBeenCalledWith({ action: 'revoke-link', linkId: linkB }));
    await waitFor(() => expect(within(dialog).getByTestId('provider-share-link-countdown').textContent).toBe('providerShare.link.revokedStatus'));
  });

  it('omits the unused-links section when a legacy server does not include links', async () => {
    const defaultCommand = command.getMockImplementation()!;
    command.mockImplementation(async (cmd) => {
      if (cmd.action === 'owned') {
        const snapshot = owned();
        snapshot.shares[0].requests = [];
        return snapshot;
      }
      return defaultCommand(cmd);
    });

    renderPage();
    await findMemberRow();
    expect(screen.queryByTestId('provider-share-unused-link-row')).toBeNull();
    expect(screen.queryByText('providerShare.manage.unusedLinks.title')).toBeNull();
  });

  it('shows pending badge and toggles pause or resume by ownerPaused for pendingAcceptance members', async () => {
    const defaultCommand = command.getMockImplementation()!;
    command.mockImplementation(async (cmd) => {
      if (cmd.action === 'owned') {
        const snapshot = owned();
        snapshot.shares[0]!.members = [
          {
            ...snapshot.shares[0]!.members[0]!,
            memberId: 'mem-pending',
            displayName: 'PendingColleague',
            status: 'paused',
            pendingAcceptance: true,
            ownerPaused: false,
          },
          {
            ...snapshot.shares[0]!.members[0]!,
            memberId: 'mem-pending-paused',
            displayName: 'PausedPending',
            status: 'paused',
            pendingAcceptance: true,
            ownerPaused: true,
          },
        ];
        return snapshot;
      }
      if (cmd.action === 'set-member') return { ok: true };
      return defaultCommand(cmd);
    });

    renderPage();
    await waitFor(() => expect(screen.getAllByTestId('provider-share-member-pending')).toHaveLength(2));
    const rows = screen.getAllByTestId('provider-usage-row');
    const pendingRow = rows.find((row) => row.textContent?.includes('PendingColleague'))!;
    const pausedPendingRow = rows.find((row) => row.textContent?.includes('PausedPending'))!;

    expect(within(pendingRow).queryByRole('button', { name: 'providerShare.manage.members.resume' })).toBeNull();
    expect(within(pendingRow).getByRole('button', { name: 'providerShare.manage.members.pause' })).toBeTruthy();
    expect(within(pendingRow).getByRole('button', { name: 'providerShare.manage.members.remove' })).toBeTruthy();
    fireEvent.click(within(pendingRow).getByRole('button', { name: 'providerShare.manage.members.pause' }));
    await waitFor(() =>
      expect(command).toHaveBeenCalledWith({ action: 'set-member', memberId: 'mem-pending', status: 'pause' }),
    );

    expect(within(pausedPendingRow).queryByRole('button', { name: 'providerShare.manage.members.pause' })).toBeNull();
    expect(within(pausedPendingRow).getByRole('button', { name: 'providerShare.manage.members.resume' })).toBeTruthy();
    expect(within(pausedPendingRow).getByRole('button', { name: 'providerShare.manage.members.remove' })).toBeTruthy();
    fireEvent.click(within(pausedPendingRow).getByRole('button', { name: 'providerShare.manage.members.resume' }));
    await waitFor(() =>
      expect(command).toHaveBeenCalledWith({ action: 'set-member', memberId: 'mem-pending-paused', status: 'resume' }),
    );
  });
});

describe('share visibility switches', () => {
  it('saves through remote management without changing the control computer', async () => {
    const remote = vi.spyOn(window.electronAPI.providerGroup, 'command').mockImplementation(async (raw) => {
      if (raw.action !== 'remote-manage' || raw.request.action !== 'manage-share') throw new Error('unexpected route');
      return raw.request.command.action === 'set-visibility' ? { quota: true, usage: false } : { quota: false, usage: false };
    });
    await act(async () => { render(<ProviderShareVisibilitySection providerId="xd" deviceId="studio" />); });
    expect(screen.getByRole('switch', { name: 'providerShare.insights.allowQuota' }).getAttribute('aria-describedby'))
      .toBe(screen.getByText('providerShare.insights.allowQuotaDescription').id);
    await act(async () => { fireEvent.click(screen.getByRole('switch', { name: 'providerShare.insights.allowQuota' })); });
    expect(remote).toHaveBeenCalledWith({ action: 'remote-manage', deviceId: 'studio', request: { action: 'manage-share', command: { action: 'set-visibility', providerId: 'xd', visibility: { quota: true } } } });
    expect(command).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'set-visibility' }));
    expect(screen.getByRole('switch', { name: 'providerShare.insights.allowQuota' }).getAttribute('aria-checked')).toBe('true');
  });
  it('keeps the saved value when an older poll completes afterwards', async () => {
    vi.useFakeTimers();
    try {
      command.mockResolvedValue({ quota: false, usage: false });
      await act(async () => { render(<ProviderShareVisibilitySection providerId="xd" />); });
      let finish!: (value: { quota: boolean; usage: boolean }) => void;
      command.mockImplementation(async (cmd) => cmd.action === 'get-visibility'
        ? new Promise((resolve) => { finish = resolve; }) : { quota: true, usage: false });
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      await act(async () => { fireEvent.click(screen.getByRole('switch', { name: 'providerShare.insights.allowQuota' })); });
      await act(async () => { finish({ quota: false, usage: false }); });
      expect(screen.getByRole('switch', { name: 'providerShare.insights.allowQuota' }).getAttribute('aria-checked')).toBe('true');
    } finally { vi.useRealTimers(); }
  });
});
