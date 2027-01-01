import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ProviderShareInvitation, ProviderShareOwned, ProviderShareReceived, ProviderShareRequestItem } from '@cindy/device-link';
import { PROVIDER_SHARE_IPC } from '../../../desktop/src/shared/providerShare.ts';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.ts';
import type { ProviderShareApprovalWindows } from '../../../desktop/src/main/device-link/providerShareApprovalWindows.ts';
import { createProviderShareWindowPush } from '../../../desktop/src/main/host-window-adapters/providerShareWindowPushCore.ts';
import { providerShareRosterCsv, saveProviderShareRoster } from '../../../desktop/src/main/host-window-adapters/providerShareRosterSaveCore.ts';
import { createHostShareAccess, type ScopedShareRuntime } from '../agent/wave4/providerShareAccessCore.ts';
import { createHostProviderShareEvents } from './provider-share-events.ts';

const NOW = Date.parse('2026-12-23T00:00:00.000Z');
const OWNER_A = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
const OWNER_B = { dataOwnerId: 'owner-b', ownerGeneration: 2 };
const person = (displayName: string) => ({ displayName, avatarUrl: null, region: 'cn' as const });
const request = (requestId: string): ProviderShareRequestItem => ({ ...person(`Guest ${requestId}`), requestId, pairingCode: '1',
  createdAt: '2026-12-22T00:00:00.000Z', expiresAt: '2026-12-24T00:00:00.000Z' });
const owned = (requests: ProviderShareRequestItem[], members = ['m-1']): ProviderShareOwned[] => [{
  shareId: 's-1', providerId: 'anthropic', providerLabel: 'Claude', hostDeviceId: 'device-self', createdAt: '2026-12-01T00:00:00.000Z',
  members: members.map(memberId => ({ ...person(`Member ${memberId}`), memberId, status: 'active' as const, joinedAt: '2026-12-02T00:00:00.000Z' })),
  requests,
}];
const receivedShare = (shareId: string): ProviderShareReceived => ({ shareId, memberId: 'me', providerId: 'openai', providerLabel: 'GPT',
  hostDeviceId: 'device-x', deviceName: 'Studio', owner: person('Ada'), status: 'active', hostOnline: true, hostCapable: true });

function runtime(key: string) {
  const state = {
    current: true,
    owned: null as ProviderShareOwned[] | null,
    received: [] as ProviderShareReceived[],
    invitations: [] as ProviderShareInvitation[],
    sequence: 0,
    confirmed: false,
  };
  const ownedListeners = new Set<() => void>(), receivedListeners = new Set<() => void>();
  const scoped = {
    current: () => state.current,
    owned: { loaded: () => state.owned, onChanged(listener: () => void) { ownedListeners.add(listener); return () => { ownedListeners.delete(listener); }; } },
    receivedShares: {
      list: () => state.received,
      snapshot: () => ({ invitations: state.invitations }),
      state: () => (state.confirmed ? 'confirmed' : 'refreshing'),
      reads: { changeSequence: () => state.sequence },
      onChanged(listener: () => void) { receivedListeners.add(listener); return () => { receivedListeners.delete(listener); }; },
    },
  } as unknown as ScopedShareRuntime;
  const handle = {
    refreshes: 0, fail: null as Error | null, onRefresh: undefined as (() => void) | undefined,
    running: () => state.current,
    async refresh() { handle.refreshes += 1; handle.onRefresh?.(); if (handle.fail) throw handle.fail; },
    complete: () => state.owned,
  };
  return {
    key, state, scoped, handle,
    setOwned(next: ProviderShareOwned[]) { state.owned = next; for (const listener of [...ownedListeners]) listener(); },
    setReceived(next: ProviderShareReceived[], confirmed = true, invitations: ProviderShareInvitation[] = state.invitations) {
      state.received = next; state.confirmed = confirmed; state.invitations = invitations; state.sequence += 1;
      for (const listener of [...receivedListeners]) listener();
    },
  };
}

