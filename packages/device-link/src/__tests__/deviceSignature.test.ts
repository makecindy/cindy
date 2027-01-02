import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PUSH_FORWARD_ALLOWLIST } from '../allowlist.js';
import { DeviceLinkClient, type DeviceLinkClientOptions, type WsLike } from '../client.js';
import {
  DEVICE_SIGNATURE_LARGE_BODY_CHARS,
  DEVICE_SIGNATURE_REQUEST_CHANNEL,
  DeviceSignatureOrders,
  LargeBodyDigests,
  deviceSignatureText,
  withDeviceSignature,
  type DeviceSignature,
  type DeviceSigner,
} from '../deviceSignature.js';
import { DIRECT_PATH_SIGNALING_GRACE_MS } from '../directPath.js';
import { DeviceSignatureCoverage } from '../deviceSignatureCoverage.js';
import { DEVICE_SIGNATURE_RESPONSE_CHANNEL, DEVICE_SIGNED_PUSH_CHANNELS, SUBSCRIPTION_CONTENT_PUSH_CHANNELS, pushCarriesDeviceSignature } from '../deviceSignedPushes.js';
import { PROTOCOL_VERSION, type Envelope } from '../protocol.js';
import { providerShareHostPeer } from '../providerSharePeer.js';
import { PROTOCOL_BACKLOG_PUSH_CHANNELS } from '../transportBacklog.js';

type Frame = Envelope & { payload: Record<string, any> };
const digest = (body: string) => createHash('sha256').update(body).digest('base64url');

class Hub {
  readonly sockets = new Map<string, { push(env: unknown): void; drop(): void }>();
  readonly frames: Frame[] = [];

  connect(id: string): WsLike {
    const handlers = new Map<string, Array<(...args: any[]) => void>>();
    const emit = (event: string, ...args: unknown[]) => { for (const cb of handlers.get(event) ?? []) cb(...args); };
    let open = true;
    const entry = {
      push: (env: unknown) => { if (open) emit('message', { toString: () => JSON.stringify(env) }); },
      drop: () => { if (!open) return; open = false; this.sockets.delete(id); emit('close', 1006); },
    };
    setTimeout(() => { this.sockets.set(id, entry); emit('open'); }, 0);
    return {
      bufferedAmount: 0, readyState: 1,
      on: (event: string, cb: (...args: any[]) => void) => { handlers.set(event, [...(handlers.get(event) ?? []), cb]); },
      send: (text: string) => { const env = JSON.parse(text) as Frame; queueMicrotask(() => { if (open) this.route(id, env); }); },
      close: () => entry.drop(), terminate: () => entry.drop(),
    } as unknown as WsLike;
  }

  route(src: string, env: Frame): void {
    if (env.kind === 'hello') {
      this.sockets.get(src)?.push({ v: env.v, kind: 'hello-ack', payload: { serverProtocolVersion: env.v, deviceId: src, userId: 'u', capabilities: ['provider-share-v1'] } });
      return;
    }
    if (env.kind === 'ping') { this.sockets.get(src)?.push({ v: env.v, kind: 'pong' }); return; }
    if (!env.dst) return;
    this.frames.push({ ...env, src });
    this.sockets.get(env.dst)?.push({ ...env, src });
  }

  from(src: string, kind: string): Frame[] { return this.frames.filter(frame => frame.src === src && frame.kind === kind); }
}

const pair = generateKeyPairSync('ed25519');
function signer(overrides: Partial<DeviceSigner> & { deviceId?: string; privateKey?: KeyObject; now?: () => number } = {}): DeviceSigner {
  return {
    key: () => ({
      deviceId: overrides.deviceId ?? 'phone',
      now: overrides.now ?? (() => 1_790_000_000_000),
      sign: text => sign(null, Buffer.from(text), overrides.privateKey ?? pair.privateKey).toString('base64url'),
    }),
    digest,
    ...overrides,
  };
}

const running: DeviceLinkClient[] = [];
afterEach(() => { for (const client of running.splice(0)) client.stop(); vi.useRealTimers(); });

async function start(hub: Hub, id: string, options: Partial<DeviceLinkClientOptions> = {}): Promise<DeviceLinkClient> {
  const client = new DeviceLinkClient({
    getWsUrl: () => 'ws://fixture', getToken: async () => 'fixture',
    getHello: () => ({ deviceName: id, platform: 'darwin', appVersion: '1.0.0', remoteControlEnabled: true, busy: false }),
    createWebSocket: () => hub.connect(id), timing: { reconnectBaseMs: 1, reconnectMaxMs: 2 }, ...options,
  });
  running.push(client);
  client.start();
  await vi.waitFor(() => expect(client.getStatus()).toBe('online'));
  return client;
}

function serve(client: DeviceLinkClient): Frame[] {
  const handled: Frame[] = [];
  client.onFrame((env) => {
    handled.push(env as Frame);
    if (env.kind === 'link-open') client.sendLinkAccept(env.src!, env.id!, ACCEPT);
    if (env.kind === 'invoke') client.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'done' });
  });
  return handled;
}

