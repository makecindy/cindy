import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';

import {
  REGIONAL_PUSH_CHANNELS,
  createRegionalPushDelivery,
  type RegionalPushDocumentTarget,
  type RegionalPushOwner,
} from '../regionalPushDelivery';

class FakeFrame {
  readonly sent: { channel: string; payload: unknown }[] = [];
  detached = false;
  destroyed = false;
  failing = false;
  isDestroyed() { return this.destroyed; }
  send(channel: string, payload: unknown) {
    if (this.failing) throw new Error('Render frame was disposed');
    this.sent.push({ channel, payload });
  }
}

class FakeContents extends EventEmitter {
  readonly id: number;
  readonly mainFrame = new FakeFrame();
  readonly embedded = new FakeFrame();
  navigations = 0;
  destroyed = false;
  constructor(id: number) { super(); this.id = id; }
  isDestroyed() { return this.destroyed; }
  navigate() { this.navigations += 1; this.emit('did-start-navigation'); }
  destroy() { this.destroyed = true; this.emit('destroyed'); }
}

function target(contents: FakeContents, frame: FakeFrame = contents.mainFrame): RegionalPushDocumentTarget {
  return {
    contents,
    frame,
    pageGeneration: () => contents.navigations,
    watchGone(onGone) {
      contents.on('did-start-navigation', onGone);
      contents.on('destroyed', onGone);
      return () => {
        contents.off('did-start-navigation', onGone);
        contents.off('destroyed', onGone);
      };
    },
  };
}

function setup() {
  const state = { owner: { dataOwnerId: 'acct-a', ownerGeneration: 4 } as RegionalPushOwner | null, boundary: false };
  const delivery = createRegionalPushDelivery({ owner: () => state.owner, boundaryPending: () => state.boundary });
  const stamp = () => ({ ...state.owner! });
  const frame = (document: string, channel = 'wecomBot:registration-status', payload: unknown = { status: 'pending', runId: 2 }) => ({
    type: 'plugin_push', channel, payload, document, ownerStamp: stamp(),
  });
  return { state, delivery, stamp, frame };
}