function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-events-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const world = {
    hostOwner: OWNER_A as typeof OWNER_A | null, desktopOwner: OWNER_A as typeof OWNER_A | null,
    live: null as ReturnType<typeof runtime> | null, windows: { quietUntil: {}, watches: [] } as ProviderShareApprovalWindows,
    notes: { 'm-1': 'lead' } as Record<string, string>, published: [] as { channel: string; payload: unknown; ownerStamp: unknown }[],
    whileNotes: undefined as (() => void) | undefined,
  };
  const runtimeListeners = new Set<() => void>();
  const swap = (next: ReturnType<typeof runtime> | null) => {
    if (world.live) world.live.state.current = false;
    world.live = next;
    for (const listener of [...runtimeListeners]) listener();
  };
  const access = createHostShareAccess({
    live: () => world.live?.scoped ?? null,
    onRuntimeChanged(listener) { runtimeListeners.add(listener); return () => { runtimeListeners.delete(listener); }; },
  });
  const sent: Record<string, unknown[][]> = { main: [], side: [] };
  const notices: { title: string; body: string; click: () => void }[] = [];
  let openedProviders = 0;
  const desktop = createProviderShareWindowPush({
    windows: () => (['main', 'side'] as const).map(name => ({ name, webContents: { send: (...args: unknown[]) => { sent[name].push(args); } } })),
    role: window => (window.name === 'main' ? 'app' : 'sidebar'),
    currentOwner: () => world.desktopOwner,
    focusMain: () => ({ name: 'main' as const, webContents: { send: (...args: unknown[]) => { sent.main.push(args); } } }),
    openProviders: () => { openedProviders += 1; },
    notify: (title, body, click) => { notices.push({ title, body, click }); },
    translate: (key, params) => (Object.keys(params).length ? `${key}:${Object.values(params).join('|')}` : key),
    notesChanged: () => true,
    rememberIssued: () => {},
    now: () => NOW,
  });
  const events = createHostProviderShareEvents({
    publish(event) {
      world.published.push(event);
      desktop.receive(event.channel, event.payload, event.ownerStamp);
    },
    ownerStamp: () => world.hostOwner,
    selfDeviceId: () => 'device-self',
    approvalWindows: () => world.windows,
    memberNotes: { async readStrict() { await Promise.resolve(); world.whileNotes?.(); return { ...world.notes }; } },
    now: () => NOW,
  });
  const captured = () => {
    const owner = world.hostOwner;
    return () => { if (world.hostOwner !== owner) throw createIpcError('PRECONDITION_FAILED', 'The account changed'); };
  };
  const detach = events.attach({
    access,
    lifecycle: { runtimeKey: () => world.live?.key ?? null, owner: () => (world.live?.state.current ? world.live.handle as never : null) },
    owner: { capture: captured },
  });
  const take = (name: 'main' | 'side') => sent[name].splice(0).map(([channel, event]) => [channel, event]);
  return { dir, world, swap, events, desktop, detach, take, notices, openedProviders: () => openedProviders };
}

test('owner requests reach the main window once per owner, quiet links stay silent and reconnects do not re-notify', t => {
  const f = setup(t);
  const first = runtime('share-runtime:1');
  f.swap(first);
  first.setOwned(owned([request('r-1')]));
  assert.deepEqual(f.take('main'), [
    [PROVIDER_SHARE_IPC.REQUESTED, { request: request('r-1'), share: { shareId: 's-1', providerId: 'anthropic', providerLabel: 'Claude' } }],
    [PROVIDER_SHARE_IPC.OWNED_CHANGED, null],
  ]);
  assert.deepEqual(f.take('side'), []);
  assert.deepEqual(f.notices.map(notice => notice.body), ['providerShare.notification.requestBody:Guest r-1|Claude']);
  f.notices[0].click();
  assert.deepEqual(f.take('main'), [[PROVIDER_SHARE_IPC.OPEN_MANAGE, { providerId: 'anthropic' }]]);
  first.setOwned(owned([request('r-1')]));
  assert.deepEqual(f.take('main'), []);
  f.swap(null);
  assert.deepEqual(f.take('main'), [[PROVIDER_SHARE_IPC.OWNED_CHANGED, null], [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, []]]);
  assert.deepEqual(f.take('side'), [[PROVIDER_SHARE_IPC.RECEIVED_CHANGED, []]], 'a disconnect clears the old views once');
  first.setOwned(owned([request('r-1'), request('r-late')]));
  assert.deepEqual(f.take('main'), [], 'a callback from a disconnected runtime publishes nothing');
  const second = runtime('share-runtime:2');
  f.swap(second);
  f.world.windows = { quietUntil: { anthropic: NOW + 60_000 }, watches: [] };
  second.setOwned(owned([request('r-1'), request('r-2')]));
  assert.deepEqual(f.take('main').map(([channel, event]) => [channel, (event as { quiet?: boolean } | null)?.quiet ?? null]), [
    [PROVIDER_SHARE_IPC.REQUESTED, true], [PROVIDER_SHARE_IPC.OWNED_CHANGED, null],
  ]);
  assert.equal(f.notices.length, 1);
  assert.deepEqual(f.events.quietRequestIds(), ['r-2']);
});

