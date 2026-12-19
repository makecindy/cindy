import { afterEach, expect, it, vi } from 'vitest';
import type { DirectRuntimeCommand, DirectRuntimeEvents } from '@cindy/device-link';
import { AGENT_NET_RTC_LOCAL, DIRECT_LINK_LOCAL } from '../../../shared/directLink';
type CaptureContents = {
  mainFrame: object; dead: boolean; isDestroyed(): boolean;
  send(name: string, command: DirectRuntimeCommand): void; postMessage(channel: string, message: null, ports: object[]): void;
};
type CaptureEvent = { trusted: boolean; sender?: CaptureContents; senderFrame?: object };
type FinalReport = (message: { data: { sent: number; received: number } }) => void;
const fake = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(), commands: [] as DirectRuntimeCommand[],
  starts: 0, closes: 0, failed: undefined as (() => void) | undefined,
  ready: undefined as Promise<void> | undefined,
  sender: undefined as CaptureContents | undefined, scope: 'initial',
  retiring: new Set<unknown>(), graceful: false, finalReport: undefined as FinalReport | undefined,
}));
const trustedEvent = () => ({ trusted: true, sender: fake.sender, senderFrame: fake.sender?.mainFrame });
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => fake.handlers.set(name, fn) },
  MessageChannelMain: class {
    port1 = { once: (_name: string, listener: FinalReport) => { fake.finalReport = listener; }, start() {}, close() {} };
    port2 = { close() {} };
  },
}));
vi.mock('../../logger', () => ({ createLogger: () => ({ warn() {} }) }));
vi.mock('../../appSessionState', () => ({
  activeOwnerScopeKey: () => fake.scope,
  getActiveAppSession: () => ({ dataOwnerId: null }),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../remote-desktop/captureWindow', () => ({ DesktopCaptureWindow: class {
  constructor(failed: () => void) { fake.failed = failed; }
  get contents() { return fake.sender; }
  async start() {
    fake.starts++;
    const sender: CaptureContents = {
      mainFrame: {},
      dead: false,
      isDestroyed: () => sender.dead || (fake.sender !== sender && !fake.retiring.has(sender)),
      postMessage: vi.fn(),
      send(name, command) {
        fake.commands.push(command);
        if (command.action === 'offer' || command.action === 'answer' || command.action === 'accept') {
          const eventChannel = name === 'agent-net-rtc:host:command' ? 'agent-net-rtc:host:event' : DIRECT_LINK_LOCAL.EVENT;
          fake.handlers.get(eventChannel)!(trustedEvent(), { type: 'reply', id: command.id, ok: true, value: 'fixture-sdp' });
        }
      },
    };
    fake.sender = sender;
    await fake.ready;
    if (!sender.isDestroyed()) fake.handlers.get(DIRECT_LINK_LOCAL.REGISTER)!(trustedEvent());
  }
  dispose(finish?: (sender: CaptureContents, destroy: () => void) => void) {
    const sender = fake.sender;
    fake.sender = undefined;
    fake.closes++;
    if (!sender) return;
    if (!finish || !fake.graceful) {
      sender.dead = true;
      finish?.(sender, () => {});
      return;
    }
    fake.retiring.add(sender);
    finish(sender, () => {
      fake.retiring.delete(sender);
      sender.dead = true;
    });
  }
  registered(event: CaptureEvent) { this.assertSender(event); }
  assertSender(event: CaptureEvent) { if (!event.trusted || event.sender !== fake.sender) throw new Error('PERMISSION_DENIED'); }
  retiringSender(event: CaptureEvent) {
    const sender = event.sender;
    return event.trusted && !!sender && fake.retiring.has(sender) && !sender.isDestroyed() && event.senderFrame === sender.mainFrame;
  }
} }));
import { desktopAgentNetRtcRuntime, desktopDirectRuntime } from '../directLink';

afterEach(() => { desktopDirectRuntime.suspend?.(); fake.graceful = false; fake.finalReport = undefined; fake.retiring.clear(); fake.commands = []; fake.ready = undefined; fake.scope = 'initial'; vi.useRealTimers(); });
const events = (): DirectRuntimeEvents => ({ open: vi.fn(), closed: vi.fn(), message: vi.fn(), drained: vi.fn() });

