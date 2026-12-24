import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderGroupSessionRouteRow, ProviderGroupSessionRow } from '../../../../../desktop/src/main/provider-group/sessionGroupCore.js';
import type { ProviderGroupConfig, ProviderGroupMember } from '../../../../../desktop/src/shared/providerGroup.js';
import type { RebalanceDecisionControl, RebalancePreferenceControl } from './accountActions.ts';
import { createProviderGroupHostRebalance, PROVIDER_GROUP_HOST_REBALANCE, type ProviderGroupRebalanceSources } from './rebalanceCore.ts';

const NOW = 1_800_000_000_000, DAY = 86_400_000, MINUTE = 60_000;
const LOCAL: ProviderGroupMember = { key: 'local', kind: 'local', agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false };
const STUDIO: ProviderGroupMember = { key: 'device:studio:anthropic', kind: 'device', agentDeviceId: 'studio', providerId: 'anthropic', limit: 4, weight: 1, paused: false };
const LENT: ProviderGroupMember = { key: 'share:lent:anthropic', kind: 'share', agentDeviceId: 'share:lent', providerId: 'anthropic', limit: 4, weight: 1, paused: false };
const HERE: ProviderGroupMember = { ...STUDIO, key: 'device:here:anthropic', agentDeviceId: 'here' };
const week = (usedPercent: number) => ({ usedPercent, resetAtMs: NOW + DAY, windowMs: 7 * DAY });

function onStudio(h: ReturnType<typeof harness>) {
  h.state.row = { ...h.state.row as ProviderGroupSessionRow, agentDeviceId: 'studio', providerId: 'anthropic' };
  h.state.binding = { providerId: 'anthropic', memberKey: STUDIO.key };
  h.state.usage[STUDIO.key] = 70;
  h.state.candidates = [{ key: LOCAL.key, label: 'Local', quota: week(30) }];
  return h;
}

function harness() {
  const state = {
    now: NOW, live: true, writable: true, moves: true, running: false, eligible: true, stamp: 'gen-1', cooling: null as number | null, resolves: 0,
    usage: { local: 70 } as Record<string, number>,
    health: {} as Record<string, { state?: string; stale?: boolean }>,
    groupIds: ['anthropic'],
    binding: { providerId: 'anthropic', memberKey: 'local' } as { providerId: string; memberKey: string; groupDeviceId?: string | null } | null,
    config: { strategy: 'expiring', autoSwitch: true, members: [LOCAL, STUDIO, LENT] } as ProviderGroupConfig,
    row: { agentKind: 'claude-code', model: 'claude-fable-5-2', providerId: 'anthropic', agentDeviceId: null, remoteHostId: null, sdkSessionId: 'native-1', lastTurnEndedAt: NOW - 10 * MINUTE } as ProviderGroupSessionRouteRow | null,
    prefs: { autoRebalance: false, rebalanceDisabled: false },
    candidates: [{ key: STUDIO.key, label: 'Studio', quota: week(30) }] as { key: string; label: string; quota: ReturnType<typeof week> }[],
    excluded: [] as string[][], writes: [] as string[], patches: [] as string[], warnings: [] as string[],
    onEligible: () => {}, onResolve: () => {}, onWrite: () => {},
  };
  const sources: ProviderGroupRebalanceSources = {
    session: {
      isTurnRunning: () => state.running,
      isEligible: async () => { state.onEligible(); return state.eligible; },
      movesSessions: () => state.moves,
      captureSessionPatch: () => {
        const stamp = state.stamp;
        return (sessionId, patch) => state.patches.push(`${stamp} ${sessionId} ${patch.providerGroupRebalanceEnabled}`);
      },
    },
    runtime: {
      directory: {
        resolveMembers: async (_providerId: string, config: ProviderGroupConfig) => {
          state.resolves += 1;
          state.onResolve();
          return config.members.map(member => ({
            member, label: member.key, state: state.health[member.key]?.state ?? 'ok',
            ...(state.health[member.key]?.stale ? { providerContinuity: { stale: true } } : {}),
            claudeUsage: member.key in state.usage ? { updatedAt: NOW, fiveHour: null, sevenDay: { utilization: state.usage[member.key], resetsAt: (NOW + DAY) / 1000 } } : null,
          }));
        },
      } as never,
      router: {
        coolingUntil: () => state.cooling,
        rebalanceCandidates: (input: { exclude: ReadonlySet<string> }) => {
          state.excluded.push([...input.exclude].sort());
          return state.candidates.filter(candidate => !input.exclude.has(candidate.key));
        },
      } as never,
    },
    locator: { resolveImplicitProvider: async () => 'anthropic', localDeviceId: () => 'here' },
    readBinding: () => state.binding,
    readGroup: providerId => (state.groupIds.includes(providerId) ? state.config : null),
    readSessionRow: async () => state.row,
    readPrefs: () => ({ ...state.prefs }),
    live: () => state.live,
    now: () => state.now,
    warn: code => { state.warnings.push(code); },
  };
  const base = {
    signal: new AbortController().signal, canWrite: () => state.live, assertDelivery() {}, markCommitted() {},
    assertWritable() { if (!state.live || !state.writable) throw new Error('[PRECONDITION_FAILED] Host provider group writer retired'); },
  };
  const decide = (fails = false): RebalanceDecisionControl => ({
    ...base,
    writeAutoRebalance: async () => { state.onWrite(); if (fails) throw new Error('disk full'); state.writes.push('auto'); },
  });
  const prefer = (): RebalancePreferenceControl => ({
    ...base,
    writeEnabled: async () => { state.onWrite(); state.writes.push('enabled'); },
  });
  return { state, rebalance: createProviderGroupHostRebalance(sources), decide, prefer };
}