test('pushes stamped for the previous account or from a replaced Host epoch never reach the new account windows', t => {
  const f = setup(t);
  const first = runtime('share-runtime:1');
  f.swap(first);
  first.setOwned(owned([request('r-1')]));
  const stale = f.world.published.at(-1)!;
  f.take('main');
  f.world.desktopOwner = OWNER_B;
  f.desktop.receive(stale.channel, stale.payload, stale.ownerStamp);
  f.world.hostOwner = OWNER_B;
  f.swap(runtime('share-runtime:2'));
  f.world.live!.setOwned(owned([request('r-1')]));
  assert.deepEqual(f.take('main'), [
    [PROVIDER_SHARE_IPC.REQUESTED, { request: request('r-1'), share: { shareId: 's-1', providerId: 'anthropic', providerLabel: 'Claude' } }],
    [PROVIDER_SHARE_IPC.OWNED_CHANGED, null],
  ], 'the new account sees its own first request even though the id was seen before');
  const replay = f.world.published.at(-1)!;
  f.desktop.receive(replay.channel, replay.payload, replay.ownerStamp);
  f.desktop.receive(replay.channel, { ...(replay.payload as object), epoch: 'restarted-host', seq: 1 }, replay.ownerStamp);
  f.desktop.receive(replay.channel, replay.payload, replay.ownerStamp);
  assert.deepEqual(f.take('main'), [[PROVIDER_SHARE_IPC.OWNED_CHANGED, null]], 'a duplicate is dropped and the old epoch is retired');
});

test('the received list reaches the sidebar once per generation and results settled after a reconnect or account switch are dropped', async t => {
  const f = setup(t);
  const live = runtime('share-runtime:1');
  f.swap(live);
  live.setReceived([], false);
  assert.deepEqual(f.take('side'), [], 'an unconfirmed empty list is unknown, not empty');
  live.setReceived([receivedShare('x-1')]);
  assert.deepEqual(f.take('side'), [[PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [receivedShare('x-1')]]]);
  assert.deepEqual(f.take('main'), [[PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [receivedShare('x-1')]]]);
  const preview = { shareId: 'x-1', providerId: 'openai', providerLabel: 'GPT', deviceName: 'Studio', owner: person('Ada'),
    state: 'used' as const, expiresAt: '2026-12-24T00:00:00.000Z' };
  const approved = (requestId: string) => ({ requestId, status: 'approved' as const, pairingCode: '1', expiresAt: '', shareId: 'x-1', memberId: 'me' });
  const guest = f.events.guestEventsFor(() => live.state.current);
  guest.settled(approved('q-1'), preview);
  guest.settled(approved('q-0'), null);
  assert.deepEqual(f.take('main'), [[PROVIDER_SHARE_IPC.SETTLED, { state: approved('q-1'), preview }],
    [PROVIDER_SHARE_IPC.SETTLED, { state: approved('q-0'), preview: null }]]);
  let refreshed!: () => void;
  const late = new Promise<void>(resolve => { refreshed = resolve; }).then(() => guest.settled(approved('q-2'), preview));
  const next = runtime('share-runtime:2');
  next.state.received = [receivedShare('x-1')];
  f.swap(next);
  refreshed();
  await late;
  assert.deepEqual(f.take('main'), [[PROVIDER_SHARE_IPC.OWNED_CHANGED, null], [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, []]],
    'a reconnect clears the old list and the old generation result is dropped');
  next.setReceived([receivedShare('x-1')]);
  assert.deepEqual(f.take('side'), [[PROVIDER_SHARE_IPC.RECEIVED_CHANGED, []], [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [receivedShare('x-1')]]],
    'the same list is sent again for the new generation');
  assert.deepEqual(f.take('main'), [[PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [receivedShare('x-1')]]]);
  const guestB = f.events.guestEventsFor(() => next.state.current);
  const lateB = Promise.resolve().then(() => guestB.settled(approved('q-3'), { ...preview, owner: person('Previous account') }));
  f.world.hostOwner = OWNER_B;
  f.world.desktopOwner = OWNER_B;
  f.swap(runtime('share-runtime:3'));
  await lateB;
  assert.deepEqual([...f.take('main'), ...f.take('side')], [], 'nothing from the previous account reaches the new account windows');
  assert.deepEqual(f.notices.map(notice => notice.body),
    ['providerShare.notification.approvedBody:Ada|GPT', 'providerShare.notification.approvedBody:|'],
    'an approval without a preview still notifies with empty names, like the desktop');
});