it('starts one isolated process lazily and routes authorized native frames to their registered peer', async () => {
  const before = fake.starts, observer = events();
  const a = desktopDirectRuntime.create('one', observer), b = desktopDirectRuntime.create('two', events());
  expect(fake.starts).toBe(before);
  expect(await a.offer()).toBe('fixture-sdp'); expect(await b.offer()).toBe('fixture-sdp');
  expect(fake.starts).toBe(before + 1);
  const receive = fake.handlers.get('direct-link:host:event')!;
  receive(trustedEvent(), { type: 'open', connection: 'one' });
  receive(trustedEvent(), { type: 'message', connection: 'unknown', text: 'foreign' });
  receive(trustedEvent(), { type: 'message', connection: 'one', text: 'authorized' });
  expect(observer.open).toHaveBeenCalledOnce(); expect(observer.message).toHaveBeenCalledExactlyOnceWith('authorized');
  a.send('outbound'); expect(fake.commands.at(-1)).toMatchObject({ action: 'send', connection: 'one', text: 'outbound' });
});

it('rejects foreign senders before processing any bridge event', async () => {
  const observer = events(), session = desktopDirectRuntime.create('one', observer);
  await session.offer();
  expect(() => fake.handlers.get('direct-link:host:event')!({ trusted: false }, { type: 'open', connection: 'one' })).toThrow('PERMISSION_DENIED');
  expect(observer.open).not.toHaveBeenCalled();
});

it.each(['final report', 'report timeout'])(
  'quietly drops late traffic and bridge events from the closing transport process until its %s, while still rejecting anyone else',
  async (ending) => {
    fake.graceful = true;
    const observer = events(), session = desktopDirectRuntime.create('one', observer);
    await session.offer();
    const old = fake.sender!;
    const late = { trusted: true, sender: old, senderFrame: old.mainFrame };
    vi.useFakeTimers();
    desktopDirectRuntime.suspend?.();
    expect(old.postMessage).toHaveBeenCalledWith(DIRECT_LINK_LOCAL.FINISH_TRAFFIC, null, [expect.anything()]);
    expect(old.isDestroyed()).toBe(false);
    const calls: [string, unknown[]][] = [
      [DIRECT_LINK_LOCAL.TRAFFIC, [64, 64]],
      [AGENT_NET_RTC_LOCAL.TRAFFIC, [64, 64]],
      [DIRECT_LINK_LOCAL.EVENT, [{ type: 'open', connection: 'one' }]],
      [AGENT_NET_RTC_LOCAL.EVENT, [{ type: 'open', connection: 'one' }]],
    ];
    const strangers = [{ trusted: false, sender: old, senderFrame: old.mainFrame }, { trusted: true, sender: old, senderFrame: {} }];
    for (const [channel, args] of calls) {
      expect(fake.handlers.get(channel)!(late, ...args)).toBeUndefined();
      for (const stranger of strangers)
        expect(() => fake.handlers.get(channel)!(stranger, ...args)).toThrow('PERMISSION_DENIED');
    }
    expect(observer.open).not.toHaveBeenCalled();
    if (ending === 'final report') {
      fake.finalReport!({ data: { sent: 64, received: 64 } });
      expect(old.isDestroyed()).toBe(false);
      fake.handlers.get(DIRECT_LINK_LOCAL.EVENT)!(late, {
        type: 'executor-close', id: fake.commands[0].id, connection: 'one', confirmed: true,
      });
    } else {
      vi.advanceTimersByTime(999);
      expect(old.isDestroyed()).toBe(false);
      expect(fake.handlers.get(DIRECT_LINK_LOCAL.TRAFFIC)!(late, 64, 64)).toBeUndefined();
      vi.advanceTimersByTime(1);
    }
    expect(old.isDestroyed()).toBe(true);
    expect(fake.retiring.has(old)).toBe(false);
    for (const [channel, args] of calls)
      expect(() => fake.handlers.get(channel)!(late, ...args)).toThrow('PERMISSION_DENIED');
  },
);