test('a cold session with quota to spare elsewhere is offered a move: automatic between the user’s own computers, asked when a lent computer is involved', async () => {
  const h = harness();
  assert.deepEqual(await h.rebalance.suggestion('s1'), { kind: 'auto', memberKey: STUDIO.key, label: 'Studio', quota: week(30) });
  assert.deepEqual(h.state.excluded, [['local']]);
  h.state.candidates = [{ key: LENT.key, label: 'Lent', quota: week(30) }];
  assert.equal((await h.rebalance.suggestion('s1'))?.kind, 'ask');
  h.state.prefs.autoRebalance = true;
  assert.equal((await h.rebalance.suggestion('s1'))?.kind, 'auto');

  const elsewhere = onStudio(harness());
  assert.deepEqual(await elsewhere.rebalance.suggestion('s1'), { kind: 'auto', memberKey: LOCAL.key, label: 'Local', quota: week(30) });
  const pausedHere = harness();
  pausedHere.state.config = { ...pausedHere.state.config, members: [{ ...LOCAL, paused: true }, STUDIO, LENT] };
  assert.equal((await pausedHere.rebalance.suggestion('s1'))?.memberKey, STUDIO.key);
});

test('no move is offered while the turn cannot move, the session is busy, warm or opted out, or the current member is not a healthy local choice', async () => {
  const refusals: [string, (h: ReturnType<typeof harness>) => void][] = [
    ['Host cannot move sessions yet', h => { h.state.moves = false; }],
    ['a turn is running', h => { h.state.running = true; }],
    ['the session is not eligible to switch', h => { h.state.eligible = false; }],
    ['the user turned balancing off', h => { h.state.prefs.rebalanceDisabled = true; }],
    ['the prompt cache is still warm', h => { h.state.row = { ...h.state.row as ProviderGroupSessionRow, lastTurnEndedAt: NOW - MINUTE }; }],
    ['the group does not spend expiring quota first', h => { h.state.config = { ...h.state.config, strategy: 'weighted' }; }],
    ['the group belongs to another computer', h => {
      h.state.binding = { providerId: 'anthropic', memberKey: HERE.key, groupDeviceId: 'studio' };
      h.state.config = { ...h.state.config, members: [...h.state.config.members, HERE] };
      h.state.usage[HERE.key] = 70;
    }],
    ['the session left the group', h => { h.state.binding = null; }],
    ['the row moved to another member', h => { onStudio(h); h.state.row = { ...h.state.row as ProviderGroupSessionRow, agentDeviceId: null }; }],
    ['the current member on another computer is paused', h => { onStudio(h); h.state.config = { ...h.state.config, members: [LOCAL, { ...STUDIO, paused: true }, LENT] }; }],
    ['the session runs on a lent computer', h => {
      onStudio(h);
      h.state.row = { ...h.state.row as ProviderGroupSessionRow, agentDeviceId: 'share:lent' };
      h.state.binding = { providerId: 'anthropic', memberKey: LENT.key };
      h.state.usage[LENT.key] = 70;
    }],
    ['the current member cannot be reached', h => { h.state.health.local = { state: 'offline' }; }],
    ['the current member answers from a stale provider', h => { h.state.health.local = { stale: true }; }],
    ['balancing is turned off while the members are read', h => { h.state.onResolve = () => { h.state.prefs.rebalanceDisabled = true; }; }],
    ['the session runs on a remote host', h => { h.state.row = { ...h.state.row!, remoteHostId: 'remote' }; }],
    ['the row has no model', h => { h.state.row = { ...h.state.row!, model: null }; }],
    ['the current member is cooling', h => { h.state.cooling = NOW + MINUTE; }],
    ['the current member is out of quota', h => { h.state.usage.local = 100; }],
    ['no candidate is clearly better', h => { h.state.candidates = [{ key: STUDIO.key, label: 'Studio', quota: week(65) }]; }],
  ];
  for (const [name, arrange] of refusals) {
    const h = harness();
    arrange(h);
    assert.equal(await h.rebalance.suggestion('s1'), null, name);
  }
  const optedOut = harness();
  optedOut.state.prefs.rebalanceDisabled = true;
  assert.equal(await optedOut.rebalance.suggestion('s1'), null);
  assert.equal(optedOut.state.resolves, 0);
  const plugin = harness();
  plugin.state.binding = { providerId: 'acp-plugin:demo-plugin:codex', memberKey: 'local' };
  await assert.rejects(plugin.rebalance.suggestion('s1'), /UNSUPPORTED_CAPABILITY/);
});

