import assert from 'node:assert/strict';
import test from 'node:test';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { PluginUiStateChange } from '../../../desktop/src/shared/pluginUi.js';
import { createHostPluginNativeUi, type PluginNativeUiDocument } from './pluginNativeUiCore.js';

const ghost = (revision: string): InstalledGhost => ({
  dir: '/fixture/ui', enabled: true, approval: { state: 'approved', revision },
  manifest: {
    schemaVersion: 3, id: 'ui', name: 'UI', version: '1.0.0', kind: 'chip', entry: 'main.js', tools: [],
    mcpApps: { host: { contributions: [{ id: 'status', title: 'Status', position: 'statusbar', kind: 'status' }] } },
  },
} as unknown as InstalledGhost);

function fixture() {
  const state = { owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 } as { dataOwnerId: string | null; ownerGeneration: number } | null, ghost: ghost('r1') };
  const demands: unknown[] = [];
  const ui = createHostPluginNativeUi({
    owner: () => state.owner,
    readHostUi: () => undefined,
    ghost: id => id === 'ui' ? state.ghost : undefined,
    deliver: (_id, message) => { demands.push(message.consumers); },
  });
  function document(owner = state.owner!) {
    const abort = new AbortController();
    const sent: Array<{ epoch: string; updates: PluginUiStateChange[] }> = [];
    const doc = { accept: true, current: true };
    const view: PluginNativeUiDocument = {
      key: {}, owner: { ...owner }, signal: abort.signal,
      assertCurrent() { if (!doc.current) throw new Error('MCP_APP_VIEW_UNAVAILABLE'); },
      send(epoch, updates) { if (doc.accept) sent.push({ epoch, updates }); return doc.accept; },
    };
    return Object.assign(doc, { view, sent, abort });
  }
  const flush = () => new Promise(resolve => setImmediate(resolve));
  return { state, ui, demands, document, flush };
}

const status = { instanceId: 'ui', id: 'status', sessionId: null };
const publish = (ui: ReturnType<typeof fixture>['ui'], title: string) => ui.publish('ui', { updates: [{ id: 'status', state: { title } }] });

test('an account switch between publish and flush withholds the pending state from the old document', async () => {
  const f = fixture();
  const a = f.document();
  f.ui.subscribe(a.view, '1', [status]);
  assert.deepEqual(publish(f.ui, 'one'), { ok: true, observed: [true] });
  await f.flush();
  assert.equal(a.sent.length, 1);

  assert.deepEqual(publish(f.ui, 'two'), { ok: true, observed: [true] });
  f.state.owner = { dataOwnerId: 'owner-b', ownerGeneration: 2 };
  await f.flush();
  assert.equal(a.sent.length, 1, 'the queued state is not sent after the account changed');
  assert.deepEqual(publish(f.ui, 'three'), { ok: true, observed: [false] }, 'the old account subscription is no longer observed');
  assert.equal(f.ui.consumers('ui'), undefined);
  assert.throws(() => f.ui.subscribe(a.view, '2', [status]), /MCP_APP_VIEW_UNAVAILABLE/, 'the old account document cannot resubscribe');

  const b = f.document();
  assert.deepEqual(f.ui.subscribe(b.view, '1', [status]), { updates: [] }, 'no retained state crosses accounts');
});

test('a generation bump of the same account retires the subscription even while the document stays connected', async () => {
  const f = fixture();
  const a = f.document();
  f.ui.subscribe(a.view, '1', [status]);
  publish(f.ui, 'one');
  await f.flush();
  f.state.owner = { dataOwnerId: 'owner-a', ownerGeneration: 2 };
  assert.deepEqual(publish(f.ui, 'two'), { ok: true, observed: [false] });
  await f.flush();
  assert.equal(a.sent.length, 1);
  f.state.owner = null;
  assert.equal(f.ui.consumers('ui'), undefined, 'a pending account boundary reports no consumers');
});

test('a temporarily unreachable document keeps its subscription, a retired one is released, and close releases everything', async () => {
  const f = fixture();
  const a = f.document();
  const b = f.document();
  f.ui.subscribe(a.view, '1', [status]);
  f.ui.subscribe(b.view, '1', [status]);
  a.current = false;
  publish(f.ui, 'one');
  await f.flush();
  assert.equal(b.sent.length, 1);
  assert.equal(a.sent.length, 0, 'a document that is not current right now receives nothing');
  a.current = true;
  a.accept = false;
  publish(f.ui, 'two');
  await f.flush();
  assert.equal(a.sent.length, 0, 'a frame the connection could not take is dropped');
  a.accept = true;
  assert.deepEqual(publish(f.ui, 'three'), { ok: true, observed: [true] });
  await f.flush();
  assert.deepEqual(a.sent.map(frame => frame.updates.map(update => update.state)), [[{ title: 'three' }]],
    'transient failures do not tear down the subscription');
  assert.ok(a.sent[0]!.updates[0]!.revision > Date.now(), 'revisions are seeded per Host process so a restarted Host is never older');
  b.abort.abort();
  publish(f.ui, 'four');
  await f.flush();
  assert.equal(b.sent.length, 3, 'a retired document is released');
  const c = f.document();
  f.ui.subscribe(c.view, '1', [status]);
  f.ui.close();
  assert.equal(f.ui.consumers('ui'), undefined);
  assert.throws(() => publish(f.ui, 'closed'), /MCP_APP_VIEW_UNAVAILABLE/);
  assert.throws(() => f.ui.subscribe(f.document().view, '1', [status]), /MCP_APP_INVALID_REQUEST/);
});
