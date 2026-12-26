import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createGhostSecretStore, type GhostSecretStorageIo } from '../ghostSecretStoreCore.js';
import { handleGhostSecretsRequest } from '../../cindy-brain/runtime/ghostSecretsEndpoint.js';
import { ghostSecretHintStorageKey, ghostSecretStorageKey } from '../../../shared/providerSecrets.js';

type Failure = 'result' | 'throw';
const failureModes: Failure[] = ['result', 'throw'];
const OLD = 'fake-old-credential-1111';
const NEW = 'fake-new-credential-2222';
const SHORT = 'fake-short1';
const VALUE_KEY = ghostSecretStorageKey('demo', 'token');
const HINT_KEY = ghostSecretHintStorageKey('demo', 'token');
const LEGACY_HINT_KEY = 'ghost_hint__local__demo_token';
const BOUND_HINT_KEY = 'ghost_hint__bound__demo_token';
const HINT_KEYS = [HINT_KEY, LEGACY_HINT_KEY, BOUND_HINT_KEY];

function createDisk() {
  return {
    writeFailures: new Map<string, Failure>(),
    removeFailures: new Map<string, Failure>(),
  };
}

function createHarness(
  records = new Map<string, string>(),
  { revisioned = false, disk = createDisk() }: { revisioned?: boolean; disk?: ReturnType<typeof createDisk> } = {},
) {
  const { writeFailures, removeFailures } = disk;
  const beforeWrite = new Map<string, () => Failure | void>();
  const afterRead = new Map<string, () => void>();
  const afterSnapshot = new Map<string, () => void>();
  const reads = new Map<string, number>();
  let confirmationFails = false;
  const failConfirmation = (key: string) => {
    if (!confirmationFails || key !== VALUE_KEY) return;
    confirmationFails = false;
    throw new Error('keyring locked');
  };
  const runOnce = (hooks: Map<string, () => void>, key: string) => {
    const hook = hooks.get(key);
    hooks.delete(key);
    hook?.();
  };
  const finishRead = <T extends string | null>(key: string, value: T): T => {
    reads.set(key, (reads.get(key) ?? 0) + 1);
    runOnce(afterRead, key);
    return value;
  };
  const read = (key: string) => {
    failConfirmation(key);
    return finishRead(key, records.get(key) ?? null);
  };
  const io: GhostSecretStorageIo = {
    isAvailable: () => true,
    read,
    readStrict: read,
    saved: (key) => records.has(key),
    write(key, value) {
      const failure = beforeWrite.get(key)?.() ?? writeFailures.get(key);
      if (failure === 'throw') throw new Error(`disk failure ${value} /private/fixture`);
      if (failure === 'result') return false;
      records.set(key, value);
      return true;
    },
    remove(key) {
      const failure = removeFailures.get(key);
      if (failure === 'throw') throw new Error(`disk failure ${records.get(key)} /private/fixture`);
      if (failure === 'result') return { success: false, error: 'remove_failed' };
      records.delete(key);
      return { success: true };
    },
    list: () => [...records.keys()],
    ...(revisioned ? {
      snapshot(key: string) {
        failConfirmation(key);
        const value = records.get(key);
        if (value === undefined) return null;
        runOnce(afterSnapshot, key);
        return {
          revision: createHash('sha256').update(value).digest('hex'),
          decrypt: () => finishRead(key, value),
        };
      },
    } : {}),
  };
  const warn = vi.fn();
  const store = createGhostSecretStore(io, { warn });
  const request = (method: string, pathname: string, value?: string) => handleGhostSecretsRequest({
    method,
    pathname,
    ghostId: 'demo',
    userSecretKeys: ['token'],
    readBodyText: async () => JSON.stringify({ value }),
    vault: {
      saved: store.ghostSecretSaved,
      tail: store.readGhostSecretTail,
      store: (id, key, next) => store.storeGhostSecret(id, key, next, { strict: true }),
      remove: (id, key) => store.removeGhostSecret(id, key, { strict: true }),
    },
  });
  return {
    records, store, warn, writeFailures, removeFailures, beforeWrite, afterRead, afterSnapshot, reads,
    put: (value: string) => request('PUT', '/secrets/token', value),
    del: () => request('DELETE', '/secrets/token'),
    reopen: () => createHarness(records, { revisioned, disk }),
    failNextConfirmation: () => { confirmationFails = true; },
    failHintRemoval(mode: Failure) {
      for (const key of HINT_KEYS) removeFailures.set(key, mode);
    },
    onNextHintWrite(hook: () => Failure | void) {
      for (const key of HINT_KEYS) {
        beforeWrite.set(key, () => {
          for (const hintKey of HINT_KEYS) beforeWrite.delete(hintKey);
          return hook();
        });
      }
    },
    status: async () => JSON.parse((await request('GET', '/secrets')).body!)[0] as { saved: boolean; tail?: string },
    snapshotOnWrite(key: string) {
      const interrupted = new Map<string, string>();
      beforeWrite.set(key, () => {
        for (const [name, value] of records) interrupted.set(name, value);
      });
      return interrupted;
    },
  };
}

