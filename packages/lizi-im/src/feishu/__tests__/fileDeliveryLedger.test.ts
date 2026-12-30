import { describe, expect, it, vi } from 'vitest';
import { FileDeliveryLedger, UnknownTopicReceipts, type FileDeliveryPayload, type FileDeliveryReceipt } from '../fileDeliveryLedger.js';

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

describe('delivery rollback after a failed ledger write', () => {
  const assertCurrent = () => {};
  const unknown = { ok: false, reason: 'DELIVERY_UNKNOWN' };

  function failNextWrite(h: ReturnType<typeof fixture>) {
    h.storage.write.mockImplementationOnce(() => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });
  }

  it.each(['UPLOAD_FAIL', 'SEND_REJECTED:9999'])(
    'recovers a verified non-delivery after failed rollback (%s)',
    async reason => {
      const h = fixture();
      const payload = snapshot();
      const send = vi.fn(async (): Promise<FileDeliveryReceipt> => ({ ok: true, messageId: 'om_1' }))
        .mockImplementationOnce(async () => {
          failNextWrite(h);
          return { ok: false, reason };
        });

      await expect(h.ledger.deliver('f1', assertCurrent, send, payload)).rejects.toThrow('disk full');
      const write = h.storage.write.getMockImplementation()!;
      h.storage.write.mockImplementation(() => { throw new Error('still full'); });
      await expect(h.ledger.pending()).resolves.toEqual([{ key: 'f1', state: 'pending', reason, payload }]);
      await expect(h.ledger.recoveryEntries()).resolves.toEqual([{ key: 'f1', state: 'pending', reason, payload }]);
      expect(h.state()).toMatchObject({ key: 'f1', state: 'sending' });
      h.storage.write.mockImplementation(write);
      failNextWrite(h);
      await expect(h.ledger.deliver('f1', assertCurrent, send)).rejects.toThrow('disk full');
      expect(send).toHaveBeenCalledTimes(1);
      await expect(h.ledger.deliver('f1', assertCurrent, send)).resolves.toEqual({ ok: true, messageId: 'om_1' });
      await expect(h.ledger.deliver('f1', assertCurrent, send)).resolves.toEqual({ ok: true, messageId: 'om_1' });
      expect(send).toHaveBeenCalledTimes(2);
      expect(h.state()).toEqual({ key: 'f1', state: 'sent', messageId: 'om_1' });
    },
  );

  it.each([
    ['accepted', async () => ({ ok: true, messageId: 'om_accepted' })],
    ['ambiguous', async () => ({ ok: false, reason: 'SEND_FAIL' })],
    ['rejected with a message ID', async () => ({ ok: false, reason: 'SEND_REJECTED:9999', messageId: 'om_seen' })],
    ['thrown transport failure', async () => { throw new Error('socket hang up'); }],
  ] as const)('blocks same-process resending after %s and a failed write', async (_label, outcome) => {
    const h = fixture();
    const send = vi.fn(async () => {
      failNextWrite(h);
      return outcome();
    });

    await expect(h.ledger.deliver('f1', assertCurrent, send, snapshot())).rejects.toThrow('disk full');
    await expect(h.ledger.pending()).resolves.toEqual([]);
    await expect(h.ledger.deliver('f1', assertCurrent, send)).resolves.toEqual(unknown);
    expect(h.state().state).toBe('uncertain');
    expect(send).toHaveBeenCalledOnce();
  });

  it('blocks resending after reconstructing the ledger with a stranded rollback', async () => {
    const h = fixture();
    const send = vi.fn(async () => {
      failNextWrite(h);
      return { ok: false, reason: 'UPLOAD_FAIL' };
    });

    await expect(h.ledger.deliver('f1', assertCurrent, send)).rejects.toThrow('disk full');
    const restarted = new FileDeliveryLedger(h.storage);
    await expect(restarted.recoveryEntries()).resolves.toEqual([
      { key: 'f1', state: 'uncertain', reason: 'DELIVERY_UNKNOWN' },
    ]);
    await expect(restarted.deliver('f1', assertCurrent, send)).resolves.toEqual(unknown);
    expect(send).toHaveBeenCalledOnce();
  });

  it('queues recovery behind the POST, isolates delivery keys and clears retry evidence before the next attempt', async () => {
    const h = fixture();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const upload = vi.fn(async () => {
      started.resolve();
      await release.promise;
      failNextWrite(h);
      return { ok: false, reason: 'UPLOAD_FAIL' };
    });

    const first = expect(h.ledger.deliver('f1', assertCurrent, upload, snapshot())).rejects.toThrow('disk full');
    await started.promise;
    const onRecovery = vi.fn();
    const recovery = h.ledger.pending().then(onRecovery);
    await Promise.resolve();
    expect(onRecovery).not.toHaveBeenCalled();
    release.resolve();
    await first;
    await recovery;
    expect(onRecovery).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ key: 'f1', state: 'pending' }),
    ]);

    const other = vi.fn(async () => ({ ok: true, messageId: 'om_other' }));
    await expect(h.ledger.deliver('f2', assertCurrent, other)).resolves.toEqual({ ok: true, messageId: 'om_other' });
    const retry = vi.fn(async () => ({ ok: true, messageId: 'om_1' }));
    await expect(h.ledger.deliver('f1', assertCurrent, retry)).resolves.toEqual({ ok: true, messageId: 'om_1' });
    await expect(h.ledger.deliver('f1', assertCurrent, retry)).resolves.toEqual({ ok: true, messageId: 'om_1' });
    expect(other).toHaveBeenCalledOnce();
    expect(retry).toHaveBeenCalledOnce();
    expect(h.state()).toEqual({ key: 'f1', state: 'sent', messageId: 'om_1' });
  });

  it('consumes the previous rollback evidence before a retry with an ambiguous outcome', async () => {
    const h = fixture();
    const send = vi.fn(async () => {
      failNextWrite(h);
      return { ok: false, reason: 'SEND_FAIL' };
    }).mockImplementationOnce(async () => {
      failNextWrite(h);
      return { ok: false, reason: 'UPLOAD_FAIL' };
    });

    await expect(h.ledger.deliver('f1', assertCurrent, send)).rejects.toThrow('disk full');
    await expect(h.ledger.deliver('f1', assertCurrent, send)).rejects.toThrow('disk full');
    await expect(h.ledger.deliver('f1', assertCurrent, send)).resolves.toEqual(unknown);
    expect(h.state().state).toBe('uncertain');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])('drops retry evidence when storage authority changes (before write: %s)', async changeBeforeWrite => {
    const h = fixture();
    let epoch = 0;
    const oldStorageAuthority = () => {
      if (epoch !== 0) throw new Error('old storage epoch');
    };
    const send = vi.fn(async () => {
      if (changeBeforeWrite) epoch++;
      else failNextWrite(h);
      return { ok: false, reason: 'UPLOAD_FAIL' };
    });

    await expect(h.ledger.deliver('f1', assertCurrent, send, snapshot(), oldStorageAuthority))
      .rejects.toThrow(changeBeforeWrite ? 'old storage epoch' : 'disk full');
    epoch++;
    await expect(h.ledger.pending()).resolves.toEqual([]);
    await expect(h.ledger.deliver('f1', assertCurrent, send)).resolves.toEqual(unknown);
    expect(h.state().state).toBe('uncertain');
    expect(send).toHaveBeenCalledOnce();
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
