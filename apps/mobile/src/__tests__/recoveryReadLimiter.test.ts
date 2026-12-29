import { describe, expect, it } from 'vitest';
import { RecoveryReadLimiter } from '@/device-link/recoveryReadLimiter';
import { SnapshotReadSupersededError } from '@/device-link/sessionSnapshotSingleFlight';

function fixture() {
  const limiter = new RecoveryReadLimiter();
  const sent: Array<{ name: string; resolve(value: string): void; reject(error: Error): void }> = [];
  const read = (name: string, round: AbortController, deviceId = 'host', channel = 'goal') => {
    const result = limiter.run(deviceId, channel, round.signal, () => new Promise<string>((resolve, reject) => {
      sent.push({ name, resolve, reject });
    })).catch((error: unknown) => error);
    return result;
  };
  const flush = async () => { for (let turn = 0; turn < 6; turn += 1) await Promise.resolve(); };
  return { sent, read, flush, names: () => sent.map((item) => item.name) };
}

describe('RecoveryReadLimiter', () => {
  it('holds the third read of a kind until one settles and drops readers retired while waiting', async () => {
    const { sent, read, flush, names } = fixture();
    const rounds = Array.from({ length: 4 }, () => new AbortController());
    void read('first', rounds[0]);
    rounds[0].abort();
    void read('second', rounds[1]);
    rounds[1].abort();
    const third = read('third', rounds[2]);
    expect(names()).toEqual(['first', 'second']);
    rounds[2].abort();
    expect(await third).toBeInstanceOf(SnapshotReadSupersededError);
    const fourth = read('fourth', rounds[3]);
    expect(names()).toEqual(['first', 'second']);
    sent[0].reject(new Error('no reply'));
    await flush();
    expect(names()).toEqual(['first', 'second', 'fourth']);
    sent[2].resolve('current');
    expect(await fourth).toBe('current');
  });

  it('never delays other computers or other kinds of reads', () => {
    const { read, names } = fixture();
    const round = new AbortController();
    void read('a1', round);
    void read('a2', round);
    void read('a3', round);
    void read('other-kind', round, 'host', 'projection');
    void read('other-host', round, 'other-host');
    expect(names()).toEqual(['a1', 'a2', 'other-kind', 'other-host']);
  });

  it('reports a failure of a retired read as superseded and keeps the original error otherwise', async () => {
    const { sent, read } = fixture();
    const retired = new AbortController();
    const old = read('old', retired);
    const current = read('current', new AbortController());
    retired.abort();
    sent[0].reject(new Error('late failure'));
    sent[1].reject(new Error('real failure'));
    expect(await old).toBeInstanceOf(SnapshotReadSupersededError);
    expect(await current).toEqual(new Error('real failure'));
  });
});
