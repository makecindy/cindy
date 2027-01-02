import { describe, expect, it, vi } from 'vitest';
import { PROVIDER_SHARE_LINK_TTL_MS } from '@cindy/device-link';
import { PROVIDER_SHARE_IPC } from '../../../shared/providerShare';
import {
  createProviderShareWindowPush, parseProviderShareHostPush, type ProviderShareWindowRole,
} from '../providerShareWindowPushCore';

const NOW = Date.parse('2026-12-23T00:00:00.000Z');
const OWNER = { dataOwnerId: 'owner-a', ownerGeneration: 3 };
const INVITE = 'A'.repeat(43);
const LINK = `https://cindy.example/provider-share/join#${INVITE}`;
const REQUESTED = {
  request: { requestId: 'r-1', displayName: 'Guest', avatarUrl: null, region: 'cn', pairingCode: '1', createdAt: '', expiresAt: '' },
  share: { shareId: 's-1', providerId: 'anthropic', providerLabel: 'Claude' },
};

function harness() {
  const state = { owner: OWNER as typeof OWNER | null, focused: 'main' as string | null, beforeSend: undefined as (() => void) | undefined };
  const make = (name: string, role: ProviderShareWindowRole | null, fail = false) => ({
    name, role, sent: [] as unknown[][],
    webContents: { send(...args: unknown[]) { state.beforeSend?.(); if (fail) throw new Error('gone'); windows.find(w => w.name === name)!.sent.push(args); } },
  });
  const windows = [make('main', 'app'), make('broken', 'app', true), make('side', 'sidebar'), make('pet', null), make('second', 'app')];
  const clicks: (() => void)[] = [];
  const ports = {
    windows: () => windows,
    role: (window: (typeof windows)[number]) => window.role,
    currentOwner: () => state.owner,
    focusMain: () => windows.find(window => window.name === state.focused) ?? null,
    openProviders: vi.fn(),
    notify: vi.fn((_title: string, _body: string, onClick: () => void) => { clicks.push(onClick); }),
    translate: (key: string, params: Readonly<Record<string, string>>) => `${key}${JSON.stringify(params)}`,
    notesChanged: vi.fn(() => true),
    rememberIssued: vi.fn(),
    now: () => NOW,
  };
  const push = createProviderShareWindowPush(ports);
  const sent = (name: string) => windows.find(window => window.name === name)!.sent.splice(0);
  return { state, windows, ports, push, sent, clicks };
}

const envelope = (seq: number, event: unknown, extra: Record<string, unknown> = {}) => ({ v: 1, epoch: 'e-1', seq, event, ...extra });

