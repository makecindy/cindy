import { afterEach, expect, it, vi } from 'vitest';
import type { DirectRuntimeCommand, DirectRuntimeEvents } from '@cindy/device-link';
import { DIRECT_LINK_LOCAL } from '../../../shared/directLink';
type CaptureContents = { mainFrame: object; isDestroyed(): boolean; send(name: string, command: DirectRuntimeCommand): void };
const fake = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(), commands: [] as DirectRuntimeCommand[],
  starts: 0, closes: 0, failed: undefined as (() => void) | undefined,
  ready: undefined as Promise<void> | undefined,
  sender: undefined as CaptureContents | undefined, scope: 'initial',
}));
const trustedEvent = () => ({ trusted: true, sender: fake.sender, senderFrame: fake.sender?.mainFrame });
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => fake.handlers.set(name, fn) } }));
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
      isDestroyed: () => fake.sender !== sender,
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
    if (sender) finish?.(sender, () => {});
  }
  registered(event: { trusted: boolean }) { this.assertSender(event); }
  assertSender(event: { trusted: boolean }) { if (!event.trusted) throw new Error('PERMISSION_DENIED'); }
} }));
import { desktopAgentNetRtcRuntime, desktopDirectRuntime } from '../directLink';

afterEach(() => { desktopDirectRuntime.suspend?.(); fake.commands = []; fake.ready = undefined; fake.scope = 'initial'; vi.useRealTimers(); });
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