test('a member whose move failed is left out for the backoff window and offered again after it', async () => {
  const h = harness();
  h.rebalance.failed('anthropic', STUDIO.key);
  assert.equal(await h.rebalance.suggestion('s1'), null);
  assert.deepEqual(h.state.excluded.at(-1), ['device:studio:anthropic', 'local']);
  const later = harness();
  later.state.now = NOW - PROVIDER_GROUP_HOST_REBALANCE.backoffMs + 1;
  later.rebalance.failed('anthropic', STUDIO.key);
  later.state.now = NOW;
  assert.equal(await later.rebalance.suggestion('s1'), null);
  later.state.now = NOW + 1;
  assert.equal((await later.rebalance.suggestion('s1'))?.memberKey, STUDIO.key);
  assert.deepEqual(later.state.excluded, [['device:studio:anthropic', 'local'], ['local']]);
});

test('an accepted decision is taken once by the message that carries it and lapses after two minutes', async () => {
  const h = harness();
  assert.equal(await h.rebalance.decision('s1', STUDIO.key, false, 'm1', h.decide()), true);
  assert.equal(h.rebalance.take('s1', 'm2'), null);
  assert.equal(h.rebalance.take('s1', undefined), null);
  assert.equal(h.rebalance.take('s1', 'm1'), STUDIO.key);
  assert.equal(h.rebalance.take('s1', 'm1'), null);
  assert.equal(await h.rebalance.decision('s1', STUDIO.key, false, 'm3', h.decide()), true);
  h.state.now = NOW + PROVIDER_GROUP_HOST_REBALANCE.acceptTtlMs + 1;
  assert.equal(h.rebalance.take('s1', 'm3'), null);
  assert.deepEqual(h.state.writes, []);
});

test('a decision is refused without being recorded when it cannot be acted on', async () => {
  const refusals: [string, (h: ReturnType<typeof harness>) => void, string | undefined, string][] = [
    ['Host cannot move sessions yet', h => { h.state.moves = false; }, 'm1', STUDIO.key],
    ['balancing is off', h => { h.state.prefs.rebalanceDisabled = true; }, 'm1', STUDIO.key],
    ['no message id', () => {}, undefined, STUDIO.key],
    ['a malformed message id', () => {}, 'bad id', STUDIO.key],
    ['a member outside the group', () => {}, 'm1', 'device:gone:anthropic'],
    ['the session left the group', h => { h.state.binding = null; }, 'm1', STUDIO.key],
    ['the group belongs to another computer', h => { h.state.binding = { ...h.state.binding!, groupDeviceId: 'studio' }; }, 'm1', STUDIO.key],
    ['a plugin group', h => { h.state.binding = { providerId: 'acp-plugin:demo-plugin:codex', memberKey: 'local' }; h.state.groupIds.push('acp-plugin:demo-plugin:codex'); }, 'm1', STUDIO.key],
  ];
  for (const [name, arrange, clientId, memberKey] of refusals) {
    const h = harness();
    arrange(h);
    assert.equal(await h.rebalance.decision('s1', memberKey, true, clientId, h.decide()), false, name);
    h.state.moves = true;
    h.state.prefs.rebalanceDisabled = false;
    assert.equal(h.rebalance.take('s1', clientId), null, name);
    assert.deepEqual(h.state.writes, [], name);
  }
  const lost = harness();
  lost.state.writable = false;
  await assert.rejects(lost.rebalance.decision('s1', STUDIO.key, true, 'm1', lost.decide()), /PRECONDITION_FAILED/);
  lost.state.writable = true;
  assert.equal(lost.rebalance.take('s1', 'm1'), null);
  assert.deepEqual(lost.state.writes, []);
});