test('invitation-only changes propagate from Host share events to Desktop windows, notify once and open providers on click', t => {
  const f = setup(t);
  const live = runtime('share-runtime:1');
  f.swap(live);
  const invitation: ProviderShareInvitation = {
    shareId: 's-inv-1',
    memberId: 'm-inv-1',
    providerId: 'openai',
    providerLabel: 'GPT',
    hostDeviceId: 'device-x',
    deviceName: 'Studio',
    owner: person('Ada'),
    invitedAt: '2026-12-29T00:00:00.000Z',
    ownerPaused: false,
  };
  live.setReceived([], true, [invitation]);
  assert.deepEqual(f.take('main'), [[PROVIDER_SHARE_IPC.RECEIVED_CHANGED, []]]);
  assert.deepEqual(f.take('side'), [[PROVIDER_SHARE_IPC.RECEIVED_CHANGED, []]]);
  assert.deepEqual(f.notices.map(notice => [notice.title, notice.body]), [
    ['providerShare.notification.invitationTitle:Ada|GPT', 'providerShare.notification.invitationBody'],
  ]);
  f.notices[0]!.click();
  assert.equal(f.openedProviders(), 1);

  live.setReceived([], true, [invitation]);
  assert.deepEqual(f.take('main'), []);
  assert.equal(f.notices.length, 1);

  live.setReceived([], true, []);
  assert.deepEqual(f.take('main'), [[PROVIDER_SHARE_IPC.RECEIVED_CHANGED, []]]);
  assert.deepEqual(f.take('side'), [[PROVIDER_SHARE_IPC.RECEIVED_CHANGED, []]]);
  assert.equal(f.notices.length, 1);
});

test('the roster export writes the Host roster through the desktop save shell and refuses a roster that changed during the dialog', async t => {
  const f = setup(t);
  const live = runtime('share-runtime:1');
  f.swap(live);
  live.setOwned(owned([], ['m-1', 'constructor']));
  const target = path.join(f.dir, 'roster.csv');
  const save = (pick: () => void = () => {}) => {
    const desktopOwner = f.world.desktopOwner;
    return saveProviderShareRoster('anthropic', {
      assertCaller: () => { if (f.world.desktopOwner !== desktopOwner) throw createIpcError('PRECONDITION_FAILED', 'The account changed'); },
      read: providerId => f.events.roster.read(providerId), now: () => NOW,
      pickFile: async () => { pick(); return target; },
    });
  };
  assert.deepEqual(await save(), { saved: true });
  assert.equal(fs.readFileSync(target, 'utf8'), providerShareRosterCsv([
    { shareId: 's-1', memberId: 'm-1', displayName: 'Member m-1', note: 'lead', status: 'active' },
    { shareId: 's-1', memberId: 'constructor', displayName: 'Member constructor', note: '', status: 'active' },
  ], '2026-12-23T00:00:00.000Z'));
  assert.equal(live.handle.refreshes, 2);
  const before = fs.readFileSync(target, 'utf8');
  const cases: [string, (fresh: ReturnType<typeof runtime>) => void, RegExp][] = [
    ['note edited', () => { f.world.notes = { 'm-1': 'new note' }; }, /The member roster changed/],
    ['member joined', fresh => { fresh.state.owned = owned([], ['m-1', 'constructor', 'm-3']); }, /The member roster changed/],
    ['runtime replaced', fresh => { const next = runtime('share-runtime:next'); next.state.owned = fresh.state.owned; f.swap(next); },
      /The member roster changed/],
    ['account switched', () => { f.world.hostOwner = OWNER_B; f.world.desktopOwner = OWNER_B; }, /The account changed/],
    ['disconnected', () => { f.swap(null); }, /The current member roster is unavailable/],
    ['member left while the final read waited for notes',
      fresh => { f.world.whileNotes = () => { fresh.state.owned = owned([], ['m-1']); }; }, /The member roster changed/],
    ['member joined while the final read waited for notes',
      fresh => { f.world.whileNotes = () => { fresh.state.owned = owned([], ['m-1', 'constructor', 'm-3']); }; }, /The member roster changed/],
    ['roster invalidated while the final read waited for notes',
      fresh => { f.world.whileNotes = () => { fresh.state.owned = null; }; }, /The current member roster is unavailable/],
  ];
  for (const [name, change, message] of cases) {
    f.world.whileNotes = undefined;
    f.world.notes = { 'm-1': 'lead' };
    f.world.hostOwner = OWNER_A;
    f.world.desktopOwner = OWNER_A;
    const fresh = runtime(`share-runtime:${name}`);
    fresh.state.owned = owned([], ['m-1', 'constructor']);
    f.swap(fresh);
    await assert.rejects(save(() => change(fresh)), message, name);
    assert.equal(fs.readFileSync(target, 'utf8'), before, name);
    assert.deepEqual(fs.readdirSync(f.dir), ['roster.csv'], name);
  }
});

