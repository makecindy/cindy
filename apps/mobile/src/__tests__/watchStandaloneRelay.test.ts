import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Envelope } from '@cindy/device-link';
import { projectWatchApprovalItem } from '@/watch-voice/projections';
import type { WatchStandaloneAuthBundle } from '@/watch-voice/protocol';
import {
  WatchStandaloneAuthManager,
  WatchStandaloneRelayClient,
  type WatchStandaloneSocketLike,
} from '@/watch-voice/standaloneRelay';

function credential(): WatchStandaloneAuthBundle {
  return {
    version: 1, accountId: 'a', realm: 'global', authScheme: 'Bearer', accessToken: 'invalid-test-value',
    relayWsUrl: 'wss://relay.example.invalid/api/device-link/ws',
    issuedAtMs: Date.now(), expiresAtMs: Date.now() + 90_000,
    knownHosts: [{ deviceId: 'd', name: 'Mac', online: true }], companions: [],
  };
}

class Relay implements WatchStandaloneSocketLike {
  readonly sent: Envelope[] = [];
  readonly close = vi.fn();
  readonly invoke = vi.fn((_channel: string): unknown => undefined);
  userId = 'a';
  autoAccept = true;
  private receive = (_data: string) => {};

  onOpen(handler: () => void) { handler(); }
  onClose() {}
  onError() {}
  onMessage(handler: (data: string) => void) { this.receive = handler; }

  emit(frame: Omit<Envelope, 'v'>) {
    this.receive(JSON.stringify({ v: 1, ...frame }));
  }

  send(data: string) {
    const frame: Envelope = JSON.parse(data);
    this.sent.push(frame);
    if (frame.kind === 'hello') {
      this.emit({ kind: 'hello-ack', payload: { deviceId: 'w', userId: this.userId, serverProtocolVersion: 1 } });
    } else if (frame.kind === 'link-open' && this.autoAccept) {
      this.accept(frame.id);
    } else if (frame.kind === 'invoke') {
      const result = this.invoke((frame.payload as { channel: string }).channel);
      if (result !== undefined) this.emit({ kind: 'invoke-result', id: frame.id, src: frame.dst, payload: { ok: true, result } });
    }
  }

  accept(id?: string) {
    this.emit({ kind: 'link-accept', id, src: 'd', payload: { appVersion: '1', allowlistHash: 'hash' } });
  }
}

function setup() {
  const auth = new WatchStandaloneAuthManager();
  auth.store(credential());
  const socket = new Relay();
  const create = vi.fn(() => socket);
  const onPush = vi.fn();
  const client = new WatchStandaloneRelayClient(auth, create, { onPush });
  return { auth, socket, create, onPush, client };
}

afterEach(() => vi.useRealTimers());

