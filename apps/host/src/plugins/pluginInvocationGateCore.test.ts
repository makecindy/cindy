import assert from 'node:assert/strict';
import test from 'node:test';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { HOST_PLUGIN_INVOCATION_NOTES, hostPluginInvocationRefusal } from './pluginInvocationGateCore.js';
import {
  createHostPluginInvocationLedger, createHostPluginInvocationSlot, HOST_PLUGIN_INVOCATION_LEDGER_NOTES,
  type HostPluginInvocationRuntimeCarrier, type HostPluginInvocationTarget,
} from './pluginInvocationLedgerCore.js';
import { HOST_PLUGIN_INVOCATION_USAGE_NOTES } from './pluginInvocationUsageCore.js';

test('only a send that carries an invocationId is refused, and nothing else consults authorization', () => {
  let asked = 0;
  const authorized = () => { asked++; return true; };
  for (const request of [
    null, undefined, 'send', 42, {}, { kind: 'send' }, { kind: 'send', invocationId: undefined },
    { kind: 'get', invocationId: 'invocation-1' }, { kind: 'cancel', invocationId: 'invocation-1' },
    { kind: 'capabilities', invocationId: 'invocation-1' }, { kind: 'getRun', invocationId: 'invocation-1' },
  ]) assert.equal(hostPluginInvocationRefusal(request, authorized), null, JSON.stringify(request));
  assert.equal(asked, 0);
});

test('every invocationId shape is refused alike, and only a currently authorized plugin learns the capability is unsupported', () => {
  for (const invocationId of ['invocation-1', 'plugin-target:forged', '', ' ', 'x'.repeat(200), 0, false, null, { id: 'x' }, ['x']]) {
    const request = { kind: 'send', invocationId };
    let asked = 0;
    assert.equal(hostPluginInvocationRefusal(request, () => { asked++; return true; }), 'UNSUPPORTED_CAPABILITY');
    assert.equal(hostPluginInvocationRefusal(request, () => { asked++; return false; }), 'PERMISSION_DENIED');
    assert.equal(hostPluginInvocationRefusal(request, () => { asked++; throw new Error('revoked'); }), 'PERMISSION_DENIED');
    assert.equal(asked, 3, JSON.stringify(invocationId));
  }
});

test('an attached carrier lets every send through to the shared prepare path without consulting authorization here', () => {
  let asked = 0;
  for (const request of [{ kind: 'send', invocationId: 'invocation-1' }, { kind: 'send', invocationId: 42 }, { kind: 'send' }, null]) {
    assert.equal(hostPluginInvocationRefusal(request, () => { asked++; return false; }, true), null, JSON.stringify(request));
  }
  assert.equal(asked, 0);
});

test('the refusal, ledger and usage keep a written reason for every boundary', () => {
  for (const notes of [HOST_PLUGIN_INVOCATION_NOTES, HOST_PLUGIN_INVOCATION_LEDGER_NOTES, HOST_PLUGIN_INVOCATION_USAGE_NOTES]) {
    for (const note of Object.values(notes)) assert.ok(note.trim().length > 0);
  }
  assert.ok(HOST_PLUGIN_INVOCATION_NOTES.carrier && HOST_PLUGIN_INVOCATION_NOTES.boundary);
});

function ghostOf(id: string): InstalledGhost {
  return { manifest: { id }, namespace: 'local', dir: `/plugins/${id}`, enabled: true } as unknown as InstalledGhost;
}

