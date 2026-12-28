import { checkDraftAppend } from '../draftAppend.js';
import { parsePluginUiInterests, parsePluginUiUpdates } from '../pluginUiInterests.js';
import { pluginUiInterestKey } from '../../../shared/pluginUi.js';
import { expect, it, vi } from 'vitest';
import { NativePluginUiState } from '../nativeState.js';

function fixture() {
  let owner = 'owner';
  let authority: object | undefined = {};
  const send = vi.fn();
  const demand = vi.fn();
  const state = new NativePluginUiState({ owner: () => owner, authority: () => authority, send, demand });
  return { state, send, demand, revoke: () => { authority = undefined; }, changeOwner: () => { owner = 'next'; } };
}
const interest = { instanceId: 'plugin', id: 'progress', sessionId: 'task-a' };

it('requires the exact reply target and the matching display grant for inline content', () => {
  const access = vi.fn<() => 'read' | 'append' | 'transform'>(() => 'read');
  const state = new NativePluginUiState({ owner: () => 'a', authority: () => entry, send: vi.fn(), demand: vi.fn(),
    messageHost: () => ({ contributions: [{ id: interest.id, tool: 'run', title: 'Notes', position: 'message.actions', messageAccess: access() }] }) });
  const entry = { ...interest, clientId: 'reply' };
  state.subscribe('window', 'one', [entry]);
  const item = { block: '0.0', text: 'Note', position: 'after' as const };
  const message = { version: 'a'.repeat(64), items: [item] };
  const publish = (target?: typeof entry, content = message) => state.publish('plugin', 'progress', target, () => ({ message: content }));
  expect(() => publish(entry)).toThrow('MCP_APP_INVALID_CONTROL_STATE');
  access.mockReturnValue('append');
  expect(() => publish()).toThrow('MCP_APP_INVALID_CONTROL_STATE');
  const replacement = { ...message, items: [{ ...item, position: 'replace' as const }] };
  expect(() => state.publish('plugin', 'progress', entry, () => ({ message: replacement }))).toThrow('MCP_APP_INVALID_CONTROL_STATE');
  expect(publish(entry)).toBe(true);
  expect(state.snapshot('window', entry)?.message).toEqual(message);
  expect(state.snapshot('window', { ...entry, clientId: 'another' })).toBeUndefined();
  access.mockReturnValue('transform');
  expect(state.publish('plugin', 'progress', entry, () => ({ message: replacement }))).toBe(true);
  expect(state.snapshot('window', entry)?.message).toEqual(replacement);
});

it('publishes actual item lists and exposes them only to the current subscribed caller', async () => {
  const f = fixture();
  f.state.subscribe('window-a', 'one', [interest]);
  const items = Array.from({ length: 12 }, (_, index) => ({ id: `item-${index}`, title: `Action ${index}`,
    ...(index === 0 ? { icon: 'sparkles', tool: 'forged', view: 'forged' } : {}) }));
  f.state.publish('plugin', 'progress', { sessionId: 'task-a' }, () => ({ visible: true, items }));
  await Promise.resolve();
  const snapshot = f.state.snapshot('window-a', interest)!;
  expect(snapshot.items).toHaveLength(12);
  expect(snapshot.items?.[0]).toEqual({ id: 'item-0', title: 'Action 0', icon: 'sparkles' });
  expect(f.state.snapshot('window-b', interest)).toBeUndefined();
  expect(f.state.snapshot('window-a', { ...interest, sessionId: 'task-b' })).toBeUndefined();
  expect(() => f.state.publish('plugin', 'progress', undefined, () => ({ items: [items[0], items[0]] })))
    .toThrow('MCP_APP_INVALID_CONTROL_STATE');
  f.revoke();
  expect(f.state.snapshot('window-a', interest)).toBeUndefined();
});

it('does no projection or delivery with no consumers, including after the last release', async () => {
  const f = fixture(), build = vi.fn(() => ({ title: 'Ready' }));
  for (let i = 0; i < 1000; i++) f.state.publish('plugin', 'progress', undefined, build);
  expect(build).not.toHaveBeenCalled(); expect(f.send).not.toHaveBeenCalled();
  f.state.subscribe('window-a', 'one', [interest]);
  f.state.release('window-a');
  for (let i = 0; i < 1000; i++) f.state.publish('plugin', 'progress', undefined, build);
  await Promise.resolve();
  expect(build).not.toHaveBeenCalled(); expect(f.send).not.toHaveBeenCalled();
  expect(f.state.consumers('plugin')).toBeUndefined();
});

it('shares source demand, sends one latest snapshot per window, and targets updates precisely', async () => {
  const f = fixture();
  f.state.subscribe('window-a', 'one', [interest]);
  f.state.subscribe('window-b', 'two', [interest]);
  expect(f.demand).toHaveBeenCalledTimes(1);
  f.state.subscribe('window-c', 'three', [{ ...interest, sessionId: 'task-b' }]);
  const build = vi.fn(() => ({ title: 'Working' }));
  for (let i = 0; i < 100; i++) f.state.publish('plugin', 'progress', { sessionId: 'task-a' }, build);
  await Promise.resolve();
  expect(build).toHaveBeenCalledTimes(100);
  expect(f.send.mock.calls.map(call => call[0])).toEqual(['window-a', 'window-b']);
  expect(f.send.mock.calls[0][2]).toHaveLength(1);
  const snapshot = f.state.subscribe('window-d', 'four', [interest]);
  expect(snapshot[0].state).toEqual({ title: 'Working' });
});