describe('provider share window push', () => {
  it('delivers Host events to app windows only, keeps the received list for the sidebar and strips the envelope', () => {
    const h = harness();
    expect(h.push.receive(PROVIDER_SHARE_IPC.OWNED_CHANGED, envelope(1, null), OWNER)).toBe(true);
    expect(h.push.receive(PROVIDER_SHARE_IPC.RECEIVED_CHANGED, envelope(2, [{ shareId: 'x-1' }]), OWNER)).toBe(true);
    expect(h.sent('main')).toEqual([[PROVIDER_SHARE_IPC.OWNED_CHANGED, null, OWNER], [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [{ shareId: 'x-1' }], OWNER]]);
    expect(h.sent('second')).toHaveLength(2);
    expect(h.sent('side')).toEqual([[PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [{ shareId: 'x-1' }], OWNER]]);
    expect(h.sent('pet')).toEqual([]);
    expect(h.push.receive(PROVIDER_SHARE_IPC.OPEN_JOIN, envelope(3, { link: LINK }), OWNER)).toBe(false);
    expect(h.push.receive('provider-share:other', envelope(4, null), OWNER)).toBe(false);
    expect(h.sent('main')).toEqual([]);
  });

  it('drops pushes from another owner, during a session boundary and when the owner changes between windows', () => {
    const h = harness();
    h.push.receive(PROVIDER_SHARE_IPC.OWNED_CHANGED, envelope(1, null), { ...OWNER, ownerGeneration: 2 });
    h.push.receive(PROVIDER_SHARE_IPC.OWNED_CHANGED, envelope(2, null), 'owner-a');
    h.state.owner = { dataOwnerId: null, ownerGeneration: 3 } as unknown as typeof OWNER;
    h.push.receive(PROVIDER_SHARE_IPC.OWNED_CHANGED, envelope(3, null), h.state.owner);
    h.state.owner = OWNER;
    expect(h.sent('main')).toEqual([]);
    h.state.beforeSend = () => { h.state.owner = { ...OWNER, ownerGeneration: 4 }; };
    h.push.receive(PROVIDER_SHARE_IPC.REQUESTED, envelope(4, REQUESTED, { notice: { kind: 'request', name: 'Guest', provider: 'Claude', providerId: 'anthropic' } }), OWNER);
    expect(h.sent('main')).toHaveLength(1);
    expect(h.sent('second')).toEqual([]);
    expect(h.ports.notify).not.toHaveBeenCalled();
  });

  it('accepts each sequence once, retires replaced epochs and starts over for a new owner', () => {
    const h = harness();
    const owned = (epoch: string, seq: number, stamp = OWNER) => {
      h.push.receive(PROVIDER_SHARE_IPC.OWNED_CHANGED, { v: 1, epoch, seq, event: null }, stamp);
      return h.sent('main').length;
    };
    expect([owned('e-1', 2), owned('e-1', 2), owned('e-1', 1), owned('e-1', 5)]).toEqual([1, 0, 0, 1]);
    expect([owned('e-2', 1), owned('e-1', 6), owned('e-2', 2)]).toEqual([1, 0, 1]);
    h.state.owner = { dataOwnerId: 'owner-b', ownerGeneration: 1 };
    expect(owned('e-2', 1, h.state.owner)).toBe(1);
  });

  it('rejects malformed envelopes, events and notices that do not belong to their event', () => {
    const bad: [string, unknown][] = [
      [PROVIDER_SHARE_IPC.OWNED_CHANGED, { v: 2, epoch: 'e', seq: 1, event: null }],
      [PROVIDER_SHARE_IPC.OWNED_CHANGED, { v: 1, epoch: '', seq: 1, event: null }],
      [PROVIDER_SHARE_IPC.OWNED_CHANGED, { v: 1, epoch: 'e', seq: 0, event: null }],
      [PROVIDER_SHARE_IPC.OWNED_CHANGED, { v: 1, epoch: 'e', seq: 1.5, event: null }],
      [PROVIDER_SHARE_IPC.OWNED_CHANGED, envelope(1, { leaked: true })],
      [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, envelope(1, [{ shareId: '' }])],
      [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, envelope(1, Array.from({ length: 4097 }, (_, i) => ({ shareId: `s${i}` })))],
      [PROVIDER_SHARE_IPC.REQUESTED, envelope(1, { ...REQUESTED, quiet: false })],
      [PROVIDER_SHARE_IPC.REQUESTED, envelope(1, { ...REQUESTED, quiet: true, hostDeviceId: 'd' })],
      [PROVIDER_SHARE_IPC.REQUESTED, envelope(1, { ...REQUESTED, share: { shareId: 's-1' } })],
      [PROVIDER_SHARE_IPC.REQUESTED, envelope(1, { ...REQUESTED, quiet: true }, { notice: { kind: 'request', name: 'G', provider: 'C', providerId: 'p' } })],
      [PROVIDER_SHARE_IPC.REQUESTED, envelope(1, REQUESTED, { notice: { kind: 'watched-request', name: 'G', provider: 'C' } })],
      [PROVIDER_SHARE_IPC.REQUESTED, envelope(1, REQUESTED, { notice: { kind: 'approved', name: 'G', provider: 'C' } })],
      [PROVIDER_SHARE_IPC.SETTLED, envelope(1, { state: { requestId: 'q', status: 'lost' }, preview: null })],
      [PROVIDER_SHARE_IPC.SETTLED, envelope(1, { state: { requestId: 'q', status: 'approved' }, preview: 'x' })],
      [PROVIDER_SHARE_IPC.SETTLED, envelope(1, { state: { requestId: 'q', status: 'approved' }, preview: null }, { notice: { kind: 'request', name: 'G', provider: 'C', providerId: 'p' } })],
      [PROVIDER_SHARE_IPC.RESHARE_REQUESTED, envelope(1, null, { notice: { kind: 'reshare', name: 'G', provider: 'C', providerId: 'p' } })],
    ];
    for (const [channel, raw] of bad) expect(parseProviderShareHostPush(channel, raw), JSON.stringify(raw).slice(0, 120)).toBeNull();
    expect(parseProviderShareHostPush(PROVIDER_SHARE_IPC.REQUESTED, envelope(1, { ...REQUESTED, hostDeviceId: 'd' },
      { notice: { kind: 'watched-request', name: 'G', provider: 'C' } }))).not.toBeNull();
    const h = harness();
    h.push.receive(PROVIDER_SHARE_IPC.OWNED_CHANGED, bad[4][1], OWNER);
    h.push.receive(PROVIDER_SHARE_IPC.OWNED_CHANGED, envelope(1, null), OWNER);
    expect(h.sent('main')).toHaveLength(1);
  });

  it('turns notices into notifications whose clicks open the manage page on the focused main window of the same owner', () => {
    const h = harness();
    h.push.receive(PROVIDER_SHARE_IPC.REQUESTED, envelope(1, REQUESTED, { notice: { kind: 'request', name: 'Guest', provider: 'Claude', providerId: 'anthropic' } }), OWNER);
    h.push.receive(PROVIDER_SHARE_IPC.REQUESTED, envelope(2, { ...REQUESTED, hostDeviceId: 'remote' }, { notice: { kind: 'watched-request', name: 'Guest', provider: 'Claude' } }), OWNER);
    h.push.receive(PROVIDER_SHARE_IPC.RESHARE_REQUESTED, envelope(3, null, { notice: { kind: 'reshare', owner: 'Mia', name: 'Task', provider: 'Claude', providerId: 'anthropic' } }), OWNER);
    h.push.receive(PROVIDER_SHARE_IPC.SETTLED, envelope(4, { state: { requestId: 'q', status: 'rejected' }, preview: null }, { notice: { kind: 'rejected', name: 'Ada', provider: 'Claude' } }), OWNER);
    expect(h.ports.notify.mock.calls.map(([title, body]) => [title, body])).toEqual([
      ['providerShare.notification.requestTitle{}', 'providerShare.notification.requestBody{"name":"Guest","provider":"Claude"}'],
      ['providerShare.notification.requestTitle{}', 'providerShare.notification.requestBody{"name":"Guest","provider":"Claude"}'],
      ['providerShare.notification.reshareTitle{}', 'providerShare.notification.reshareBody{"owner":"Mia","name":"Task","provider":"Claude"}'],
      ['providerShare.notification.rejectedTitle{}', 'providerShare.notification.rejectedBody{"name":"Ada","provider":"Claude"}'],
    ]);
    h.sent('main'); h.sent('second');
    for (const click of h.clicks) click();
    expect(h.sent('main')).toEqual([[PROVIDER_SHARE_IPC.OPEN_MANAGE, { providerId: 'anthropic' }, OWNER], [PROVIDER_SHARE_IPC.OPEN_MANAGE, { providerId: 'anthropic' }, OWNER]]);
    h.state.owner = { ...OWNER, ownerGeneration: 9 };
    h.clicks[0]();
    h.state.owner = OWNER;
    h.state.focused = 'side';
    h.clicks[0]();
    expect(h.sent('main')).toEqual([]);
    expect(h.sent('side')).toEqual([]);
  });

  it('announces single and aggregated invitation notices on RECEIVED_CHANGED and opens providers on click while owner matches', () => {
    const h = harness();
    expect(h.push.receive(
      PROVIDER_SHARE_IPC.RECEIVED_CHANGED,
      envelope(1, [], { notice: { kind: 'invitation', name: 'Ada', provider: 'Claude' } }),
      OWNER,
    )).toBe(true);
    expect(h.push.receive(
      PROVIDER_SHARE_IPC.RECEIVED_CHANGED,
      envelope(2, [{ shareId: 'x-1' }], { notice: { kind: 'invitation-multiple', name: '', provider: '', count: 3 } }),
      OWNER,
    )).toBe(true);
    expect(h.sent('main')).toEqual([
      [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [], OWNER],
      [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [{ shareId: 'x-1' }], OWNER],
    ]);
    expect(h.sent('side')).toEqual([
      [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [], OWNER],
      [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [{ shareId: 'x-1' }], OWNER],
    ]);
    expect(h.ports.notify.mock.calls.map(([title, body]) => [title, body])).toEqual([
      ['providerShare.notification.invitationTitle{"name":"Ada","provider":"Claude"}', 'providerShare.notification.invitationBody{}'],
      ['providerShare.notification.invitationMultipleTitle{"count":"3"}', 'providerShare.notification.invitationBody{}'],
    ]);
    h.clicks[0]!();
    h.clicks[1]!();
    expect(h.ports.openProviders).toHaveBeenCalledTimes(2);
    h.state.owner = { ...OWNER, ownerGeneration: 9 };
    h.clicks[0]!();
    expect(h.ports.openProviders).toHaveBeenCalledTimes(2);
    expect(parseProviderShareHostPush(PROVIDER_SHARE_IPC.OWNED_CHANGED, envelope(3, null, { notice: { kind: 'invitation', name: 'Ada', provider: 'Claude' } }))).toBeNull();
    expect(parseProviderShareHostPush(PROVIDER_SHARE_IPC.RECEIVED_CHANGED, envelope(4, [], { notice: { kind: 'invitation-multiple', name: '', provider: '', count: 1 } }))).toBeNull();
    expect(parseProviderShareHostPush(PROVIDER_SHARE_IPC.RECEIVED_CHANGED, envelope(5, [], { notice: { kind: 'invitation-multiple', name: '', provider: '', count: 2.5 } }))).toBeNull();
  });

  it('forwards notes changes only for the live owner without broadcasting them itself', () => {
    const h = harness();
    expect(h.push.receive(PROVIDER_SHARE_IPC.NOTES_CHANGED, OWNER, OWNER)).toBe(true);
    h.push.receive(PROVIDER_SHARE_IPC.NOTES_CHANGED, { ...OWNER, ownerGeneration: 2 }, OWNER);
    h.push.receive(PROVIDER_SHARE_IPC.NOTES_CHANGED, OWNER, { ...OWNER, ownerGeneration: 2 });
    expect(h.ports.notesChanged.mock.calls).toEqual([[OWNER]]);
    expect(h.sent('main')).toEqual([]);
  });

  it('opens join links from deep links on the focused main window only', () => {
    const h = harness();
    const intent = `cindy://provider-share/join?invitation=${INVITE}&server=${encodeURIComponent('https://cindy.example')}`;
    expect([h.push.openJoin(LINK), h.push.openJoin(intent)]).toEqual([true, true]);
    expect(h.sent('main')).toEqual([[PROVIDER_SHARE_IPC.OPEN_JOIN, { link: LINK }, OWNER], [PROVIDER_SHARE_IPC.OPEN_JOIN, { link: intent }, OWNER]]);
    expect([h.push.openJoin('https://evil.example/other#x'), h.push.openJoin(42), h.push.openJoin(LINK + ' '.repeat(8192))]).toEqual([false, false, false]);
    h.state.focused = 'side';
    expect(h.push.openJoin(LINK)).toBe(false);
    h.state.focused = 'main';
    h.state.owner = null;
    expect(h.push.openJoin(LINK)).toBe(false);
    expect(h.push.openManage('')).toBe(false);
    expect(h.sent('main')).toEqual([]);
  });

  it('registers only a fresh share link created for the live owner as copyable text', () => {
    const h = harness();
    const expires = (ms: number) => new Date(NOW + ms).toISOString();
    const create = { action: 'create-link', providerId: 'anthropic' };
    expect(h.push.issuedLink(create, { link: LINK, expiresAt: expires(PROVIDER_SHARE_LINK_TTL_MS) }, OWNER)).toBe(true);
    expect(h.push.issuedLink(create, { link: LINK, expiresAt: expires(PROVIDER_SHARE_LINK_TTL_MS + 5 * 60_000) }, OWNER),
      'a server clock ahead of this machine still lets the link be copied').toBe(true);
    expect([
      h.push.issuedLink({ action: 'revoke-link' }, { link: LINK, expiresAt: expires(1000) }, OWNER),
      h.push.issuedLink(create, { link: LINK, expiresAt: expires(1000) }, { ...OWNER, ownerGeneration: 1 }),
      h.push.issuedLink(create, { link: `join ${LINK}`, expiresAt: expires(1000) }, OWNER),
      h.push.issuedLink(create, { link: 'https://cindy.example/other', expiresAt: expires(1000) }, OWNER),
      h.push.issuedLink(create, { link: LINK, expiresAt: expires(0) }, OWNER),
      h.push.issuedLink(create, { link: LINK, expiresAt: 'soon' }, OWNER),
      h.push.issuedLink(create, null, OWNER),
    ]).toEqual([false, false, false, false, false, false, false]);
    expect(h.ports.rememberIssued.mock.calls).toEqual([
      [LINK, expires(PROVIDER_SHARE_LINK_TTL_MS)], [LINK, expires(PROVIDER_SHARE_LINK_TTL_MS + 60_000)],
    ]);
  });
});