function invocationLedger() {
  const alpha = ghostOf('alpha');
  const beta = ghostOf('beta');
  const ids = { alpha: installedGhostStoragePart(alpha), beta: installedGhostStoragePart(beta) };
  const state = {
    stamp: ['owner-a', 1, 'epoch-1', 0] as unknown[] | null,
    revisions: new Map<string, string>([[ids.alpha, 'rev-a'], [ids.beta, 'rev-b']]),
    current: true,
    now: 1_000_000,
    targetReads: 0,
  };
  const events: Array<[string, string, string, string]> = [];
  const observed: string[] = [];
  const ledger = createHostPluginInvocationLedger({
    stamp: () => state.stamp,
    target(pluginId) {
      state.targetReads++;
      const revision = state.revisions.get(pluginId);
      return revision ? { revision, ghost: pluginId === ids.alpha ? alpha : beta } : null;
    },
    observe(pluginId: string, target: HostPluginInvocationTarget, source) {
      observed.push(`${pluginId}:${source.operation ?? '-'}:${target.revision}`);
      return {
        isCurrent: () => state.current,
        accepted: (id, kind) => { events.push([pluginId, id, kind, 'accepted']); },
        settled: (id, outcome) => { events.push([pluginId, id, outcome, 'settled']); },
      };
    },
    now: () => state.now,
  });
  const invalid = (run: () => unknown, label: string) =>
    assert.throws(run, (error: Error & { code?: string }) => error.code === 'INVALID_INVOCATION' && error.message === 'INVALID_INVOCATION', label);
  return { ledger, ids, alpha, beta, state, events, observed, invalid };
}

test('a parent call counts only once accepted, serves tasks.send and targets.send alike and adds no usage of its own', () => {
  const f = invocationLedger();
  const tool = f.ledger.prepareTool(f.alpha, 'call-1', 'echo', 'session-1')!;
  f.invalid(() => f.ledger.prepareInvocation(f.ids.alpha, 'run-1', 'call-1', 'tasks.send', 'task-1'), 'unaccepted parent');
  tool.accepted(Date.now());
  assert.equal(f.ledger.prepareInvocation(f.ids.alpha, 'run-1', 'call-1', 'tasks.send', 'task-1'), 'call-1');
  assert.equal(f.ledger.prepareInvocation(f.ids.alpha, 'note-1', 'call-1', 'targets.send', 'task-1'), 'call-1');
  f.ledger.acceptInvocation(f.ids.alpha, 'call-1');
  tool.settled('succeeded');
  assert.equal(f.ledger.prepareInvocation(f.ids.alpha, 'run-2', 'call-1', 'tasks.send', 'task-1'), 'call-1');
  assert.deepEqual(f.observed, [`${f.ids.alpha}:echo:rev-a`]);
  assert.deepEqual(f.events, [[f.ids.alpha, 'call-1', 'tool', 'accepted'], [f.ids.alpha, 'call-1', 'succeeded', 'settled']]);
  f.invalid(() => f.ledger.prepareInvocation(f.ids.beta, 'run-3', 'call-1', 'tasks.send', 'task-1'), 'another plugin');
  f.invalid(() => f.ledger.prepareInvocation(f.ids.alpha, 'run-3', 'never-issued'), 'unknown parent');
});

test('an unparented send meters one execution once accepted and can itself be a parent', () => {
  const f = invocationLedger();
  assert.equal(f.ledger.prepareInvocation(f.ids.alpha, 'run-1', undefined, 'tasks.send', 'task-1'), 'run-1');
  f.invalid(() => f.ledger.prepareInvocation(f.ids.alpha, 'note-1', 'run-1'), 'unaccepted execution');
  f.ledger.acceptInvocation(f.ids.alpha, 'run-1');
  f.ledger.acceptInvocation(f.ids.alpha, 'run-1');
  f.ledger.acceptInvocation(f.ids.alpha, 'never-issued');
  f.ledger.acceptInvocation(f.ids.beta, 'run-1');
  assert.equal(f.ledger.prepareInvocation(f.ids.alpha, 'note-1', 'run-1', 'targets.send'), 'run-1');
  assert.deepEqual(f.events, [[f.ids.alpha, 'run-1', 'execution', 'accepted']]);
  assert.deepEqual(f.observed, [`${f.ids.alpha}:tasks.send:rev-a`]);
});

test('keeps the authorization id and counts distinct accepted operation ids without granting a new parent', () => {
  const f = invocationLedger();
  f.ledger.prepareTool(f.alpha, 'root', 'echo')!.accepted(Date.now());
  for (let i = 0; i < 100; i++) {
    const run = 'run-' + i;
    assert.equal(f.ledger.prepareInvocation(f.ids.alpha, run, 'root', 'tasks.send'), 'root');
    f.ledger.acceptInvocation(f.ids.alpha, 'root', run);
    f.ledger.acceptInvocation(f.ids.alpha, 'root', run);
  }
  assert.equal(f.events.length, 101);
  assert.equal(new Set(f.events.map(event => event[1])).size, 101);
  f.invalid(() => f.ledger.prepareInvocation(f.ids.alpha, 'new', 'run-0'), 'child is not a parent');
});