it('rejects bridge events from a capture window registered to a previous account scope', async () => {
  const observer = events(), session = desktopDirectRuntime.create('one', observer);
  await session.offer();
  const receive = fake.handlers.get(DIRECT_LINK_LOCAL.EVENT)!;
  fake.scope = 'changed';
  expect(() => receive(trustedEvent(), { type: 'open', connection: 'one' })).toThrow('TRANSPORT_OWNER_CHANGED');
  expect(observer.open).not.toHaveBeenCalled();
});

it('does not create a late session after the authenticated owner was suspended during startup', async () => {
  let resolve!: () => void;
  fake.ready = new Promise(r => { resolve = r; });
  const session = desktopDirectRuntime.create('one', events());
  const opening = session.offer(), rejected = expect(opening).rejects.toThrow('CLOSED');
  desktopDirectRuntime.suspend?.(); resolve(); await rejected;
  expect(fake.commands).toHaveLength(0);
});

it('uses the desktop budget and synchronously claims a released native slot', async () => {
  const before = fake.starts, sessions = [];
  let replacement: ReturnType<typeof desktopDirectRuntime.create> | undefined;
  let opening: Promise<string> | undefined;
  let cancel: (() => void) | undefined;
  try {
    for (let i = 0; i < 64; i++) {
      const session = desktopDirectRuntime.create(`capacity-${i}`, events(), { kind: i < 8 ? 'device' : 'share' });
      sessions.push(session); await session.offer();
    }
    expect(fake.starts).toBe(before + 1);
    expect(() => desktopDirectRuntime.create('overflow', events(), { kind: 'share' })).toThrow('DIRECT_CAPACITY_FULL');
    cancel = desktopDirectRuntime.capacity!.wait('share', () => {
      replacement = desktopDirectRuntime.create('replacement', events(), { kind: 'share' });
      opening = replacement.offer();
    });
    sessions[8].close();
    await Promise.resolve();
    expect(desktopDirectRuntime.capacity!.snapshot()).toMatchObject({ active: 64, queued: 0 });
    await expect(opening).resolves.toBe('fixture-sdp');
  } finally { cancel?.(); replacement?.close(); sessions.forEach(session => session.close()); }
});

it('bounds crash-loop restarts but lets authorized demand recover after a cooldown', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] });
  const observer = events(), session = desktopDirectRuntime.create('one', observer);
  await session.offer();
  fake.failed!(); expect(observer.closed).toHaveBeenCalledOnce();
  const second = desktopDirectRuntime.create('two', events()); await second.offer();
  fake.failed!();
  const before = fake.starts;
  const stale = desktopDirectRuntime.create('stale', events());
  const cancelled = desktopDirectRuntime.create('cancelled', events());
  cancelled.close();
  desktopDirectRuntime.suspend?.();
  await expect(desktopDirectRuntime.create('three', events()).offer()).rejects.toThrow('UNAVAILABLE');
  vi.setSystemTime(Date.now() - 60 * 60_000);
  await vi.advanceTimersByTimeAsync(60_000);
  await expect(stale.offer()).rejects.toThrow('CLOSED');
  await expect(cancelled.offer()).rejects.toThrow('CLOSED');
  expect(fake.starts).toBe(before);
  await Promise.all([
    desktopDirectRuntime.create('recovered-a', events()).offer(),
    desktopDirectRuntime.create('recovered-b', events()).offer(),
  ]);
  expect(fake.starts).toBe(before + 1);

  fake.failed!();
  await vi.advanceTimersByTimeAsync(60_000);
  await expect(desktopDirectRuntime.create('still-cooling', events()).offer()).rejects.toThrow('UNAVAILABLE');
  expect(fake.starts).toBe(before + 1);
  await vi.advanceTimersByTimeAsync(60_000);
  await desktopDirectRuntime.create('stable', events()).offer();
  expect(fake.starts).toBe(before + 2);

  for (const cooldownMs of [240_000, 300_000, 300_000]) {
    fake.failed!();
    const attempts = fake.starts;
    await vi.advanceTimersByTimeAsync(cooldownMs - 1);
    await expect(desktopDirectRuntime.create('before-deadline', events()).offer()).rejects.toThrow('UNAVAILABLE');
    expect(fake.starts).toBe(attempts);
    await vi.advanceTimersByTimeAsync(1);
    await desktopDirectRuntime.create(`after-${cooldownMs}`, events()).offer();
    expect(fake.starts).toBe(attempts + 1);
  }

  const stableStarts = fake.starts;
  await vi.advanceTimersByTimeAsync(60_000);
  fake.failed!();
  await desktopDirectRuntime.create('fresh-retry', events()).offer();
  expect(fake.starts).toBe(stableStarts + 1);
});

