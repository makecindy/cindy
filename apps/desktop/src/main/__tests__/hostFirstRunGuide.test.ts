import { EventEmitter, once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { findHostIpcEntry, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import type { ModelPageConnection } from '../../shared/officialModelPaging';
import { createHostIpcProxy } from '../host-ipc-proxy';

const channel = 'setup-migration:first-run-guide';
const entry = findHostIpcEntry(channel)!;
const guide = { show: true, migration: false, legacyMigrated: false };

afterEach(() => { vi.useRealTimers(); });

function setup(revokeOnTicket = false) {
  const owner = { dataOwnerId: 'account', ownerGeneration: 1, canEnterApp: true };
  const document = new AbortController();
  const events = new EventEmitter();
  const send = vi.fn(() => Response.json({ ok: true, result: guide }));
  let stream: ModelPageConnection | undefined;
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1', token: 'fixture', instanceId: 'host',
    readOwner: () => owner, applyAuthState: vi.fn(), modelConnection: () => stream,
    waitForGuideConnection: signal => once(events, 'ready', { signal }).then(([connection]) => connection),
    fetch: async url => {
      if (String(url).endsWith('ipc-manifest')) return Response.json({ protocol: 1, instanceId: 'host',
        entries: [{ channel, fingerprint: hostIpcFingerprint(entry) }] });
      if (String(url).endsWith(hostIpcPath(channel))) return send();
      if (revokeOnTicket) owner.canEnterApp = false;
      return Response.json({ ok: true, result: 'ticket' });
    },
  });
  const connect = () => {
    stream = { id: 'connection', instance: 'host', owner: { ...owner }, signal: new AbortController().signal };
    events.emit('ready', stream);
  };
  const invoke = () => proxy.invoke(entry, [{ ticket: 'guide' }], { id: 'window', signal: document.signal });
  return { invoke, send, connect, owner, document, events };
}

it.each(['ready', 'late', 'switch', 'close', 'revoked', 'ticket-revoked', 'replaced', 'timeout'])(
  'binds the first guide to its original window and account (%s)', async scenario => {
    vi.useFakeTimers();
    const { invoke, send, connect, owner, document, events } = setup(scenario === 'ticket-revoked');
    try {
      if (scenario === 'ready') connect();
      const pending = invoke().catch(error => error);
      await vi.advanceTimersByTimeAsync(300);
      if (scenario !== 'ready') expect(send).not.toHaveBeenCalled();
      if (scenario === 'switch') owner.ownerGeneration++;
      if (scenario === 'close') document.abort();
      if (scenario === 'revoked') owner.canEnterApp = false;
      if (scenario === 'timeout') await vi.advanceTimersByTimeAsync(5_000);
      if (scenario !== 'ready') connect();
      if (scenario === 'replaced') connect();
      const result = await pending;
      if (scenario === 'ready' || scenario === 'late') {
        expect(result).toEqual(guide);
        expect(send).toHaveBeenCalledOnce();
      } else {
        expect(result).toBeInstanceOf(Error);
        expect(send).not.toHaveBeenCalled();
      }
      expect(events.listenerCount('ready')).toBe(0);
    } finally {
      document.abort();
    }
  },
);
