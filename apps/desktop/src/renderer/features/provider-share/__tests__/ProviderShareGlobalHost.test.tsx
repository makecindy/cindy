// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderShareInvitation, ProviderShareReceived } from '@cindy/device-link';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { __testing as localProviderGroupsTesting } from '@/features/provider-group/useLocalProviderGroups';
import { __resetForTest, addModelFavorite, listModelFavorites, setModelFavoritesOwner } from '@/state/modelFavorites';
import { providerShareFavoriteSource } from '@/state/providerShareFavorites';

import type {
  ProviderShareOwnerState,
  ProviderShareRequestedEvent,
  ProviderShareSettledEvent,
  ProviderShareReceivedSnapshot,
} from '../../../../shared/providerShare';
import type { ProviderShareGuestSession } from '../../../../main/device-link/providerShareGuestCore';
import { createProviderShareGuestRequests, type ProviderShareGuestRequestSources } from '../../../../main/device-link/providerShareGuestRequestCore';
import { ProviderShareGlobalHost } from '../ProviderShareGlobalHost';
import { requestProviderShareJoin } from '../joinIntent';
import { resetPluginEnginesStoreForTests } from '@/hooks/usePluginEngines';
import { resetProviderShareStoreForTests } from '../providerShareStore';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && Object.keys(options).length > 0 ? `${key}:${JSON.stringify(options)}` : key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(() => 'provider-share-invitations'), dismiss: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => bus.auth }));
vi.mock('@/lib/remoteCatalogSnapshot', () => ({ refreshRemoteCatalogSnapshot: vi.fn(async () => undefined) }));
vi.mock('@/hooks/useDeviceProviders', () => ({
  hasDeviceProvidersInterest: () => false,
  getCachedDeviceProviders: () => null,
  isSubscriptionShareCatalogStale: () => false,
  hasSubscriptionShareCatalog: () => false,
  useDeviceProviders: () => remoteCatalog,
}));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => localCatalog }));
vi.mock('@/features/cc-agent/lib/genericNewMakerRouteState', () => ({
  makeGenericNewMakerRouteState: () => ({ workspacePrompt: 'generic' }),
}));

const request = {
  requestId: 'req-1',
  displayName: 'Wang Yi',
  avatarUrl: null,
  region: 'global' as const,
  pairingCode: '4827',
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
};

function ownerState(requests = [request]): ProviderShareOwnerState {
  return {
    ready: true,
    shares: [
      { shareId: 'share-1', providerId: 'xd', providerLabel: 'Cindy AI', createdAt: '2026-10-01T00:00:00Z', members: [], requests },
    ],
  };
}

const bus = vi.hoisted(() => ({
  auth: { dataOwnerId: 'recipient', dataOwnerGeneration: 1 },
  received: [] as ProviderShareReceived[],
  command: vi.fn(),
  requested: new Set<(event: ProviderShareRequestedEvent) => void>(),
  receivedChanged: new Set<(list: ProviderShareReceived[]) => void>(),
  settled: new Set<(event: ProviderShareSettledEvent) => void>(),
  manage: new Set<(event: { providerId: string }) => void>(),
}));

const localCatalog = vi.hoisted(() => ({
  providers: [] as Array<{ id: string; source: string; auth: { method: string; native?: string } }>,
}));

const remoteCatalog = vi.hoisted(() => ({
  providers: [] as Array<{ id: string; source: string; auth: { method: string; native?: string }; group?: unknown }>,
  loading: false,
  error: null as string | null,
  unsupported: false,
}));

function listen<T>(set: Set<T>) {
  return (cb: T) => {
    set.add(cb);
    return () => set.delete(cb);
  };
}

let currentOwner: ProviderShareOwnerState = ownerState();
const receivedShare: ProviderShareReceived = {
  shareId: 's1', memberId: 'm1', providerId: 'anthropic', providerLabel: 'Anthropic', hostDeviceId: 'host',
  deviceName: 'Host', owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
  status: 'active', hostOnline: true, hostCapable: true,
};
const membership = (): ProviderShareReceivedSnapshot => ({
  ownerStamp: { dataOwnerId: bus.auth.dataOwnerId, ownerGeneration: bus.auth.dataOwnerGeneration },
  confirmedRegions: ['global'], received: bus.received,
  leftMemberIds: bus.received.length ? [] : [receivedShare.memberId],
});

beforeEach(() => {
  resetProviderShareStoreForTests();
  __resetForTest();
  localProviderGroupsTesting.reset();
  window.localStorage.clear();
  bus.auth = { dataOwnerId: 'recipient', dataOwnerGeneration: 1 };
  bus.received = [receivedShare];
  setDataOwnerGeneration('recipient', 1);
  setModelFavoritesOwner('recipient');
  bus.command.mockReset();
  bus.requested.clear();
  bus.receivedChanged.clear();
  bus.settled.clear();
  bus.manage.clear();
  localCatalog.providers = [{ id: 'xd', source: 'builtin', auth: { method: 'apiKey' } }];
  remoteCatalog.providers = [];
  remoteCatalog.loading = false;
  remoteCatalog.error = null;
  remoteCatalog.unsupported = false;
  currentOwner = ownerState();
  bus.command.mockImplementation(async (command: { action: string }) => {
    if (command.action === 'owned') return currentOwner;
    if (command.action === 'received') return [];
    if (command.action === 'received-snapshot') return membership();
    if (command.action === 'approve' || command.action === 'reject') {
      currentOwner = ownerState([]);
      return { ok: true };
    }
    throw new Error(`unexpected ${command.action}`);
  });
  Object.assign(window, {
    electronAPI: {
      providerGroup: { command: vi.fn(async () => ({})), onChanged: () => () => undefined },
      providerShare: {
        command: bus.command,
        onOwnedChanged: () => () => undefined,
        onReceivedChanged: listen(bus.receivedChanged),
        onRequested: listen(bus.requested),
        onSettled: listen(bus.settled),
        onOpenJoin: () => () => undefined,
        onOpenManage: listen(bus.manage),
      },
    },
  });
});

afterEach(() => {
  cleanup();
  resetProviderShareStoreForTests();
  resetPluginEnginesStoreForTests();
  localProviderGroupsTesting.reset();
  vi.restoreAllMocks();
});

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

function renderHost() {
  return render(
    <MemoryRouter initialEntries={['/cc-agent']}>
      <ProviderShareGlobalHost />
      <LocationProbe />
    </MemoryRouter>,
  );
}