test('checks the approved target once per preparation and once per child acceptance', () => {
  const f = invocationLedger();
  f.ledger.prepareTool(f.alpha, 'root', 'echo')!.accepted(Date.now());
  f.state.targetReads = 0;
  for (let i = 0; i < 1000; i++) {
    const run = 'child-' + i;
    f.ledger.prepareInvocation(f.ids.alpha, run, 'root', 'tasks.send');
    f.ledger.acceptInvocation(f.ids.alpha, 'root', run);
    f.ledger.acceptInvocation(f.ids.alpha, 'root', run);
  }
  assert.equal(f.events.length, 1001);
  assert.equal(f.state.targetReads, 2000);
  f.ledger.prepareInvocation(f.ids.alpha, 'stale', 'root', 'tasks.send');
  f.state.revisions.set(f.ids.alpha, 'replacement');
  f.ledger.acceptInvocation(f.ids.alpha, 'root', 'stale');
  assert.equal(f.events.length, 1001);
});

type LedgerFixture = ReturnType<typeof invocationLedger>;

test('owner, write handover, approval, runtime generation, usage currency and expiry each retire a parent for good', () => {
  const cuts: Array<[string, (f: LedgerFixture) => void]> = [
    ['owner generation', f => { f.state.stamp = ['owner-a', 2, 'epoch-1', 0]; }],
    ['owner', f => { f.state.stamp = ['owner-b', 1, 'epoch-1', 0]; }],
    ['db epoch', f => { f.state.stamp = ['owner-a', 1, 'epoch-2', 0]; }],
    ['hold generation', f => { f.state.stamp = ['owner-a', 1, 'epoch-1', 1]; }],
    ['approval', f => { f.state.revisions.set(f.ids.alpha, 'rev-a2'); }],
    ['usage no longer current', f => { f.state.current = false; }],
    ['runtime stopped', f => { f.ledger.runtimeState(f.ids.alpha, 'off'); f.ledger.runtimeState(f.ids.alpha, 'running'); }],
    ['runtime crashed', f => { f.ledger.runtimeState(f.ids.alpha, 'crashed'); }],
    ['expired', f => { f.state.now += 600_000; }],
  ];
  for (const [label, cut] of cuts) {
    const f = invocationLedger();
    f.ledger.prepareTool(f.alpha, 'call-1', 'echo')!.accepted(Date.now());
    f.ledger.prepareTool(f.beta, 'call-b', 'echo')!.accepted(Date.now());
    assert.equal(f.ledger.prepareInvocation(f.ids.alpha, 'run-0', 'call-1'), 'call-1', label);
    cut(f);
    f.invalid(() => f.ledger.prepareInvocation(f.ids.alpha, 'run-1', 'call-1'), label);
    f.invalid(() => f.ledger.prepareInvocation(f.ids.alpha, 'run-2', 'call-1'), `${label} stays retired`);
    if (label.startsWith('runtime')) assert.equal(f.ledger.prepareInvocation(f.ids.beta, 'run-b', 'call-b'), 'call-b', label);
  }
});

test('a parent is refused while writes or the plugin are unavailable and only an unchanged scope brings it back', () => {
  const gaps: Array<[string, (f: LedgerFixture) => void, (f: LedgerFixture) => void]> = [
    ['write lost', f => { f.state.stamp = null; }, f => { f.state.stamp = ['owner-a', 1, 'epoch-1', 0]; }],
    ['plugin unavailable', f => { f.state.revisions.delete(f.ids.alpha); }, f => { f.state.revisions.set(f.ids.alpha, 'rev-a'); }],
  ];
  for (const [label, cut, restore] of gaps) {
    const f = invocationLedger();
    f.ledger.prepareTool(f.alpha, 'call-1', 'echo')!.accepted(Date.now());
    cut(f);
    f.invalid(() => f.ledger.prepareInvocation(f.ids.alpha, 'run-1', 'call-1'), label);
    restore(f);
    assert.equal(f.ledger.prepareInvocation(f.ids.alpha, 'run-2', 'call-1'), 'call-1', label);
  }
});