test('the roster read pins one owner generation across refresh and notes and hides internal failures', async t => {
  const f = setup(t);
  await assert.rejects(f.events.roster.read('anthropic'), /The current member roster is unavailable/);
  const live = runtime('share-runtime:1');
  f.swap(live);
  await assert.rejects(f.events.roster.read(' '), /Invalid roster export request/);
  await assert.rejects(f.events.roster.read('anthropic'), /The current member roster is unavailable/, 'no complete roster yet');
  live.state.owned = owned([]);
  live.handle.fail = new Error('socket closed: secret');
  await assert.rejects(f.events.roster.read('anthropic'), (error: Error) => /The current member roster is unavailable/.test(error.message) && !/secret/.test(error.message));
  live.handle.fail = null;
  live.handle.onRefresh = () => { f.swap(runtime('share-runtime:2')); };
  await assert.rejects(f.events.roster.read('anthropic'), /The current member roster is unavailable/);
  f.swap(live);
  live.state.current = true;
  live.handle.onRefresh = () => { f.world.hostOwner = OWNER_B; };
  await assert.rejects(f.events.roster.read('anthropic'), /The account changed/);
  f.world.hostOwner = OWNER_A;
  live.handle.onRefresh = () => { live.key = 'share-runtime:1b'; };
  await assert.rejects(f.events.roster.read('anthropic'), /The current member roster is unavailable/,
    'a generation change under the same owner handle is refused');
  live.key = 'share-runtime:1';
  live.handle.onRefresh = undefined;
  await assert.rejects(f.events.roster.read('openai'), /The local member roster is unavailable/);
  live.state.owned = [{ ...owned([])[0], hostDeviceId: 'device-other' }];
  await assert.rejects(f.events.roster.read('anthropic'), /The local member roster is unavailable/);
  live.state.owned = owned([], ['m-1', 'm-2']);
  f.world.whileNotes = () => { live.state.owned = owned([], ['m-1', 'm-2', 'm-3']); };
  assert.deepEqual((await f.events.roster.read('anthropic')).rows.map(row => row.memberId), ['m-1', 'm-2', 'm-3'],
    'a member who joined while the notes were read is in the roster');
  f.world.whileNotes = () => { live.state.owned = owned([], ['m-1']); };
  assert.deepEqual((await f.events.roster.read('anthropic')).rows.map(row => row.memberId), ['m-1'],
    'a member who left while the notes were read is not in the roster');
  f.world.whileNotes = () => { live.state.owned = null; };
  await assert.rejects(f.events.roster.read('anthropic'), /The current member roster is unavailable/,
    'a roster that became unavailable while the notes were read is refused');
  f.world.whileNotes = undefined;
  live.state.owned = owned([]);
  let calls = 0;
  await assert.rejects(f.events.roster.read('anthropic', () => { calls += 1; if (calls === 4) throw createIpcError('PERMISSION_DENIED', 'caller'); }),
    /caller/);
  const roster = await f.events.roster.read(' anthropic ');
  assert.deepEqual(roster, { providerId: 'anthropic', generation: 'share-runtime:1',
    rows: [{ shareId: 's-1', memberId: 'm-1', displayName: 'Member m-1', note: 'lead', status: 'active' }],
    membership: JSON.stringify([{ shareId: 's-1', members: [['m-1', '2026-12-02T00:00:00.000Z']] }]) });
});

test('detaching stops every event and a second attach is refused', t => {
  const f = setup(t);
  const live = runtime('share-runtime:1');
  f.swap(live);
  assert.throws(() => f.events.attach({} as never), /already attached/);
  f.detach();
  live.setOwned(owned([request('r-1')]));
  live.setReceived([receivedShare('x-1')]);
  assert.equal(f.events.reshare.changed(), false);
  assert.deepEqual(f.world.published, []);
});

