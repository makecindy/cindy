import { describe, expect, it, vi } from 'vitest';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { CONTROLLED_MODEL_CATALOG_CHANGED } from '../../../shared/controlledModelCatalog';
import { DEVICE_LINK_PUSH } from '../../../shared/deviceLinkIpc';
import { PROVIDER_GROUP_IPC } from '../../../shared/providerGroup';
import { PROVIDER_SHARE_IPC } from '../../../shared/providerShare';
import { MAKER_PUSH } from '../../maker-ipc/channels';
import {
  createProviderShareWindowDispatch, providerShareWindowRole, type ProviderShareBroadcast,
} from '../providerShareWindowDispatchCore';
import type { ProviderShareWindowRole } from '../providerShareWindowPushCore';

const NOW = Date.parse('2026-12-24T00:00:00.000Z');
const OWNER = { dataOwnerId: 'owner-a', ownerGeneration: 3 };
const NEXT = { dataOwnerId: 'owner-b', ownerGeneration: 4 };
const INVITE = 'B'.repeat(43);
const LINK = `https://cindy.example/provider-share/join#${INVITE}`;
const REQUESTED = {
  request: { requestId: 'r-1', displayName: 'Guest', avatarUrl: null, region: 'cn', pairingCode: '1', createdAt: '', expiresAt: '' },
  share: { shareId: 's-1', providerId: 'anthropic', providerLabel: 'Claude' },
};
const REQUEST_NOTICE = { kind: 'request', name: 'Guest', provider: 'Claude', providerId: 'anthropic' };
const envelope = (seq: number, event: unknown, extra: Record<string, unknown> = {}, epoch = 'e-1') => ({ v: 1, epoch, seq, event, ...extra });

type Win = {
  name: string;
  role: ProviderShareWindowRole | null;
  sent: unknown[][];
  webContents: { send(...args: unknown[]): void };
};

function harness(options: { owns?: boolean; group?: boolean | null } = {}) {
  const state = {
    owner: OWNER as typeof OWNER | null,
    owns: options.owns ?? true,
    group: options.group === undefined ? true : options.group,
    focused: 'main' as string | null,
    beforeSend: undefined as ((name: string) => void) | undefined,
  };
  const windows: Win[] = [];
  const make = (name: string, role: ProviderShareWindowRole | null, fail = false): Win => ({
    name, role, sent: [],
    webContents: {
      send(...args: unknown[]) {
        state.beforeSend?.(name);
        if (fail) throw new Error('gone');
        windows.find(window => window.name === name)!.sent.push(args);
      },
    },
  });
  windows.push(make('main', 'app'), make('broken', 'app', true), make('side', 'sidebar'), make('pet', null), make('second', 'app'));
  const clicks: (() => void)[] = [];
  const notesBroadcasts: unknown[] = [];
  const ports = {
    windows: () => windows,
    role: (window: Win) => window.role,
    currentOwner: () => state.owner,
    focusMain: () => windows.find(window => window.name === state.focused) ?? null,
    notify: vi.fn((_title: string, _body: string, onClick: () => void) => { clicks.push(onClick); }),
    translate: (key: string, params: Readonly<Record<string, string>>) => `${key}${JSON.stringify(params)}`,
    notesChanged: vi.fn((owner: unknown) => {
      if (!state.owner || !matchesHostIpcOwnerStamp(owner, state.owner)) return false;
      for (const window of windows) {
        try { window.webContents.send(PROVIDER_SHARE_IPC.NOTES_CHANGED, owner, state.owner); } catch { continue; }
      }
      notesBroadcasts.push(owner);
      return true;
    }),
    rememberIssued: vi.fn(),
    now: () => NOW,
    hostOwnsShareEvents: () => state.owns,
    ...(state.group === null ? {} : { hostOwnsGroupEvents: () => state.group === true }),
  };
  const dispatch = createProviderShareWindowDispatch(ports);
  const sent = (name: string) => windows.find(window => window.name === name)!.sent.splice(0);
  const clear = () => { for (const window of windows) window.sent.splice(0); };
  const legacyBroadcast: ProviderShareBroadcast = (channel, payload) => {
    for (const window of windows) {
      if (!window.role) continue;
      try { window.webContents.send(channel, payload, state.owner); } catch { continue; }
    }
  };
  const existing: string[] = [];
  const onPluginPush = (channel: string, payload: unknown, ownerStamp: unknown) => {
    if (dispatch.route(channel, payload, ownerStamp)) return;
    if (channel === MAKER_PUSH.PROVIDER_CHANGED) {
      existing.push(channel);
      for (const window of windows) {
        if (window.role !== 'app') continue;
        try { window.webContents.send(channel, payload, ownerStamp); } catch { continue; }
      }
      return;
    }
    existing.push(`fallback:${channel}`);
  };
  return { state, windows, ports, dispatch, sent, clear, clicks, notesBroadcasts, legacyBroadcast, onPluginPush, existing };
}