function expectSigned(frame: Frame, from: string, to: string): DeviceSignature {
  const { deviceSignature, ...body } = frame.payload as { deviceSignature: DeviceSignature; channel?: string };
  expect(deviceSignature?.v).toBe(1);
  const ownNumber = ['push', 'link-close'].includes(frame.kind);
  expect('n' in deviceSignature).toBe(ownNumber);
  const text = deviceSignatureText({ from, to, kind: frame.kind, channel: body.channel ?? '', id: ownNumber ? deviceSignature.n! : frame.id!,
    at: deviceSignature.at, order: deviceSignature.o, digest: digest(JSON.stringify(body)) });
  expect(verify(null, Buffer.from(text), pair.publicKey, Buffer.from(deviceSignature.s, 'base64url'))).toBe(true);
  return deviceSignature;
}

const OPEN = { controllerName: 'phone', controllerPlatform: 'ios', protocolVersion: PROTOCOL_VERSION, appVersion: '1.0.0', capabilities: [] };
const ACCEPT = { protocolVersion: PROTOCOL_VERSION, appVersion: '1.0.0', allowlistHash: 'fixture' };

describe('device signature on requests', () => {
  it('keeps one fixed text for every platform', () => {
    const fields = { from: 'phone', to: 'desktop', kind: 'invoke', channel: 'maker:input:send', id: 'request-1', at: 1_790_000_000_000, order: 1_790_000_000_007,
      digest: digest('{"channel":"maker:input:send","args":["界"]}') };
    const text = '["cindy-device-link/device-signature/1","phone","desktop","invoke","maker:input:send","request-1",1790000000000,1790000000007,'
      + '"UVuXFZY7NGw5a4nP7l_xembZ7siFloEFwBs3FCvFwG4"]';
    expect(deviceSignatureText(fields)).toBe(text);
    const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 7)]), format: 'der', type: 'pkcs8' });
    expect(createPublicKey(key).export({ format: 'jwk' }).x).toBe('6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw');
    expect(sign(null, Buffer.from(text), key).toString('base64url')).toBe(
      'YecZ48GHbw4UI0FFfGhCb1PwrTeffrOkDubu7_1op6U6IkEf-I4X5ZubO1t7Nw06LuDUhMZbiS_1i4gUuC40Ag');
  });

  it('covers link messages and requests and leaves replies as they were', async () => {
    const hub = new Hub();
    const desktop = await start(hub, 'desktop', { deviceSigner: () => signer({ deviceId: 'desktop' }) });
    const phone = await start(hub, 'phone', { deviceSigner: () => signer() });
    const handled = serve(desktop);
    await phone.openLink('desktop', OPEN);
    await expect(phone.invoke('desktop', { channel: 'maker:list-active', args: [] })).resolves.toEqual({ ok: true, result: 'done' });
    expectSigned(hub.from('phone', 'link-open')[0]!, 'phone', 'desktop');
    expectSigned(hub.from('desktop', 'link-accept')[0]!, 'desktop', 'phone');
    expectSigned(handled.find(frame => frame.kind === 'invoke')!, 'phone', 'desktop');
    phone.closeLink('desktop', 'user');
    await vi.waitFor(() => expect(hub.from('phone', 'link-close')).toHaveLength(1));
    expect(expectSigned(hub.from('phone', 'link-close')[0]!, 'phone', 'desktop').n).toBeTruthy();
    expect(JSON.stringify(hub.from('desktop', 'invoke-result'))).not.toContain('deviceSignature');
  });

  it.each([
    ['without a link', async () => undefined],
    ['over a reliable link', async (phone: DeviceLinkClient) => { await phone.openLink('desktop', { ...OPEN, capabilities: ['reliable-transport-v1'] }); }],
  ])('numbers pushes itself and requests by their id, as they arrive %s', async (_name, connect) => {
    const hub = new Hub();
    const handled = serve(await start(hub, 'desktop', { deviceSigner: () => signer({ deviceId: 'desktop' }) }));
    const phone = await start(hub, 'phone', { deviceSigner: () => signer() });
    await connect(phone);
    await phone.invoke('desktop', { channel: 'maker:list-active', args: [] });
    phone.sendPush('desktop', 'device-link:ssh-access:announce', { enabled: true });
    await vi.waitFor(() => expect(handled.some(frame => frame.kind === 'push')).toBe(true));
    phone.closeLink('desktop', 'user');
    await vi.waitFor(() => expect(handled.some(frame => frame.kind === 'link-close')).toBe(true));
    for (const kind of ['invoke', 'push', 'link-close']) {
      const frame = handled.find(received => received.kind === kind)!;
      const signature = expectSigned(frame, 'phone', 'desktop');
      expect(frame.id).toBeTruthy();
      expect(signature.n).not.toBe(frame.id);
    }
    for (const frame of [...hub.from('phone', 'link-open'), ...hub.from('desktop', 'link-accept')]) expectSigned(frame, frame.src!, frame.dst!);
  });

  it.each([
    ['push', 'chosen'], ['push', undefined], ['link-close', 'chosen'], ['link-close', undefined],
    ['invoke', 'chosen'], ['link-open', 'chosen'], ['link-accept', 'chosen'],
  ] as const)('chooses the number of a %s by its kind when its id is %s', (kind, id) => {
    const frame = withDeviceSignature(signer(), { v: PROTOCOL_VERSION, kind, dst: 'desktop', payload: { channel: 'c' }, ...(id ? { id } : {}) }, () => 'own') as Frame;
    expect(expectSigned(frame, 'phone', 'desktop').n).toBe(['push', 'link-close'].includes(kind) ? 'own' : undefined);
    expect(frame.id).toBe(id);
  });

  it('covers fields that this version does not know', async () => {
    const hub = new Hub();
    const handled = serve(await start(hub, 'desktop', { deviceSigner: () => signer({ deviceId: 'desktop' }) }));
    const phone = await start(hub, 'phone', { deviceSigner: () => signer() });
    await phone.openLink('desktop', OPEN);
    const extra = { later: ['b', 'a'], nested: { 界: null, 1: 0.1 } };
    const request = { channel: 'maker:list-active', args: [], ...extra };
    await expect(phone.invoke('desktop', request)).resolves.toEqual({ ok: true, result: 'done' });
    const frame = handled.find(received => received.kind === 'invoke')!;
    expect(frame.payload).toMatchObject(extra);
    expectSigned(frame, 'phone', 'desktop');
    for (const payload of [{ ...frame.payload, later: ['a', 'b'] }, { ...frame.payload, later: undefined }, { ...frame.payload, added: true }]) {
      expect(() => expectSigned({ ...frame, payload }, 'phone', 'desktop')).toThrow();
    }
  });

  it('signs nothing that no receiver could check', () => {
    for (const env of [{ kind: 'invoke' }, { kind: 'invoke-result', id: 'r' }, { kind: 'ping', id: 'p' }] as const) {
      const frame = { v: PROTOCOL_VERSION, dst: 'desktop', payload: { ok: true }, ...env };
      expect(withDeviceSignature(signer(), frame, () => 'own')).toBe(frame);
    }
  });

  it('is sent before any link is open without waiting for one', async () => {
    const hub = new Hub();
    const handled = serve(await start(hub, 'desktop'));
    const phone = await start(hub, 'phone', { deviceSigner: () => signer() });
    const reply = phone.invoke('desktop', { channel: 'maker:list-active', args: [] });
    await expect(reply).resolves.toMatchObject({ ok: true });
    expect(hub.from('phone', 'link-open')).toHaveLength(0);
    expectSigned(handled[0]!, 'phone', 'desktop');
  });

  it('stays the same when a request is sent again after reconnecting', async () => {
    const hub = new Hub();
    let now = 1_790_000_000_000;
    const phone = await start(hub, 'phone', { deviceSigner: () => signer({ now: () => now++ }) });
    const desktop = await start(hub, 'desktop');
    const seen: Frame[] = [];
    desktop.onFrame((env) => {
      if (env.kind === 'link-open') desktop.sendLinkAccept(env.src!, env.id!, ACCEPT);
      if (env.kind === 'invoke') seen.push(env as Frame);
    });
    await phone.openLink('desktop', OPEN);
    const reply = phone.invoke('desktop', { channel: 'maker:input:send', args: ['s1'] }, 5_000);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    const sent = () => hub.frames.filter(frame => frame.src === 'phone' && JSON.stringify(frame.payload).includes('maker:input:send'));
    const before = sent().length;
    hub.sockets.get('phone')!.drop();
    await vi.waitFor(() => expect(phone.getStatus()).toBe('online'));
    await phone.openLink('desktop', OPEN);
    desktop.sendInvokeResult('phone', seen[0]!.id!, { ok: true, result: 1 });
    await expect(reply).resolves.toMatchObject({ ok: true });
    const signatures = new Set(sent().map(frame => /"s\\?":\\?"([\w-]+)/.exec(JSON.stringify(frame.payload))?.[1]));
    expect(before).toBeGreaterThan(0);
    expect(signatures.size).toBe(1);
  });

  it.each([
    ['there is no key', { key: () => null }],
    ['the key cannot be read', { key: () => { throw new Error('locked'); } }],
    ['signing fails', { key: () => ({ deviceId: 'phone', now: Date.now, sign: () => { throw new Error('unavailable'); } }) }],
  ])('leaves the request unchanged when %s', async (_name, broken) => {
    const hub = new Hub();
    const handled = serve(await start(hub, 'desktop'));
    const phone = await start(hub, 'phone', { deviceSigner: () => signer(broken) });
    await phone.openLink('desktop', OPEN);
    await expect(phone.invoke('desktop', { channel: 'maker:list-active', args: [1] })).resolves.toMatchObject({ ok: true });
    expect(handled.find(frame => frame.kind === 'invoke')!.payload).not.toHaveProperty('deviceSignature');
  });

  it('leaves frames for shared peers unchanged', async () => {
    const hub = new Hub();
    const phone = await start(hub, 'phone', { deviceSigner: () => signer() });
    const host = providerShareHostPeer('share-1', 'desktop');
    await Promise.allSettled([phone.openLink(host, OPEN, 50), phone.invoke(host, { channel: 'maker:provider:list', args: [] }, 50)]);
    expect(hub.frames.length).toBeGreaterThan(0);
    expect(JSON.stringify(hub.frames)).not.toContain('deviceSignature');
  });

  it('covers pushes that are not part of a subscription', async () => {
    const hub = new Hub();
    const desktop = await start(hub, 'desktop', { deviceSigner: () => signer({ deviceId: 'desktop' }) });
    await start(hub, 'phone');
    desktop.sendPush('phone', 'device-link:ssh-access:announce', { sessionId: 'named' });
    desktop.sendPush('phone', 'device-link:voice:dictionary:snapshot', { entries: [] });
    desktop.sendPush('phone', 'maker:event', { sessionId: 's1', type: 'text' });
    desktop.sendPush('phone', 'maker:added-later', { sessionId: 's1' });
    await vi.waitFor(() => expect(hub.from('desktop', 'push')).toHaveLength(4));
    const [announce, dictionary, stream, added] = hub.from('desktop', 'push');
    expect(expectSigned(announce!, 'desktop', 'phone').n).not.toBe(expectSigned(dictionary!, 'desktop', 'phone').n);
    expect(stream!.payload).not.toHaveProperty('deviceSignature');
    expectSigned(added!, 'desktop', 'phone');
  });

  it('has every push listed either as signed or as content of a subscription', () => {
    const known = [...PUSH_FORWARD_ALLOWLIST, ...PROTOCOL_BACKLOG_PUSH_CHANNELS];
    expect(known.filter(channel => !DEVICE_SIGNED_PUSH_CHANNELS.has(channel) && !SUBSCRIPTION_CONTENT_PUSH_CHANNELS.has(channel))).toEqual([]);
    expect([...DEVICE_SIGNED_PUSH_CHANNELS].filter(channel => SUBSCRIPTION_CONTENT_PUSH_CHANNELS.has(channel))).toEqual([]);
    expect([...SUBSCRIPTION_CONTENT_PUSH_CHANNELS].filter(channel => !known.includes(channel))).toEqual([]);
    expect([...DEVICE_SIGNED_PUSH_CHANNELS, 'maker:added-later'].filter(channel => !pushCarriesDeviceSignature(channel))).toEqual([]);
  });

  it('answers a request for a fresh signature, within a limit, and only when it can sign', async () => {
    const hub = new Hub();
    const phone = await start(hub, 'phone', { deviceSigner: () => signer() });
    const delivered: Envelope[] = [];
    phone.onFrame(env => { delivered.push(env); });
    const tablet = await start(hub, 'tablet', { deviceSigner: () => signer({ key: () => null }) });
    tablet.onFrame(env => { delivered.push(env); });
    const desktop = await start(hub, 'desktop');
    for (let i = 0; i < 15; i++) desktop.sendPush('phone', DEVICE_SIGNATURE_REQUEST_CHANNEL, { n: `nonce-${i}` });
    desktop.sendPush('tablet', DEVICE_SIGNATURE_REQUEST_CHANNEL, { n: 'nonce' });
    for (const peer of ['phone', 'tablet']) desktop.sendPush(peer, 'maker:event', { sessionId: 's1' });
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    await new Promise(resolve => setImmediate(resolve));
    expect(hub.from('phone', 'push')).toHaveLength(10);
    const answer = hub.from('phone', 'push')[0]!;
    expect(answer.payload).toMatchObject({ channel: DEVICE_SIGNATURE_RESPONSE_CHANNEL, payload: { n: 'nonce-0' } });
    expectSigned(answer, 'phone', 'desktop');
    expect(hub.from('tablet', 'push')).toHaveLength(0);
    expect(JSON.stringify(delivered)).not.toContain(DEVICE_SIGNATURE_REQUEST_CHANNEL);
  });

  it('answers only so many questions in total, across all devices', async () => {
    const hub = new Hub();
    const sign = vi.fn((text: string) => `signature of ${text.length}`);
    const phone = await start(hub, 'phone', { deviceSigner: () => signer({ key: () => ({ deviceId: 'phone', now: () => 1, sign }) }) });
    let now = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const ask = (round: string) => {
        for (const count of [1, 2, 3]) for (let n = 0; n < 300; n++) {
          hub.route(`${round}-${n}`, { v: PROTOCOL_VERSION, kind: 'push', dst: 'phone', payload: { channel: DEVICE_SIGNATURE_REQUEST_CHANNEL, payload: { n: `${count}` } } } as unknown as Frame);
        }
      };
      ask('first');
      expect(sign.mock.calls.length).toBe(50);
      now += 9_999;
      ask('second');
      expect(sign.mock.calls.length).toBe(50);
      now += 1;
      ask('third');
      expect(sign.mock.calls.length).toBe(100);
    } finally { vi.restoreAllMocks(); phone.stop(); }
  });

  it('continues after the number a question names, for that device only, without changing the time', async () => {
    const hub = new Hub();
    const start0 = 1_790_000_000_000, hour = 60 * 60_000;
    let clock = start0;
    const phone = await start(hub, 'phone', { deviceSigner: () => signer({ now: () => clock }) });
    const desktop = await start(hub, 'desktop'), laptop = await start(hub, 'laptop');
    serve(desktop); serve(laptop);
    const signature = (frame: Frame) => { const { at, o } = frame.payload.deviceSignature as DeviceSignature; return [at - clock, o - clock]; };
    const ask = async (after: unknown) => {
      const before = hub.from('phone', 'push').length;
      desktop.sendPush('phone', DEVICE_SIGNATURE_REQUEST_CHANNEL, { n: `nonce-${before}`, after });
      await vi.waitFor(() => expect(hub.from('phone', 'push')).toHaveLength(before + 1));
      return signature(hub.from('phone', 'push').at(-1)!);
    };
    expect(await ask(clock - 1)).toEqual([0, 0]);
    expect(await ask(clock)).toEqual([0, 1]);
    expect(await ask(clock + hour)).toEqual([0, hour + 1]);
    for (const [index, ignored] of [-1, Number.MAX_SAFE_INTEGER, 'later', 1.5, null].entries()) expect(await ask(ignored)).toEqual([0, hour + 2 + index]);
    for (const channel of ['first', 'second']) await phone.invoke('desktop', { channel, args: [] });
    await phone.invoke('laptop', { channel: 'maker:input:send', args: [] });
    expect(hub.from('phone', 'invoke').map(frame => [frame.dst, ...signature(frame)])).toEqual([['desktop', 0, hour + 7], ['desktop', 0, hour + 8], ['laptop', 0, 0]]);
    for (const frame of hub.from('phone', 'invoke')) expectSigned(frame, 'phone', frame.dst!);
    expect(await ask(clock + 5)).toEqual([0, 6]);
    clock += 7;
    await phone.invoke('desktop', { channel: 'third', args: [] });
    expect(signature(hub.from('phone', 'invoke').at(-1)!)).toEqual([0, 0]);
  });

  it('ends only the link request that the other device could not accept', async () => {
    const hub = new Hub();
    const phone = await start(hub, 'phone', { deviceSigner: () => signer() });
    const desktop = await start(hub, 'desktop');
    let accepts = true;
    const end = (openId: string) => hub.route('desktop', { v: PROTOCOL_VERSION, kind: 'link-close', dst: 'phone', payload: { reason: 'transport-timeout', openId } } as unknown as Frame);
    desktop.onFrame((env) => {
      if (env.kind !== 'link-open') return;
      if (accepts) desktop.sendLinkAccept(env.src!, env.id!, ACCEPT); else { end('another'); end(env.id!); }
    });
    const closed = vi.fn();
    phone.onFrame((env) => { if (env.kind === 'link-close') closed(); });
    await phone.openLink('desktop', OPEN);
    accepts = false;
    await expect(phone.openLink('desktop', OPEN)).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
    expect(phone.isLinkReady('desktop')).toBe(true);
    expect(closed).not.toHaveBeenCalled();
  });

  it('hashes large requests separately and keeps them in order', async () => {
    const hub = new Hub();
    const handled = serve(await start(hub, 'desktop'));
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    const digestLarge = vi.fn(async (body: string) => { await held; return digest(body); });
    const phone = await start(hub, 'phone', { deviceSigner: () => signer({ digestLarge }) });
    const text = '界'.repeat(DEVICE_SIGNATURE_LARGE_BODY_CHARS);
    const first = phone.invoke('desktop', { channel: 'maker:input:send', args: [text] });
    const second = phone.invoke('desktop', { channel: 'maker:input:send', args: ['after'] });
    await vi.waitFor(() => expect(digestLarge).toHaveBeenCalled());
    await new Promise(resolve => setImmediate(resolve));
    expect(handled).toHaveLength(0);
    finish();
    await Promise.all([first, second]);
    expect(digestLarge).toHaveBeenCalledTimes(1);
    expect(handled.map(frame => frame.payload.args[0])).toEqual([text, 'after']);
    for (const frame of handled) expectSigned(frame, 'phone', 'desktop');
  });

  it('does not send a request that was cancelled while its content was being hashed', async () => {
    const hub = new Hub();
    const handled = serve(await start(hub, 'desktop'));
    const cancel = new AbortController();
    const digestLarge = vi.fn(async (body: string) => { cancel.abort(new Error('cancelled')); return digest(body); });
    const phone = await start(hub, 'phone', { deviceSigner: () => signer({ digestLarge }) });
    const args = ['x'.repeat(DEVICE_SIGNATURE_LARGE_BODY_CHARS)];
    await expect(phone.invoke('desktop', { channel: 'maker:input:send', args }, 1_000, { cancelWait: cancel.signal })).rejects.toThrow();
    await expect(phone.invoke('desktop', { channel: 'maker:list-active', args: [] })).resolves.toMatchObject({ ok: true });
    expect(digestLarge).toHaveBeenCalledTimes(1);
    expect(handled.map(frame => frame.payload.channel)).toEqual(['maker:list-active']);
  });

  const LARGE = { channel: 'maker:input:send', args: ['x'.repeat(DEVICE_SIGNATURE_LARGE_BODY_CHARS)] };
  async function hashing(options: Partial<DeviceLinkClientOptions> = {}) {
    const hub = new Hub();
    const handled = serve(await start(hub, 'desktop'));
    let finish!: () => void;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const digestLarge = vi.fn(async (body: string) => { await held; return digest(body); });
    const phone = await start(hub, 'phone', { deviceSigner: () => signer({ digestLarge }), ...options });
    return { hub, handled, phone, digestLarge, finish };
  }

  it.each(['cancelWait', 'cancelBeforeWrite', 'cancelWhileQueued'] as const)('ends at once when %s fires while the content is being hashed', async (option) => {
    const { handled, phone, digestLarge } = await hashing();
    const cancel = new AbortController();
    const large = phone.invoke('desktop', LARGE, 1_000, { [option]: cancel.signal });
    const rejected = expect(large).rejects.toThrow();
    await vi.waitFor(() => expect(digestLarge).toHaveBeenCalled());
    vi.useFakeTimers();
    cancel.abort(new Error('cancelled'));
    await rejected;
    vi.useRealTimers();
    await expect(phone.invoke('desktop', { channel: 'maker:list-active', args: [] })).resolves.toMatchObject({ ok: true });
    expect(handled.map(frame => frame.payload.channel)).toEqual(['maker:list-active']);
  });

  it('never sends a request after the close that followed it', async () => {
    const { hub, handled, phone, digestLarge, finish } = await hashing();
    await phone.openLink('desktop', OPEN);
    const large = phone.invoke('desktop', LARGE);
    const rejected = expect(large).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    await vi.waitFor(() => expect(digestLarge).toHaveBeenCalled());
    phone.closeLink('desktop', 'user');
    await rejected;
    await phone.openLink('desktop', OPEN);
    finish();
    await expect(phone.invoke('desktop', { channel: 'maker:list-active', args: [] })).resolves.toMatchObject({ ok: true });
    expect(hub.from('phone', 'link-close')).toHaveLength(1);
    expect(handled.filter(frame => frame.kind === 'invoke').map(frame => frame.payload.channel)).toEqual(['maker:list-active']);
  });

  it('never sends a request after a close, also when no link was ever opened', async () => {
    const { handled, phone, digestLarge, finish } = await hashing();
    const large = phone.invoke('desktop', LARGE);
    const rejected = expect(large).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    await vi.waitFor(() => expect(digestLarge).toHaveBeenCalled());
    phone.closeLink('desktop', 'user');
    finish();
    await rejected;
    await expect(phone.invoke('desktop', { channel: 'maker:list-active', args: [] })).resolves.toMatchObject({ ok: true });
    expect(handled.filter(frame => frame.kind === 'invoke').map(frame => frame.payload.channel)).toEqual(['maker:list-active']);
  });

  it('keeps pushes and small requests behind an earlier large request', async () => {
    const { handled, phone, digestLarge, finish } = await hashing();
    await phone.openLink('desktop', OPEN);
    handled.length = 0;
    const large = phone.invoke('desktop', LARGE);
    await vi.waitFor(() => expect(digestLarge).toHaveBeenCalled());
    const small = phone.invoke('desktop', { channel: 'maker:list-active', args: [] });
    phone.sendPush('desktop', 'device-link:ssh-access:announce', { a: 1 });
    const last = phone.invoke('desktop', { channel: 'maker:stop', args: [] });
    await new Promise(resolve => setImmediate(resolve));
    expect(handled).toEqual([]);
    finish();
    await Promise.all([large, small, last]);
    expect(handled.map(frame => frame.payload.channel)).toEqual(['maker:input:send', 'maker:list-active', 'device-link:ssh-access:announce', 'maker:stop']);
  });

  const RELIABLE = { ...OPEN, capabilities: ['reliable-transport-v1'] };
  const PUSH = 'device-link:ssh-access:announce';
  const pushed = (frames: Frame[]) => frames.filter(frame => frame.kind === 'push' && frame.payload.channel === PUSH).map(frame => frame.payload.payload.n);

  it.each([
    ['the relay connection drops', ({ hub }: { hub: Hub }) => hub.sockets.get('phone')!.drop()],
    ['the connection is restarted', ({ phone }: { phone: DeviceLinkClient }) => phone.restartConnection()],
  ])('ends everything that waited behind a large request when %s', async (_name, interrupt) => {
    const { hub, handled, phone, digestLarge, finish } = await hashing();
    await phone.openLink('desktop', RELIABLE);
    const requests = [phone.invoke('desktop', LARGE)];
    await vi.waitFor(() => expect(digestLarge).toHaveBeenCalled());
    phone.sendPush('desktop', PUSH, { n: 1 });
    requests.push(phone.invoke('desktop', { channel: 'maker:list-active', args: [] }));
    const rejected = Promise.all(requests.map(request => expect(request).rejects.toMatchObject({ code: 'NOT_CONNECTED' })));
    interrupt({ hub, phone });
    await rejected;
    finish();
    await vi.waitFor(() => expect(phone.getStatus()).toBe('online'));
    await phone.openLink('desktop', RELIABLE);
    phone.sendPush('desktop', PUSH, { n: 2 });
    await vi.waitFor(() => expect(pushed(handled)).toEqual([2]));
    expect(handled.filter(frame => frame.kind === 'invoke')).toEqual([]);
  });

  it.each([
    ['the link was closed here', (phone: DeviceLinkClient) => phone.closeLink('desktop', 'user')],
    ['the other device lost its access', (phone: DeviceLinkClient) => { phone.retireInboundPendingFrames('desktop'); }],
    ['the push is no longer allowed', (_phone: DeviceLinkClient, disallow: () => void) => disallow()],
  ])('does not send a push that waited behind a large request when %s', async (_name, end) => {
    const { handled, phone, digestLarge, finish } = await hashing();
    let allowed = true;
    await phone.openLink('desktop', RELIABLE);
    phone.invoke('desktop', LARGE).catch(() => undefined);
    await vi.waitFor(() => expect(digestLarge).toHaveBeenCalled());
    phone.sendPush('desktop', PUSH, { n: 1 }, undefined, { isAuthorized: () => allowed });
    end(phone, () => { allowed = false; });
    await phone.openLink('desktop', RELIABLE);
    phone.sendPush('desktop', PUSH, { n: 2 });
    finish();
    await vi.waitFor(() => expect(pushed(handled)).toContain(2));
    expect(pushed(handled)).toEqual([2]);
  });

  it('keeps the requests around a push that may no longer be sent, in order', async () => {
    const { handled, phone, digestLarge, finish } = await hashing();
    await phone.openLink('desktop', RELIABLE);
    const requests = [phone.invoke('desktop', LARGE)];
    await vi.waitFor(() => expect(digestLarge).toHaveBeenCalled());
    phone.sendPush('desktop', PUSH, { n: 1 });
    requests.push(phone.invoke('desktop', { channel: 'maker:list-active', args: [] }));
    phone.retireInboundPendingFrames('desktop');
    phone.sendPush('desktop', PUSH, { n: 2 });
    requests.push(phone.invoke('desktop', { channel: 'maker:stop', args: [] }));
    finish();
    await Promise.all(requests);
    expect(handled.filter(frame => frame.kind !== 'link-open').map(frame => frame.payload.channel))
      .toEqual(['maker:input:send', 'maker:list-active', PUSH, 'maker:stop']);
    expect(pushed(handled)).toEqual([2]);
  });

  it.each([
    ['is lost', (path: { closed(): void }) => path.closed()],
    ['has been kept for as long as allowed', (_path: unknown, phone: DeviceLinkClient) => {
      vi.setSystemTime(Date.now() + DIRECT_PATH_SIGNALING_GRACE_MS + 1);
      expect(phone.hasOfflineDirectPath('desktop')).toBe(false);
    }],
  ])('ends a large request at once when a direct path without the relay %s', async (_name, lose) => {
    const { hub, handled, phone, digestLarge, finish } = await hashing({ retainDirectPathsOnRelayLoss: true,
      timing: { reconnectBaseMs: 1_000_000, reconnectMaxMs: 1_000_000 } });
    await phone.openLink('desktop', RELIABLE);
    const path = phone.attachDirectPath('desktop', { bufferedAmount: 0, send() {}, close() {} });
    hub.sockets.get('phone')!.drop();
    expect(phone.hasOfflineDirectPath('desktop')).toBe(true);
    const large = expect(phone.invoke('desktop', LARGE)).rejects.toMatchObject({ code: 'NOT_CONNECTED', message: 'direct path lost during signaling outage' });
    await vi.waitFor(() => expect(digestLarge).toHaveBeenCalled());
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'setInterval'] });
    lose(path, phone);
    await large;
    vi.useRealTimers();
    finish();
    phone.restartConnection();
    await vi.waitFor(() => expect(phone.getStatus()).toBe('online'));
    await phone.openLink('desktop', RELIABLE);
    phone.sendPush('desktop', PUSH, { n: 1 });
    await vi.waitFor(() => expect(pushed(handled)).toEqual([1]));
    expect(handled.filter(frame => frame.kind === 'invoke')).toEqual([]);
  });

  it('replaces a signature that is already in the content, also when the content is hashed separately', async () => {
    const received = { v: 1, at: 1, o: 1, s: 'from-elsewhere' };
    const env = (payload: object) => ({ v: PROTOCOL_VERSION, kind: 'invoke' as const, dst: 'desktop', id: 'request-1', payload });
    const clean = { channel: 'maker:list-active', args: [] };
    expect(withDeviceSignature(signer(), env({ deviceSignature: received, ...clean }), () => 'own')).toEqual(withDeviceSignature(signer(), env(clean), () => 'own'));
    for (const unable of [undefined, signer({ key: () => null }), signer({ key: () => { throw new Error('unavailable'); } })]) {
      expect(withDeviceSignature(unable, env({ ...clean, deviceSignature: received }), () => 'own')).toEqual(env(clean));
    }
    const digestLarge = vi.fn(async (body: string) => digest(body));
    const hub = new Hub();
    const handled = serve(await start(hub, 'desktop'));
    const phone = await start(hub, 'phone', { deviceSigner: () => signer({ digestLarge }) });
    await phone.invoke('desktop', { ...LARGE, deviceSignature: received } as typeof LARGE);
    expect(digestLarge).toHaveBeenCalledWith(JSON.stringify(LARGE));
    expectSigned(handled[0]!, 'phone', 'desktop');
  });

  it('falls back when separate hashing fails or stalls', async () => {
    const digests = new LargeBodyDigests();
    const failed = await digests.enter(signer({ digestLarge: async () => { throw new Error('native'); } }), 'desktop', LARGE);
    expect(failed!.digest).toBeUndefined();
    failed!.leave();
    vi.useFakeTimers();
    const stalled = digests.enter(signer({ digestLarge: () => new Promise<string>(() => undefined) }), 'desktop', LARGE);
    await vi.advanceTimersByTimeAsync(1_000);
    const turn = await stalled;
    expect(turn!.digest).toBeUndefined();
    turn!.leave();
    await vi.advanceTimersByTimeAsync(0);
    expect(digests.enter(signer(), 'desktop', { channel: 'x', args: [] })).toBeUndefined();
  });
});