describe('Watch standalone relay', () => {
  it('never opens a socket for an insecure URL or invalid clock', async () => {
    for (const patch of [
      { relayWsUrl: 'ws://relay.example.invalid/api/device-link/ws' },
      { relayWsUrl: 'wss://a@relay.example.invalid/api/device-link/ws' },
      { relayWsUrl: 'wss://relay.example.invalid/api/device-link/ws?q=x' },
      { expiresAtMs: Number.NaN },
      { accessToken: 'invalid\r\nheader' },
    ]) {
      const { auth, create, client } = setup();
      auth.store({ ...credential(), ...patch });
      expect(auth.getStatus().valid).toBe(false);
      expect(await client.connect()).toBe(false);
      expect(create).not.toHaveBeenCalled();
    }
  });

  it('fails an acknowledgement for another account and never sends a bearer inside the wire protocol', async () => {
    const { socket, client } = setup();
    socket.userId = 'other';
    expect(await client.connect()).toBe(false);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(JSON.stringify(socket.sent)).not.toContain('invalid-test-value');
  });

  it('shares the handshake and peer link, ignores mismatched and unsolicited responses, and clears waiters on close', async () => {
    const { socket, client, create, onPush } = setup();
    expect(await Promise.all([client.connect(), client.connect()])).toEqual([true, true]);
    expect(create).toHaveBeenCalledOnce();
    socket.autoAccept = false;
    socket.accept('unsolicited');
    expect(await client.ensureLink('unregistered')).toBe(false);
    const links = [client.ensureLink('d'), client.ensureLink('d')];
    expect(socket.sent.filter((frame) => frame.kind === 'link-open')).toHaveLength(1);
    socket.accept('wrong');
    const push = { kind: 'push', src: 'd', payload: { channel: 'local-db:sessions:patched', payload: {} } } as const;
    socket.emit(push);
    expect(onPush).not.toHaveBeenCalled();
    socket.accept(socket.sent.at(-1)?.id);
    expect(await Promise.all(links)).toEqual([true, true]);
    socket.emit(push);
    expect(onPush).toHaveBeenCalledOnce();
    const result = client.invoke('d', 'maker:list-active', []);
    await Promise.resolve();
    const id = socket.sent.at(-1)?.id;
    socket.emit({ kind: 'invoke-result', id, src: 'other', payload: { ok: true, result: 'wrong' } });
    socket.emit({ kind: 'invoke-result', id, src: 'd', payload: { ok: 'true' } });
    socket.emit({ kind: 'link-close', src: 'd', payload: { reason: 'revoked' } });
    expect(await result).toMatchObject({ ok: false, code: 'DEVICE_OFFLINE' });
    socket.emit(push);
    expect(onPush).toHaveBeenCalledOnce();
    client.disconnect();
  });

  it('rejects delayed socket creation after a revoke and an older queued credential replay', async () => {
    const { auth, socket } = setup();
    const bundle = auth.getBundle()!;
    let deliver!: (value: Relay) => void;
    const client = new WatchStandaloneRelayClient(auth, () => new Promise<Relay>((resolve) => { deliver = resolve; }));
    const connected = client.connect();
    expect(auth.revoke('other')).toBe(false);
    expect(auth.revoke('a')).toBe(true);
    expect(await connected).toBe(false);
    auth.store(bundle);
    expect(auth.getValidBundle()).toBeNull();
    deliver(socket);
    await Promise.resolve();
    expect(socket.close).toHaveBeenCalledOnce();
    expect(socket.sent).toEqual([]);
  });

  it('closes on expiry without polling and cancels in-flight invocations on rotation', async () => {
    vi.useFakeTimers();
    const { auth, client, socket } = setup();
    expect(await client.connect()).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socket.sent.map((frame) => frame.kind)).toEqual(['hello']);
    expect(client.isConnected()).toBe(false);
    auth.store(credential());
    expect(await client.connect()).toBe(true);
    expect(await client.ensureLink('d')).toBe(true);
    const pending = client.invoke('d', 'maker:list-active', []);
    await Promise.resolve();
    auth.store({ ...credential(), accessToken: 'invalid-replacement' });
    expect(await pending).toMatchObject({ ok: false, code: 'NOT_CONNECTED' });
    expect(socket.close).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('applies active v2 and legacy snapshots to the correct sessions', async () => {
    const { socket, client } = setup();
    expect(await client.connect()).toBe(true);
    const rows = [{ id: 's', lastMessagePreview: 'Done' }, { id: 'hidden', status: 'archived' }, { id: 'running' }];
    const sessions = [
      { sessionId: 'running', isTurnRunning: true },
      { sessionId: 's', activityPhase: 'needs-interaction', activityLastActivityAtMs: 12 },
    ];
    for (const snapshot of [sessions, { format: 'active-sessions-v2', sessions }]) {
      socket.invoke.mockImplementation((channel) => channel === 'maker:list-active' ? snapshot : rows);
      expect(await client.listSessions('d')).toMatchObject([
        { id: 's', status: 'waiting_approval', updatedAtMs: 12, conclusion: 'Done' },
        { id: 'running', status: 'running' },
      ]);
    }
    client.disconnect();
  });

  it('only allows an unchanged read once, rejects stale cards and negative receipts', async () => {
    const { socket, client } = setup();
    expect(await client.connect()).toBe(true);
    const entry = { request: { kind: 'permission', requestId: 'r', toolName: 'Read', input: { file_path: '/work/report.md' } } };
    const item = projectWatchApprovalItem(entry, { deviceId: 'd', sessionId: 's', sessionTitle: 'Report' })!;
    let current = entry;
    let accepted = false;
    socket.invoke.mockImplementation((channel) => channel === 'maker:get-pending-interactions' ? [current] : { accepted });
    const approve = () => client.resolveApproval('d', 's', 'r', 'allow_once', item);
    current = { request: { ...entry.request, toolName: 'Write' } };
    expect(await approve()).toBe('failed');
    const write = projectWatchApprovalItem(current, { deviceId: 'd', sessionId: 's', sessionTitle: 'Report' })!;
    expect(await client.resolveApproval('d', 's', 'r', 'allow_once', { ...write, requiresPhone: false })).toBe('failed');
    current = { request: { ...entry.request, input: { file_path: '/work/other.md' } } };
    expect(await approve()).toBe('failed');
    current = entry;
    expect(await client.resolveApproval('d', 's', 'r', 'always_allow', item)).toBe('failed');
    expect(socket.invoke.mock.calls.some(([channel]) => channel === 'maker:resolve-interaction')).toBe(false);
    expect(await approve()).toBe('failed');
    accepted = true;
    expect(await Promise.all([approve(), approve()])).toEqual(['resolved', 'failed']);
    expect(socket.sent.at(-1)?.payload).toEqual({
      channel: 'maker:resolve-interaction', args: ['r', { kind: 'permission', behavior: 'allow' }],
    });
    client.disconnect();
  });
});
