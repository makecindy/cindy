import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AccountPreferenceError, createAccountPreferences, type AccountPreferenceRequest,
} from '../../account-preferences/accountPreferencesCore.js';
import { PEER_INBOX_PREFERENCE_KEY } from '../../../shared/peerInbox.js';
import { PeerInboxError, type PeerInboxOutcome } from '../peerInboxCore.js';
import { createPeerInboxHolder, type PeerInboxHost, type PeerInboxRoute } from '../peerInboxHolderCore.js';

const LIN = '00000000-0000-4000-8000-000000000002';
const MESSAGE = '10000000-0000-4000-8000-000000000001';
const REPLY = '10000000-0000-4000-8000-000000000002';
const ROUTE: PeerInboxRoute = { agentKind: 'codex', model: 'gpt-fixture', providerId: 'openai' };

type Sent = Parameters<PeerInboxHost['send']>[0];

const directories: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(directories.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

async function harness(options: {
  route?: PeerInboxRoute | null;
  message?: Record<string, unknown>;
  local?: unknown;
  usable?: string[];
  request?: AccountPreferenceRequest;
  preferenceRows?: () => unknown;
} = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'peer-inbox-holder-'));
  directories.push(dir);
  let owner = 'owner-a';
  const fileFor = () => path.join(dir, `${owner}.json`);
  if (options.local) await fs.writeFile(fileFor(), JSON.stringify(options.local));
  const sent: Sent[] = [];
  const paths: string[] = [];
  const settled: Array<{ path: string; body: unknown }> = [];
  const warnings: string[] = [];
  let broadcasts = 0;
  let outcome: ((messageId: string, sessionId: string, outcome: PeerInboxOutcome, clientId?: string) => Promise<void> | undefined) | null = null;
  let preferenceListener: ((key: string) => void) | null = null;
  const message = {
    id: MESSAGE, seq: '1', threadId: MESSAGE, fromId: LIN, toId: 'me', replyToId: null, text: 'Is the build green?',
    createdAt: '2026-12-17T00:00:00.000Z', recalled: false, state: 'new', handledAt: null, outcome: null,
    requestedAt: '2026-12-17T00:00:01.000Z', attempts: 0, claimed: false, ...options.message,
  };
  const request: AccountPreferenceRequest = options.request ?? (async (route, init) => {
    init.assertCurrent?.();
    paths.push(route);
    if (route === '/inbox/settings') return { enabled: true, deviceId: 'studio', thisDevice: 'studio', revision: 1, seenAt: null, unseen: 0 };
    if (route.startsWith('/inbox/messages?box=in')) return { messages: [message], people: { [LIN]: { id: LIN, name: 'Lin' } }, nextBefore: null };
    if (route.startsWith('/inbox/messages?box=out')) return { messages: [], people: {} };
    if (route === '/inbox/contacts') return [];
    if (route.startsWith('/preferences?') && options.preferenceRows) return options.preferenceRows();
    if (route.endsWith('/claim')) return { epoch: 1 };
    if (route.endsWith('/state') || route.endsWith('/release') || route === '/inbox/messages') {
      settled.push({ path: route, body: init.body });
      message.state = 'handled';
      return { id: REPLY };
    }
    return {};
  });
  const holder = createPeerInboxHolder({
    host: {
      send: async input => {
        sent.push(input);
        return { ok: true, targetSessionId: input.targetSessionId ?? 'task-new' };
      },
      isSessionUsable: async sessionId => (options.usable ?? []).includes(sessionId),
      hasPendingInput: async () => false,
      defaultRoute: () => options.route === null ? undefined : options.route ?? ROUTE,
      taskTitle: name => `Message from ${name}`,
      broadcast: () => { broadcasts += 1; },
    },
    request,
    preferences: createAccountPreferences({ request, operationPrefix: 'peer-inbox' }),
    subscribePreferenceChanges: listener => {
      preferenceListener = listener;
      return () => { preferenceListener = null; };
    },
    bindTurnOutcome: sink => {
      outcome = sink;
      return () => { outcome = null; };
    },
    ownerKey: () => owner,
    localStateFile: fileFor,
    deviceName: () => 'Studio',
    warn: text => warnings.push(text),
  });
  return {
    holder, sent, paths, settled, warnings,
    broadcasts: () => broadcasts,
    outcome: () => outcome,
    preferenceListener: () => preferenceListener,
    switchOwner: (next: string) => { owner = next; },
    readLocal: async () => JSON.parse(await fs.readFile(fileFor(), 'utf8')) as { sessions: Record<string, string>; claims: Record<string, unknown> },
  };
}