describe('order values after a question named a number', () => {
  const asking = () => {
    const orders = new DeviceSignatureOrders();
    return {
      orders,
      ask: (peer: string, after: number) => orders.continueAfter(peer, { v: PROTOCOL_VERSION, kind: 'push', src: peer, payload: { channel: DEVICE_SIGNATURE_REQUEST_CHANNEL, payload: { n: 'nonce', after } } } as Envelope),
      next: (...times: number[]) => times.map(at => orders.next('desktop', at)),
    };
  };

  it('stays above that number when the clock moves back after passing it', () => {
    const { ask, next } = asking();
    ask('desktop', 1000);
    expect(next(1001)).toEqual([1001]);
    expect(next(999)[0]).toBeGreaterThan(1000);
  });

  it('counts up one by one while the clock is behind and uses the time again once it has caught up', () => {
    const { ask, next } = asking();
    ask('desktop', 1000);
    expect(next(1500, 990, 991, 991, 1003)).toEqual([1500, 1001, 1002, 1003, 1004]);
    expect(next(1005, 2000)).toEqual([1005, 2000]);
    expect(next(995)).toEqual([1005]);
  });

  it('comes down again when a later question names a lower number', () => {
    const { ask, next } = asking();
    ask('desktop', 5000);
    expect(next(6000, 1000, 1000)).toEqual([6000, 5001, 5002]);
    ask('desktop', 2000);
    expect(next(1000, 1000)).toEqual([2001, 2002]);
    ask('desktop', 10);
    expect(next(1000, 1000)).toEqual([1000, 1000]);
  });

  it('uses the time for every message in the same millisecond once it is past that number', () => {
    const { ask, next } = asking();
    ask('desktop', 1000);
    expect(next(1001, 1001, 1001)).toEqual([1001, 1001, 1001]);
  });

  it('remembers a bounded number of devices, also after the clock has passed their numbers', () => {
    const { orders, ask } = asking();
    const peers = Array.from({ length: 300 }, (_, index) => `peer-${index}`);
    for (const peer of peers) { ask(peer, 1000); expect(orders.next(peer, 2000)).toBe(2000); }
    const kept = peers.filter(peer => orders.next(peer, 5) !== 5);
    expect(kept).toEqual(peers.slice(-256));
  });
});

describe('request signature counts', () => {
  it('reports platform, version and totals at most once an hour', () => {
    let now = 0;
    const lines: string[] = [];
    const coverage = new DeviceSignatureCoverage({ report: line => lines.push(line), monotonicNow: () => now });
    coverage.describe('device-secret-id', 'ios', '0.1.222');
    coverage.describe('other', 'weird platform\n', { nested: true });
    for (let i = 0; i < 3; i++) coverage.note('device-secret-id', true);
    coverage.note('device-secret-id', false);
    coverage.note('other', false);
    expect(lines).toEqual([]);
    now = 60 * 60_000;
    coverage.note('never-described', false);
    expect(lines).toEqual([
      'device-link request signatures platform=ios version=0.1.222 signed=3 unsigned=1',
      'device-link request signatures platform=unknown version=unknown signed=0 unsigned=2',
    ]);
    expect(lines.join()).not.toContain('secret');
  });
});
