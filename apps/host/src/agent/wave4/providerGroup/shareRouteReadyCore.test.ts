import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderGroupShareGrant } from './shareHandoffCore.js';
import { createProviderGroupShareRouteReady, PROVIDER_GROUP_SHARE_ROUTE_READY_NOTES, type ShareRouteReadyPorts, type ShareRouteSession } from './shareRouteReadyCore.js';

const TARGET = Object.freeze({ memberKey: 'share:a:anthropic', providerId: 'anthropic', agentDeviceId: 'share:a', shareId: 'a' });

function fixture() {
  const state = {
    scope: 'cloud:owner:1' as string | null, held: false, generation: 1, epoch: 1, shared: true, start: true as unknown,
    row: { status: 'active', agentDeviceId: null, remoteHostId: null, sdkSessionId: null } as ShareRouteSession | null,
    grant: null as (Omit<ProviderGroupShareGrant, 'assertCurrent'> & { live?: boolean }) | null,
    reads: 0, asked: [] as unknown[], onStart: () => {}, onRead: (_nth: number) => {},
  };
  const ports: ShareRouteReadyPorts = {
    scope: () => state.scope, held: () => state.held, holdGeneration: () => state.generation,
    readSession: () => { state.onRead(++state.reads); return state.row && { ...state.row }; },
    captureAccess(shareId) {
      if (!state.shared || shareId !== 'a') throw new Error('[ACCESS_REVOKED] shared computer unavailable');
      const epoch = state.epoch;
      return { assertCurrent() { if (state.epoch !== epoch || !state.shared) throw new Error('[ACCESS_REVOKED] shared computer changed'); } };
    },
    authorization: () => state.grant && { ...state.grant, assertCurrent() { if (state.grant?.live === false) throw new Error('grant ended'); } },
    canStartShare(target, sessionId) { state.asked.push([target.agentDeviceId, sessionId]); state.onStart(); return state.start as boolean; },
  };
  const ready = createProviderGroupShareRouteReady(ports);
  const grant = (over: Partial<ProviderGroupShareGrant> = {}) => {
    state.grant = { shareId: 'a', sessionId: 's1', memberKey: TARGET.memberKey, executorDeviceId: 'exec-1', phase: 'granted', expiresAt: 1, nativeSessionId: null, ...over };
  };
  return { state, ports, ready, grant, before: () => ready(TARGET, 's1', null), after: (device = 'exec-1') => ready(TARGET, 's1', device) };
}

const history = { status: 'active', agentDeviceId: 'share:a', remoteHostId: null, sdkSessionId: 'native-1' };

test('before the pick a session is ready only when it can start there and its history, if any, is already on this share', () => {
  assert.match(PROVIDER_GROUP_SHARE_ROUTE_READY_NOTES.start, /canStartShare/);
  const f = fixture();
  assert.equal(f.before(), true);
  assert.deepEqual(f.state.asked, [['share:a', 's1']]);
  const rows: [string, Partial<ShareRouteSession> | null, boolean][] = [
    ['new and on another computer', { agentDeviceId: 'mini' }, true],
    ['a pending native id is no history', { sdkSessionId: '<pending>' }, true],
    ['a failed native id is no history', { sdkSessionId: '<failed>' }, true],
    ['an empty native id is no history', { sdkSessionId: '' }, true],
    ['history on this share', { sdkSessionId: 'native-1', agentDeviceId: 'share:a' }, true],
    ['history here', { sdkSessionId: 'native-1' }, false],
    ['history on another computer', { sdkSessionId: 'native-1', agentDeviceId: 'mini' }, false],
    ['history on another share', { sdkSessionId: 'native-1', agentDeviceId: 'share:b' }, false],
    ['a remote host session', { remoteHostId: 'ssh-1' }, false],
    ['an archived session', { status: 'archived' }, false],
    ['a deleted session', { status: 'deleted' }, false],
    ['no session row', null, false],
  ];
  for (const [name, row, expected] of rows) {
    const g = fixture();
    g.state.row = row && { ...g.state.row!, ...row };
    assert.equal(g.before(), expected, name);
  }
});