it('routes Agent-Net WebRTC datagrams on the shared isolated capture process and rejects untrusted senders', async () => {
  const open = vi.fn();
  const datagram = vi.fn();
  const closed = vi.fn();
  const session = desktopAgentNetRtcRuntime.create('rtc-1', { open, datagram, closed });
  const answer = await session.accept('v=0\r\n', [{ urls: ['stun:stun.cloudflare.com:3478'] }]);
  expect(answer).toBe('fixture-sdp');

  const receive = fake.handlers.get('agent-net-rtc:host:event')!;
  expect(() => receive({ trusted: false }, { type: 'open', connection: 'rtc-1' })).toThrow('PERMISSION_DENIED');
  expect(open).not.toHaveBeenCalled();

  receive(trustedEvent(), { type: 'open', connection: 'rtc-1' });
  expect(open).toHaveBeenCalledOnce();
  receive(trustedEvent(), { type: 'datagram', connection: 'rtc-1', frame: Uint8Array.of(0, 7, 8) });
  expect(datagram).toHaveBeenCalledExactlyOnceWith(Uint8Array.of(0, 7, 8));
  expect(session.send(Uint8Array.of(0, 9, 10))).toBe(true);
  expect(fake.commands.at(-1)).toMatchObject({ action: 'send', connection: 'rtc-1' });
});

