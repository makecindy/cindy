import { describe, expect, it, vi } from 'vitest';
import { FileDeliveryLedger, UnknownTopicReceipts, type FileDeliveryPayload } from '../fileDeliveryLedger.js';

function snapshot(): FileDeliveryPayload {
  return { sessionId: 'task', lane: 'original', root: '/work', name: 'report.txt', filePath: '/work/report.txt',
    identity: 'account', digest: 'digest', base64: 'c25hcHNob3Q=', createdAt: Date.now() };
}

function fixture() {
  let raw: string | null = null;
  const storage = { read: () => raw, write: vi.fn((value: string) => { raw = value; }) };
  return { storage, ledger: new FileDeliveryLedger(storage), state: () => JSON.parse(raw!).entries[0] };
}
describe('attachment delivery receipts', () => {
  it.each(['pending', 'sent', 'uncertain', 'sending'] as const)('refreshes missing snapshots only for %s', async state => {
    const h = fixture();
    h.storage.write(JSON.stringify({ version: 1, entries: [{ key: 'key', state,
      ...(state === 'sent' ? { messageId: 'receipt' } : {}) }] }));
    const payload = snapshot();
    const send = vi.fn(async () => {
      expect(h.state().payload).toEqual(payload);
      return { ok: false, reason: 'UPLOAD_FAIL' };
    });
    await h.ledger.deliver('key', () => {}, send, payload);
    expect(send).toHaveBeenCalledTimes(state === 'pending' ? 1 : 0);
    if (state !== 'pending') expect(h.state().payload).toBeUndefined();
  });
  it.each(['authorization', 'storage', 'capacity'])('does not send when refreshing fails at %s', async failure => {
    const h = fixture();
    h.storage.write(JSON.stringify({ version: 1, entries: [{ key: 'key', state: 'pending' }] }));
    const payload = snapshot();
    if (failure === 'capacity') payload.base64 = 'a'.repeat(42 * 1024 * 1024 + 1);
    if (failure === 'storage') h.storage.write.mockImplementationOnce(() => { throw new Error('storage'); });
    const send = vi.fn();
    await expect(h.ledger.deliver('key', () => {
      if (failure === 'authorization') throw new Error('revoked');
    }, send, payload)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    expect(h.state()).toEqual({ key: 'key', state: 'pending' });
  });
  it('compacts confirmed receipts without resending them after reconstruction', async () => {
    const h = fixture();
    const receipts = new Map<string, string>();
    const storage = { ...h.storage, readReceipt: (key: string) => receipts.get(key) ?? null,
      writeReceipt: (key: string, id: string) => { receipts.set(key, id); } };
    h.storage.write(JSON.stringify({ version: 1, entries: Array.from({ length: 4096 }, (_, i) =>
      ({ key: 'old-' + i, state: 'sent', messageId: 'receipt-' + i })) }));
    const send = vi.fn(async () => ({ ok: true, messageId: 'new-receipt' }));
    expect(await new FileDeliveryLedger(storage).deliver('new', () => {}, send)).toEqual({ ok: true, messageId: 'new-receipt' });
    expect(receipts.size).toBe(32);
    expect(JSON.parse(storage.read()!).version).toBe(2);
    expect(await new FileDeliveryLedger(storage).deliver('old-0', () => {}, send)).toEqual({ ok: true, messageId: 'receipt-0' });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each([true, false])('keeps active receipt evidence if archive publication fails (throws: %s)', async throws => {
    const h = fixture();
    h.storage.write(JSON.stringify({ version: 1, entries: [{ key: 'old', state: 'sent', messageId: 'receipt' }] }));
    const storage = { ...h.storage, readReceipt: () => null, writeReceipt: () => { if (throws) throw new Error('archive unavailable'); } };
    const send = vi.fn();
    await expect(new FileDeliveryLedger(storage).deliver('new', () => {}, send))
      .rejects.toThrow(throws ? 'archive unavailable' : 'DELIVERY_STORAGE_FAILED');
    expect(h.state()).toMatchObject({ key: 'old', state: 'sent', messageId: 'receipt' });
    expect(send).not.toHaveBeenCalled();
  });
  it('reclaims expired bytes while retaining pending and unknown evidence', async () => {
    const h = fixture();
    h.storage.write(JSON.stringify({ version: 1, entries: ['pending', 'uncertain'].map(state => ({
      key: state, state, messageId: state === 'uncertain' ? 'accepted' : undefined,
      payload: { createdAt: Date.now() - 25 * 60 * 60 * 1000, base64: 'c25hcHNob3Q=', digest: 'digest', lane: 'original' },
    })) }));
    const entries = await h.ledger.recoveryEntries();
    expect(entries).toHaveLength(2);
    expect(entries.map(e => e.payload)).toEqual([
      expect.objectContaining({ base64: '', digest: 'digest', lane: 'original' }),
      expect.objectContaining({ base64: '', digest: 'digest', lane: 'original' }),
    ]);
    const send = vi.fn();
    expect(await new FileDeliveryLedger(h.storage).deliver('uncertain', () => {}, send)).toEqual({ ok: false, reason: 'DELIVERY_UNKNOWN' });
    expect(send).not.toHaveBeenCalled();
  });
  it('retains an unverified receipt and completes only after authorized read-only reconciliation', async () => {
    const h = fixture();
    const send = vi.fn(async () => ({ ok: false, messageId: 'accepted', reason: 'DELIVERY_UNKNOWN' }));
    await h.ledger.deliver('key', () => {}, send);
    expect(h.state()).toMatchObject({ state: 'uncertain', messageId: 'accepted' });
    const restarted = new FileDeliveryLedger(h.storage);
    expect(await restarted.reconcile('key', () => {}, async () => false)).toEqual({ ok: false, reason: 'DELIVERY_UNKNOWN' });
    await expect(restarted.reconcile('key', () => { throw new Error('revoked'); }, async () => true)).rejects.toThrow('revoked');
    expect(h.state().state).toBe('uncertain');
    expect(await restarted.reconcile('key', () => {}, async entry => entry.messageId === 'accepted')).toEqual({ ok: true, messageId: 'accepted' });
    expect(await restarted.deliver('key', () => {}, send)).toEqual({ ok: true, messageId: 'accepted' });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('persists before sending and deduplicates concurrent calls and process reconstruction', async () => {
    const h = fixture();
    const send = vi.fn(async () => {
      expect(h.state().state).toBe('sending');
      return { ok: true, messageId: 'receipt' };
    });
    const result = await Promise.all([h.ledger.deliver('key', () => {}, send), h.ledger.deliver('key', () => {}, send)]);
    expect(result).toEqual([{ ok: true, messageId: 'receipt' }, { ok: true, messageId: 'receipt' }]);
    await new FileDeliveryLedger(h.storage).deliver('key', () => {}, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(h.state().state).toBe('sent');
  });
  it.each([{ ok: true }, { ok: false, reason: 'SEND_FAIL' }])('holds ambiguous receipt %j without resending', async receipt => {
    const h = fixture(); const send = vi.fn(async () => receipt);
    expect(await h.ledger.deliver('key', () => {}, send)).toEqual({ ok: false, reason: 'DELIVERY_UNKNOWN' });
    expect(await new FileDeliveryLedger(h.storage).deliver('key', () => {}, send)).toEqual({ ok: false, reason: 'DELIVERY_UNKNOWN' });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('keeps upload failure pending and safely retries the same authorized request', async () => {
    const h = fixture();
    await h.ledger.deliver('key', () => {}, async () => ({ ok: false, reason: 'UPLOAD_FAIL' }));
    expect(h.state()).toMatchObject({ state: 'pending', reason: 'UPLOAD_FAIL' });
    expect(await new FileDeliveryLedger(h.storage).deliver('key', () => {}, async () => ({ ok: true, messageId: 'ok' })))
      .toEqual({ ok: true, messageId: 'ok' });
  });
  it('serializes recovery with an in-flight POST without marking it crashed', async () => {
    const h = fixture();
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const send = vi.fn(async () => { await wait; return { ok: true, messageId: 'receipt' }; });
    const delivery = h.ledger.deliver('key', () => {}, send);
    const recovery = h.ledger.pending();
    release();
    expect(await delivery).toEqual({ ok: true, messageId: 'receipt' });
    expect(await recovery).toEqual([]);
    expect(h.state().state).toBe('sent');
  });
  it('does not send on storage failure or revoked authority', async () => {
    const h = fixture(); const send = vi.fn();
    h.storage.write.mockImplementation(() => { throw new Error('disk'); });
    await expect(h.ledger.deliver('key', () => {}, send)).rejects.toThrow('disk');
    await expect(h.ledger.deliver('key', () => { throw new Error('revoked'); }, send)).rejects.toThrow('revoked');
    expect(send).not.toHaveBeenCalled();
  });
  it('receipt storage failure cannot become success or a duplicate after restart', async () => {
    const h = fixture();
    const send = vi.fn(async () => {
      h.storage.write.mockImplementationOnce(() => { throw new Error('disk after POST'); });
      return { ok: true, messageId: 'receipt' };
    });
    await expect(h.ledger.deliver('key', () => {}, send)).rejects.toThrow('disk after POST');
    expect(await new FileDeliveryLedger(h.storage).deliver('key', () => {}, send)).toEqual({ ok: false, reason: 'DELIVERY_UNKNOWN' });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('recovers a crashed sending record as uncertain, not completed or retryable', async () => {
    const h = fixture(); h.storage.write(JSON.stringify({ version: 1, entries: [{ key: 'key', state: 'sending' }] }));
    const send = vi.fn();
    expect(await h.ledger.deliver('key', () => {}, send)).toEqual({ ok: false, reason: 'DELIVERY_UNKNOWN' });
    expect(h.state().state).toBe('uncertain'); expect(send).not.toHaveBeenCalled();
  });
});

describe('unknown topic receipt storage', () => {
  it.each(['{', JSON.stringify({ version: 2, entries: [] }), 'x'.repeat(2 * 1024 * 1024 + 1)])(
    'refuses unreadable storage without clearing it', raw => {
      const write = vi.fn();
      const receipts = new UnknownTopicReceipts({ read: () => raw, write });
      expect(() => receipts.get('a'.repeat(64))).toThrow();
      expect(write).not.toHaveBeenCalled();
    });
  it('preserves an unknown after a failed durable write and reconstruction', () => {
    const entry = { key: 'a'.repeat(64), digest: 'b'.repeat(64), messageId: 'om_fixture' };
    const raw = JSON.stringify({ version: 1, entries: [entry] });
    const storage = { read: () => raw, write: () => { throw new Error('storage revoked'); } };
    expect(() => new UnknownTopicReceipts(storage).remove(entry.key)).toThrow('storage revoked');
    expect(new UnknownTopicReceipts(storage).get(entry.key)).toEqual(entry);
  });
  it('removes several reconciled keys in one durable write', () => {
    const entries = [
      { key: 'a'.repeat(64), digest: 'b'.repeat(64), messageId: 'om_old' },
      { key: 'c'.repeat(64), digest: 'd'.repeat(64) },
      { key: 'e'.repeat(64), digest: 'f'.repeat(64), messageId: 'om_keep' },
    ];
    let raw = JSON.stringify({ version: 1, entries });
    const write = vi.fn((value: string) => { raw = value; });
    const receipts = new UnknownTopicReceipts({ read: () => raw, write });
    receipts.remove(entries[0].key, entries[1].key);
    expect(write).toHaveBeenCalledOnce();
    expect(JSON.parse(raw).entries).toEqual([entries[2]]);
  });
  it('keeps all receipts when a batched removal fails to persist', () => {
    const entries = [
      { key: 'a'.repeat(64), digest: 'b'.repeat(64), messageId: 'om_old' },
      { key: 'c'.repeat(64), digest: 'd'.repeat(64) },
    ];
    const raw = JSON.stringify({ version: 1, entries });
    const receipts = new UnknownTopicReceipts({ read: () => raw, write: () => { throw new Error('storage unavailable'); } });
    expect(() => receipts.remove(entries[0].key, entries[1].key)).toThrow('storage unavailable');
    expect(receipts.get(entries[0].key)).toEqual(entries[0]);
  });
});
