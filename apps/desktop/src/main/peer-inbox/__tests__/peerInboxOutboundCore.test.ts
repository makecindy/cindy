import { describe, expect, it } from 'vitest';

import { PeerInboxError, type PeerInbox } from '../peerInboxCore.js';
import { createPeerOutbound, isPeerTargetId, parsePeerTargetId } from '../peerInboxOutboundCore.js';
import type { PeerInboxAction } from '../../../shared/peerInbox.js';

const LIN = '00000000-0000-4000-8000-000000000002';
const assertCurrent = () => {};
const KAI = '00000000-0000-4000-8000-000000000003';

function stub(options: { available?: boolean; handlesHere?: boolean; fail?: unknown; beforeSync?: () => void } = {}) {
  const acts: PeerInboxAction[] = [];
  const operationIds: Array<string | undefined> = [];
  const queries: string[] = [];
  let available = options.available ?? true;
  let syncs = 0;
  const inbox = {
    snapshot: () => ({ available, handlesHere: options.handlesHere ?? true }),
    sync: async () => { syncs += 1; options.beforeSync?.(); },
    targets: async (query: string) => {
      queries.push(query);
      return [
        { id: LIN, name: 'Lin', enterpriseName: 'Lin Chen', department: 'Platform', orgName: 'Studio', receiving: true },
        { id: KAI, name: 'Kai', receiving: false },
      ];
    },
    act: async (action: PeerInboxAction, sendOptions?: { operationId?: string }) => {
      acts.push(action);
      operationIds.push(sendOptions?.operationId);
      if (options.fail) throw options.fail;
      return { id: 'message-1' };
    },
  } as unknown as PeerInbox;
  return { inbox, acts, operationIds, queries, syncs: () => syncs, goOnline: () => { available = true; } };
}

describe('Cindy message outbound channel', () => {
  it('lists only people who receive messages, under the cindy channel', async () => {
    const h = stub();
    const list = await createPeerOutbound(() => h.inbox).list('lin');
    expect(h.queries).toEqual(['lin']);
    expect(list.targets).toEqual([expect.objectContaining({
      target_id: `cindy:${LIN}`, channel: 'cindy', transport: 'personal', kind: 'dm', name: 'Lin Chen',
      scope_name: 'Platform · Studio', can_send_text: true, can_send_file: false,
    })]);
    expect(list.channel).toMatchObject({ channel: 'cindy', available: true });
    expect(list.channel.formatting.guidance).toContain("other person's Cindy");
  });

  it('reports the channel as unavailable without an inbox or while it cannot be reached', async () => {
    expect((await createPeerOutbound(() => null).list(undefined)).channel).toMatchObject({ available: false });
    const offline = stub({ available: false });
    const list = await createPeerOutbound(() => offline.inbox).list(undefined);
    expect(offline.syncs()).toBe(1);
    expect(list).toMatchObject({ targets: [], channel: { available: false } });
    expect(await createPeerOutbound(() => null).send({ targetId: `cindy:${LIN}`, text: 'hi', sessionId: 'task-1' }, assertCurrent))
      .toMatchObject({ ok: false, errorCode: 'CHANNEL_UNAVAILABLE', retryable: true });
  });

  it('sends from the asking task and says where the reply will land', async () => {
    const here = stub();
    const sent = await createPeerOutbound(() => here.inbox).send({ targetId: `cindy:${LIN}`, text: 'when is the release?', sessionId: 'task-1' }, assertCurrent);
    expect(here.acts).toEqual([{ kind: 'send', to: LIN, text: 'when is the release?', sessionId: 'task-1' }]);
    expect(sent).toMatchObject({ ok: true, deliveryState: 'sent', messageId: 'message-1', target_id: `cindy:${LIN}`, channel: 'cindy' });
    expect(sent.ok && sent.note).toContain('comes back into this session');

    const elsewhere = stub({ handlesHere: false });
    const other = await createPeerOutbound(() => elsewhere.inbox).send({ targetId: `cindy:${LIN}`, text: 'hi', sessionId: 'task-1' }, assertCurrent);
    expect(other.ok && other.note).toContain('under Messages');
  });

  it('derives a stable server-compatible operation ID per asking task and key', async () => {
    const h = stub();
    const port = createPeerOutbound(() => h.inbox);
    const input = { targetId: `cindy:${LIN}`, text: 'hi', sessionId: 'task-1', idempotencyKey: '第一次 / retry' };
    await port.send(input, assertCurrent);
    await port.send(input, assertCurrent);
    await port.send({ ...input, sessionId: 'task-2' }, assertCurrent);
    expect(h.operationIds[0]).toMatch(/^peer-inbox\.im\.[0-9a-f]{64}$/);
    expect(h.operationIds[1]).toBe(h.operationIds[0]);
    expect(h.operationIds[2]).not.toBe(h.operationIds[0]);
  });

  it('checks authorization again after refreshing the transport', async () => {
    let current = true;
    const h = stub({ available: false, beforeSync: () => {
      current = false;
      h.goOnline();
    } });
    const verify = () => { if (!current) throw new Error('CALLER_CHANGED'); };
    await expect(createPeerOutbound(() => h.inbox).send({
      targetId: `cindy:${LIN}`, text: 'hi', sessionId: 'task-1',
    }, verify)).rejects.toThrow('CALLER_CHANGED');
    expect(h.acts).toEqual([]);
  });

  it('rejects malformed targets and oversized text before reaching the server', async () => {
    const h = stub();
    const port = createPeerOutbound(() => h.inbox);
    expect(await port.send({ targetId: 'cindy:someone', text: 'hi', sessionId: 'task-1' }, assertCurrent)).toMatchObject({ ok: false, errorCode: 'INVALID_TARGET_ID' });
    expect(await port.send({ targetId: `cindy:${LIN}`, text: 'x'.repeat(8001), sessionId: 'task-1' }, assertCurrent)).toMatchObject({ ok: false, errorCode: 'TEXT_TOO_LONG' });
    expect(h.acts).toEqual([]);
    expect(parsePeerTargetId(` cindy:${LIN} `)).toBe(LIN);
    expect(parsePeerTargetId(`feishu:${LIN}`)).toBeNull();
    expect(isPeerTargetId('cindy:anything')).toBe(true);
    expect(isPeerTargetId('oc_123')).toBe(false);
  });

  it('turns server refusals into errors the model can act on', async () => {
    const limited = stub({ fail: new PeerInboxError('RATE_LIMITED', 429) });
    expect(await createPeerOutbound(() => limited.inbox).send({ targetId: `cindy:${LIN}`, text: 'hi', sessionId: 'task-1' }, assertCurrent))
      .toMatchObject({ ok: false, errorCode: 'RATE_LIMITED', retryable: true });
    const closed = stub({ fail: new PeerInboxError('INBOX_UNAVAILABLE', 403) });
    const refused = await createPeerOutbound(() => closed.inbox).send({ targetId: `cindy:${LIN}`, text: 'hi', sessionId: 'task-1' }, assertCurrent);
    expect(refused).toMatchObject({ ok: false, errorCode: 'UNAVAILABLE' });
    expect(refused).not.toHaveProperty('retryable');
  });
});
