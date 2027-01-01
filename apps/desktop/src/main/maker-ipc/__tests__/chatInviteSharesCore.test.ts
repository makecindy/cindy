import { createServer } from 'node:http';
import { once } from 'node:events';
import { it, expect } from 'vitest';
import { createChatInviteShares } from '../chatInviteSharesCore.js';

it('binds loopback share traffic and receipts to the original account and realm', async () => {
  const id = 'A'.repeat(32), token = 't'.repeat(43);
  let realm = 'global', generation = 3, held = false, leased = true;
  let afterRequest = () => {};
  let base = '';
  const seen: Array<{ path?: string; bearer?: string; body: Record<string, unknown> }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    seen.push({ path: req.url, bearer: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') });
    afterRequest();
    const reply = req.url === '/api/shares' ? { shareId: id, url: base + '/chat-invite/' + id,
      schemaVersion: 1, kind: 'chat-invite', includeAttribution: true } : req.url?.endsWith('/token') ? { token } : { revoked: true };
    res.end(JSON.stringify(reply));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('expected local port');
    base = 'http://127.0.0.1:' + address.port;
    const shares = createChatInviteShares({ endpoint: () => base, packaged: () => false, region: () => realm,
      account: () => ({ mode: 'cloud', user: { id: 'original' }, ownerGeneration: generation }), realm: () => realm,
      token: () => 'synthetic-token', refresh: async () => false, fetch });
    const controller = new AbortController();
    const requested = generation;
    const access = { signal: controller.signal, assertWritable() { if (held) throw Error('held'); },
      assertDeliveryCurrent() { if (!leased || generation !== requested) throw Error('retired'); } };
    afterRequest = () => { held = true; };
    expect(await shares.createChatInviteShare('room', token, 'actor', access)).toBe(base + '/chat-invite/' + id);
    expect(seen[0]).toMatchObject({ bearer: 'Bearer synthetic-token', body: { authRealm: realm, reference: 'room', actorId: 'actor' } });
    await expect(shares.notifyChatInviteRevoked(id, access)).rejects.toThrow('held');
    held = false;
    leased = false;
    await expect(shares.createChatInviteShare('room', token, 'actor', access)).rejects.toThrow('retired');
    leased = true;
    generation++;
    await expect(shares.resolveChatInviteShare(id, access)).rejects.toThrow('retired');
    expect(seen).toHaveLength(1);
    generation = requested;
    afterRequest = () => {};
    expect(await shares.resolveChatInviteShare(id, access)).toBe(token);
    expect(seen[1]?.bearer).toBeUndefined();
    await shares.notifyChatInviteRevoked(id, access);
    expect(seen[2]?.path).toBe('/api/chat-invites/' + id + '/revoked');
    afterRequest = () => { realm = 'cn'; };
    await expect(shares.resolveChatInviteShare(id, access)).rejects.toThrow('OWNER_CHANGED');
    afterRequest = () => { controller.abort(); };
    await expect(shares.notifyChatInviteRevoked(id, access)).rejects.toThrow();
    expect(seen).toHaveLength(5);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
});