it('drops queued updates from revoked authority, replaced subscriptions, and old owners', async () => {
  for (const boundary of ['authority', 'subscription', 'owner'] as const) {
    const f = fixture(); f.state.subscribe('window-a', 'one', [interest]);
    f.state.publish('plugin', 'progress', undefined, () => ({ title: 'Old' }));
    if (boundary === 'authority') f.revoke();
    if (boundary === 'subscription') { f.state.release('window-a'); f.state.subscribe('window-a', 'two', [interest]); }
    if (boundary === 'owner') f.changeOwner();
    await Promise.resolve();
    expect(f.send).not.toHaveBeenCalled();
  }
});

it('keeps an unchanged consumer snapshot across atomic replacement and discards old-owner state', async () => {
  const f = fixture();
  f.state.subscribe('window-a', 'one', [interest]);
  f.state.publish('plugin', 'progress', undefined, () => ({ title: 'Current' }));
  await Promise.resolve();
  expect(f.state.subscribe('window-a', 'two', [interest])[0]?.state).toEqual({ title: 'Current' });
  expect(f.demand).toHaveBeenCalledTimes(1);
  f.changeOwner();
  expect(f.state.subscribe('window-b', 'three', [interest])).toEqual([]);
  f.revoke();
  expect(f.state.consumers('plugin')).toBeUndefined();
});

it('isolates remote status targets and retires queued and late updates across control loss', async () => {
  const send = vi.fn(), authority = {};
  let online = true;
  const state = new NativePluginUiState({ owner: () => 'owner', authority: () => authority, send, demand: vi.fn(),
    remoteAvailable: () => online });
  const a = { ...interest, deviceId: 'a' }, b = { ...interest, deviceId: 'b' };
  expect(pluginUiInterestKey(interest)).toBe('["plugin","progress","task-a",null]');
  state.subscribe('view', '1', parsePluginUiInterests([interest, a, b]));
  const targets = state.consumers('plugin')!;
  expect(targets).toHaveLength(3);
  const first = targets.find(entry => entry.deviceId === 'a')!;
  const publish = (target: typeof first) => {
    const [update] = parsePluginUiUpdates('plugin', { updates: [{ id: interest.id, target, state: { title: 'A' } }] });
    return state.publish('plugin', update.id, update.target, () => update.state);
  };
  state.publish('plugin', 'progress', undefined, () => ({ title: 'Local' }));
  expect(state.snapshot('view', a)).toBeUndefined();
  expect(publish(first)).toBe(true);
  expect(state.snapshot('view', a)?.title).toBe('A');
  expect(state.snapshot('view', b)).toBeUndefined();
  online = false;
  state.refreshRemote();
  await Promise.resolve();
  expect(state.snapshot('view', a)).toBeUndefined();
  expect(state.consumers('plugin')).toEqual([interest]);
  expect(send.mock.calls.flatMap(call => call[2])).toContainEqual(expect.objectContaining({ key: pluginUiInterestKey(a), state: { visible: false } }));
  expect(JSON.stringify(send.mock.calls)).not.toContain('"title":"A"');
  expect(publish(first)).toBe(false);
  online = true;
  state.refreshRemote();
  expect(publish(first)).toBe(false);
  expect(publish(state.consumers('plugin')!.find(entry => entry.deviceId === 'a')!)).toBe(true);
  expect(state.snapshot('view', interest)?.title).toBe('Local');
});

it('rejects malformed remote targets without downgrading them to local subscriptions', () => {
  for (const deviceId of ['', null, 5, 'x'.repeat(129)]) {
    expect(() => parsePluginUiInterests([{ ...interest, deviceId }])).toThrow();
  }
  expect(() => parsePluginUiInterests([{ ...interest, sessionId: null, deviceId: 'a' }])).toThrow();
  const f = fixture();
  f.state.subscribe('view', '1', [{ ...interest, deviceId: 'a' }]);
  expect(f.state.consumers('plugin')).toBeUndefined();
});

it('withdraws revoked plugin demand from all windows and renews the target on approval', () => {
  let approval: object | undefined = {};
  const demand = vi.fn(), send = vi.fn();
  const state = new NativePluginUiState({ owner: () => 'owner', authority: () => approval, send, demand,
    remoteAvailable: () => true });
  const a = { ...interest, deviceId: 'a' };
  expect(state.subscribe('first', '1', [a])).toEqual([expect.objectContaining({ state: {} })]);
  state.subscribe('second', '2', [a]);
  const old = state.consumers('plugin')![0];
  approval = undefined;
  state.refreshRemote();
  expect(demand.mock.calls.slice(1)).toEqual([['plugin', []]]);
  expect(send.mock.calls.map(call => call[0])).toEqual(['first', 'second']);
  approval = {};
  state.refreshRemote();
  expect(state.publish('plugin', 'progress', old, () => ({ title: 'Old' }))).toBe(false);
  const restored = state.consumers('plugin')![0];
  approval = {};
  state.refreshRemote();
  expect(state.publish('plugin', 'progress', restored, () => ({ title: 'Old' }))).toBe(false);
});