describe('provider share window dispatch', () => {
  it('routes every Host share event to its windows once and leaves other channels to the existing branches', () => {
    const h = harness();
    h.onPluginPush(PROVIDER_SHARE_IPC.OWNED_CHANGED, envelope(1, null), OWNER);
    h.onPluginPush(PROVIDER_SHARE_IPC.RECEIVED_CHANGED, envelope(2, [{ shareId: 'x-1' }]), OWNER);
    h.onPluginPush(PROVIDER_SHARE_IPC.REQUESTED, envelope(3, REQUESTED), OWNER);
    h.onPluginPush(PROVIDER_SHARE_IPC.SETTLED, envelope(4, { state: { requestId: 'q-1', status: 'approved' }, preview: null }), OWNER);
    h.onPluginPush(PROVIDER_SHARE_IPC.RESHARE_REQUESTED, envelope(5, null), OWNER);
    h.onPluginPush(PROVIDER_SHARE_IPC.NOTES_CHANGED, OWNER, OWNER);
    h.onPluginPush(MAKER_PUSH.PROVIDER_CHANGED, {}, OWNER);
    h.onPluginPush(CONTROLLED_MODEL_CATALOG_CHANGED, {}, OWNER);
    h.onPluginPush(DEVICE_LINK_PUSH.REMOTE_PUSH, { deviceId: 'd-1', channel: 'maker:provider:changed', payload: {} }, OWNER);
    const main = h.sent('main');
    expect(main.map(args => args[0])).toEqual([
      PROVIDER_SHARE_IPC.OWNED_CHANGED, PROVIDER_SHARE_IPC.RECEIVED_CHANGED, PROVIDER_SHARE_IPC.REQUESTED,
      PROVIDER_SHARE_IPC.SETTLED, PROVIDER_SHARE_IPC.RESHARE_REQUESTED, PROVIDER_SHARE_IPC.NOTES_CHANGED, MAKER_PUSH.PROVIDER_CHANGED,
    ]);
    expect(main[1]).toEqual([PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [{ shareId: 'x-1' }], OWNER]);
    expect(h.sent('second')).toHaveLength(7);
    expect(h.sent('side').map(args => args[0])).toEqual([PROVIDER_SHARE_IPC.RECEIVED_CHANGED, PROVIDER_SHARE_IPC.NOTES_CHANGED]);
    expect(h.sent('pet')).toEqual([[PROVIDER_SHARE_IPC.NOTES_CHANGED, OWNER, OWNER]]);
    expect(h.notesBroadcasts).toEqual([OWNER]);
    expect(h.existing).toEqual([
      MAKER_PUSH.PROVIDER_CHANGED, `fallback:${CONTROLLED_MODEL_CATALOG_CHANGED}`, `fallback:${DEVICE_LINK_PUSH.REMOTE_PUSH}`,
    ]);
    expect(h.dispatch.claims(MAKER_PUSH.PROVIDER_CHANGED)).toBe(false);
    expect(h.dispatch.claims(PROVIDER_SHARE_IPC.OPEN_JOIN)).toBe(false);
    expect(h.dispatch.route(PROVIDER_SHARE_IPC.OPEN_JOIN, envelope(9, { link: LINK }), OWNER)).toBe(false);
    expect(h.dispatch.route(PROVIDER_SHARE_IPC.COMMAND, envelope(9, null), OWNER)).toBe(false);
  });

  it('forwards Host group changes to the main windows and the sidebar with the live owner stamp', () => {
    const h = harness();
    h.onPluginPush(PROVIDER_GROUP_IPC.CHANGED, { providerId: 'group-1' }, OWNER);
    h.onPluginPush(PROVIDER_GROUP_IPC.CHANGED, { refreshProviders: true }, OWNER);
    h.onPluginPush(PROVIDER_GROUP_IPC.CHANGED, {}, OWNER);
    const expected = [
      [PROVIDER_GROUP_IPC.CHANGED, { providerId: 'group-1' }, OWNER],
      [PROVIDER_GROUP_IPC.CHANGED, { refreshProviders: true }, OWNER],
      [PROVIDER_GROUP_IPC.CHANGED, {}, OWNER],
    ];
    expect(h.sent('main')).toEqual(expected);
    expect(h.sent('side')).toEqual(expected);
    expect(h.sent('second')).toEqual(expected);
    expect(h.sent('pet')).toEqual([]);
    expect(h.existing).toEqual([]);
  });

  it('drops malformed group changes without leaking them into the fallback branch', () => {
    const h = harness();
    for (const payload of [null, [], 'x', { providerId: '' }, { providerId: 'p', extra: 1 }, { refreshProviders: false },
      { providerId: 'x'.repeat(257) }, { other: true }]) {
      h.onPluginPush(PROVIDER_GROUP_IPC.CHANGED, payload, OWNER);
    }
    expect(h.sent('main')).toEqual([]);
    expect(h.sent('side')).toEqual([]);
    expect(h.existing).toEqual([]);
  });

  it('leaves group changes alone unless the Host owns group events, independently of share ownership', () => {
    for (const group of [null, false] as const) {
      const h = harness({ group });
      expect(h.dispatch.claims(PROVIDER_GROUP_IPC.CHANGED)).toBe(false);
      h.onPluginPush(PROVIDER_GROUP_IPC.CHANGED, { providerId: 'group-1' }, OWNER);
      expect(h.sent('main')).toEqual([]);
      expect(h.existing).toEqual([`fallback:${PROVIDER_GROUP_IPC.CHANGED}`]);
      expect(h.dispatch.claims(PROVIDER_SHARE_IPC.OWNED_CHANGED)).toBe(true);
    }
    const h = harness({ owns: false, group: true });
    expect(h.dispatch.claims(PROVIDER_GROUP_IPC.CHANGED)).toBe(true);
    expect(h.dispatch.claims(PROVIDER_SHARE_IPC.OWNED_CHANGED)).toBe(false);
    h.onPluginPush(PROVIDER_GROUP_IPC.CHANGED, { providerId: 'group-1' }, OWNER);
    h.onPluginPush(PROVIDER_SHARE_IPC.OWNED_CHANGED, envelope(1, null), OWNER);
    expect(h.sent('main')).toEqual([[PROVIDER_GROUP_IPC.CHANGED, { providerId: 'group-1' }, OWNER]]);
    expect(h.existing).toEqual([`fallback:${PROVIDER_SHARE_IPC.OWNED_CHANGED}`]);
    h.state.group = false;
    h.onPluginPush(PROVIDER_GROUP_IPC.CHANGED, {}, OWNER);
    expect(h.sent('main')).toEqual([]);
  });

  it('keeps local share events and notifications flowing while the share command still runs on this computer', () => {
    const h = harness({ owns: false });
    const wrapped = h.dispatch.legacyBroadcast(h.legacyBroadcast);
    wrapped(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
    wrapped(PROVIDER_SHARE_IPC.SETTLED, { state: { requestId: 'q', status: 'approved' }, preview: null });
    wrapped(PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [{ shareId: 'local' }]);
    expect(h.sent('main').map(args => args[0])).toEqual([
      PROVIDER_SHARE_IPC.OWNED_CHANGED, PROVIDER_SHARE_IPC.SETTLED, PROVIDER_SHARE_IPC.RECEIVED_CHANGED,
    ]);
    expect(h.sent('side').map(args => args[0])).toContain(PROVIDER_SHARE_IPC.RECEIVED_CHANGED);
    h.onPluginPush(PROVIDER_SHARE_IPC.OWNED_CHANGED, envelope(1, null), OWNER);
    h.onPluginPush(PROVIDER_SHARE_IPC.NOTES_CHANGED, OWNER, OWNER);
    expect(h.sent('main')).toEqual([]);
    expect(h.existing).toEqual([`fallback:${PROVIDER_SHARE_IPC.OWNED_CHANGED}`, `fallback:${PROVIDER_SHARE_IPC.NOTES_CHANGED}`]);
    const shown: string[] = [];
    const notify = h.dispatch.legacyNotify((title: string, body: string) => { shown.push(`${title}|${body}`); return 'shown'; });
    expect(notify('Request', 'Guest')).toBe('shown');
    expect(shown).toEqual(['Request|Guest']);
  });

  it('silences the legacy system notification once the Host owns share events so each request pops up once', () => {
    const h = harness();
    const shown: string[] = [];
    const notify = h.dispatch.legacyNotify((title: string) => { shown.push(title); return Promise.resolve(); });
    h.onPluginPush(PROVIDER_SHARE_IPC.REQUESTED, envelope(1, REQUESTED, { notice: REQUEST_NOTICE }), OWNER);
    expect(notify('legacy request')).toBeUndefined();
    expect(shown).toEqual([]);
    expect(h.ports.notify).toHaveBeenCalledTimes(1);
    h.state.owns = false;
    void notify('after rollback');
    expect(shown).toEqual(['after rollback']);
  });

  it('opens the manage page only in the focused main window when a request notification is clicked', () => {
    const h = harness();
    h.onPluginPush(PROVIDER_SHARE_IPC.REQUESTED, envelope(1, REQUESTED, { notice: REQUEST_NOTICE }), OWNER);
    expect(h.ports.notify).toHaveBeenCalledTimes(1);
    h.clear();
    h.state.focused = 'second';
    h.clicks[0]();
    expect(h.sent('second')).toEqual([[PROVIDER_SHARE_IPC.OPEN_MANAGE, { providerId: 'anthropic' }, OWNER]]);
    expect(h.sent('main')).toEqual([]);
    expect(h.sent('side')).toEqual([]);
    h.state.focused = 'side';
    h.clicks[0]();
    expect(h.sent('side')).toEqual([]);
    h.state.focused = 'main';
    h.state.owner = NEXT;
    h.clicks[0]();
    expect(h.sent('main')).toEqual([]);
  });

  it('routes legacy notification clicks and deep links through the receiving shell instead of broadcasting', () => {
    const h = harness();
    const wrapped = h.dispatch.legacyBroadcast(h.legacyBroadcast);
    wrapped(PROVIDER_SHARE_IPC.OPEN_MANAGE, { providerId: 'anthropic' });
    wrapped(PROVIDER_SHARE_IPC.OPEN_JOIN, { link: LINK });
    expect(h.sent('main')).toEqual([
      [PROVIDER_SHARE_IPC.OPEN_MANAGE, { providerId: 'anthropic' }, OWNER],
      [PROVIDER_SHARE_IPC.OPEN_JOIN, { link: LINK }, OWNER],
    ]);
    expect(h.sent('second')).toEqual([]);
    expect(h.sent('side')).toEqual([]);
    wrapped(PROVIDER_SHARE_IPC.OPEN_JOIN, { link: 'https://evil.example/x' });
    wrapped(PROVIDER_SHARE_IPC.OPEN_MANAGE, { providerId: '' });
    wrapped(PROVIDER_SHARE_IPC.OPEN_MANAGE, null);
    expect(h.sent('main')).toEqual([]);
  });

  it('sends a legacy join activation to the focused main window once and drops it at a session boundary', () => {
    const h = harness();
    const wrapped = h.dispatch.legacyBroadcast(h.legacyBroadcast);
    wrapped(PROVIDER_SHARE_IPC.OPEN_JOIN, { link: LINK });
    expect(h.sent('main')).toEqual([[PROVIDER_SHARE_IPC.OPEN_JOIN, { link: LINK }, OWNER]]);
    expect(h.sent('second')).toEqual([]);
    expect(h.sent('side')).toEqual([]);
    wrapped(PROVIDER_SHARE_IPC.OPEN_JOIN, { link: 42 });
    h.state.owner = null;
    wrapped(PROVIDER_SHARE_IPC.OPEN_JOIN, { link: LINK });
    h.state.owner = OWNER;
    h.state.focused = 'side';
    wrapped(PROVIDER_SHARE_IPC.OPEN_JOIN, { link: LINK });
    h.state.focused = null;
    wrapped(PROVIDER_SHARE_IPC.OPEN_JOIN, { link: LINK });
    for (const window of h.windows) expect(window.sent).toEqual([]);
    expect('openJoin' in h.dispatch).toBe(false);
  });

  it('drops the legacy runtime copies of share events once the Host owns them so each window gets one', () => {
    const h = harness();
    const wrapped = h.dispatch.legacyBroadcast(h.legacyBroadcast);
    wrapped(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
    wrapped(PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [{ shareId: 'legacy' }]);
    wrapped(PROVIDER_SHARE_IPC.REQUESTED, REQUESTED);
    wrapped(PROVIDER_SHARE_IPC.SETTLED, { state: { requestId: 'q', status: 'approved' }, preview: null });
    wrapped(PROVIDER_SHARE_IPC.RESHARE_REQUESTED, null);
    wrapped(PROVIDER_SHARE_IPC.NOTES_CHANGED, OWNER);
    expect(h.sent('main')).toEqual([]);
    expect(h.sent('side')).toEqual([]);
    h.onPluginPush(PROVIDER_SHARE_IPC.RECEIVED_CHANGED, envelope(1, [{ shareId: 'host' }]), OWNER);
    expect(h.sent('main')).toEqual([[PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [{ shareId: 'host' }], OWNER]]);
    expect(h.sent('side')).toEqual([[PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [{ shareId: 'host' }], OWNER]]);
  });

  it('keeps catalog, provider and device pushes from the legacy runtime untouched', () => {
    const h = harness();
    const wrapped = h.dispatch.legacyBroadcast(h.legacyBroadcast);
    wrapped(CONTROLLED_MODEL_CATALOG_CHANGED, { receivedChangeSequence: 4 });
    wrapped(MAKER_PUSH.PROVIDER_CHANGED, {});
    wrapped(DEVICE_LINK_PUSH.REMOTE_PUSH, { deviceId: 'd-1', channel: 'maker:provider:changed', payload: {} });
    wrapped(PROVIDER_GROUP_IPC.CHANGED, { providerId: 'g' });
    expect(h.sent('main').map(args => args[0])).toEqual([
      CONTROLLED_MODEL_CATALOG_CHANGED, MAKER_PUSH.PROVIDER_CHANGED, DEVICE_LINK_PUSH.REMOTE_PUSH, PROVIDER_GROUP_IPC.CHANGED,
    ]);
    expect(h.sent('side')).toHaveLength(4);
  });

  it('drops pushes stamped for another owner and resets ordering when the owner changes', () => {
    const h = harness();
    h.onPluginPush(PROVIDER_SHARE_IPC.OWNED_CHANGED, envelope(5, null), OWNER);
    h.onPluginPush(PROVIDER_SHARE_IPC.OWNED_CHANGED, envelope(6, null), NEXT);
    h.onPluginPush(PROVIDER_GROUP_IPC.CHANGED, { providerId: 'g' }, NEXT);
    h.onPluginPush(PROVIDER_SHARE_IPC.NOTES_CHANGED, NEXT, NEXT);
    expect(h.sent('main')).toEqual([[PROVIDER_SHARE_IPC.OWNED_CHANGED, null, OWNER]]);
    h.state.owner = NEXT;
    h.onPluginPush(PROVIDER_SHARE_IPC.OWNED_CHANGED, envelope(7, null), OWNER);
    h.onPluginPush(PROVIDER_GROUP_IPC.CHANGED, { providerId: 'g' }, OWNER);
    h.onPluginPush(PROVIDER_SHARE_IPC.OWNED_CHANGED, envelope(1, null), NEXT);
    h.onPluginPush(PROVIDER_GROUP_IPC.CHANGED, { providerId: 'g' }, NEXT);
    expect(h.sent('main')).toEqual([
      [PROVIDER_SHARE_IPC.OWNED_CHANGED, null, NEXT],
      [PROVIDER_GROUP_IPC.CHANGED, { providerId: 'g' }, NEXT],
    ]);
    expect(h.notesBroadcasts).toEqual([]);
    expect(h.existing).toEqual([]);
  });

  it('stops delivering mid-loop when the owner switches between windows', () => {
    const h = harness();
    h.state.beforeSend = name => { if (name === 'broken') h.state.owner = NEXT; };
    h.onPluginPush(PROVIDER_GROUP_IPC.CHANGED, { providerId: 'g' }, OWNER);
    expect(h.sent('main')).toHaveLength(1);
    expect(h.sent('side')).toEqual([]);
    expect(h.sent('second')).toEqual([]);
    h.state.owner = OWNER;
    h.onPluginPush(PROVIDER_SHARE_IPC.RECEIVED_CHANGED, envelope(1, [{ shareId: 'a' }]), OWNER);
    expect(h.sent('main')).toHaveLength(1);
    expect(h.sent('side')).toEqual([]);
    expect(h.sent('second')).toEqual([]);
  });

  it('delivers repeated or out-of-order pushes once and refuses a retired Host epoch', () => {
    const h = harness();
    const receive = (seq: number, id: string, epoch = 'e-1') =>
      h.onPluginPush(PROVIDER_SHARE_IPC.RECEIVED_CHANGED, envelope(seq, [{ shareId: id }], {}, epoch), OWNER);
    receive(2, 'two');
    receive(1, 'one');
    receive(2, 'two-again');
    receive(4, 'four');
    receive(3, 'three');
    receive(1, 'restart', 'e-2');
    receive(5, 'stale', 'e-1');
    receive(2, 'next', 'e-2');
    const ids = (name: string) => h.sent(name).map(args => (args[1] as { shareId: string }[])[0].shareId);
    expect(ids('main')).toEqual(['two', 'four', 'restart', 'next']);
    expect(ids('side')).toEqual(['two', 'four', 'restart', 'next']);
  });

  it('drops pushes during a hold and resumes for the same owner after release without replay', () => {
    const h = harness();
    h.onPluginPush(PROVIDER_SHARE_IPC.OWNED_CHANGED, envelope(1, null), OWNER);
    h.state.owner = null;
    h.onPluginPush(PROVIDER_SHARE_IPC.OWNED_CHANGED, envelope(2, null), OWNER);
    h.onPluginPush(PROVIDER_GROUP_IPC.CHANGED, {}, OWNER);
    h.onPluginPush(PROVIDER_SHARE_IPC.NOTES_CHANGED, OWNER, OWNER);
    expect(h.dispatch.openManage('anthropic')).toBe(false);
    h.state.owner = OWNER;
    h.onPluginPush(PROVIDER_SHARE_IPC.OWNED_CHANGED, envelope(3, null), OWNER);
    expect(h.sent('main')).toEqual([[PROVIDER_SHARE_IPC.OWNED_CHANGED, null, OWNER], [PROVIDER_SHARE_IPC.OWNED_CHANGED, null, OWNER]]);
    expect(h.notesBroadcasts).toEqual([]);
    expect(h.existing).toEqual([]);
  });

  it('claims envelope-less share events from an older Host without delivering them and still takes bare note stamps', () => {
    const h = harness();
    h.onPluginPush(PROVIDER_SHARE_IPC.OWNED_CHANGED, null, OWNER);
    h.onPluginPush(PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [{ shareId: 'x' }], OWNER);
    h.onPluginPush(PROVIDER_SHARE_IPC.REQUESTED, REQUESTED, OWNER);
    expect(h.existing).toEqual([]);
    expect(h.sent('main')).toEqual([]);
    h.onPluginPush(PROVIDER_SHARE_IPC.NOTES_CHANGED, OWNER, OWNER);
    expect(h.notesBroadcasts).toEqual([OWNER]);
    expect(h.sent('side')).toEqual([[PROVIDER_SHARE_IPC.NOTES_CHANGED, OWNER, OWNER]]);
  });

  it('keeps the standalone desktop exactly on its original path', () => {
    const h = harness({ owns: false, group: null });
    for (const channel of [PROVIDER_SHARE_IPC.OWNED_CHANGED, PROVIDER_SHARE_IPC.NOTES_CHANGED, PROVIDER_GROUP_IPC.CHANGED]) {
      expect(h.dispatch.claims(channel)).toBe(false);
      expect(h.dispatch.route(channel, envelope(1, null), OWNER)).toBe(false);
    }
    const seen: unknown[][] = [];
    const original: ProviderShareBroadcast = (channel, payload) => { seen.push([channel, payload]); };
    const wrapped = h.dispatch.legacyBroadcast(original);
    const calls: [string, unknown][] = [
      [PROVIDER_SHARE_IPC.OWNED_CHANGED, null],
      [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [{ shareId: 'x' }]],
      [PROVIDER_SHARE_IPC.REQUESTED, REQUESTED],
      [PROVIDER_SHARE_IPC.NOTES_CHANGED, OWNER],
      [PROVIDER_SHARE_IPC.OPEN_JOIN, { link: LINK }],
      [PROVIDER_SHARE_IPC.OPEN_MANAGE, { providerId: 'anthropic' }],
      [CONTROLLED_MODEL_CATALOG_CHANGED, {}],
    ];
    for (const [channel, payload] of calls) wrapped(channel, payload);
    expect(seen).toEqual(calls);
    expect(h.dispatch.openManage('anthropic')).toBe(false);
    expect(h.dispatch.issuedLink({ action: 'create-link' }, { link: LINK, expiresAt: new Date(NOW + 60_000).toISOString() }, OWNER)).toBe(false);
    expect(h.ports.rememberIssued).not.toHaveBeenCalled();
    for (const window of h.windows) expect(window.sent).toEqual([]);
  });

  it('treats failing ownership probes as not owned', () => {
    const h = harness();
    h.ports.hostOwnsShareEvents = () => { throw new Error('unknown'); };
    (h.ports as { hostOwnsGroupEvents?: () => boolean }).hostOwnsGroupEvents = () => { throw new Error('unknown'); };
    expect(h.dispatch.route(PROVIDER_GROUP_IPC.CHANGED, {}, OWNER)).toBe(false);
    expect(h.dispatch.legacyNotify(() => 'shown')()).toBe('shown');
    expect(h.dispatch.route(PROVIDER_SHARE_IPC.OWNED_CHANGED, envelope(1, null), OWNER)).toBe(false);
    const seen: string[] = [];
    h.dispatch.legacyBroadcast(channel => { seen.push(channel); })(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
    expect(seen).toEqual([PROVIDER_SHARE_IPC.OWNED_CHANGED]);
  });

  it('registers a freshly created share link for copying only once the Host owns share events', () => {
    const h = harness();
    const expiresAt = new Date(NOW + 60_000).toISOString();
    expect(h.dispatch.issuedLink({ action: 'create-link' }, { link: LINK, expiresAt }, OWNER)).toBe(true);
    expect(h.ports.rememberIssued).toHaveBeenCalledWith(LINK, expiresAt);
    expect(h.dispatch.issuedLink({ action: 'create-link' }, { link: LINK, expiresAt }, NEXT)).toBe(false);
  });

  it('keeps one broken window from stopping the rest', () => {
    const h = harness();
    h.onPluginPush(PROVIDER_GROUP_IPC.CHANGED, { providerId: 'g' }, OWNER);
    h.onPluginPush(PROVIDER_SHARE_IPC.OWNED_CHANGED, envelope(1, null), OWNER);
    expect(h.sent('main')).toHaveLength(2);
    expect(h.sent('second')).toHaveLength(2);
    expect(h.sent('side')).toHaveLength(1);
  });

  it('classifies windows into main, sidebar or none', () => {
    const base = { sidebar: false, trustedApp: false, trustedRenderer: false, prewarmed: false };
    expect(providerShareWindowRole({ ...base, trustedApp: true, trustedRenderer: true })).toBe('app');
    expect(providerShareWindowRole({ ...base, sidebar: true, trustedApp: true, trustedRenderer: true })).toBe('sidebar');
    expect(providerShareWindowRole({ ...base, sidebar: true })).toBeNull();
    expect(providerShareWindowRole({ ...base, trustedRenderer: true })).toBeNull();
    expect(providerShareWindowRole({ ...base, trustedApp: true, trustedRenderer: true, prewarmed: true })).toBeNull();
    expect(providerShareWindowRole(base)).toBeNull();
  });
});