function expectRedacted(harness: ReturnType<typeof createHarness>) {
  const logs = JSON.stringify(harness.warn.mock.calls);
  for (const text of [OLD, NEW, '1111', '2222', 'disk failure', 'keyring locked', '/private/fixture']) {
    expect(logs).not.toContain(text);
  }
}

describe('plugin credential tail consistency', () => {
  it('shows the new tail after an interruption between the credential write and the hint write', async () => {
    const before = createHarness();
    await before.put(OLD);
    const interrupted = before.snapshotOnWrite(HINT_KEY);
    await before.put(NEW);

    expect(interrupted.get(VALUE_KEY)).toBe(NEW);
    expect(await createHarness(interrupted).status()).toMatchObject({ saved: true, tail: '2222' });
  });

  it('shows the retained tail after an interruption before the credential write', async () => {
    const before = createHarness();
    await before.put(OLD);
    const interrupted = before.snapshotOnWrite(VALUE_KEY);
    await before.put(NEW);

    expect(interrupted.get(VALUE_KEY)).toBe(OLD);
    expect(await createHarness(interrupted).status()).toMatchObject({ saved: true, tail: '1111' });
  });

  it.each(failureModes)('never shows the old tail when the hint write fails with %s', async (mode) => {
    const harness = createHarness();
    await harness.put(OLD);
    harness.writeFailures.set(HINT_KEY, mode);

    expect(await harness.put(NEW)).toEqual({ status: 204 });
    expect(harness.store.readGhostSecret('demo', 'token')).toBe(NEW);
    expect((await harness.status()).tail).not.toBe('1111');
    expect(await createHarness(new Map(harness.records)).status()).toMatchObject({ saved: true, tail: '2222' });
    expectRedacted(harness);
  });

  it.each(failureModes)('keeps the original credential and tail when the credential write fails with %s', async (mode) => {
    const harness = createHarness();
    await harness.put(OLD);
    harness.writeFailures.set(VALUE_KEY, mode);

    expect(await harness.put(NEW)).toEqual({ status: 500 });
    expect(harness.store.readGhostSecret('demo', 'token')).toBe(OLD);
    expect(await harness.status()).toMatchObject({ saved: true, tail: '1111' });
    expectRedacted(harness);
  });

  it.each(failureModes)('strict store keeps the original credential when hint invalidation fails with %s', async (mode) => {
    const harness = createHarness();
    await harness.put(OLD);
    harness.removeFailures.set(HINT_KEY, mode);

    expect(await harness.put(NEW)).toEqual({ status: 500 });
    expect(harness.store.readGhostSecret('demo', 'token')).toBe(OLD);
    expect(await harness.status()).toMatchObject({ saved: true, tail: '1111' });
    expectRedacted(harness);
    harness.removeFailures.clear();
    expect(await harness.put(NEW)).toEqual({ status: 204 });
    expect(await harness.status()).toMatchObject({ saved: true, tail: '2222' });
  });

  it.each(failureModes)('best-effort store still saves the credential when hint invalidation fails with %s', (mode) => {
    const harness = createHarness(new Map([[VALUE_KEY, OLD], [HINT_KEY, '1111']]));
    harness.removeFailures.set(HINT_KEY, mode);

    expect(harness.store.storeGhostSecret('demo', 'token', NEW)).toBe(true);
    expect(harness.store.readGhostSecret('demo', 'token')).toBe(NEW);
    expect(harness.store.readGhostSecretTail('demo', 'token')).toBe('2222');
  });

  it('does not keep a tail backfilled from a credential replaced by another entry point', async () => {
    const reader = createHarness(new Map([[VALUE_KEY, OLD]]));
    const writer = createHarness(reader.records);
    reader.afterRead.set(VALUE_KEY, () => writer.store.storeGhostSecret('demo', 'token', NEW));

    expect((await reader.status()).tail).not.toBe('1111');
    expect(await reader.status()).toMatchObject({ saved: true, tail: '2222' });
  });

  it('does not restore a retired hint when plugin data is relocated after a replacement', async () => {
    const harness = createHarness(new Map([[VALUE_KEY, OLD], [HINT_KEY, '1111'], [LEGACY_HINT_KEY, '1111']]));
    await harness.put(NEW);
    harness.store.migrateGhostSecrets('demo', 'moved');

    expect(harness.store.readGhostSecret('moved', 'token')).toBe(NEW);
    expect(harness.store.readGhostSecretTail('moved', 'token')).toBe('2222');
  });

  it.each([
    ['a credential with the same tail', 'fake-other-credential-1111', '1111'],
    ['a credential too short for a tail', 'short', undefined],
  ])('replaces the value with %s', async (_label, value, tail) => {
    const harness = createHarness();
    await harness.put(OLD);

    expect(await harness.put(value)).toEqual({ status: 204 });
    expect(harness.store.readGhostSecret('demo', 'token')).toBe(value);
    expect((await harness.status()).tail).toBe(tail);
  });

  it('shows no tail for a missing or unreadable credential', async () => {
    const missing = createHarness(new Map([[HINT_KEY, '1111']]));
    expect(await missing.status()).toEqual({ key: 'token', saved: false });

    const unreadable = createHarness(new Map([[VALUE_KEY, OLD]]));
    unreadable.afterRead.set(VALUE_KEY, () => { throw new Error('keyring locked'); });
    expect(await unreadable.status()).toEqual({ key: 'token', saved: true });
    expectRedacted(unreadable);
  });
});

