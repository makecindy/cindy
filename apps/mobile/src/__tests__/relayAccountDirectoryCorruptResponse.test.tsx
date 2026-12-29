// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { useEffect, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildRelayJoinLink, RELAY_JOIN_PREFERENCE, RELAY_OFFERS_PREFERENCE, type RelayAccountOffer } from '@cindy/device-link';
import { apiFetchRaw } from '@/api/client';
import type { ChatRequest } from '@/chat/chatServerClient';
import { requestRelayAccountInvite } from '@/device-link/relayAccountDirectory';
import ConnectionSettingsScreen from '../../app/settings/connection';

const h = vi.hoisted(() => ({
  fetch: vi.fn<(url: string, init: RequestInit) => Promise<Response>>(),
  chat: { owner: 'alice', enabled: true, current: () => true, request: undefined as unknown },
  focus: undefined as (() => void) | undefined,
}));

vi.mock('expo-crypto', async () => ({ randomUUID: (await import('node:crypto')).randomUUID }));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useFocusEffect: (load: () => void | (() => void)) => {
    h.focus = () => { load(); };
    useEffect(load, [load]);
  },
}));
vi.mock('react-native', () => ({ Alert: { alert: vi.fn() }, Platform: { OS: 'ios' } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: vi.fn() }));
vi.mock('@/config/env', () => ({ AUTH_API_BASE_URL: 'https://auth.example.invalid', AUTH_REGION: 'global' }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ deviceId: 'phone-1', user: { id: 'alice' } }) }));
vi.mock('@/chat/useChatServer', () => ({ useChatClient: () => h.chat }));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({ selfHostedRelayAuthorizationFor: () => null }));
vi.mock('@/device-link/AgentNetSettingsGroup', () => ({ AgentNetSettingsGroup: () => null }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ status: 'online', connectionIssue: null }) }));
vi.mock('@/device-link/mobileDeviceIdentity', () => ({ buildMobileDeviceName: () => 'Phone' }));
vi.mock('@/device-link/selfHostedRelay', () => ({ clearSelfHostedRelay: vi.fn(), useSelfHostedRelay: () => null }));
vi.mock('@/settings/mobileSettings', () => ({ buildMobileSettingsOverview: () => ({ sections: [] }) }));
vi.mock('@/settings/SettingsSubpage', () => ({ SettingsSubpage: ({ children }: { children: ReactNode }) => <main>{children}</main> }));
vi.mock('@/session/SettingsGroupRows', () => ({
  SettingsGroup: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  InfoRow: ({ label }: { label: string }) => <p>{label}</p>,
  ActionInfoRow: ({ label }: { label: string }) => <button>{label}</button>,
}));
vi.mock('@/session/settingsDeviceDirectory', () => ({ useSettingsDeviceDirectory: () => ({ selfDeviceName: 'Phone' }) }));
vi.mock('@/utils/useGuardedPush', () => ({ useGuardedPush: () => vi.fn() }));

const NOW = 1_800_000_000_000;
const PUBLIC_KEY = 'Q'.repeat(43);
const RELAY_ID = '11111111-1111-4111-8111-111111111111';
const OFFER = {
  ownerDeviceName: 'Studio', relayId: RELAY_ID, name: 'Home relay', baseUrl: 'https://relay.example.com',
  ownerPublicKey: PUBLIC_KEY, kind: 'server' as const, updatedAt: NOW,
};
const ACCOUNT_OFFER: RelayAccountOffer = { ...OFFER, ownerDeviceId: 'studio-1' };
const TABLET_REQUEST = {
  requestId: '22222222-2222-4222-8222-222222222222', deviceId: 'tablet-1', deviceName: 'Tablet', platform: 'ios',
  relayId: RELAY_ID, ownerDeviceId: 'studio-1', publicKey: PUBLIC_KEY, createdAt: NOW - 1_000,
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const request: ChatRequest = (path, method = 'GET', body, _actorId, signal) => apiFetchRaw(`/v1${path}`, {
  baseUrl: 'https://chat.example.invalid', method, body, signal,
});

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  h.fetch.mockReset();
  h.chat.request = request;
  h.focus = undefined;
  vi.stubGlobal('fetch', h.fetch);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('account relays in connection settings', () => {
  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });

  async function reopenWith(answer: () => Promise<Response>): Promise<void> {
    h.fetch.mockResolvedValueOnce(json([{ key: RELAY_OFFERS_PREFERENCE, revision: 5, value: { v: 1, offers: { 'studio-1': OFFER } } }]));
    render(<ConnectionSettingsScreen />);
    await settle();
    expect(screen.queryByRole('button', { name: 'Home relay' })).not.toBeNull();
    h.fetch.mockImplementationOnce(answer);
    act(() => h.focus!());
    await settle();
    expect(h.fetch).toHaveBeenCalledTimes(2);
  }

  it.each<[string, unknown]>([
    ['an object instead of the row list', { unexpected: true }],
    ['a matching row without its value and revision', [{ key: RELAY_OFFERS_PREFERENCE }]],
    ['a matching row that lost only its value', [{ key: RELAY_OFFERS_PREFERENCE, revision: 5 }]],
  ])('keeps the listed relay after %s', async (_name, body) => {
    await reopenWith(async () => json(body));
    expect(screen.queryByRole('button', { name: 'Home relay' }), 'the saved relay must stay listed').not.toBeNull();
  });

  it('keeps the listed relay after truncated JSON', async () => {
    await reopenWith(async () => new Response('[{"key":', { status: 200 }));
    expect(screen.queryByRole('button', { name: 'Home relay' })).not.toBeNull();
  });

  it('removes the relay when the account explicitly has none', async () => {
    await reopenWith(async () => json([]));
    expect(screen.queryByRole('button', { name: 'Home relay' })).toBeNull();
  });

  it('removes the relay when the account record was cleared', async () => {
    await reopenWith(async () => json([{ key: RELAY_OFFERS_PREFERENCE, revision: 6, value: null }]));
    expect(screen.queryByRole('button', { name: 'Home relay' })).toBeNull();
  });
});