test('the Host share shells are loaded only by the activation and the cutover, and the desktop share half enters only through bootstrap', () => {
  const apps = path.join(import.meta.dirname, '..', '..', '..');
  const sources = ['host', 'desktop'].flatMap(app => fs.readdirSync(path.join(apps, app, 'src'), { recursive: true }).map(String)
    .map(file => path.join(app, 'src', file))
    .filter(file => /\.[cm]?[jt]sx?$/.test(file) && !/\.test\.|__tests__/.test(file)))
    .map(file => ({ file, text: fs.readFileSync(path.join(apps, file), 'utf8') }));
  const users = (pattern: RegExp) => sources.filter(source => pattern.test(source.text)).map(source => source.file);
  const outside = (pattern: RegExp, allowed: readonly string[]) => users(pattern).filter(file => !allowed.includes(file));
  const hostShells = [
    path.join('host', 'src', 'assembly', 'provider-share-events.ts'),
    path.join('host', 'src', 'assembly', 'provider-share-guest-joint.ts'),
    path.join('host', 'src', 'agent', 'wave4', 'providerShareEventsCore.ts'),
    path.join('host', 'src', 'agent', 'wave4', 'providerShareRosterCore.ts'),
  ];
  const eventUsers = /provider-share-events|providerShare(?:Events|Roster)Core|createHostProviderShareEvents/;
  const typeOnly = ['provider-share-local-ports.ts', 'provider-share-session-hooks.ts'].map(file => path.join('host', 'src', 'assembly', file));
  assert.deepEqual(outside(eventUsers, [...hostShells, ...typeOnly]),
    [...['provider-share-activation.ts', 'provider-share-cutover.ts'].map(file => path.join('host', 'src', 'assembly', file)), path.join('host', 'src', 'test-support', 'provider-share-entry-fixture.ts')]);
  for (const file of typeOnly) {
    assert.deepEqual(sources.find(source => source.file === file)!.text.split(/\r?\n/).filter(line => eventUsers.test(line)),
      ["import type { HostProviderShareEvents } from './provider-share-events.js';"], file);
  }
  const adapters = path.join('desktop', 'src', 'main', 'host-window-adapters');
  const desktopCores = ['providerShareWindowPushCore.ts', 'providerShareRosterSaveCore.ts', 'providerShareWindowDispatchCore.ts',
    'providerShareHostProxyCore.ts', 'providerShareCutoverCore.ts'].map(file => path.join(adapters, file));
  const desktopBindings = ['providerShareHostProxy.desktop.ts', 'providerShareCutover.desktop.ts'].map(file => path.join(adapters, file));
  const bootstrap = path.join('desktop', 'src', 'main', 'bootstrap-electron.ts');
  const desktopHalf = /providerShare(?:RosterSave|WindowPush|WindowDispatch|HostProxy|Cutover)(?:Core|\.desktop)|saveProviderShareRoster|createProviderShareWindow(?:Push|Dispatch)|createProviderShare(?:HostProxy|Cutover|DesktopCutover)/;
  assert.deepEqual(outside(desktopHalf, [...desktopCores, ...desktopBindings, bootstrap, ...hostShells]),
    [path.join('host', 'src', 'test-support', 'provider-share-desktop.ts')]);
  assert.ok(users(desktopHalf).includes(bootstrap));
  const entry = sources.find(source => source.file === bootstrap)!.text;
  assert.equal(entry.match(/createProviderShareDesktopCutover\(/g)?.length, 1);
  assert.doesNotMatch(entry, /providerShare(?:RosterSave|WindowPush|WindowDispatch|HostProxy|Cutover)Core|saveProviderShareRoster|createProviderShareWindow(?:Push|Dispatch)|createProviderShareHostProxy/);
  const built = entry.indexOf('const providerShare = createProviderShareDesktopCutover(');
  assert.ok(built > 0 && built < entry.indexOf('const hostClientIpcInstalled = hostClientMode && installHostClientMode();'));
  for (const file of [...hostShells, ...desktopCores]) {
    const text = sources.find(source => source.file === file)!.text;
    assert.doesNotMatch(text, /set(?:Interval|Timeout)\(|hostIpcEntries|ipcMain|from 'electron'/, file);
  }
});