test('remembering writes the automatic choice, and a failed write is logged by code while the decision still stands', async () => {
  const h = harness();
  assert.equal(await h.rebalance.decision('s1', STUDIO.key, true, 'm1', h.decide()), true);
  assert.deepEqual(h.state.writes, ['auto']);
  assert.equal(await h.rebalance.decision('s1', STUDIO.key, true, 'm2', h.decide(true)), true);
  assert.deepEqual(h.state.warnings, ['PROVIDER_GROUP_REBALANCE_REMEMBER_FAILED']);
  assert.equal(h.rebalance.take('s1', 'm2'), STUDIO.key);
});

test('turning balancing on or off writes the preference, drops pending decisions and publishes the patch under the scope captured before the write', async () => {
  const h = harness();
  assert.equal(await h.rebalance.decision('s1', STUDIO.key, false, 'm1', h.decide()), true);
  h.state.onWrite = () => { h.state.stamp = 'gen-2'; };
  assert.equal(await h.rebalance.preference('s1', false, h.prefer()), true);
  assert.deepEqual(h.state.writes, ['enabled']);
  assert.deepEqual(h.state.patches, ['gen-1 s1 false']);
  assert.equal(h.rebalance.take('s1', 'm1'), null);

  const refusals: [string, (h: ReturnType<typeof harness>) => void, string][] = [
    ['a malformed session id', () => {}, 'bad id'],
    ['the session left the group', h => { h.state.binding = null; }, 's1'],
    ['the group is gone', h => { h.state.binding = { providerId: 'other', memberKey: 'local' }; }, 's1'],
    ['no session row', h => { h.state.row = null; }, 's1'],
    ['a plugin row', h => { h.state.row = { agentKind: 'acp', providerId: 'plugin', agentDeviceId: null, model: null, remoteHostId: null, sdkSessionId: null }; }, 's1'],
    ['a remote host row', h => { h.state.row = { ...h.state.row!, remoteHostId: 'remote' } as ProviderGroupSessionRouteRow; }, 's1'],
    ['a row outside the group', h => { h.state.row = { ...h.state.row!, agentDeviceId: 'elsewhere', providerId: 'anthropic' } as ProviderGroupSessionRouteRow; }, 's1'],
  ];
  for (const [name, arrange, sessionId] of refusals) {
    const r = harness();
    arrange(r);
    assert.equal(await r.rebalance.preference(sessionId, false, r.prefer()), false, name);
    assert.deepEqual([r.state.writes, r.state.patches], [[], []], name);
  }

  const remote = harness();
  remote.state.binding = { providerId: 'anthropic', memberKey: 'device:here:anthropic', groupDeviceId: 'studio' };
  remote.state.config = { ...remote.state.config, members: [...remote.state.config.members, { ...STUDIO, key: 'device:here:anthropic', agentDeviceId: 'here' }] };
  assert.equal(await remote.rebalance.preference('s1', true, remote.prefer()), true);
  assert.deepEqual(remote.state.patches, ['gen-1 s1 true']);
});

test('once the owner retires, even mid-call, every entry point refuses and nothing is recorded, written or published', async () => {
  const h = harness();
  h.state.live = false;
  await assert.rejects(h.rebalance.suggestion('s1'), /PRECONDITION_FAILED/);
  await assert.rejects(h.rebalance.decision('s1', STUDIO.key, true, 'm1', h.decide()), /PRECONDITION_FAILED/);
  await assert.rejects(h.rebalance.preference('s1', false, h.prefer()), /PRECONDITION_FAILED/);
  assert.throws(() => h.rebalance.take('s1', 'm1'), /PRECONDITION_FAILED/);
  assert.throws(() => h.rebalance.failed('anthropic', STUDIO.key), /PRECONDITION_FAILED/);

  const during = harness();
  during.state.onEligible = () => { during.state.live = false; };
  await assert.rejects(during.rebalance.suggestion('s1'), /PRECONDITION_FAILED/);
  assert.deepEqual(during.state.excluded, []);

  const writing = harness();
  writing.state.onWrite = () => { writing.state.live = false; };
  await assert.rejects(writing.rebalance.preference('s1', false, writing.prefer()), /PRECONDITION_FAILED/);
  assert.deepEqual(writing.state.patches, []);

  const remembering = harness();
  remembering.state.onWrite = () => { remembering.state.live = false; };
  await assert.rejects(remembering.rebalance.decision('s1', STUDIO.key, true, 'm1', remembering.decide(true)), /PRECONDITION_FAILED/);
  assert.deepEqual(remembering.state.warnings, []);
});