describe.each([
  ['with file revisions', true],
  ['without file revisions', false],
])('plugin credential tail boundaries %s', (_label, revisioned) => {
  const create = (records?: Map<string, string>) => createHarness(records, { revisioned });
  const UNKNOWN = { key: 'token', saved: true };

  async function expectOldTailGone(harness: ReturnType<typeof createHarness>) {
    expect((await harness.status()).tail).not.toBe('1111');
    expect((await harness.status()).tail).not.toBe('1111');
    expect((await harness.reopen().status()).tail).not.toBe('1111');
    harness.removeFailures.clear();
    harness.writeFailures.clear();
    expect(await harness.status()).toEqual({ ...UNKNOWN, tail: '2222' });
    expect(await harness.reopen().status()).toEqual({ ...UNKNOWN, tail: '2222' });
  }

  it.each(failureModes.flatMap((mode) => [
    ['the credential is being read', mode] as const,
    ['the hint is being written', mode] as const,
  ]))('never shows the old tail when a replacement lands while %s and hint removal fails with %s', async (moment, mode) => {
    const harness = create(new Map([[VALUE_KEY, OLD]]));
    const writer = harness.reopen();
    const replace = vi.fn(() => { writer.store.storeGhostSecret('demo', 'token', NEW); });
    if (moment === 'the credential is being read') harness.afterRead.set(VALUE_KEY, replace);
    else harness.onNextHintWrite(replace);
    harness.failHintRemoval(mode);

    await expectOldTailGone(harness);
    expect(replace).toHaveBeenCalledTimes(1);
    expect(harness.store.readGhostSecret('demo', 'token')).toBe(NEW);
  });

  it.each(['read', 'hint write'].flatMap((step) => [
    [step, 'works', undefined] as const,
    [step, 'fails with result', 'result'] as const,
    [step, 'fails with throw', 'throw'] as const,
  ]))('never shows the old tail when the confirmation after the %s throws and hint removal %s', async (step, _removal, mode) => {
    const harness = create(new Map([[VALUE_KEY, OLD]]));
    const writer = harness.reopen();
    const replace = () => {
      writer.store.storeGhostSecret('demo', 'token', NEW);
      harness.failNextConfirmation();
    };
    if (step === 'read') harness.afterRead.set(VALUE_KEY, replace);
    else harness.onNextHintWrite(replace);
    if (mode) harness.failHintRemoval(mode);

    expect(await harness.status()).toEqual(UNKNOWN);
    await expectOldTailGone(harness);
    expectRedacted(harness);
  });

  it.each(failureModes)('handles a replacement too short for a tail when hint removal fails with %s', async (mode) => {
    const harness = create();
    await harness.put(OLD);
    harness.failHintRemoval(mode);

    expect(await harness.put(SHORT)).toEqual({ status: 500 });
    expect(harness.store.readGhostSecret('demo', 'token')).toBe(OLD);
    expect(await harness.status()).toEqual({ ...UNKNOWN, tail: '1111' });

    expect(harness.store.storeGhostSecret('demo', 'token', SHORT)).toBe(true);
    expect(harness.store.readGhostSecret('demo', 'token')).toBe(SHORT);
    expect(await harness.status()).toEqual(UNKNOWN);
    expect(await harness.status()).toEqual(UNKNOWN);
    expect(await harness.reopen().status()).toEqual(UNKNOWN);
  });

  it.each(failureModes)('never shows the old tail when invalidation and the hint write after a save fail with %s', async (mode) => {
    const harness = create();
    await harness.put(OLD);
    harness.failHintRemoval(mode);
    harness.onNextHintWrite(() => mode);

    expect(harness.store.storeGhostSecret('demo', 'token', NEW)).toBe(true);
    await expectOldTailGone(harness);
    expectRedacted(harness);
  });

  it.each([
    ['a credential with another tail', NEW, { ...UNKNOWN, tail: '2222' }],
    ['a credential too short for a tail', SHORT, UNKNOWN],
  ])('follows the last saved value when another store saves %s before the first store writes its hint', async (_label, value, expected) => {
    const harness = create();
    const other = harness.reopen();
    const replace = vi.fn(() => { other.store.storeGhostSecret('demo', 'token', value, { strict: true }); });
    harness.onNextHintWrite(replace);

    expect(await harness.put(OLD)).toEqual({ status: 204 });
    expect(replace).toHaveBeenCalledTimes(1);
    expect(harness.store.readGhostSecret('demo', 'token')).toBe(value);
    expect(await harness.status()).toEqual(expected);
    expect(await harness.status()).toEqual(expected);
    expect(await harness.reopen().status()).toEqual(expected);
  });

  it.each([
    ...(revisioned ? [['snapshot', 'read'] as const] : []),
    ['read', 'hint write'] as const,
  ])('matches the actual credential when it is replaced after the %s and restored after the %s', async (replaced, restored) => {
    const harness = create(new Map([[VALUE_KEY, OLD]]));
    const steps = {
      snapshot: (hook: () => void) => { harness.afterSnapshot.set(VALUE_KEY, hook); },
      read: (hook: () => void) => { harness.afterRead.set(VALUE_KEY, hook); },
      'hint write': (hook: () => void) => { harness.onNextHintWrite(hook); },
    };
    const saved: string[] = [];
    const save = (value: string) => () => {
      harness.reopen().store.storeGhostSecret('demo', 'token', value, { strict: true });
      saved.push(value);
    };
    steps[replaced](save(NEW));
    steps[restored](save(OLD));

    expect(['1111', undefined]).toContain((await harness.status()).tail);
    expect(saved).toEqual([NEW, OLD]);
    expect(await harness.status()).toEqual({ ...UNKNOWN, tail: '1111' });
    expect(await harness.reopen().status()).toEqual({ ...UNKNOWN, tail: '1111' });
  });

  it.each(['a status request', 'a save'])('leaves no hint when another store deletes the credential while %s writes it', async (origin) => {
    const harness = create(new Map([[VALUE_KEY, OLD]]));
    const removal = vi.fn(() => { harness.reopen().store.removeGhostSecret('demo', 'token', { strict: true }); });
    harness.onNextHintWrite(removal);

    if (origin === 'a save') await harness.put(NEW);
    else expect(await harness.status()).toEqual(UNKNOWN);
    expect(removal).toHaveBeenCalledTimes(1);
    expect([...harness.records.keys()]).toEqual([]);
    expect(await harness.status()).toEqual({ key: 'token', saved: false });
  });

  it.each(['a save', 'a backfill'])('does not read the credential for repeated status requests after %s', async (origin) => {
    const harness = create(origin === 'a save' ? undefined : new Map([[VALUE_KEY, OLD]]));
    if (origin === 'a save') await harness.put(OLD);
    else await harness.status();
    harness.reads.clear();

    for (let i = 0; i < 3; i++) expect(await harness.status()).toEqual({ ...UNKNOWN, tail: '1111' });
    expect(harness.reads.get(VALUE_KEY) ?? 0).toBe(0);
  });

  it.each(['too short', 'unreadable'])('omits the tail property for a saved credential that is %s', async (reason) => {
    const harness = create(new Map([[VALUE_KEY, reason === 'too short' ? SHORT : OLD]]));
    if (reason === 'unreadable') harness.afterRead.set(VALUE_KEY, () => { throw new Error('keyring locked'); });

    const status = await harness.status();
    expect(status).toStrictEqual(UNKNOWN);
    expect(status).not.toHaveProperty('tail');
  });

  it('keeps tails separate between plugin instances and between vaults', async () => {
    const seed = (demo: string, other: string) => create(new Map([
      [VALUE_KEY, demo], [ghostSecretStorageKey('other', 'token'), other],
    ]));
    const first = seed(OLD, NEW);
    const second = seed(NEW, OLD);

    for (let i = 0; i < 2; i++) {
      expect(['demo', 'other'].map((id) => first.store.readGhostSecretTail(id, 'token'))).toEqual(['1111', '2222']);
      expect(['demo', 'other'].map((id) => second.store.readGhostSecretTail(id, 'token'))).toEqual(['2222', '1111']);
    }
    await first.put(NEW);
    expect(first.store.readGhostSecretTail('other', 'token')).toBe('2222');
    expect(second.store.readGhostSecretTail('other', 'token')).toBe('1111');
  });

  it('relocates onto a destination that already has the same credential and can be rolled back', async () => {
    const harness = create();
    await harness.put(NEW);
    harness.store.storeGhostSecret('moved', 'token', OLD, { strict: true });
    harness.store.storeGhostSecret('moved', 'token', NEW, { strict: true });

    expect(() => harness.store.assertGhostSecretsCanRelocate('demo', 'moved')).not.toThrow();
    const rollback = harness.store.migrateGhostSecrets('demo', 'moved');
    expect([...harness.records.keys()].filter((key) => key.includes('demo'))).toEqual([]);
    expect(harness.store.readGhostSecret('moved', 'token')).toBe(NEW);
    expect(harness.store.readGhostSecretTail('moved', 'token')).toBe('2222');
    rollback();
    expect(await harness.status()).toEqual({ ...UNKNOWN, tail: '2222' });
  });

  it.each(['DELETE', 'removeGhostSecrets'])('leaves no credential or hint records after %s', async (entry) => {
    const harness = create();
    await harness.put(OLD);
    harness.store.storeGhostSecret('other', 'token', NEW);

    if (entry === 'DELETE') expect(await harness.del()).toEqual({ status: 204 });
    else harness.store.removeGhostSecrets('demo', { requireRemoved: true });
    expect([...harness.records.keys()].filter((key) => key.includes('demo'))).toEqual([]);
    expect(await harness.status()).toEqual({ key: 'token', saved: false });
    expect(harness.store.readGhostSecretTail('other', 'token')).toBe('2222');
  });

  it.each(failureModes)('reports a failed removal when the credential cannot be removed with %s', async (mode) => {
    const harness = create();
    await harness.put(OLD);
    harness.removeFailures.set(VALUE_KEY, mode);

    expect(await harness.del()).toEqual({ status: 500 });
    expect(harness.store.readGhostSecret('demo', 'token')).toBe(OLD);
    expect(await harness.status()).toEqual({ ...UNKNOWN, tail: '1111' });
  });
});