test('a parent still inside its lifetime survives, and a send while unwritable is neither metered nor parented', () => {
  const f = invocationLedger();
  f.ledger.prepareTool(f.alpha, 'call-1', 'echo')!.accepted(Date.now());
  f.state.now += 599_999;
  assert.equal(f.ledger.prepareInvocation(f.ids.alpha, 'run-1', 'call-1'), 'call-1');
  f.state.stamp = null;
  assert.equal(f.ledger.prepareInvocation(f.ids.alpha, 'run-2', undefined, 'tasks.send'), 'run-2');
  f.ledger.acceptInvocation(f.ids.alpha, 'run-2');
  assert.throws(() => f.ledger.prepareTool(f.alpha, 'call-2', 'echo'), /INVALID_INVOCATION/);
  assert.deepEqual(f.observed, [`${f.ids.alpha}:echo:rev-a`]);
  assert.deepEqual(f.events.length, 1);
});

test('closing the carrier retires every parent and stops metering new sends', () => {
  const f = invocationLedger();
  f.ledger.prepareTool(f.alpha, 'call-1', 'echo')!.accepted(Date.now());
  f.ledger.prepareTool(f.beta, 'call-b', 'echo')!.accepted(Date.now());
  f.ledger.dispose();
  f.invalid(() => f.ledger.prepareInvocation(f.ids.alpha, 'run-1', 'call-1'), 'alpha after close');
  f.invalid(() => f.ledger.prepareInvocation(f.ids.beta, 'run-b', 'call-b'), 'beta after close');
  assert.equal(f.ledger.prepareInvocation(f.ids.alpha, 'run-2', undefined, 'tasks.send'), 'run-2');
  f.ledger.acceptInvocation(f.ids.alpha, 'run-2');
  assert.equal(f.observed.length, 2);
  assert.equal(f.events.length, 2);
});

test('the runtime slot acts as no carrier until one binding, forwards everything after it and closes what it holds', async () => {
  const f = invocationLedger();
  const slot = createHostPluginInvocationSlot();
  assert.equal(slot.carried(), false);
  assert.equal(slot.prepareTool(f.alpha, 'early-call', 'echo'), null);
  assert.equal(slot.prepareInvocation(f.ids.alpha, 'early-run', undefined, 'tasks.send'), 'early-run');
  f.invalid(() => slot.prepareInvocation(f.ids.alpha, 'early-child', 'early-call'), 'parent before binding');
  slot.acceptInvocation(f.ids.alpha, 'early-run');
  slot.runtimeState(f.ids.alpha, 'off');
  assert.deepEqual([f.observed, f.events], [[], []]);

  const closed: string[] = [];
  const carrier = (label: string): HostPluginInvocationRuntimeCarrier => ({ ...f.ledger, async close() { closed.push(label); } });
  assert.equal(slot.bind(carrier('first')), true);
  assert.equal(slot.bind(carrier('second')), false);
  assert.equal(slot.carried(), true);
  slot.prepareTool(f.alpha, 'call-1', 'echo')!.accepted(Date.now());
  assert.equal(slot.prepareInvocation(f.ids.alpha, 'run-1', 'call-1', 'tasks.send'), 'call-1');
  slot.runtimeState(f.ids.alpha, 'off');
  f.invalid(() => slot.prepareInvocation(f.ids.alpha, 'run-2', 'call-1'), 'parent after the runtime stopped');
  await slot.close();
  assert.deepEqual(closed, ['first']);
  assert.equal(slot.bind(carrier('late')), false);
  assert.deepEqual(closed, ['first']);

  const disposed = createHostPluginInvocationSlot();
  disposed.dispose();
  assert.equal(disposed.bind(carrier('after-dispose')), false);
  await disposed.close();
  assert.deepEqual(closed, ['first']);

  const released: string[] = [];
  const held = createHostPluginInvocationSlot();
  assert.equal(held.bind({ ...carrier('held'), dispose: () => released.push('held') }), true);
  held.dispose();
  assert.deepEqual(released, ['held']);
  assert.equal(held.bind(carrier('after-held')), false);
  assert.deepEqual(closed, ['first']);
});