describe('regional IM push delivery to the original document', () => {
  it('forwards the original channel and payload object to the single registered frame only', () => {
    const { delivery, stamp, frame } = setup();
    const connection = {};
    const a = new FakeContents(1);
    const b = new FakeContents(2);
    expect(delivery.register(connection, 'doc-a', stamp(), target(a))).not.toBeNull();
    expect(delivery.register(connection, 'doc-b', stamp(), target(b))).not.toBeNull();
    const payload = { status: 'scanned', runId: 7 };
    expect(delivery.receive(connection, frame('doc-a', 'wecomBot:registration-status', payload))).toBe(true);
    expect(a.mainFrame.sent).toEqual([{ channel: 'wecomBot:registration-status', payload }]);
    expect(a.mainFrame.sent[0]!.payload).toBe(payload);
    expect(b.mainFrame.sent).toEqual([]);
    for (const channel of REGIONAL_PUSH_CHANNELS) expect(delivery.receive(connection, frame('doc-b', channel, { ok: channel }))).toBe(true);
    expect(b.mainFrame.sent.map(entry => entry.channel)).toEqual([...REGIONAL_PUSH_CHANNELS]);
  });

  it('drops frames without a target instead of rebuilding by window id or broadcasting', () => {
    const { delivery, stamp, frame } = setup();
    const connection = {};
    const a = new FakeContents(1);
    delivery.register(connection, 'doc-a', stamp(), target(a));
    expect(delivery.receive(connection, frame('doc-1'))).toBe(false);
    expect(delivery.receive(connection, { ...frame('doc-a'), document: undefined, windowId: 1 })).toBe(false);
    expect(delivery.receive({}, frame('doc-a'))).toBe(false);
    expect(a.mainFrame.sent).toEqual([]);
  });

  it('drops missing, malformed, stale and foreign owner stamps', () => {
    const { delivery, stamp, frame } = setup();
    const connection = {};
    const a = new FakeContents(1);
    delivery.register(connection, 'doc-a', stamp(), target(a));
    const base = frame('doc-a');
    for (const ownerStamp of [undefined, null, 'acct-a', { dataOwnerId: 'acct-a' }, { dataOwnerId: '', ownerGeneration: 4 },
      { dataOwnerId: 'acct-a', ownerGeneration: 3 }, { dataOwnerId: 'acct-b', ownerGeneration: 4 }, { dataOwnerId: 'acct-a', ownerGeneration: 4.5 }]) {
      expect(delivery.receive(connection, { ...base, ownerStamp })).toBe(false);
    }
    expect(a.mainFrame.sent).toEqual([]);
    expect(delivery.receive(connection, base)).toBe(true);
  });

  it('rechecks the live account generation and the switch boundary on every frame', () => {
    const { state, delivery, stamp, frame } = setup();
    const connection = {};
    const a = new FakeContents(1);
    delivery.register(connection, 'doc-a', stamp(), target(a));
    const old = frame('doc-a');
    state.boundary = true;
    expect(delivery.receive(connection, old)).toBe(false);
    state.boundary = false;
    state.owner = { dataOwnerId: 'acct-b', ownerGeneration: 5 };
    expect(delivery.receive(connection, old)).toBe(false);
    expect(delivery.receive(connection, { ...old, ownerStamp: stamp() })).toBe(false);
    state.owner = { dataOwnerId: 'acct-a', ownerGeneration: 6 };
    expect(delivery.receive(connection, old)).toBe(false);
    expect(delivery.receive(connection, { ...old, ownerStamp: stamp() })).toBe(false);
    state.owner = null;
    expect(delivery.receive(connection, old)).toBe(false);
    expect(a.mainFrame.sent).toEqual([]);
  });

  it('retires the target on navigation of the same webContents, including a missed navigation event', () => {
    const { delivery, stamp, frame } = setup();
    const connection = {};
    const a = new FakeContents(1);
    delivery.register(connection, 'doc-a', stamp(), target(a));
    a.navigate();
    expect(delivery.receive(connection, frame('doc-a'))).toBe(false);
    expect(delivery.size()).toBe(0);
    expect(a.listenerCount('did-start-navigation')).toBe(0);
    expect(delivery.register(connection, 'doc-a2', stamp(), target(a))).not.toBeNull();
    expect(delivery.size()).toBe(1);
    a.navigations += 1;
    expect(delivery.receive(connection, frame('doc-a2'))).toBe(false);
    expect(delivery.size()).toBe(0);
    expect(a.mainFrame.sent).toEqual([]);
  });

  it('re-registering on a connection after its last document retired restores size and close cleanup', () => {
    const { delivery, stamp, frame } = setup();
    const connection = {};
    const first = new FakeContents(1);
    const replacement = new FakeContents(2);
    delivery.register(connection, 'doc-first', stamp(), target(first));
    first.navigate();
    expect(delivery.size()).toBe(0);
    expect(delivery.register(connection, 'doc-next', stamp(), target(replacement))).not.toBeNull();
    expect(delivery.size()).toBe(1);
    expect(delivery.receive(connection, frame('doc-next'))).toBe(true);
    expect(replacement.mainFrame.sent).toHaveLength(1);
    delivery.close();
    expect(delivery.size()).toBe(0);
    expect(replacement.listenerCount('did-start-navigation')).toBe(0);
    expect(replacement.listenerCount('destroyed')).toBe(0);
    expect(delivery.receive(connection, frame('doc-next'))).toBe(false);
  });

  it('cleans up open tracking and listeners if watchGone retires synchronously or throws', () => {
    const { delivery, stamp, frame } = setup();
    const connection = {};
    const a = new FakeContents(1);
    let unwatched = 0;
    const syncGone: RegionalPushDocumentTarget = {
      contents: a,
      frame: a.mainFrame,
      pageGeneration: () => a.navigations,
      watchGone(onGone) {
        onGone();
        return () => { unwatched += 1; };
      },
    };
    expect(delivery.register(connection, 'doc-sync', stamp(), syncGone)).toBeNull();
    expect(delivery.size()).toBe(0);
    expect(unwatched).toBe(1);
    expect(delivery.receive(connection, frame('doc-sync'))).toBe(false);
    const throwing: RegionalPushDocumentTarget = {
      contents: a,
      frame: a.mainFrame,
      pageGeneration: () => a.navigations,
      watchGone() { throw new Error('watch failed'); },
    };
    expect(delivery.register(connection, 'doc-throw', stamp(), throwing)).toBeNull();
    expect(delivery.size()).toBe(0);
  });

  it('drops and retires destroyed, detached or failing frames and destroyed webContents', () => {
    const { delivery, stamp, frame } = setup();
    const connection = {};
    const pages = [1, 2, 3, 4].map(id => new FakeContents(id));
    pages.forEach((page, index) => delivery.register(connection, `doc-${index}`, stamp(), target(page)));
    pages[0]!.mainFrame.destroyed = true;
    pages[1]!.mainFrame.detached = true;
    pages[2]!.mainFrame.failing = true;
    pages[3]!.destroy();
    pages.forEach((_, index) => expect(delivery.receive(connection, frame(`doc-${index}`))).toBe(false));
    expect(delivery.size()).toBe(0);
    expect(pages.flatMap(page => page.mainFrame.sent)).toEqual([]);
  });

  it('drops unknown channels, foreign frame types and non-object or array payloads', () => {
    const { delivery, stamp, frame } = setup();
    const connection = {};
    const a = new FakeContents(1);
    delivery.register(connection, 'doc-a', stamp(), target(a));
    for (const value of [
      frame('doc-a', 'wechatBot:authorize'), frame('doc-a', 'wecomBot:registration-begin'), frame('doc-a', 'ghosts:confirm-request'),
      { ...frame('doc-a'), type: 'settings_changed' }, frame('doc-a', 'wecomBot:status-changed', 'text'), frame('doc-a', 'wecomBot:status-changed', null),
      frame('doc-a', 'wechatBot:state-changed', [{ phase: 'connected' }]),
      null, 'frame', 42,
    ]) expect(delivery.receive(connection, value)).toBe(false);
    expect(a.mainFrame.sent).toEqual([]);
  });

  it('keeps one trusted target per document and refuses stale or dead registrations', () => {
    const { state, delivery, stamp } = setup();
    const connection = {};
    const a = new FakeContents(1);
    expect(delivery.register(connection, 'doc-a', stamp(), target(a))).not.toBeNull();
    expect(delivery.register(connection, 'doc-a', stamp(), target(new FakeContents(2)))).toBeNull();
    expect(delivery.register(connection, 'doc-b', { dataOwnerId: 'acct-a', ownerGeneration: 3 }, target(new FakeContents(3)))).toBeNull();
    const dead = new FakeContents(4); dead.destroyed = true;
    expect(delivery.register(connection, 'doc-c', stamp(), target(dead))).toBeNull();
    state.boundary = true;
    expect(delivery.register(connection, 'doc-d', stamp(), target(new FakeContents(5)))).toBeNull();
    expect(delivery.size()).toBe(1);
  });

  it('disconnect retires every document of that stream and a reconnect only serves its own registrations', () => {
    const { delivery, stamp, frame } = setup();
    const first = {};
    const a = new FakeContents(1);
    const registration = delivery.register(first, 'doc-a', stamp(), target(a))!;
    delivery.closeConnection(first);
    expect(delivery.receive(first, frame('doc-a'))).toBe(false);
    registration.retire();
    const second = {};
    delivery.register(second, 'doc-a', stamp(), target(a));
    expect(delivery.receive(first, frame('doc-a'))).toBe(false);
    expect(delivery.receive(second, frame('doc-a'))).toBe(true);
    expect(a.mainFrame.sent).toHaveLength(1);
    delivery.close();
    expect(delivery.receive(second, frame('doc-a'))).toBe(false);
    expect(delivery.register(second, 'doc-z', stamp(), target(a))).toBeNull();
    expect(a.listenerCount('destroyed')).toBe(0);
  });

  it('embedded documents keep the original event and lose it when the embedder navigates', () => {
    const { delivery, stamp, frame } = setup();
    const connection = {};
    const host = new FakeContents(1);
    delivery.register(connection, 'doc-embedded', stamp(), target(host, host.embedded));
    const payload = { phase: 'connected', bound: true, queuedTasks: 0 };
    expect(delivery.receive(connection, frame('doc-embedded', 'wechatBot:state-changed', payload))).toBe(true);
    expect(host.embedded.sent).toEqual([{ channel: 'wechatBot:state-changed', payload }]);
    expect(host.mainFrame.sent).toEqual([]);
    host.navigate();
    expect(delivery.receive(connection, frame('doc-embedded', 'wechatBot:state-changed', payload))).toBe(false);
    expect(host.embedded.sent).toHaveLength(1);
  });
});