describe('plugin credential tails bound to file revisions', () => {
  it('replaces a wrong hint from an older release only for the viewed credential', async () => {
    const otherValueKey = ghostSecretStorageKey('other', 'token');
    const other: Array<[string, string]> = [
      [otherValueKey, NEW], [ghostSecretHintStorageKey('other', 'token'), '1111'],
    ];
    const harness = createHarness(new Map([
      [VALUE_KEY, NEW], [HINT_KEY, '1111'], [LEGACY_HINT_KEY, '1111'], ...other,
    ]), { revisioned: true });

    for (let i = 0; i < 3; i++) {
      expect(await harness.status()).toEqual({ key: 'token', saved: true, tail: '2222' });
      expect(harness.reads.get(VALUE_KEY)).toBe(1);
    }
    expect(harness.reads.get(otherValueKey) ?? 0).toBe(0);
    expect([...harness.records].filter(([key]) => key.includes('other'))).toEqual(other);
  });

  it.each(failureModes)('never shows the old tail while hint records can be neither removed nor written with %s', async (mode) => {
    const harness = createHarness(undefined, { revisioned: true });
    await harness.put(OLD);
    harness.failHintRemoval(mode);
    for (const key of HINT_KEYS) harness.writeFailures.set(key, mode);

    expect(harness.store.storeGhostSecret('demo', 'token', NEW)).toBe(true);
    expect(await harness.status()).toEqual({ key: 'token', saved: true, tail: '2222' });
    expect(await harness.reopen().status()).toEqual({ key: 'token', saved: true, tail: '2222' });
    expectRedacted(harness);
  });

  it('reads a credential saved without strict only when its tail is first requested', async () => {
    const harness = createHarness(undefined, { revisioned: true });
    await harness.put(OLD);
    harness.reads.clear();

    expect(harness.store.storeGhostSecret('demo', 'token', NEW)).toBe(true);
    expect(harness.reads.get(VALUE_KEY) ?? 0).toBe(0);
    for (let i = 0; i < 3; i++) {
      expect(await harness.status()).toEqual({ key: 'token', saved: true, tail: '2222' });
      expect(harness.reads.get(VALUE_KEY)).toBe(1);
    }
  });

  it.each(failureModes)('saves strictly when only the bound hint cannot be removed with %s', async (mode) => {
    const harness = createHarness(undefined, { revisioned: true });
    await harness.put(OLD);
    harness.removeFailures.set(BOUND_HINT_KEY, mode);

    expect(await harness.put(SHORT)).toEqual({ status: 204 });
    expect(await harness.status()).toEqual({ key: 'token', saved: true });
    expect(await harness.reopen().status()).toEqual({ key: 'token', saved: true });
    expect(await harness.put(NEW)).toEqual({ status: 204 });
    expect(await harness.status()).toEqual({ key: 'token', saved: true, tail: '2222' });
  });

  it('treats an unreadable bound hint as a miss', async () => {
    const harness = createHarness(undefined, { revisioned: true });
    await harness.put(OLD);
    harness.afterRead.set(BOUND_HINT_KEY, () => { throw new Error('keyring locked'); });

    expect(await harness.status()).toEqual({ key: 'token', saved: true, tail: '1111' });
    expect(await harness.status()).toEqual({ key: 'token', saved: true, tail: '1111' });
    expectRedacted(harness);
  });

  it('shows the relocated tail when the destination only has a leftover hint', async () => {
    const harness = createHarness(undefined, { revisioned: true });
    harness.store.storeGhostSecret('moved', 'token', OLD, { strict: true });
    harness.records.delete(ghostSecretStorageKey('moved', 'token'));
    await harness.put(NEW);

    expect(() => harness.store.assertGhostSecretsCanRelocate('demo', 'moved')).not.toThrow();
    harness.store.migrateGhostSecrets('demo', 'moved');
    expect(harness.store.readGhostSecretTail('moved', 'token')).toBe('2222');
  });
});
