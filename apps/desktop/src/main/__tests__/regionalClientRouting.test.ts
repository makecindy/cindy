import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createHostIpcProxy } from '../host-ipc-proxy.js';
import { REGIONAL_PUSH_CHANNELS } from '../im/regionalPushDelivery.js';

function client() {
  const owner = { dataOwnerId: 'one', ownerGeneration: 1 };
  const controller = new AbortController();
  const stream = { id: randomUUID(), instance: 'host', owner, signal: controller.signal };
  const state = { owner, stream, boundary: false, lose: false, requests: 0 };
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1', token: randomUUID(), instanceId: stream.instance,
    modelConnection: () => state.stream, readOwner: () => ({ ...state.owner, canEnterApp: true }),
    isOwnerBoundaryPending: () => state.boundary, applyAuthState() {},
    async fetch(url, init) {
      if (String(url).endsWith('/regional-handover')) {
        state.requests++;
        if (state.lose) throw new Error('Lost reply');
        return Response.json({ instance: stream.instance, document: 'foreign', operationId: 'transfer', result: null });
      }
      return Response.json({ result: randomUUID() });
    },
  });
  async function open(id: string) {
    const nav = new AbortController();
    const seen: unknown[] = [];
    const page = { generation: 1, destroyed: false, closed: false, detached: false };
    const doc = { id, signal: nav.signal };
    const link = await proxy.openRegional!(doc, {
      pageGeneration: () => page.generation,
      contents: { isDestroyed: () => page.closed },
      frame: {
        isDestroyed: () => page.destroyed, get detached() { return page.detached; },
        send: (channel, payload) => { seen.push([channel, payload]); },
      },
      watchGone(fn) {
        nav.signal.addEventListener('abort', fn);
        return () => nav.signal.removeEventListener('abort', fn);
      },
    });
    return { page, link, seen, navigate: () => nav.abort() };
  }
  const envelope = { document: 'a', streamId: stream.id, value: { status: 'pending', runId: 7 } };
  return { state, owner, stream, open, envelope, receive: proxy.receiveRegional!, stop: () => controller.abort() };
}

const channel = 'wecomBot:registration-status';

it('delivers each native channel only to its registered frame with the unchanged preload payload', async () => {
  const c = client();
  try {
    const a = await c.open('a'), b = await c.open('b');
    for (const name of REGIONAL_PUSH_CHANNELS) expect(c.receive(name, c.envelope, c.owner)).toBe(true);
    expect(a.seen).toEqual([...REGIONAL_PUSH_CHANNELS].map(name => [name, c.envelope.value]));
    expect(b.seen).toEqual([]);
    expect(c.receive(channel, { ...c.envelope, document: 'b' }, c.owner)).toBe(true);
    expect(b.seen).toEqual([[channel, c.envelope.value]]);
    a.navigate();
    expect(c.receive(channel, c.envelope, c.owner)).toBe(false);
    expect(c.receive(channel, { ...c.envelope, document: 'b' }, c.owner)).toBe(true);
    expect(b.seen).toHaveLength(2);
  } finally { c.stop(); }
});

it('drops missing or stale outer stamps, foreign streams and documents, transitions and unsupported channels', async () => {
  const c = client();
  try {
    const a = await c.open('a');
    for (const stamp of [null, undefined, { ...c.owner, dataOwnerId: 'two' }, { ...c.owner, ownerGeneration: 0 }])
      expect(c.receive(channel, { ...c.envelope, ownerStamp: c.owner }, stamp)).toBe(false);
    for (const patch of [{ streamId: 'other' }, { document: undefined }, { document: 'unknown' }, { value: [] }])
      expect(c.receive(channel, { ...c.envelope, ...patch }, c.owner)).toBe(false);
    expect(c.receive('wecomBot:unknown', c.envelope, c.owner)).toBe(false);
    c.state.boundary = true;
    expect(c.receive(channel, c.envelope, c.owner)).toBe(false);
    c.state.boundary = false;
    c.state.stream = { ...c.stream };
    expect(c.receive(channel, c.envelope, c.owner)).toBe(false);
    c.state.stream = c.stream;
    c.state.owner = { dataOwnerId: 'two', ownerGeneration: 2 };
    expect(c.receive(channel, c.envelope, c.owner)).toBe(false);
    c.state.owner = { ...c.owner, ownerGeneration: 3 };
    expect(c.receive(channel, c.envelope, c.owner)).toBe(false);
    expect(c.receive(channel, c.envelope, c.state.owner)).toBe(false);
    expect(a.seen).toEqual([]);
  } finally { c.stop(); }
});

it.each([{ generation: 2 }, { detached: true }, { destroyed: true }, { closed: true }])(
  'blocks pushes and control after page or frame retirement %j', async patch => {
    const c = client();
    try {
      const a = await c.open('a');
      Object.assign(a.page, patch);
      expect(c.receive(channel, c.envelope, c.owner)).toBe(false);
      expect(() => a.link.control.assertConnectionCurrent()).toThrow();
      expect(a.seen).toEqual([]);
    } finally { c.stop(); }
  });

it('never replays ambiguous writes or accepts a response to a different document', async () => {
  const c = client();
  const a = await c.open('a');
  try {
    const identity = { ...c.owner, instance: 'desktop', realm: 'global', profile: 'fixture' };
    c.state.lose = true;
    await expect(a.link.request(identity, 'take', 'transfer', 2)).rejects.toThrow(/RESULT_UNKNOWN/);
    expect(c.state.requests).toBe(1);
    c.state.lose = false;
    await expect(a.link.request(identity, 'query', 'transfer', 2)).rejects.toThrow(/PERMISSION_DENIED/);
    expect(c.state.requests).toBe(2);
  } finally { c.stop(); }
  expect(c.receive(channel, c.envelope, c.owner)).toBe(false);
  expect(() => a.link.control.assertCurrent()).toThrow();
});