test('no starter, a starter that refuses, throws or answers anything but true, a held profile, no owner, no share or a mismatched target is never ready', () => {
  const cases: Record<string, (f: ReturnType<typeof fixture>) => void> = {
    refuses: f => { f.state.start = false; },
    'answers a truthy value': f => { f.state.start = 'yes'; },
    'answers a promise': f => { f.state.start = Promise.resolve(true); },
    throws: f => { f.state.onStart = () => { throw new Error('not built'); }; },
    held: f => { f.state.held = true; },
    'no owner': f => { f.state.scope = null; },
    'no share': f => { f.state.shared = false; },
    'unreadable session': f => { f.state.onRead = () => { throw new Error('DbClient not ready'); }; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const f = fixture();
    change(f);
    assert.equal(f.before(), false, name);
  }
  const f = fixture();
  assert.equal(createProviderGroupShareRouteReady({ ...f.ports, canStartShare: undefined })(TARGET, 's1', null), false);
  assert.equal(f.ready({ ...TARGET, shareId: 'b' }, 's1', null), false);
  assert.equal(f.ready({ ...TARGET, agentDeviceId: 'mini' }, 's1', null), false);
});

test('anything that changes while the proof is being read makes it false', () => {
  const changes: Record<string, (f: ReturnType<typeof fixture>) => void> = {
    'the account': f => { f.state.scope = 'cloud:other:2'; },
    'the account goes away': f => { f.state.scope = null; },
    'a hold starts': f => { f.state.held = true; },
    'a hold came and went': f => { f.state.generation++; },
    'the share': f => { f.state.epoch++; },
    'the share is gone': f => { f.state.shared = false; },
    'a native id appears': f => { f.state.row = { ...f.state.row!, sdkSessionId: 'native-9' }; },
    'the location': f => { f.state.row = { ...f.state.row!, agentDeviceId: 'mini' }; },
    'the session is archived': f => { f.state.row = { ...f.state.row!, status: 'archived' }; },
    'the session is gone': f => { f.state.row = null; },
  };
  for (const [name, change] of Object.entries(changes)) {
    for (const device of [null, 'exec-1']) {
      const f = fixture();
      f.grant();
      f.state.onStart = () => change(f);
      assert.equal(f.ready(TARGET, 's1', device), false, `${name} ${device}`);
    }
  }
  const late = fixture();
  late.state.onRead = nth => { if (nth === 2) late.state.scope = 'cloud:other:2'; };
  assert.equal(late.before(), false);
});

test('after the grant the authorization must be this one, still current, on the computer the owner gave, and must account for the history', () => {
  const cases: [string, Partial<ProviderGroupShareGrant> | null, ShareRouteSession | null, boolean][] = [
    ['a new session', {}, null, true],
    ['a new session whose id appeared under this grant', {}, history, true],
    ['the history the owner located', { nativeSessionId: 'native-1' }, history, true],
    ['another history', { nativeSessionId: 'native-0' }, history, false],
    ['history nobody declared', { nativeSessionId: undefined }, history, false],
    ['a new session nobody declared', { nativeSessionId: undefined }, null, true],
    ['an id that appeared before the route was written', {}, { ...history, agentDeviceId: null }, false],
    ['no authorization', null, null, false],
    ['a pending one', { phase: 'pending' }, null, false],
    ['another computer', { executorDeviceId: 'exec-2' }, null, false],
    ['another share', { shareId: 'b' }, null, false],
    ['another session', { sessionId: 's2' }, null, false],
    ['another member', { memberKey: 'share:b:anthropic' }, null, false],
  ];
  for (const [name, grant, row, expected] of cases) {
    const f = fixture();
    if (grant) f.grant(grant);
    if (row) f.state.row = row;
    assert.equal(f.after(), expected, name);
  }
  const ended = fixture();
  ended.grant();
  ended.state.grant!.live = false;
  assert.equal(ended.after(), false);
});