it('validates an entire draft item batch before replacing the last valid snapshot', async () => {
  const send = vi.fn();
  const authority = {};
  const state = new NativePluginUiState({ owner: () => 'owner', authority: () => authority, send, demand: vi.fn(),
    messageHost: () => ({ capabilities: ['draft'], contributions: [{ id: interest.id, title: 'Phrases',
      position: 'composer.header', composerAction: 'append-text', dynamicItems: true }] }) });
  state.subscribe('window', 'one', [interest]);
  const items = Array.from({ length: 512 }, (_, i) => ({ id: String(i), title: 'Item', appendText: '文'.repeat(128) }));
  const publish = (values: typeof items) => state.publishBatch('plugin', [{ id: interest.id, state: { items: values } }]);
  expect(publish(items)).toEqual([true]);
  await Promise.resolve();
  expect(send.mock.calls[0][2][0].state.items).toEqual(items);
  for (const bad of [[...items, { ...items[0], id: 'more' }], [...items.slice(1), items[1]],
    [...items.slice(1), { ...items[0], appendText: '' }], [...items.slice(1), { ...items[0], appendText: '文'.repeat(129) }]])
    expect(() => publish(bad)).toThrow('MCP_APP_INVALID_CONTROL_STATE');
  expect(() => state.publishBatch('plugin', [{ id: interest.id, state: { items: [] } },
    { id: interest.id, state: { items: [{ id: 'missing', title: 'Missing' }] } }])).toThrow('MCP_APP_INVALID_CONTROL_STATE');
  await Promise.resolve();
  expect(send).toHaveBeenCalledTimes(1);
});

it('distinguishes an active unpublished draft control from a missing or replaced authority', () => {
  const original = {};
  let authority = original;
  const state = new NativePluginUiState({ owner: () => 'owner', authority: () => authority, send: vi.fn(), demand: vi.fn(),
    staticDraftAppend: () => true });
  expect(state.draftSnapshot('window', interest, authority)).toBeUndefined();
  expect(state.subscribe('window', 'one', [interest])).toEqual([{ key: pluginUiInterestKey(interest), revision: 0, state: {} }]);
  expect(state.draftSnapshot('window', interest, authority)).toBeNull();
  expect(state.draftSnapshot('other', interest, authority)).toBeUndefined();
  state.publish('plugin', 'progress', interest, () => ({ disabled: true }));
  expect(state.draftSnapshot('window', interest, authority)).toMatchObject({ revision: 1, state: { disabled: true } });
  authority = {};
  expect(state.draftSnapshot('window', interest, original)).toBeUndefined();
  expect(state.draftSnapshot('window', interest, authority)).toBeUndefined();
  state.subscribe('window', 'two', [interest]);
  expect(state.draftSnapshot('window', interest, authority)).toBeNull();
});

it('drops a previous installation snapshot while two windows resubscribe to a static draft action', () => {
  const next = {
    ghost: { approval: { state: 'approved', revision: 'new' } },
    readCurrentHost: () => ({ capabilities: ['draft'], contributions: [{
      id: interest.id, position: 'composer.header', title: 'Append', composerAction: 'append-text' as const, appendText: 'Hello',
    }] }),
  };
  let authority: object = {};
  const state = new NativePluginUiState({ owner: () => 'owner', authority: () => authority,
    staticDraftAppend: () => authority === next, send: vi.fn(), demand: vi.fn() });
  const ownerStamp = { dataOwnerId: 'owner', ownerGeneration: 1 };
  const check = (caller: string) => checkDraftAppend([{ op: 'check-draft-append-v1', ownerStamp,
    instanceId: interest.instanceId, sessionId: interest.sessionId, contributionId: interest.id,
    approvalRevision: 'new', stateRevision: null }], caller, ownerStamp, () => next, state);
  for (const caller of ['first', 'second']) state.subscribe(caller, 'old', [interest]);
  state.publish('plugin', 'progress', interest, () => ({ disabled: true }));
  authority = next;
  const initial = [{ key: pluginUiInterestKey(interest), revision: 0, state: {} }];
  expect(state.subscribe('first', 'new', [interest])).toEqual(initial);
  expect(check('second').ok).toBe(false);
  expect(state.subscribe('second', 'new', [interest])).toEqual(initial);
  for (const caller of ['first', 'second']) {
    expect(state.draftSnapshot(caller, interest, next)).toBeNull();
    expect(check(caller)).toMatchObject({ ok: true, text: 'Hello' });
  }
  state.publish('plugin', 'progress', interest, () => ({ disabled: true }));
  expect(state.subscribe('first', 'again', [interest])).toMatchObject([{ state: { disabled: true } }]);
  expect(check('second').ok).toBe(false);
});