describe('Cindy message inbox holder', () => {
  it('opens a new task for a message with the default route and the sender as its source', async () => {
    const h = await harness();
    await h.holder.inbox().sync();
    expect(h.sent).toEqual([{
      route: ROUTE, title: 'Message from Lin', message: 'Is the build green?', clientId: `peer-inbox:${MESSAGE}:1`,
      sourcePlugin: { pluginId: `cindy-peer:${LIN}`, name: 'Lin' },
      peerInbox: { messageId: MESSAGE, claimClientId: `peer-inbox:${MESSAGE}:1` },
      assertCurrent: expect.any(Function),
    }]);
    expect((await h.readLocal()).sessions).toEqual({ [MESSAGE]: 'task-new' });
    expect(h.broadcasts()).toBeGreaterThan(0);
    h.holder.dispose();
  });

  it('sends a reply back into the task that asked, without opening another', async () => {
    const h = await harness({
      message: { replyToId: REPLY, requestedAt: null },
      local: { outbound: { [REPLY]: 'task-origin' } },
      usable: ['task-origin'],
      route: null,
    });
    await h.holder.inbox().sync();
    expect(h.sent).toEqual([expect.objectContaining({
      targetSessionId: 'task-origin', sourcePlugin: { pluginId: `cindy-peer:${LIN}:reply`, name: 'Lin' },
    })]);
    expect(h.sent[0]).not.toHaveProperty('route');
    h.holder.dispose();
  });

  it('marks the message failed when this computer has no model to open a task with', async () => {
    const h = await harness({ route: null });
    await h.holder.inbox().sync();
    expect(h.sent).toEqual([]);
    expect(h.settled).toEqual([{ path: `/inbox/messages/${MESSAGE}/release`, body: { epoch: 1 } }]);
    h.holder.dispose();
  });

  it('returns the finished turn as the reply to the sender', async () => {
    const h = await harness();
    await h.holder.inbox().sync();
    await h.outcome()!(MESSAGE, 'task-new', { kind: 'reply', text: 'Green since 14:00.' }, `peer-inbox:${MESSAGE}:1`);
    expect(h.settled).toEqual([expect.objectContaining({
      path: '/inbox/messages',
      body: expect.objectContaining({ to: LIN, replyToId: MESSAGE, text: 'Green since 14:00.', settle: { epoch: 1 } }),
    })]);
    h.holder.dispose();
  });

  it('starts a separate inbox when the signed-in account changes and stops the previous one', async () => {
    const h = await harness();
    const first = h.holder.inbox();
    await first.sync();
    expect(h.holder.inbox()).toBe(first);
    h.switchOwner('owner-b');
    const second = h.holder.inbox();
    expect(second).not.toBe(first);
    await expect(first.thread(MESSAGE)).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    const before = h.paths.length;
    await first.sync();
    expect(h.paths.length).toBe(before);
    h.holder.dispose();
  });

  it('reports account request failures with their server code and status', async () => {
    const h = await harness({ request: async () => { throw new AccountPreferenceError('NOT_HANDLING_DEVICE', 409); } });
    const failure = await h.holder.inbox().thread(MESSAGE).catch(error => error);
    expect(failure).toBeInstanceOf(PeerInboxError);
    expect(failure).toMatchObject({ code: 'NOT_HANDLING_DEVICE', status: 409 });
    h.holder.dispose();
  });

  it('reloads on its own preference only and detaches from the host on dispose', async () => {
    const h = await harness();
    h.preferenceListener()!('providers.index.v1');
    expect(h.paths).toEqual([]);
    h.preferenceListener()!(PEER_INBOX_PREFERENCE_KEY);
    await vi.waitFor(() => expect(h.paths).toContain('/inbox/settings'));
    h.holder.dispose();
    expect(h.preferenceListener()).toBeNull();
    expect(h.outcome()).toBeNull();
  });

  it('retries a damaged preference by itself, backs off, and fills the inbox once it recovers', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    let rows: unknown = { unexpected: true };
    const h = await harness({ preferenceRows: () => rows });
    const inbox = h.holder.inbox();
    const loads = () => h.paths.filter(route => route.startsWith('/preferences?')).length;
    await vi.advanceTimersByTimeAsync(0);
    expect(loads()).toBe(1);
    expect(inbox.snapshot()).toMatchObject({ available: true, settings: null, messages: [] });
    expect(h.warnings).toEqual(['Cindy message sync failed (INVALID_RESPONSE)']);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(loads()).toBe(2);
    expect(h.sent).toEqual([]);

    rows = [{ key: PEER_INBOX_PREFERENCE_KEY, value: { hourlyCap: 7 }, revision: 2 }];
    await vi.advanceTimersByTimeAsync(60_000);
    expect(loads()).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(loads()).toBe(3);
    expect(inbox.snapshot()).toMatchObject({ settings: { enabled: true }, preferences: { hourlyCap: 7 }, messages: [{ id: MESSAGE }] });
    h.holder.dispose();
  });

  it('keeps what the inbox already shows when a later preference load is damaged', async () => {
    let rows: unknown = [{ key: PEER_INBOX_PREFERENCE_KEY, value: { hourlyCap: 7 }, revision: 2 }];
    const h = await harness({ preferenceRows: () => rows });
    const inbox = h.holder.inbox();
    await inbox.sync();
    rows = [{ key: PEER_INBOX_PREFERENCE_KEY }];
    await inbox.sync();
    expect(h.warnings).toEqual(['Cindy message sync failed (INVALID_RESPONSE)']);
    expect(inbox.snapshot()).toMatchObject({ available: true, preferences: { hourlyCap: 7 }, messages: [{ id: MESSAGE }] });
    h.holder.dispose();
  });

  it('releases the running inbox so the next read starts a fresh one', async () => {
    const h = await harness();
    const first = h.holder.inbox();
    await first.sync();
    h.holder.release();
    const before = h.paths.length;
    await first.sync();
    expect(h.paths.length).toBe(before);
    expect(h.holder.inbox()).not.toBe(first);
    h.holder.dispose();
  });
});