it('never queues ephemeral thumbnail pixels into desktopDirectRuntime IPC and writes zero pixels when draining after revoke', async () => {
  const {
    createDirectRuntimeHost,
    DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
    DIRECT_LINK_CAPABILITY,
    DIRECT_LINK_SIGNAL,
    parseTransportPayload,
    PROTOCOL_VERSION,
    REMOTE_DESKTOP_THUMBNAIL_CHANNEL,
    RoutedDeviceLinkClient,
  } = await import('@cindy/device-link');
  type Envelope = import('@cindy/device-link').Envelope;
  type WsLike = import('@cindy/device-link').WsLike;

  const decodeInvokeResult = (raw: string): { id?: string; payload?: unknown } | null => {
    const env = JSON.parse(raw) as Envelope;
    if (env.kind !== 'invoke-result') return null;
    const wrapped = parseTransportPayload(env.payload);
    return { id: env.id, payload: wrapped ? JSON.parse(wrapped.data) : env.payload };
  };

  const SYNTHETIC_JPEG = 'SYNTHETIC_JPEG_DESKTOP_DIRECT_IPC_BASE64';
  const NORMAL_MARKER = 'NORMAL_NON_EPHEMERAL_DIRECT_PAYLOAD';

  class StubWs implements WsLike {
    sent: Envelope[] = [];
    bufferedAmount = 0;
    asyncQueuedSend?: boolean;
    private handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    constructor(readonly url: string, asyncQueued = false) {
      if (asyncQueued) this.asyncQueuedSend = true;
    }
    send(data: string): void { this.sent.push(JSON.parse(data) as Envelope); }
    close(code?: number): void { this.emit('close', code ?? 1000); }
    terminate(): void {}
    on(event: string, cb: (...args: never[]) => void): void {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), cb as (...args: unknown[]) => void]);
    }
    emit(event: string, ...args: unknown[]): void {
      for (const cb of this.handlers.get(event) ?? []) cb(...args);
    }
    push(env: Envelope): void { this.emit('message', { toString: () => JSON.stringify(env) }); }
    ack(): void {
      this.emit('open');
      this.push({
        v: PROTOCOL_VERSION,
        kind: 'hello-ack',
        payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: 'host-z', userId: 'unit-user', capabilities: [] },
      });
    }
  }

  vi.useFakeTimers();
  const sockets: StubWs[] = [];
  const client = new RoutedDeviceLinkClient(
    {
      getWsUrl: () => 'ws://agent-net-primary',
      getToken: async () => 'agent-net-local-node',
      getHello: () => ({ deviceName: 'host-z', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (url) => {
        const ws = new StubWs(url, true);
        sockets.push(ws);
        return ws;
      },
    },
    undefined,
    {
      active: () => true,
      useForPeer: (peer) => peer === 'ctrl-a',
      options: {
        getWsUrl: () => 'ws://legacy-direct',
        getToken: async () => 'account-token',
        getHello: () => ({ deviceName: 'host-z', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
        directRuntime: desktopDirectRuntime,
        directRuntimeEnabled: () => true,
        createWebSocket: (url) => {
          const ws = new StubWs(url, false);
          sockets.push(ws);
          return ws;
        },
      },
    },
  );

  try {
    client.onFrame(() => undefined);
    client.start();
    await vi.advanceTimersByTimeAsync(1);
    const primaryWs = sockets.find((s) => s.url === 'ws://agent-net-primary')!;
    const legacyWs = sockets.find((s) => s.url === 'ws://legacy-direct')!;
    primaryWs.ack();
    legacyWs.ack();
    await vi.advanceTimersByTimeAsync(1);

    legacyWs.push({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: 'open-direct-1',
      src: 'ctrl-a',
      dst: 'host-z',
      payload: {
        controllerName: 'Controller',
        protocolVersion: PROTOCOL_VERSION,
        appVersion: '1',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DIRECT_LINK_CAPABILITY],
        transportStreamId: 'stream-ctrl-a',
        transportBaseSeq: 1,
      },
    });
    await vi.advanceTimersByTimeAsync(1);
    client.sendLinkAccept('ctrl-a', 'open-direct-1', { appVersion: '1', allowlistHash: 'unit' });
    await vi.advanceTimersByTimeAsync(1);

    const legacyConn = client.legacyConnection()!;
    const localStreamId = (legacyConn as unknown as {
      peerTransport: Map<string, { streamId: string }>;
    }).peerTransport.get('ctrl-a')!.streamId;

    legacyWs.push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'ctrl-a',
      dst: 'host-z',
      payload: {
        channel: DIRECT_LINK_SIGNAL,
        payload: {
          action: 'offer',
          id: 'conn-direct-1',
          stream: 'stream-ctrl-a',
          targetStream: localStreamId,
          sdp: 'v=0\r\nremote-offer',
        },
      },
    });
    await vi.advanceTimersByTimeAsync(1);
    const acceptCmd = fake.commands.find((cmd) => cmd.action === 'accept' && cmd.connection === 'conn-direct-1');
    expect(acceptCmd).toBeDefined();
    fake.handlers.get('direct-link:host:event')!(trustedEvent(), { type: 'open', connection: 'conn-direct-1' });
    await vi.advanceTimersByTimeAsync(1);

    fake.commands.length = 0;
    legacyWs.sent.length = 0;
    legacyWs.push({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'req-normal-1',
      src: 'ctrl-a',
      dst: 'host-z',
      payload: { channel: 'local-db:sessions:list', args: [] },
    });
    await vi.advanceTimersByTimeAsync(1);
    client.sendInvokeResult('ctrl-a', 'req-normal-1', { ok: true, result: { marker: NORMAL_MARKER } });
    expect(fake.commands.some((cmd) => cmd.action === 'send' && cmd.text.includes(NORMAL_MARKER))).toBe(true);

    const pixelPayload = {
      ok: true as const,
      result: {
        version: 1,
        status: 'ok',
        mimeType: 'image/jpeg',
        dataBase64: SYNTHETIC_JPEG,
        width: 320,
        height: 180,
        capturedAt: '2026-12-04T00:00:00.000Z',
      },
    };
    const fallbackPayload = {
      ok: true as const,
      result: { version: 1, status: 'unavailable', capturedAt: '2026-12-04T00:00:00.000Z' },
    };

    let authorized = true;
    legacyWs.sent.length = 0;
    legacyWs.push({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'req-thumb-direct-ok',
      src: 'ctrl-a',
      dst: 'host-z',
      payload: { channel: REMOTE_DESKTOP_THUMBNAIL_CHANNEL, args: [{ version: 1, maxWidth: 640 }] },
    });
    await vi.advanceTimersByTimeAsync(1);
    client.sendInvokeResult('ctrl-a', 'req-thumb-direct-ok', pixelPayload, {
      authorizeSend: () => authorized,
      ephemeral: true,
      fallbackPayload,
    });
    expect(fake.commands.some((cmd) => cmd.action === 'send' && cmd.text.includes(SYNTHETIC_JPEG))).toBe(false);
    expect(legacyWs.sent.some((frame) => JSON.stringify(frame).includes(SYNTHETIC_JPEG))).toBe(true);

    authorized = false;
    legacyWs.sent.length = 0;
    legacyWs.push({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'req-thumb-direct-revoked',
      src: 'ctrl-a',
      dst: 'host-z',
      payload: { channel: REMOTE_DESKTOP_THUMBNAIL_CHANNEL, args: [{ version: 1, maxWidth: 640 }] },
    });
    await vi.advanceTimersByTimeAsync(1);
    client.sendInvokeResult('ctrl-a', 'req-thumb-direct-revoked', pixelPayload, {
      authorizeSend: () => authorized,
      ephemeral: true,
      fallbackPayload,
    });
    expect(fake.commands.some((cmd) => cmd.action === 'send' && cmd.text.includes(SYNTHETIC_JPEG))).toBe(false);
    expect(legacyWs.sent.some((frame) => JSON.stringify(frame).includes(SYNTHETIC_JPEG))).toBe(false);
    const allRevokedOut = [
      ...fake.commands.filter((cmd) => cmd.action === 'send').map((cmd) => cmd.text),
      ...legacyWs.sent.map((frame) => JSON.stringify(frame)),
    ];
    const revokedDecoded = allRevokedOut
      .map(decodeInvokeResult)
      .find((item) => item?.id === 'req-thumb-direct-revoked');
    expect(revokedDecoded?.payload).toEqual(fallbackPayload);

    const rtcSent: string[] = [];
    const hostBridge = createDirectRuntimeHost(
      {
        create: () => ({
          offer: async () => 'sdp',
          accept: async () => 'sdp',
          answer: async () => undefined,
          send: (text) => { rtcSent.push(text); },
          bufferedAmount: 0,
          close: () => undefined,
        }),
      },
      () => undefined,
    );
    await hostBridge.command({ id: 'boot', action: 'accept', connection: 'conn-direct-1', sdp: 'v=0\r\n' });
    for (const cmd of fake.commands) {
      if (cmd.action === 'send') await hostBridge.command(cmd);
    }
    expect(rtcSent.some((text) => text.includes(NORMAL_MARKER))).toBe(true);
    expect(rtcSent.some((text) => text.includes(SYNTHETIC_JPEG))).toBe(false);
    hostBridge.dispose();

    authorized = true;
    legacyWs.asyncQueuedSend = true;
    fake.commands.length = 0;
    legacyWs.sent.length = 0;
    legacyWs.push({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'req-thumb-only-async-ipc',
      src: 'ctrl-a',
      dst: 'host-z',
      payload: { channel: REMOTE_DESKTOP_THUMBNAIL_CHANNEL, args: [{ version: 1, maxWidth: 640 }] },
    });
    await vi.advanceTimersByTimeAsync(1);
    client.sendInvokeResult('ctrl-a', 'req-thumb-only-async-ipc', pixelPayload, {
      authorizeSend: () => authorized,
      ephemeral: true,
      fallbackPayload,
    });
    expect(fake.commands.some((cmd) => cmd.action === 'send' && cmd.text.includes(SYNTHETIC_JPEG))).toBe(false);
    expect(legacyWs.sent.some((frame) => JSON.stringify(frame).includes(SYNTHETIC_JPEG))).toBe(false);
    const asyncOnlyDecoded = fake.commands
      .filter((cmd) => cmd.action === 'send')
      .map((cmd) => decodeInvokeResult(cmd.text))
      .find((item) => item?.id === 'req-thumb-only-async-ipc');
    expect(asyncOnlyDecoded?.payload).toEqual(fallbackPayload);
  } finally {
    client.stop();
  }
});