describe('ProviderShareGlobalHost', () => {
  it.each([
    ['approved', 'done'],
    ['rejected', 'rejected'],
    ['expired', 'expired'],
  ] as const)('moves the waiting dialog on when a phone gets %s for the same request', async (status, view) => {
    const { toast } = await import('@/lib/toast');
    for (const show of [toast.success, toast.info]) vi.mocked(show).mockClear();
    const reply = (value: 'pending' | typeof status) => ({
      requestId: 'shared-request', status: value, pairingCode: '4827', expiresAt: request.expiresAt,
    });
    const session: ProviderShareGuestSession = {
      pending: new Map(), current: () => true, active: () => true,
      refreshMembership: async () => {}, shareOfMember: () => null, noteLeft: () => {}, dropMember: () => {},
      settled: (state, preview) => { for (const listener of bus.settled) listener({ state, preview }); },
    };
    const sendRequest = vi.fn(async (): Promise<ReturnType<typeof reply>> => reply(status)).mockResolvedValueOnce(reply('pending'));
    const requests = createProviderShareGuestRequests({
      session: () => session,
      resolveLink: async (invitation: unknown) => ({ invitation: String(invitation), region: null }),
      identityCard: async () => 'card',
      refreshReceived: async () => {},
      api: {
        preview: async () => ({
          shareId: 'share-1', providerLabel: 'Cindy AI', state: 'unused',
          owner: { displayName: 'Magi', avatarUrl: null, region: 'global' },
        }),
        sendRequest,
      },
    } as unknown as ProviderShareGuestRequestSources);
    const fallback = bus.command.getMockImplementation()!;
    bus.command.mockImplementation(async (command: { action: string; link: string }) =>
      command.action === 'preview' || command.action === 'send-request'
        ? requests.execute({ action: command.action, link: command.link }) : fallback(command));
    currentOwner = ownerState([]);
    renderHost();
    act(() => requestProviderShareJoin('https://x.test/provider-share/join#fixture'));
    fireEvent.click(await screen.findByRole('button', { name: 'providerShare.apply.send' }));
    await waitFor(() => expect(document.querySelector('[data-apply-state="wait"]')).not.toBeNull());

    await act(async () => {
      await expect(requests.receiveRemote({ operation: 'accept', link: 'fixture' }, 'phone')).resolves.toEqual({ status });
    });

    expect(document.querySelector('[data-apply-state]')?.getAttribute('data-apply-state')).toBe(view);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
    await requests.receiveRemote({ operation: 'accept', link: 'fixture' }, 'phone');
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });

  describe('when a phone accepts before the desktop receives its pending reply', () => {
    type Status = ProviderShareSettledEvent['state']['status'];
    const link = 'https://x.test/provider-share/join#fixture';
    const stateOf = (requestId: string, status: Status) => ({
      requestId, status, pairingCode: '4827', expiresAt: request.expiresAt,
    });
    const settle = (requestId: string, status: Status) => act(async () => {
      for (const listener of [...bus.settled]) listener({ state: stateOf(requestId, status), preview: null });
    });
    const dialogView = () => document.querySelector('[data-apply-state]')?.getAttribute('data-apply-state');
    const app = (owner: string) => <MemoryRouter key={owner}><ProviderShareGlobalHost /></MemoryRouter>;

    async function start(phoneStatus: Status = 'approved') {
      const { toast } = await import('@/lib/toast');
      for (const show of [toast.success, toast.info]) vi.mocked(show).mockClear();
      const settled = vi.fn();
      const session: ProviderShareGuestSession = {
        pending: new Map(), current: () => true, active: () => true,
        refreshMembership: async () => {}, shareOfMember: () => null, noteLeft: () => {}, dropMember: () => {},
        settled: (state, preview) => {
          settled(state.status);
          for (const listener of [...bus.settled]) listener({ state, preview });
        },
      };
      const requests = createProviderShareGuestRequests({
        session: () => session,
        resolveLink: async (invitation: unknown) => ({ invitation: String(invitation), region: null }),
        identityCard: async () => 'card',
        refreshReceived: async () => {},
        api: {
          preview: async () => ({
            shareId: 'share-1', providerLabel: 'Cindy AI', state: 'unused',
            owner: { displayName: 'Magi', avatarUrl: null, region: 'global' },
          }),
          sendRequest: vi.fn(async () => stateOf('shared-request', phoneStatus))
            .mockResolvedValueOnce(stateOf('shared-request', 'pending')),
        },
      } as unknown as ProviderShareGuestRequestSources);
      const delivery = Promise.withResolvers<void>();
      const replied = vi.fn();
      const fallback = bus.command.getMockImplementation()!;
      bus.command.mockImplementation(async (command: { action: string; link: string }) => {
        if (command.action !== 'preview' && command.action !== 'send-request') return fallback(command);
        const reply = await requests.execute({ action: command.action, link: command.link });
        if (command.action === 'send-request') {
          replied(reply);
          await delivery.promise;
        }
        return reply;
      });
      currentOwner = ownerState([]);
      const view = render(app('first'));
      act(() => requestProviderShareJoin(link));
      fireEvent.click(await screen.findByRole('button', { name: 'providerShare.apply.send' }));
      await waitFor(() => expect(replied).toHaveBeenCalledWith(expect.objectContaining({ status: 'pending' })));
      return {
        toast, view, settled,
        phoneAccepts: () => act(async () => {
          await expect(requests.receiveRemote({ operation: 'accept', link }, 'phone')).resolves.toEqual({ status: phoneStatus });
        }),
        deliverReply: () => act(async () => delivery.resolve()),
      };
    }

    it.each([
      ['approved', 'done'],
      ['rejected', 'rejected'],
      ['expired', 'expired'],
    ] as const)('shows %s in the dialog without repeating it as a toast', async (status, expected) => {
      const { toast, settled, phoneAccepts, deliverReply } = await start(status);
      await phoneAccepts();
      expect(settled.mock.calls).toEqual([[status]]);
      await deliverReply();
      expect(dialogView()).toBe(expected);
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.info).not.toHaveBeenCalled();
    });

    it('still announces another request decided during the send exactly once', async () => {
      const { toast, deliverReply } = await start();
      await settle('other-request', 'rejected');
      await deliverReply();
      expect(dialogView()).toBe('wait');
      expect(toast.info).toHaveBeenCalledTimes(1);
      await settle('shared-request', 'approved');
      expect(dialogView()).toBe('done');
      expect(toast.success).not.toHaveBeenCalled();
    });

    it('announces the decision when another link replaces the dialog before the reply', async () => {
      const { toast, phoneAccepts, deliverReply } = await start();
      await phoneAccepts();
      await act(async () => requestProviderShareJoin(link + '-next'));
      expect(toast.success).toHaveBeenCalledTimes(1);
      await deliverReply();
      expect(dialogView()).toBe('ask');
      expect(toast.success).toHaveBeenCalledTimes(1);
    });

    it('drops the decision when the account changes before the reply', async () => {
      const { toast, view, phoneAccepts, deliverReply } = await start();
      await phoneAccepts();
      bus.auth = { dataOwnerId: 'other', dataOwnerGeneration: 2 };
      setDataOwnerGeneration('other', 2);
      await act(async () => view.rerender(app('second')));
      await deliverReply();
      expect(dialogView()).toBeUndefined();
      expect(toast.success).not.toHaveBeenCalled();
    });
  });

  it('resumes failed favorite cleanup after same-owner repair without a share push', async () => {
    currentOwner = ownerState([]);
    bus.received = [];
    addModelFavorite({ providerId: providerShareFavoriteSource(receivedShare), modelId: 'opus', agent: 'cc' });
    const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage unavailable'); });
    const view = renderHost();
    await waitFor(() => expect(writes).toHaveBeenCalled());
    expect(listModelFavorites()).toHaveLength(1);
    writes.mockRestore();
    bus.auth = { ...bus.auth, dataOwnerGeneration: 2 };
    setDataOwnerGeneration('recipient', 2);
    view.rerender(<MemoryRouter><ProviderShareGlobalHost /><LocationProbe /></MemoryRouter>);
    await waitFor(() => expect(listModelFavorites()).toEqual([]));
    expect(bus.command).toHaveBeenCalledWith(expect.objectContaining({
      action: 'received-snapshot',
      favoriteRecovery: { ownerStamp: { dataOwnerId: 'recipient', ownerGeneration: 2 }, regions: ['global'] },
    }));
  });

  it('refetches membership on same-owner repair and ignores an earlier generation reply', async () => {
    currentOwner = ownerState([]);
    addModelFavorite({ providerId: providerShareFavoriteSource(receivedShare), modelId: 'opus', agent: 'cc' });
    let finish!: (snapshot: ProviderShareReceivedSnapshot) => void;
    bus.command.mockImplementation(async (command: { action: string }) => {
      if (command.action === 'owned') return currentOwner;
      if (command.action === 'received') return bus.received;
      if (bus.auth.dataOwnerGeneration === 1) return new Promise((resolve) => { finish = resolve; });
      return membership();
    });
    const view = renderHost();
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    const old = { ...membership(), received: [], leftMemberIds: [receivedShare.memberId] };
    bus.auth = { ...bus.auth, dataOwnerGeneration: 2 };
    setDataOwnerGeneration('recipient', 2);
    view.rerender(<MemoryRouter><ProviderShareGlobalHost /><LocationProbe /></MemoryRouter>);
    await waitFor(() => expect(bus.command).toHaveBeenCalledWith(expect.objectContaining({
      action: 'received-snapshot',
      favoriteRecovery: { ownerStamp: { dataOwnerId: 'recipient', ownerGeneration: 2 }, regions: ['global'] },
    })));
    await act(async () => { finish(old); });
    expect(listModelFavorites()).toHaveLength(1);
    bus.received = [];
    bus.auth = { ...bus.auth, dataOwnerGeneration: 3 };
    setDataOwnerGeneration('recipient', 3);
    view.rerender(<MemoryRouter><ProviderShareGlobalHost /><LocationProbe /></MemoryRouter>);
    await waitFor(() => expect(listModelFavorites()).toEqual([]));
  });

  it('queues pending requests found at startup and approves from the dialog', async () => {
    const groups = Promise.withResolvers<Record<string, never>>();
    vi.mocked(window.electronAPI.providerGroup.command).mockReturnValueOnce(groups.promise);
    renderHost();
    const dialog = await screen.findByTestId('provider-share-approve-dialog');
    expect(dialog.textContent).toContain('providerShare.approve.title');
    expect(screen.getByTestId('provider-share-pairing-code').textContent).toBe('4827');

    await act(async () => { groups.resolve({}); });
    const approve = screen.getByRole('button', { name: 'providerShare.approve.approve' }) as HTMLButtonElement;
    expect(approve.disabled).toBe(false);
    fireEvent.click(approve);
    await waitFor(() => expect(screen.queryByTestId('provider-share-approve-dialog')).toBeNull());
    expect(bus.command).toHaveBeenCalledWith({ action: 'approve', requestId: 'req-1' });
    const { toast } = await import('@/lib/toast');
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('providerShare.toast.approved'));
  });

  it('decide later keeps the request pending and does not reopen it for the same run', async () => {
    renderHost();
    await screen.findByTestId('provider-share-approve-dialog');
    fireEvent.click(screen.getByRole('button', { name: 'providerShare.approve.later' }));
    await waitFor(() => expect(screen.queryByTestId('provider-share-approve-dialog')).toBeNull());
    expect(bus.command).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'approve' }));

    act(() => {
      for (const listener of bus.requested) {
        listener({ request, share: { shareId: 'share-1', providerId: 'xd', providerLabel: 'Cindy AI' } });
      }
    });
    expect(screen.queryByTestId('provider-share-approve-dialog')).toBeNull();
  });

  it('opens a dialog for a newly requested share', async () => {
    currentOwner = ownerState([]);
    renderHost();
    await waitFor(() => expect(bus.command).toHaveBeenCalledWith({ action: 'owned', range: 'month' }));
    act(() => {
      for (const listener of bus.requested) {
        listener({
          request: { ...request, requestId: 'req-9', displayName: 'Kai' },
          share: { shareId: 'share-1', providerId: 'xd', providerLabel: 'Cindy AI' },
        });
      }
    });
    const dialog = await screen.findByTestId('provider-share-approve-dialog');
    expect(dialog.textContent).toContain('Kai');
  });

  it('toasts the result of a request whose dialog was closed', async () => {
    currentOwner = ownerState([]);
    renderHost();
    await waitFor(() => expect(bus.settled.size).toBeGreaterThan(0));
    act(() => {
      for (const listener of bus.settled) {
        listener({
          state: { requestId: 'req-x', status: 'approved', pairingCode: '1111', expiresAt: request.expiresAt },
          preview: {
            shareId: 'share-1',
            providerId: 'xd',
            providerLabel: 'Cindy AI',
            deviceName: "Magi's Mac Mini",
            owner: { displayName: 'Magi', avatarUrl: null, region: 'global' },
            state: 'used',
            expiresAt: request.expiresAt,
          },
        });
      }
    });
    const { toast } = await import('@/lib/toast');
    expect(toast.success).toHaveBeenCalledWith(
      expect.stringContaining('providerShare.apply.toastApproved'),
      expect.anything(),
    );
  });

  it('delivers reversed decisions to the open request and the original closed request', async () => {
    currentOwner = ownerState([]);
    const linkFor = (id: string) => `https://fixture.test/provider-share/join#${id}`;
    const previewFor = (id: string) => ({
      ...receivedShare, shareId: `share-${id}`, providerLabel: `Provider ${id}`,
      owner: { ...receivedShare.owner, displayName: `Owner ${id}` },
      state: 'unused' as const, expiresAt: request.expiresAt,
    });
    const pendingFor = (id: string) => ({
      requestId: `request-${id}`, pairingCode: id === 'A' ? '1111' : '2222',
      status: 'pending' as const, expiresAt: request.expiresAt,
    });
    renderHost();
    await waitFor(() => expect(bus.settled.size).toBeGreaterThan(0));
    for (const id of ['A', 'B']) {
      bus.command.mockResolvedValueOnce(previewFor(id));
      act(() => requestProviderShareJoin(linkFor(id)));
      const send = await screen.findByRole('button', { name: 'providerShare.apply.send' });
      bus.command.mockResolvedValueOnce(pendingFor(id));
      fireEvent.click(send);
      expect((await screen.findByTestId('provider-share-pairing-code')).textContent).toBe(pendingFor(id).pairingCode);
    }
    const deliver = (id: string, status: 'approved' | 'rejected') => act(() => {
      for (const listener of bus.settled) listener({ state: { ...pendingFor(id), status }, preview: previewFor(id) });
    });
    deliver('B', 'approved');
    const title = await screen.findByText(/providerShare\.apply\.doneTitle:/);
    expect(title.textContent).toContain('Owner B');
    deliver('A', 'rejected');
    const { toast } = await import('@/lib/toast');
    expect(toast.info).toHaveBeenCalledWith(expect.stringContaining('Owner A'), expect.anything());
    expect(screen.getByText(/providerShare\.apply\.doneTitle:/).textContent).toContain('Provider B');
  });

  it('does not pop requests on this computer\'s share when another computer generated the link', async () => {
    currentOwner = { ...ownerState(), quietRequestIds: ['req-1'] };
    renderHost();
    await waitFor(() => expect(bus.command).toHaveBeenCalledWith({ action: 'owned', range: 'month' }));
    act(() => {
      for (const listener of bus.requested) {
        listener({
          request: { ...request, requestId: 'req-2' },
          share: { shareId: 'share-1', providerId: 'xd', providerLabel: 'Cindy AI' },
          quiet: true,
        });
      }
    });
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('provider-share-approve-dialog')).toBeNull();
  });

  it('pops a request for another computer\'s share after generating its link here, and hands the decision to that computer', async () => {
    currentOwner = ownerState([]);
    remoteCatalog.providers = [{ id: 'anthropic', source: 'builtin', auth: { method: 'oauth' } }];
    const groupCommand = vi.fn(async () => ({ ok: true }));
    Object.assign(window.electronAPI, { providerGroup: { command: groupCommand } });
    renderHost();
    await waitFor(() => expect(bus.command).toHaveBeenCalledWith({ action: 'owned', range: 'month' }));
    act(() => {
      for (const listener of bus.requested) {
        listener({
          request: { ...request, requestId: 'req-7', displayName: 'Kai' },
          share: { shareId: 'share-group', providerId: 'anthropic', providerLabel: 'Anthropic' },
          hostDeviceId: 'group-host',
        });
      }
    });
    const dialog = await screen.findByTestId('provider-share-approve-dialog');
    expect(dialog.textContent).toContain('Kai');
    expect(dialog.textContent).toContain('providerShare.approve.calloutRemote:');
    expect(dialog.textContent).not.toContain('providerShare.approve.callout:');
    const approve = screen.getByRole('button', { name: 'providerShare.approve.approve' }) as HTMLButtonElement;
    await waitFor(() => expect(approve.disabled).toBe(false));
    fireEvent.click(approve);
    await waitFor(() => expect(screen.queryByTestId('provider-share-approve-dialog')).toBeNull());
    expect(groupCommand).toHaveBeenCalledWith({
      action: 'remote-manage',
      deviceId: 'group-host',
      request: { action: 'manage-share', command: { action: 'approve', requestId: 'req-7' } },
    });
    expect(bus.command).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'approve' }));
  });

  it.each(['empty', 'unrelated'])('blocks a local approval when its provider directory is %s', async (catalog) => {
    localCatalog.providers = catalog === 'empty' ? [] : [{ id: 'openai', source: 'builtin', auth: { method: 'oauth' } }];
    renderHost();
    await screen.findByTestId('provider-share-approve-dialog');
    const approve = screen.getByRole('button', { name: 'providerShare.approve.approve' }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    fireEvent.click(approve);
    expect(bus.command).not.toHaveBeenCalledWith({ action: 'approve', requestId: 'req-1' });
    const reject = screen.getByRole('button', { name: 'providerShare.approve.reject' }) as HTMLButtonElement;
    expect(reject.disabled).toBe(false);
    fireEvent.click(reject);
    await waitFor(() => expect(bus.command).toHaveBeenCalledWith({ action: 'reject', requestId: 'req-1' }));
  });

  it.each(['empty', 'unrelated', 'loading', 'failed'])(
    'blocks a remote approval when its provider directory is %s, even if the local provider is known',
    async (catalog) => {
      localCatalog.providers = [{ id: 'anthropic', source: 'builtin', auth: { method: 'oauth' } }];
      remoteCatalog.providers = catalog === 'empty' ? [] : [{
        id: catalog === 'unrelated' ? 'openai' : 'anthropic', source: 'builtin', auth: { method: 'oauth' },
      }];
      remoteCatalog.loading = catalog === 'loading';
      remoteCatalog.error = catalog === 'failed' ? 'directory unavailable' : null;
      currentOwner = {
        ready: true,
        shares: [],
        watchedRequests: [{
          request,
          share: { shareId: 'share-1', providerId: 'anthropic', providerLabel: 'Anthropic' },
          hostDeviceId: 'host',
        }],
      };
      const groupCommand = vi.fn(async () => ({ ok: true }));
      Object.assign(window.electronAPI, { providerGroup: { command: groupCommand } });
      renderHost();
      await screen.findByTestId('provider-share-approve-dialog');
      const approve = screen.getByRole('button', { name: 'providerShare.approve.approve' }) as HTMLButtonElement;
      expect(approve.disabled).toBe(true);
      fireEvent.click(approve);
      expect(groupCommand).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'remote-manage' }));
      const reject = screen.getByRole('button', { name: 'providerShare.approve.reject' }) as HTMLButtonElement;
      expect(reject.disabled).toBe(false);
      fireEvent.click(reject);
      await waitFor(() => expect(groupCommand).toHaveBeenCalledWith({
        action: 'remote-manage',
        deviceId: 'host',
        request: { action: 'manage-share', command: { action: 'reject', requestId: 'req-1' } },
      }));
    },
  );

  it('blocks approval until the remote provider directory classifies the provider', async () => {
    remoteCatalog.loading = true;
    currentOwner = {
      ready: true,
      shares: [],
      watchedRequests: [{
        request,
        share: { shareId: 'share-1', providerId: 'anthropic', providerLabel: 'Anthropic' },
        hostDeviceId: 'host',
      }],
    };
    const view = renderHost();
    await screen.findByTestId('provider-share-approve-dialog');
    expect((screen.getByRole('button', { name: 'providerShare.approve.approve' }) as HTMLButtonElement).disabled).toBe(true);

    remoteCatalog.loading = false;
    remoteCatalog.providers = [{ id: 'anthropic', source: 'builtin', auth: { method: 'oauth' } }];
    view.rerender(
      <MemoryRouter initialEntries={['/cc-agent']}>
        <ProviderShareGlobalHost />
        <LocationProbe />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'providerShare.approve.approve' }) as HTMLButtonElement).disabled).toBe(false),
    );
    expect(screen.getByTestId('provider-share-approve-dialog').textContent).toContain('providerShare.approve.calloutClaudeEmail');
  });

  const groupConfig = { strategy: 'expiring', autoSwitch: true, members: [{ kind: 'local' }] };

  it('waits for local group settings before enabling approval', async () => {
    let finish!: (groups: Record<string, unknown>) => void;
    Object.assign(window.electronAPI, {
      providerGroup: { command: vi.fn(() => new Promise((resolve) => { finish = resolve; })), onChanged: () => () => undefined },
    });
    renderHost();
    await screen.findByTestId('provider-share-approve-dialog');
    const approve = screen.getByRole('button', { name: 'providerShare.approve.approve' }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    await act(async () => finish({ xd: groupConfig }));
    await waitFor(() => expect(approve.disabled).toBe(false));
    expect(screen.getByTestId('provider-share-approve-dialog').textContent).toContain('providerShare.approve.calloutGroup:');
  });

  it('disables approval while a group change refresh is pending and updates the callout before re-enabling it', async () => {
    let finish!: (groups: Record<string, unknown>) => void;
    let changed: () => void = () => undefined;
    const groups = vi.fn().mockResolvedValueOnce({}).mockImplementationOnce(
      () => new Promise((resolve) => { finish = resolve; }),
    );
    Object.assign(window.electronAPI, {
      providerGroup: { command: groups, onChanged: (listener: () => void) => { changed = listener; return () => undefined; } },
    });
    renderHost();
    await screen.findByTestId('provider-share-approve-dialog');
    const approve = screen.getByRole('button', { name: 'providerShare.approve.approve' }) as HTMLButtonElement;
    await waitFor(() => expect(approve.disabled).toBe(false));
    expect(screen.getByTestId('provider-share-approve-dialog').textContent).toContain('providerShare.approve.callout:');
    await act(async () => changed());
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    expect(approve.disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'providerShare.approve.reject' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(approve);
    expect(bus.command).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'approve' }));
    await act(async () => finish({ xd: groupConfig }));
    await waitFor(() => expect(approve.disabled).toBe(false));
    expect(screen.getByTestId('provider-share-approve-dialog').textContent).toContain('providerShare.approve.calloutGroup:');
  });

  it('keeps approval disabled after a failed group read and recovers when settings reload', async () => {
    const groups = vi.fn().mockRejectedValue(new Error('group settings unavailable'));
    let changed: () => void = () => undefined;
    Object.assign(window.electronAPI, {
      providerGroup: { command: groups, onChanged: (listener: () => void) => { changed = listener; return () => undefined; } },
    });
    renderHost();
    await screen.findByTestId('provider-share-approve-dialog');
    expect((await screen.findByRole('status')).textContent).toBe('providerGroup.section.loadFailed');
    expect(window.electronAPI.providerGroup.command).toHaveBeenCalled();
    expect((screen.getByRole('button', { name: 'providerShare.approve.approve' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'providerShare.approve.reject' }) as HTMLButtonElement).disabled).toBe(false);
    groups.mockResolvedValue({ xd: groupConfig });
    await act(async () => changed());
    await waitFor(() => expect((screen.getByRole('button', { name: 'providerShare.approve.approve' }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByTestId('provider-share-approve-dialog').textContent).toContain('providerShare.approve.calloutGroup:');
  });

  it.each([
    ['without a group says the Agent runs on this computer', false, 'providerShare.approve.callout:'],
    ['with a group says the provider group picks the computer', true, 'providerShare.approve.calloutGroup:'],
  ])('a local approval %s', async (_name, grouped, callout) => {
    Object.assign(window.electronAPI, {
      providerGroup: {
        command: vi.fn(async (command: { action: string }) => {
          if (command.action === 'list') return grouped ? { xd: groupConfig } : {};
          throw new Error(`unexpected ${command.action}`);
        }),
        onChanged: () => () => undefined,
      },
    });
    renderHost();
    await screen.findByTestId('provider-share-approve-dialog');
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'providerShare.approve.approve' }) as HTMLButtonElement).disabled).toBe(false),
    );
    const text = screen.getByTestId('provider-share-approve-dialog').textContent ?? '';
    expect(text).toContain(callout);
    expect(text).not.toContain(grouped ? 'providerShare.approve.callout:' : 'providerShare.approve.calloutGroup:');
  });

  it('an approval for another computer\'s share reads that computer\'s group', async () => {
    remoteCatalog.providers = [{ id: 'anthropic', source: 'builtin', auth: { method: 'apiKey' }, group: groupConfig }];
    currentOwner = {
      ready: true,
      shares: [],
      watchedRequests: [{
        request,
        share: { shareId: 'share-1', providerId: 'anthropic', providerLabel: 'Anthropic' },
        hostDeviceId: 'host',
      }],
    };
    renderHost();
    await screen.findByTestId('provider-share-approve-dialog');
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'providerShare.approve.approve' }) as HTMLButtonElement).disabled).toBe(false),
    );
    const text = screen.getByTestId('provider-share-approve-dialog').textContent ?? '';
    expect(text).toContain('providerShare.approve.calloutGroup:');
    expect(text).not.toContain('providerShare.approve.callout:');
  });

  it('opens the management page from a notification click', async () => {
    currentOwner = ownerState([]);
    renderHost();
    await waitFor(() => expect(bus.manage.size).toBeGreaterThan(0));
    act(() => {
      for (const listener of bus.manage) listener({ providerId: 'xd' });
    });
    expect(screen.getByTestId('location').textContent).toBe('/settings?tab=providers&shareProvider=xd');
  });

  it('enables approval with the plugin-engine callout only when the shareSupported plugin engine is present', async () => {
    localCatalog.providers = [];
    let engines = [{
      key: 'dsh-acp:dsh',
      providerId: 'acp-plugin:dsh-acp:dsh',
      ghostId: 'dsh-acp',
      harnessId: 'dsh',
      name: 'DeepSeek Harness',
      availability: { state: 'available' as const },
      remoteUse: { supported: true, shareSupported: false, enabled: true },
      models: [],
      permissionModes: [],
      defaultPermissionMode: 'default',
    }];
    let notifyEngines: ((list: typeof engines) => void) | null = null;
    Object.assign(window.electronAPI, {
      maker: {
        listPluginEngines: vi.fn(async () => engines),
        onPluginEnginesChanged: (cb: (list: typeof engines) => void) => { notifyEngines = cb; return () => { notifyEngines = null; }; },
      },
    });
    currentOwner = {
      ready: true,
      shares: [{
        shareId: 'share-plugin',
        providerId: 'acp-plugin:dsh-acp:dsh',
        providerLabel: 'DeepSeek Harness',
        createdAt: '2026-10-01T00:00:00Z',
        members: [],
        requests: [request],
      }],
    };
    renderHost();
    const dialog = await screen.findByTestId('provider-share-approve-dialog');
    const approve = screen.getByRole('button', { name: 'providerShare.approve.approve' }) as HTMLButtonElement;
    await waitFor(() => expect(window.electronAPI.maker.listPluginEngines).toHaveBeenCalled());
    expect(approve.disabled).toBe(true);

    engines = [{ ...engines[0]!, remoteUse: { supported: true, shareSupported: true, enabled: true } }];
    await act(async () => { notifyEngines?.(engines); });
    await waitFor(() => expect(approve.disabled).toBe(false));
    expect(dialog.textContent).toContain('providerShare.approve.calloutPluginEngine');
    fireEvent.click(approve);
    await waitFor(() => expect(bus.command).toHaveBeenCalledWith({ action: 'approve', requestId: 'req-1' }));
  });

  it('distinguishes separate plugin-engine approval requests with identical scrubbed labels for both local and remote hosts', async () => {
    const { ProviderShareApproveDialog } = await import('../ProviderShareApproveDialog');
    localCatalog.providers = [];
    const sepA = 'acp-plugin:demo:eng~aaaa1111';
    const sepB = 'acp-plugin:demo:eng~bbbb2222';
    const localEngines = [
      {
        key: 'demo:eng~aaaa1111', providerId: sepA, ghostId: 'demo', harnessId: 'eng',
        name: 'Demo Engine · alice@example.com', accountProviderOf: 'demo:eng',
        availability: { state: 'available' as const },
        remoteUse: { supported: true, shareSupported: true, enabled: true },
        models: [], permissionModes: [], defaultPermissionMode: 'default',
      },
      {
        key: 'demo:eng~bbbb2222', providerId: sepB, ghostId: 'demo', harnessId: 'eng',
        name: 'Demo Engine · bob@example.com', accountProviderOf: 'demo:eng',
        availability: { state: 'available' as const },
        remoteUse: { supported: true, shareSupported: true, enabled: true },
        models: [], permissionModes: [], defaultPermissionMode: 'default',
      },
    ];
    const remoteEngines = [
      { ...localEngines[0]!, name: 'Demo Engine · remote-alice@example.com' },
      { ...localEngines[1]!, name: 'Demo Engine · remote-bob@example.com' },
    ];
    Object.assign(window.electronAPI, {
      maker: {
        listPluginEngines: vi.fn(async () => localEngines),
        onPluginEnginesChanged: () => () => undefined,
      },
      deviceLink: {
        invoke: vi.fn(async () => remoteEngines),
        onEvent: () => () => undefined,
        onStatusChanged: () => () => undefined,
      },
    });
    const first = render(
      <ProviderShareApproveDialog
        item={{
          request: { ...request, requestId: 'req-a' },
          share: { shareId: 'share-a', providerId: sepA, providerLabel: 'Demo Engine' },
        }}
        onClose={() => undefined}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('provider-share-approve-dialog').textContent).toContain('Demo Engine · alice@example.com'));
    first.unmount();

    const second = render(
      <ProviderShareApproveDialog
        item={{
          request: { ...request, requestId: 'req-b' },
          share: { shareId: 'share-b', providerId: sepB, providerLabel: 'Demo Engine' },
        }}
        onClose={() => undefined}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('provider-share-approve-dialog').textContent).toContain('Demo Engine · bob@example.com'));
    second.unmount();

    const remoteDialog = render(
      <ProviderShareApproveDialog
        item={{
          request: { ...request, requestId: 'req-r' },
          share: { shareId: 'share-b', providerId: sepB, providerLabel: 'Demo Engine' },
          hostDeviceId: 'own-remote-mac',
        }}
        onClose={() => undefined}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('provider-share-approve-dialog').textContent).toContain('Demo Engine · remote-bob@example.com'));
    remoteDialog.unmount();
  });

  it('keeps invitations isolated from received shares and opens one-time confirm dialog for a single unseen invitation', async () => {
    currentOwner = ownerState([]);
    bus.received = [];
    window.localStorage.clear();
    const invitation: ProviderShareInvitation = {
      shareId: 'share-inv-1',
      memberId: 'mem-inv-1',
      providerId: 'anthropic',
      providerLabel: 'Claude',
      hostDeviceId: 'host-1',
      deviceName: 'Cindy',
      owner: { displayName: 'Chen', avatarUrl: null, region: 'cn' },
      invitedAt: '2026-12-28T00:00:00.000Z',
      ownerPaused: false,
    };
    const { getReceivedProviderShare, getProviderShareInvitations } = await import('../providerShareStore');
    bus.command.mockImplementation(async (command: { action: string; memberId?: string }) => {
      if (command.action === 'owned') return currentOwner;
      if (command.action === 'received') return [];
      if (command.action === 'received-snapshot') return { ...membership(), received: [], invitations: [invitation] };
      if (command.action === 'accept-invitation') {
        return { shareId: invitation.shareId, memberId: invitation.memberId, status: 'active', ownerPaused: false };
      }
      return { ok: true };
    });

    const view = renderHost();
    const dialog = await screen.findByTestId('provider-share-invitation-dialog');
    expect(dialog.textContent).toContain('providerShare.invitation.title');
    expect(dialog.textContent).toContain('providerShare.invitation.factAutoRoute');
    expect(getReceivedProviderShare(invitation.shareId)).toBeNull();
    expect(getProviderShareInvitations()).toEqual([invitation]);

    fireEvent.click(screen.getByTestId('provider-share-invitation-later'));
    await waitFor(() => expect(screen.queryByTestId('provider-share-invitation-dialog')).toBeNull());
    expect(bus.command).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'accept-invitation' }));

    view.unmount();
    renderHost();
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('provider-share-invitation-dialog')).toBeNull();
  });

  it('enables and declines invitations from the confirmation modal and shows paused done state when ownerPaused', async () => {
    currentOwner = ownerState([]);
    bus.received = [];
    window.localStorage.clear();
    const pausedInv: ProviderShareInvitation = {
      shareId: 'share-inv-2',
      memberId: 'mem-inv-2',
      providerId: 'anthropic',
      providerLabel: 'Claude',
      hostDeviceId: 'host-1',
      deviceName: 'Cindy',
      owner: { displayName: 'Chen', avatarUrl: null, region: 'cn' },
      invitedAt: '2026-12-28T00:00:00.000Z',
      ownerPaused: true,
    };
    bus.command.mockImplementation(async (command: { action: string; memberId?: string }) => {
      if (command.action === 'owned') return currentOwner;
      if (command.action === 'received') return [];
      if (command.action === 'received-snapshot') return { ...membership(), received: [], invitations: [pausedInv] };
      if (command.action === 'accept-invitation') {
        return { shareId: pausedInv.shareId, memberId: pausedInv.memberId, status: 'paused', ownerPaused: true };
      }
      return { ok: true };
    });

    renderHost();
    await screen.findByTestId('provider-share-invitation-dialog');
    fireEvent.click(screen.getByTestId('provider-share-invitation-enable'));
    await waitFor(() => expect(bus.command).toHaveBeenCalledWith({ action: 'accept-invitation', memberId: 'mem-inv-2' }));
    expect(await screen.findByText(/providerShare\.invitation\.donePausedTitle/)).toBeTruthy();
  });

  it('shows a single toast instead of chained modals when multiple unseen invitations arrive together', async () => {
    currentOwner = ownerState([]);
    bus.received = [];
    window.localStorage.clear();
    const inv = (index: number): ProviderShareInvitation => ({
      shareId: `share-inv-${index}`,
      memberId: `mem-inv-${index}`,
      providerId: 'anthropic',
      providerLabel: `Claude ${index}`,
      hostDeviceId: 'host-1',
      deviceName: 'Cindy',
      owner: { displayName: `Owner ${index}`, avatarUrl: null, region: 'cn' },
      invitedAt: '2026-12-28T00:00:00.000Z',
      ownerPaused: false,
    });
    bus.command.mockImplementation(async (command: { action: string }) => {
      if (command.action === 'owned') return currentOwner;
      if (command.action === 'received') return [];
      if (command.action === 'received-snapshot') return { ...membership(), received: [], invitations: [inv(1), inv(2)] };
      return { ok: true };
    });

    renderHost();
    const { toast } = await import('@/lib/toast');
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith(
      expect.stringContaining('providerShare.invitation.toastMultiple'),
      expect.objectContaining({
        duration: 0,
        action: expect.objectContaining({ label: 'providerShare.invitation.toastAction' }),
      }),
    ));
    expect(screen.queryByTestId('provider-share-invitation-dialog')).toBeNull();
    const action = vi.mocked(toast.info).mock.calls.at(-1)?.[1]?.action;
    act(() => { action?.onClick(); });
    expect(screen.getByTestId('location').textContent).toBe('/settings?tab=providers');
  });

  it('defers unseen invitations arriving while a modal is open and shows one persistent toast when closed', async () => {
    currentOwner = ownerState([]);
    bus.received = [];
    window.localStorage.clear();
    const invA: ProviderShareInvitation = {
      shareId: 'share-a',
      memberId: 'mem-a',
      providerId: 'anthropic',
      providerLabel: 'Claude A',
      hostDeviceId: 'host-1',
      deviceName: 'Cindy',
      owner: { displayName: 'Alice', avatarUrl: null, region: 'cn' },
      invitedAt: '2026-12-28T00:00:00.000Z',
      ownerPaused: false,
    };
    const invB: ProviderShareInvitation = {
      shareId: 'share-b',
      memberId: 'mem-b',
      providerId: 'openai',
      providerLabel: 'OpenAI B',
      hostDeviceId: 'host-2',
      deviceName: 'Cindy',
      owner: { displayName: 'Bob', avatarUrl: null, region: 'cn' },
      invitedAt: '2026-12-28T00:01:00.000Z',
      ownerPaused: false,
    };
    let currentInvitations: ProviderShareInvitation[] = [invA];
    bus.command.mockImplementation(async (command: { action: string }) => {
      if (command.action === 'owned') return currentOwner;
      if (command.action === 'received') return [];
      if (command.action === 'received-snapshot') return { ...membership(), received: [], invitations: currentInvitations };
      return { ok: true };
    });

    renderHost();
    const dialog = await screen.findByTestId('provider-share-invitation-dialog');
    expect(dialog.textContent).toContain('Claude A');

    const { toast } = await import('@/lib/toast');
    vi.mocked(toast.info).mockClear();
    currentInvitations = [invA, invB];
    act(() => {
      for (const listener of bus.receivedChanged) listener([]);
    });
    await act(async () => { await Promise.resolve(); });
    expect(toast.info).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('provider-share-invitation-later'));
    await waitFor(() => expect(screen.queryByTestId('provider-share-invitation-dialog')).toBeNull());
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith(
      expect.stringContaining('providerShare.invitation.toastMultiple'),
      expect.objectContaining({
        duration: 0,
        action: expect.objectContaining({ label: 'providerShare.invitation.toastAction' }),
      }),
    ));
    expect(screen.queryByTestId('provider-share-invitation-dialog')).toBeNull();
  });

  it('re-prompts when the same memberId is re-invited with a newer invitedAt timestamp', async () => {
    currentOwner = ownerState([]);
    bus.received = [];
    window.localStorage.clear();
    let currentInvitations: ProviderShareInvitation[] = [{
      shareId: 'share-readd',
      memberId: 'mem-readd',
      providerId: 'anthropic',
      providerLabel: 'Claude',
      hostDeviceId: 'host-1',
      deviceName: 'Cindy',
      owner: { displayName: 'Chen', avatarUrl: null, region: 'cn' },
      invitedAt: '2026-12-28T00:00:00.000Z',
      ownerPaused: false,
    }];
    bus.command.mockImplementation(async (command: { action: string }) => {
      if (command.action === 'owned') return currentOwner;
      if (command.action === 'received') return [];
      if (command.action === 'received-snapshot') return { ...membership(), received: [], invitations: currentInvitations };
      return { ok: true };
    });

    renderHost();
    await screen.findByTestId('provider-share-invitation-dialog');
    fireEvent.click(screen.getByTestId('provider-share-invitation-later'));
    await waitFor(() => expect(screen.queryByTestId('provider-share-invitation-dialog')).toBeNull());

    currentInvitations = [{
      ...currentInvitations[0]!,
      invitedAt: '2026-12-28T02:00:00.000Z',
    }];
    act(() => {
      for (const listener of bus.receivedChanged) listener([]);
    });
    expect(await screen.findByTestId('provider-share-invitation-dialog')).toBeTruthy();
  });

  it('auto-closes an open idle invitation modal and shows a toast when the invitation is revoked externally', async () => {
    currentOwner = ownerState([]);
    bus.received = [];
    window.localStorage.clear();
    let currentInvitations: ProviderShareInvitation[] = [{
      shareId: 'share-revoked',
      memberId: 'mem-revoked',
      providerId: 'anthropic',
      providerLabel: 'Claude',
      hostDeviceId: 'host-1',
      deviceName: 'Cindy',
      owner: { displayName: 'Chen', avatarUrl: null, region: 'cn' },
      invitedAt: '2026-12-28T00:00:00.000Z',
      ownerPaused: false,
    }];
    bus.command.mockImplementation(async (command: { action: string }) => {
      if (command.action === 'owned') return currentOwner;
      if (command.action === 'received') return [];
      if (command.action === 'received-snapshot') return { ...membership(), received: [], invitations: currentInvitations };
      return { ok: true };
    });

    renderHost();
    await screen.findByTestId('provider-share-invitation-dialog');

    const { toast } = await import('@/lib/toast');
    vi.mocked(toast.info).mockClear();
    currentInvitations = [];
    act(() => {
      for (const listener of bus.receivedChanged) listener([]);
    });
    await waitFor(() => expect(screen.queryByTestId('provider-share-invitation-dialog')).toBeNull());
    expect(toast.info).toHaveBeenCalledWith(
      'providerShare.invitation.revokedToast',
      expect.anything(),
    );
  });

  it('quietly closes an open invitation modal with no toast when guest service becomes inactive', async () => {
    currentOwner = ownerState([]);
    bus.received = [];
    window.localStorage.clear();
    let active = true;
    let currentInvitations: ProviderShareInvitation[] = [{
      shareId: 'share-stop',
      memberId: 'mem-stop',
      providerId: 'anthropic',
      providerLabel: 'Claude',
      hostDeviceId: 'host-1',
      deviceName: 'Cindy',
      owner: { displayName: 'Chen', avatarUrl: null, region: 'cn' },
      invitedAt: '2026-12-28T00:00:00.000Z',
      ownerPaused: false,
    }];
    bus.command.mockImplementation(async (command: { action: string }) => {
      if (command.action === 'owned') return currentOwner;
      if (command.action === 'received') return [];
      if (command.action === 'received-snapshot') {
        return { ...membership(), active, received: [], invitations: active ? currentInvitations : [] };
      }
      return { ok: true };
    });

    renderHost();
    await screen.findByTestId('provider-share-invitation-dialog');

    const { toast } = await import('@/lib/toast');
    vi.mocked(toast.info).mockClear();
    active = false;
    currentInvitations = [];
    act(() => {
      for (const listener of bus.receivedChanged) listener([]);
    });
    await waitFor(() => expect(screen.queryByTestId('provider-share-invitation-dialog')).toBeNull());
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('quietly closes an open invitation modal with no toast when accepted on another device', async () => {
    currentOwner = ownerState([]);
    bus.received = [];
    window.localStorage.clear();
    const invitation: ProviderShareInvitation = {
      shareId: 'share-other-dev',
      memberId: 'mem-other-dev',
      providerId: 'anthropic',
      providerLabel: 'Claude',
      hostDeviceId: 'host-1',
      deviceName: 'Cindy',
      owner: { displayName: 'Chen', avatarUrl: null, region: 'cn' },
      invitedAt: '2026-12-28T00:00:00.000Z',
      ownerPaused: false,
    };
    let currentInvitations: ProviderShareInvitation[] = [invitation];
    bus.command.mockImplementation(async (command: { action: string }) => {
      if (command.action === 'owned') return currentOwner;
      if (command.action === 'received') return bus.received;
      if (command.action === 'received-snapshot') {
        return { ...membership(), received: bus.received, invitations: currentInvitations };
      }
      return { ok: true };
    });

    renderHost();
    await screen.findByTestId('provider-share-invitation-dialog');

    const { toast } = await import('@/lib/toast');
    vi.mocked(toast.info).mockClear();
    bus.received = [{
      shareId: invitation.shareId,
      memberId: invitation.memberId,
      providerId: invitation.providerId,
      providerLabel: invitation.providerLabel,
      hostDeviceId: invitation.hostDeviceId,
      deviceName: invitation.deviceName,
      owner: invitation.owner,
      status: 'active',
      hostOnline: true,
      hostCapable: true,
    }];
    currentInvitations = [];
    act(() => {
      for (const listener of bus.receivedChanged) listener(bus.received);
    });
    await waitFor(() => expect(screen.queryByTestId('provider-share-invitation-dialog')).toBeNull());
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('uses a single dismissible toast slot across invitation waves and auto-dismisses when cleared or switching accounts', async () => {
    currentOwner = ownerState([]);
    bus.received = [];
    window.localStorage.clear();
    const makeInv = (index: number): ProviderShareInvitation => ({
      shareId: `share-wave-${index}`,
      memberId: `mem-wave-${index}`,
      providerId: 'anthropic',
      providerLabel: `Claude ${index}`,
      hostDeviceId: 'host-1',
      deviceName: 'Cindy',
      owner: { displayName: `Owner ${index}`, avatarUrl: null, region: 'cn' },
      invitedAt: '2026-12-28T00:00:00.000Z',
      ownerPaused: false,
    });
    let currentInvitations: ProviderShareInvitation[] = [makeInv(1), makeInv(2)];
    bus.command.mockImplementation(async (command: { action: string }) => {
      if (command.action === 'owned') return currentOwner;
      if (command.action === 'received') return [];
      if (command.action === 'received-snapshot') {
        return { ...membership(), received: [], invitations: currentInvitations };
      }
      return { ok: true };
    });

    const view = renderHost();
    const { toast } = await import('@/lib/toast');
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith(
      expect.stringContaining('providerShare.invitation.toastMultiple:{"count":2}'),
      expect.objectContaining({
        id: 'provider-share-invitations',
        duration: 0,
        dismissLabel: 'common.dismiss',
      }),
    ));

    vi.mocked(toast.info).mockClear();
    currentInvitations = [makeInv(1), makeInv(2), makeInv(3)];
    act(() => {
      for (const listener of bus.receivedChanged) listener([]);
    });
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith(
      expect.stringContaining('providerShare.invitation.toastMultiple:{"count":3}'),
      expect.objectContaining({
        id: 'provider-share-invitations',
        duration: 0,
        dismissLabel: 'common.dismiss',
      }),
    ));
    expect(screen.queryByTestId('provider-share-invitation-dialog')).toBeNull();

    vi.mocked(toast.dismiss).mockClear();
    currentInvitations = [];
    act(() => {
      for (const listener of bus.receivedChanged) listener([]);
    });
    await waitFor(() => expect(toast.dismiss).toHaveBeenCalledWith('provider-share-invitations'));

    currentInvitations = [makeInv(4), makeInv(5)];
    act(() => {
      for (const listener of bus.receivedChanged) listener([]);
    });
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith(
      expect.stringContaining('providerShare.invitation.toastMultiple:{"count":2}'),
      expect.objectContaining({ id: 'provider-share-invitations' }),
    ));

    vi.mocked(toast.dismiss).mockClear();
    bus.auth = { dataOwnerId: 'other-account', dataOwnerGeneration: 2 };
    setDataOwnerGeneration('other-account', 2);
    view.rerender(<MemoryRouter initialEntries={['/cc-agent']}><ProviderShareGlobalHost /><LocationProbe /></MemoryRouter>);
    await waitFor(() => expect(toast.dismiss).toHaveBeenCalledWith('provider-share-invitations'));
  });
});