describe('asking a computer for an invite', () => {
  type Board = { v: 1; requests: Record<string, { requestId: string }>; invites: Record<string, unknown> };
  type Row = { revision: number; value: Board | null };

  function joinAccount(row: Row = { revision: 5, value: { v: 1, requests: { 'tablet-1': TABLET_REQUEST }, invites: {} } }) {
    const answers: unknown[] = [];
    const writes: Array<{ expectedRevision: number; value: Board }> = [];
    let reads = 0;
    h.fetch.mockImplementation(async (_url, init) => {
      if (init.method === 'GET') {
        reads += 1;
        return json(answers.length > 0 ? answers.shift() : [{ key: RELAY_JOIN_PREFERENCE, ...row }]);
      }
      const write = JSON.parse(String(init.body)) as { expectedRevision: number; value: Board };
      writes.push(write);
      if (write.expectedRevision !== row.revision) return json({ error: { code: 'REVISION_CONFLICT' } }, 409);
      row.revision += 1;
      row.value = write.value;
      return json({ revision: row.revision });
    });
    const controller = new AbortController();
    const start = () => requestRelayAccountInvite({
      request, offer: ACCOUNT_OFFER, deviceId: 'phone-1', deviceName: 'Phone', platform: 'ios', publicKey: PUBLIC_KEY, signal: controller.signal,
    }).catch((error: unknown) => error);
    return { answers, writes, row, start, reads: () => reads, abort: () => controller.abort() };
  }

  async function waitingAfterRequest(account: ReturnType<typeof joinAccount>) {
    const outcome = account.start();
    await vi.advanceTimersByTimeAsync(0);
    const waiting = Object.keys(account.row.value?.requests ?? {});
    account.abort();
    await outcome;
    await vi.advanceTimersByTimeAsync(0);
    return waiting;
  }

  it('keeps another device\'s pending request when the board arrives without its value', async () => {
    const account = joinAccount();
    account.answers.push([{ key: RELAY_JOIN_PREFERENCE, revision: 5 }]);
    expect(await waitingAfterRequest(account), 'the tablet must still be waiting').toContain('tablet-1');
  });

  it('adds its request beside another device\'s after a healthy read', async () => {
    expect(await waitingAfterRequest(joinAccount())).toEqual(['tablet-1', 'phone-1']);
  });

  it.each<[string, unknown]>([
    ['no body', null],
    ['an empty object', {}],
    ['a row without its value', [{ key: RELAY_JOIN_PREFERENCE, revision: 5 }]],
    ['a row without its revision', [{ key: RELAY_JOIN_PREFERENCE, value: null }]],
    ['a row with a text revision', [{ key: RELAY_JOIN_PREFERENCE, value: null, revision: '5' }]],
    ['a row with a negative revision', [{ key: RELAY_JOIN_PREFERENCE, value: null, revision: -1 }]],
    ['a row with a fractional revision', [{ key: RELAY_JOIN_PREFERENCE, value: null, revision: 5.5 }]],
    ['a row with an unsafe revision', [{ key: RELAY_JOIN_PREFERENCE, value: null, revision: Number.MAX_SAFE_INTEGER + 1 }]],
  ])('reports the account directory as unavailable and writes nothing after %s', async (_name, body) => {
    const account = joinAccount();
    account.answers.push(body);
    const outcome = account.start();
    await vi.advanceTimersByTimeAsync(0);
    account.abort();
    const error = await outcome;
    expect(account.writes).toEqual([]);
    expect(error).toMatchObject({ code: 'ACCOUNT_DIRECTORY_UNAVAILABLE' });
  });

  it.each<[string, Row, unknown]>([
    ['has no record yet', { revision: 0, value: null }, []],
    ['has a cleared record', { revision: 5, value: null }, [{ key: RELAY_JOIN_PREFERENCE, revision: 5, value: null }]],
    ['only returned unrelated rows', { revision: 0, value: null }, [null, { key: 'other' }]],
  ])('can join when the account %s', async (_name, row, body) => {
    const expectedRevision = row.revision;
    const account = joinAccount(row);
    account.answers.push(body);
    expect(await waitingAfterRequest(account)).toEqual(['phone-1']);
    expect(account.writes[0]).toMatchObject({ expectedRevision });
  });

  it('keeps waiting through a damaged poll and finishes on the next healthy one', async () => {
    const account = joinAccount();
    const outcome = account.start();
    await vi.advanceTimersByTimeAsync(0);
    const { requestId } = account.row.value!.requests['phone-1']!;
    const link = buildRelayJoinLink({ baseUrl: OFFER.baseUrl, code: 'c'.repeat(32), ownerPublicKey: PUBLIC_KEY, pairSecret: PUBLIC_KEY, app: 'cindy' });
    account.row.value!.invites['phone-1'] = { requestId, relayId: RELAY_ID, link, expiresAt: NOW + 60_000 };
    account.answers.push([{ key: RELAY_JOIN_PREFERENCE }]);
    const settled = vi.fn();
    void outcome.then(settled);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(account.reads()).toBe(2);
    expect(settled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(await outcome).toMatchObject({ baseUrl: OFFER.baseUrl, ownerPublicKey: PUBLIC_KEY });
    await vi.advanceTimersByTimeAsync(0);
    expect(account.row.value).toEqual({ v: 1, requests: { 'tablet-1': TABLET_REQUEST }, invites: {} });
  });
});
