import { describe, expect, it, vi } from 'vitest';

import type { GuestAdoptionSelection } from '../../shared/guestAdoption.js';
import {
  GuestAdoptionStepError,
  guestAdoptionDefersNativeTransfer,
  guestAdoptionFailureCode,
  inspectGuestAdoptionOffer,
  parseGuestAdoptionRecord,
  resolveGuestAdoption,
  type GuestAdoptionCoreDeps,
} from '../guestAdoptionCore.js';

const GUEST = 'local-v1';
const OWNER = 'owner-a';

const ALL: GuestAdoptionSelection = {
  tasks: true,
  projects: true,
  schedules: true,
  memory: true,
  partners: true,
  customProviders: true,
  nativeSubscriptions: true,
};

function harness(overrides: Partial<GuestAdoptionCoreDeps> = {}) {
  const records = new Map<string, string>();
  const files = new Set([`/data/${GUEST}.db`]);
  const deps: GuestAdoptionCoreDeps = {
    guestOwnerId: GUEST,
    ownerDbPath: (ownerId) => `/data/${ownerId}.db`,
    fileExists: (file) => files.has(file),
    readRecord: (ownerId) => records.get(ownerId) ?? null,
    writeRecord: (ownerId, contents) => {
      records.set(ownerId, contents);
    },
    readGuestDataOwner: () => ({ status: 'claimed', ownerId: OWNER }),
    readDbSummary: () => ({ tasks: 12, projects: 3, schedules: 0, partners: 0, customProviders: 2 }),
    isDbEmpty: () => true,
    isOwnerDbOpen: () => false,
    countMemoryFiles: (ownerId) => (ownerId === GUEST ? 4 : 0),
    copyOwnerFiles: vi.fn(async () => undefined),
    discardCopiedOwnerFiles: vi.fn(async () => undefined),
    forgetCopiedOwnerFiles: vi.fn(async () => undefined),
    inspectNativeSubscriptions: () => 1,
    transferNativeSubscriptions: vi.fn(() => true),
    keepNativeSubscriptionsWithGuest: vi.fn(),
    adoptDatabase: vi.fn(async (_ownerId, options) => {
      options.onProgress?.('copying', 0.5);
      options.onProgress?.('copying', 1);
      options.onProgress?.('pruning', 1);
      options.onProgress?.('publishing', 0);
      files.add(`/data/${OWNER}.db`);
      return { status: 'adopted' as const, sourceDb: `/data/${GUEST}.db`, targetDb: `/data/${OWNER}.db` };
    }),
    recoverDatabasePublication: vi.fn(async () => true),
    now: () => 1_700_000_000_000,
    ...overrides,
  };
  return { deps, records, files };
}

describe('guest adoption offer', () => {
  it('offers only the items the guest actually has', () => {
    const { deps } = harness();
    expect(inspectGuestAdoptionOffer(deps, OWNER)).toEqual({
      counts: { tasks: 12, projects: 3, schedules: 0, memory: 4, partners: 0, customProviders: 2, nativeSubscriptions: 1 },
    });
  });

  it('stays quiet when guest data belongs to another account', () => {
    const { deps } = harness({ readGuestDataOwner: () => ({ status: 'claimed', ownerId: 'owner-b' }) });
    expect(inspectGuestAdoptionOffer(deps, OWNER)).toBeNull();
  });

  it('stays quiet when the account already has content on this computer', () => {
    const withDb = harness({ isDbEmpty: () => false });
    withDb.files.add(`/data/${OWNER}.db`);
    expect(inspectGuestAdoptionOffer(withDb.deps, OWNER)).toBeNull();

    const openDb = harness({ isOwnerDbOpen: () => true });
    openDb.files.add(`/data/${OWNER}.db`);
    expect(inspectGuestAdoptionOffer(openDb.deps, OWNER)).toBeNull();

    const withMemory = harness({ countMemoryFiles: () => 2 });
    expect(inspectGuestAdoptionOffer(withMemory.deps, OWNER)).toBeNull();
  });

  it('stays quiet when the guest has nothing to bring', () => {
    const { deps } = harness({
      readDbSummary: () => ({ tasks: 0, projects: 0, schedules: 0, partners: 0, customProviders: 0 }),
      countMemoryFiles: () => 0,
      inspectNativeSubscriptions: () => 0,
    });
    expect(inspectGuestAdoptionOffer(deps, OWNER)).toBeNull();
    expect(inspectGuestAdoptionOffer(harness().deps, GUEST)).toBeNull();
  });
});

describe('resolveGuestAdoption', () => {
  it('asks before touching anything', async () => {
    const { deps, records } = harness();
    const result = await resolveGuestAdoption(deps, OWNER, undefined);
    expect(result.kind).toBe('decision-required');
    expect(records.size).toBe(0);
    expect(deps.adoptDatabase).not.toHaveBeenCalled();
    expect(guestAdoptionDefersNativeTransfer(deps, OWNER)).toBe(true);
  });

  it('remembers a decline and never asks that account again', async () => {
    const { deps } = harness();
    await expect(resolveGuestAdoption(deps, OWNER, { accept: false })).resolves.toEqual({ kind: 'declined' });
    expect(deps.keepNativeSubscriptionsWithGuest).toHaveBeenCalledWith(OWNER);
    expect(deps.adoptDatabase).not.toHaveBeenCalled();
    await expect(resolveGuestAdoption(deps, OWNER, undefined)).resolves.toEqual({ kind: 'declined' });
    expect(guestAdoptionDefersNativeTransfer(deps, OWNER)).toBe(true);
  });

  it('brings the buddies’ own folders along when buddies are picked', async () => {
    const { deps } = harness({
      readDbSummary: () => ({ tasks: 0, projects: 0, schedules: 0, partners: 2, customProviders: 0 }),
    });
    const onlyBuddies = { ...ALL, tasks: false, projects: false, schedules: false, memory: false, customProviders: false, nativeSubscriptions: false };
    await expect(resolveGuestAdoption(deps, OWNER, { accept: true, selection: onlyBuddies })).resolves.toEqual({
      kind: 'adopted',
    });
    expect(deps.copyOwnerFiles).toHaveBeenCalledWith(GUEST, OWNER, { projects: false, memory: false, partners: true });
  });

  it('copies only what was picked and reports steady progress', async () => {
    const { deps, records } = harness();
    const progress = vi.fn();
    const result = await resolveGuestAdoption(
      deps,
      OWNER,
      { accept: true, selection: { ...ALL, tasks: false, nativeSubscriptions: false } },
      progress,
    );
    expect(result).toEqual({ kind: 'adopted' });
    expect(deps.adoptDatabase).toHaveBeenCalledWith(
      OWNER,
      expect.objectContaining({
        selection: { tasks: false, projects: true, schedules: false, partners: false, customProviders: true },
      }),
    );
    expect(deps.copyOwnerFiles).toHaveBeenCalledWith(GUEST, OWNER, { projects: true, memory: true, partners: false });
    expect(deps.transferNativeSubscriptions).not.toHaveBeenCalled();
    expect(deps.keepNativeSubscriptionsWithGuest).toHaveBeenCalledWith(OWNER);
    expect(parseGuestAdoptionRecord(records.get(OWNER) ?? null)).toMatchObject({
      status: 'adopted',
      selection: { tasks: false, schedules: false, memory: true },
    });
    const fractions = progress.mock.calls.map((call) => call[1] as number);
    expect(fractions).toEqual([...fractions].sort((a, b) => a - b));
    expect(fractions.at(-1)).toBe(1);
    expect(progress.mock.calls.every((call) => call[2] === false)).toBe(true);
    expect(progress.mock.calls.map((call) => call[0])).toEqual(
      expect.arrayContaining(['copying', 'pruning', 'files', 'finishing']),
    );
  });

  it('only replaces a target database that is closed and still empty', async () => {
    const isOwnerDbOpen = vi.fn(() => false);
    const { deps } = harness({ isOwnerDbOpen });
    await resolveGuestAdoption(deps, OWNER, { accept: true, selection: ALL });
    const options = vi.mocked(deps.adoptDatabase).mock.calls[0]?.[1];
    expect(options?.replaceEmptyTarget?.('/data/owner-a.db')).toBe(true);
    isOwnerDbOpen.mockReturnValue(true);
    expect(options?.replaceEmptyTarget?.('/data/owner-a.db')).toBe(false);
    expect(deps.transferNativeSubscriptions).toHaveBeenCalledWith(OWNER);
  });

  it('keeps a failed copy resumable, and lets the person skip it instead', async () => {
    const adoptDatabase = vi.fn<GuestAdoptionCoreDeps['adoptDatabase']>(async () => ({
      status: 'failed' as const,
      error: 'disk full',
    }));
    const { deps, records } = harness({ adoptDatabase });
    await expect(resolveGuestAdoption(deps, OWNER, { accept: true, selection: ALL })).rejects.toMatchObject({
      step: 'database',
    });
    expect(parseGuestAdoptionRecord(records.get(OWNER) ?? null)?.status).toBe('adopting');

    adoptDatabase.mockImplementation(async (_ownerId, options) => {
      options.onProgress?.('copying', 1);
      return { status: 'adopted', sourceDb: 'a', targetDb: 'b' };
    });
    const progress = vi.fn();
    await expect(resolveGuestAdoption(deps, OWNER, undefined, progress)).resolves.toEqual({ kind: 'adopted' });
    expect(progress.mock.calls.every((call) => call[2] === true)).toBe(true);

    const skipped = harness({
      adoptDatabase: vi.fn(async () => ({ status: 'failed' as const, error: 'disk full' })),
    });
    await expect(
      resolveGuestAdoption(skipped.deps, OWNER, { accept: true, selection: ALL }),
    ).rejects.toThrow();
    await expect(resolveGuestAdoption(skipped.deps, OWNER, { accept: false })).resolves.toEqual({
      kind: 'declined',
    });
  });

  it('copies files before publishing the database, so the database is the last step', async () => {
    const order: string[] = [];
    const { deps } = harness({
      copyOwnerFiles: vi.fn(async () => {
        order.push('files');
      }),
      adoptDatabase: vi.fn(async () => {
        order.push('database');
        return { status: 'adopted' as const, sourceDb: 'a', targetDb: 'b' };
      }),
      transferNativeSubscriptions: vi.fn(() => {
        order.push('subscriptions');
        return true;
      }),
    });
    await resolveGuestAdoption(deps, OWNER, { accept: true, selection: ALL });
    expect(order).toEqual(['files', 'database', 'subscriptions']);
    expect(deps.forgetCopiedOwnerFiles).toHaveBeenCalledWith(OWNER);
    expect(deps.discardCopiedOwnerFiles).not.toHaveBeenCalled();
  });

  it('keeps copied files when only cleanup failed after the database was published', async () => {
    const { deps, records, files } = harness({ isDbEmpty: () => false });
    deps.adoptDatabase = vi.fn(async () => {
      files.add(`/data/${OWNER}.db`);
      return { status: 'failed' as const, error: 'EPERM: temporary snapshot still open' };
    });

    await expect(resolveGuestAdoption(deps, OWNER, { accept: true, selection: ALL })).resolves.toEqual({
      kind: 'adopted',
    });

    expect(deps.discardCopiedOwnerFiles).not.toHaveBeenCalled();
    expect(deps.forgetCopiedOwnerFiles).toHaveBeenCalledWith(OWNER);
    expect(parseGuestAdoptionRecord(records.get(OWNER) ?? null)?.status).toBe('adopted');
  });

  it('leaves nothing behind when a failed copy is skipped', async () => {
    const failedDatabase = harness({
      adoptDatabase: vi.fn(async () => ({ status: 'failed' as const, error: 'disk full' })),
    });
    await expect(
      resolveGuestAdoption(failedDatabase.deps, OWNER, { accept: true, selection: ALL }),
    ).rejects.toMatchObject({ step: 'database' });
    expect(failedDatabase.deps.discardCopiedOwnerFiles).toHaveBeenCalledTimes(1);
    expect(failedDatabase.files.has(`/data/${OWNER}.db`)).toBe(false);
    await expect(
      resolveGuestAdoption(failedDatabase.deps, OWNER, { accept: false }),
    ).resolves.toEqual({ kind: 'declined' });
    expect(failedDatabase.deps.discardCopiedOwnerFiles).toHaveBeenCalledTimes(2);
    expect(failedDatabase.deps.keepNativeSubscriptionsWithGuest).toHaveBeenCalledWith(OWNER);

    const failedFiles = harness({
      copyOwnerFiles: vi.fn(async () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }),
    });
    await expect(
      resolveGuestAdoption(failedFiles.deps, OWNER, { accept: true, selection: ALL }),
    ).rejects.toMatchObject({ step: 'files', code: 'EACCES' });
    expect(failedFiles.deps.adoptDatabase).not.toHaveBeenCalled();
    expect(failedFiles.deps.discardCopiedOwnerFiles).toHaveBeenCalledTimes(1);
    await expect(resolveGuestAdoption(failedFiles.deps, OWNER, { accept: false })).resolves.toEqual({
      kind: 'declined',
    });
    expect(failedFiles.files.has(`/data/${OWNER}.db`)).toBe(false);
  });

  it('finishes instead of declining once the database was already published', async () => {
    const { deps, records, files } = harness({ isDbEmpty: () => false });
    records.set(
      OWNER,
      JSON.stringify({ status: 'adopting', selection: ALL, decidedAt: 1 }),
    );
    files.add(`/data/${OWNER}.db`);
    await expect(resolveGuestAdoption(deps, OWNER, { accept: false })).resolves.toEqual({ kind: 'adopted' });
    expect(deps.discardCopiedOwnerFiles).not.toHaveBeenCalled();
    expect(parseGuestAdoptionRecord(records.get(OWNER) ?? null)?.status).toBe('adopted');

    const resumed = harness({ isDbEmpty: () => false });
    resumed.records.set(
      OWNER,
      JSON.stringify({ status: 'adopting', selection: ALL, decidedAt: 1 }),
    );
    resumed.files.add(`/data/${OWNER}.db`);
    await expect(resolveGuestAdoption(resumed.deps, OWNER, undefined)).resolves.toEqual({ kind: 'adopted' });
    expect(resumed.deps.copyOwnerFiles).not.toHaveBeenCalled();
    expect(resumed.deps.adoptDatabase).not.toHaveBeenCalled();
    expect(resumed.deps.transferNativeSubscriptions).toHaveBeenCalledWith(OWNER);
  });

  it('settles an unfinished database publication before trusting what the account holds', async () => {
    const resumed = harness({ isDbEmpty: () => false });
    const recoverDatabasePublication = vi.fn(async () => {
      resumed.files.delete(`/data/${OWNER}.db`);
      return true;
    });
    resumed.deps.recoverDatabasePublication = recoverDatabasePublication;
    resumed.records.set(OWNER, JSON.stringify({ status: 'adopting', selection: ALL, decidedAt: 1 }));
    resumed.files.add(`/data/${OWNER}.db`);

    await expect(resolveGuestAdoption(resumed.deps, OWNER, undefined)).resolves.toEqual({ kind: 'adopted' });

    expect(recoverDatabasePublication).toHaveBeenCalledWith(OWNER);
    expect(resumed.deps.copyOwnerFiles).toHaveBeenCalled();
    expect(resumed.deps.adoptDatabase).toHaveBeenCalled();

    const unproven = harness({ isDbEmpty: () => false, recoverDatabasePublication: vi.fn(async () => false) });
    unproven.records.set(OWNER, JSON.stringify({ status: 'adopting', selection: ALL, decidedAt: 1 }));
    unproven.files.add(`/data/${OWNER}.db`);
    await expect(resolveGuestAdoption(unproven.deps, OWNER, { accept: false })).resolves.toEqual({
      kind: 'declined',
    });
    expect(unproven.deps.discardCopiedOwnerFiles).toHaveBeenCalledWith(OWNER);

    const locked = harness({
      isDbEmpty: () => false,
      recoverDatabasePublication: vi.fn(async () => {
        throw Object.assign(new Error('/secret/path busy'), { code: 'SQLITE_BUSY' });
      }),
    });
    locked.records.set(OWNER, JSON.stringify({ status: 'adopting', selection: ALL, decidedAt: 1 }));
    locked.files.add(`/data/${OWNER}.db`);
    await expect(resolveGuestAdoption(locked.deps, OWNER, { accept: false })).rejects.toMatchObject({
      step: 'database',
      code: 'SQLITE_BUSY',
    });
    expect(locked.deps.discardCopiedOwnerFiles).not.toHaveBeenCalled();
    expect(parseGuestAdoptionRecord(locked.records.get(OWNER) ?? null)?.status).toBe('adopting');
  });

  it('reports failures by step and safe code without file paths', async () => {
    const { deps } = harness({
      adoptDatabase: vi.fn(async () => ({
        status: 'failed' as const,
        error: "ENOSPC: no space left on device, write '/Users/fixture-person/Library/guest.db'",
      })),
    });
    const failure = await resolveGuestAdoption(deps, OWNER, { accept: true, selection: ALL }).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(GuestAdoptionStepError);
    expect(failure).toMatchObject({ step: 'database', code: 'ENOSPC' });
    expect(String((failure as Error).message)).not.toContain('fixture-person');
    expect(guestAdoptionFailureCode(new Error('/Volumes/EXTERNAL/guest.db is unreadable'))).toBe('UNKNOWN');
    expect(guestAdoptionFailureCode(Object.assign(new Error('locked'), { code: 'SQLITE_BUSY' }))).toBe('SQLITE_BUSY');
  });

  it('lets other windows watch an unfinished carry without restarting it', async () => {
    const { deps, records } = harness();
    records.set(OWNER, JSON.stringify({ status: 'adopting', selection: ALL, decidedAt: 1 }));
    await expect(resolveGuestAdoption(deps, OWNER, { observe: true })).resolves.toEqual({ kind: 'waiting' });
    expect(deps.copyOwnerFiles).not.toHaveBeenCalled();
    expect(deps.adoptDatabase).not.toHaveBeenCalled();
    expect(deps.discardCopiedOwnerFiles).not.toHaveBeenCalled();
    expect(parseGuestAdoptionRecord(records.get(OWNER) ?? null)?.status).toBe('adopting');

    const fresh = harness();
    await expect(resolveGuestAdoption(fresh.deps, OWNER, { observe: true })).resolves.toMatchObject({
      kind: 'decision-required',
    });
    expect(fresh.records.size).toBe(0);
  });

  it('retries a subscription that could not be moved instead of reporting it done', async () => {
    const transferNativeSubscriptions = vi.fn<GuestAdoptionCoreDeps['transferNativeSubscriptions']>(
      () => false,
    );
    const { deps, records } = harness({ transferNativeSubscriptions });
    await expect(resolveGuestAdoption(deps, OWNER, { accept: true, selection: ALL })).resolves.toEqual({
      kind: 'adopted',
    });
    expect(parseGuestAdoptionRecord(records.get(OWNER) ?? null)).toMatchObject({
      status: 'adopted',
      nativeTransferPending: true,
    });

    transferNativeSubscriptions.mockImplementation(() => {
      throw new Error('binding lock unavailable');
    });
    await expect(resolveGuestAdoption(deps, OWNER, undefined)).resolves.toEqual({ kind: 'adopted' });
    expect(parseGuestAdoptionRecord(records.get(OWNER) ?? null)?.nativeTransferPending).toBe(true);

    transferNativeSubscriptions.mockReturnValue(true);
    await expect(resolveGuestAdoption(deps, OWNER, undefined)).resolves.toEqual({ kind: 'adopted' });
    const settled = parseGuestAdoptionRecord(records.get(OWNER) ?? null);
    expect(settled?.status).toBe('adopted');
    expect(settled?.nativeTransferPending).toBeUndefined();
    expect(transferNativeSubscriptions).toHaveBeenCalledTimes(3);

    await resolveGuestAdoption(deps, OWNER, undefined);
    expect(transferNativeSubscriptions).toHaveBeenCalledTimes(3);
  });

  it('keeps the subscription the person picked when the binding file cannot be read on confirm', async () => {
    const inspectNativeSubscriptions = vi.fn<GuestAdoptionCoreDeps['inspectNativeSubscriptions']>(() => 1);
    const transferNativeSubscriptions = vi.fn<GuestAdoptionCoreDeps['transferNativeSubscriptions']>(
      () => false,
    );
    const { deps, records } = harness({ inspectNativeSubscriptions, transferNativeSubscriptions });
    const shown = await resolveGuestAdoption(deps, OWNER, undefined);
    expect(shown).toMatchObject({ kind: 'decision-required', offer: { counts: { nativeSubscriptions: 1 } } });

    inspectNativeSubscriptions.mockReturnValue(null);
    await expect(resolveGuestAdoption(deps, OWNER, { accept: true, selection: ALL })).resolves.toEqual({
      kind: 'adopted',
    });
    expect(transferNativeSubscriptions).toHaveBeenCalledWith(OWNER);
    expect(deps.keepNativeSubscriptionsWithGuest).not.toHaveBeenCalled();
    expect(parseGuestAdoptionRecord(records.get(OWNER) ?? null)).toMatchObject({
      status: 'adopted',
      selection: { nativeSubscriptions: true },
      nativeTransferPending: true,
    });

    transferNativeSubscriptions.mockReturnValue(true);
    await resolveGuestAdoption(deps, OWNER, undefined);
    expect(parseGuestAdoptionRecord(records.get(OWNER) ?? null)?.nativeTransferPending).toBeUndefined();
  });

  it('carries no subscription the prompt never showed when the binding file cannot be read', async () => {
    const { deps, records } = harness({ inspectNativeSubscriptions: () => null });
    const shown = await resolveGuestAdoption(deps, OWNER, undefined);
    expect(shown).toMatchObject({ kind: 'decision-required', offer: { counts: { nativeSubscriptions: 0 } } });
    await resolveGuestAdoption(deps, OWNER, { accept: true, selection: { ...ALL, nativeSubscriptions: false } });
    expect(deps.transferNativeSubscriptions).not.toHaveBeenCalled();
    expect(parseGuestAdoptionRecord(records.get(OWNER) ?? null)).toMatchObject({
      status: 'adopted',
      selection: { nativeSubscriptions: false },
    });
  });

  it('never lets a skipped carry strand a subscription that was already moved', async () => {
    const { deps, records } = harness();
    const write = deps.writeRecord;
    let failSettledWrite = true;
    deps.writeRecord = (ownerId, contents) => {
      const record = parseGuestAdoptionRecord(contents);
      if (failSettledWrite && record?.status === 'adopted' && !record.nativeTransferPending) {
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      }
      write(ownerId, contents);
    };
    const onlySubscriptions = { ...ALL, tasks: false, projects: false, schedules: false, memory: false, customProviders: false };
    await expect(
      resolveGuestAdoption(deps, OWNER, { accept: true, selection: onlySubscriptions }),
    ).rejects.toThrow('no space left on device');
    expect(deps.transferNativeSubscriptions).toHaveBeenCalledWith(OWNER);
    expect(parseGuestAdoptionRecord(records.get(OWNER) ?? null)).toMatchObject({
      status: 'adopted',
      nativeTransferPending: true,
    });

    failSettledWrite = false;
    await expect(resolveGuestAdoption(deps, OWNER, { accept: false })).resolves.toEqual({ kind: 'adopted' });
    expect(deps.keepNativeSubscriptionsWithGuest).not.toHaveBeenCalled();
    expect(deps.discardCopiedOwnerFiles).not.toHaveBeenCalled();
    expect(parseGuestAdoptionRecord(records.get(OWNER) ?? null)?.nativeTransferPending).toBeUndefined();
  });

  it('moves nothing when the carry cannot be recorded before the subscription moves', async () => {
    const { deps, records } = harness({
      writeRecord: (_ownerId, contents) => {
        if (parseGuestAdoptionRecord(contents)?.status === 'adopted') throw new Error('no space left on device');
        records.set(OWNER, contents);
      },
    });
    await expect(resolveGuestAdoption(deps, OWNER, { accept: true, selection: ALL })).rejects.toThrow(
      'no space left on device',
    );
    expect(deps.transferNativeSubscriptions).not.toHaveBeenCalled();
    expect(parseGuestAdoptionRecord(records.get(OWNER) ?? null)?.status).toBe('adopting');
  });

  it('clears leftover copy records on later starts if the app quit right after finishing', async () => {
    const { deps } = harness();
    await resolveGuestAdoption(deps, OWNER, { accept: true, selection: ALL });
    vi.mocked(deps.forgetCopiedOwnerFiles).mockClear();
    vi.mocked(deps.discardCopiedOwnerFiles).mockClear();

    await expect(resolveGuestAdoption(deps, OWNER, undefined)).resolves.toEqual({ kind: 'adopted' });

    expect(deps.forgetCopiedOwnerFiles).toHaveBeenCalledWith(OWNER);
    expect(deps.discardCopiedOwnerFiles).not.toHaveBeenCalled();
  });

  it('falls back to the existing behaviour when there is nothing to ask', async () => {
    const { deps } = harness({ readGuestDataOwner: () => ({ status: 'claimed', ownerId: 'owner-b' }) });
    await expect(resolveGuestAdoption(deps, OWNER, undefined)).resolves.toEqual({ kind: 'not-applicable' });
    expect(guestAdoptionDefersNativeTransfer(deps, OWNER)).toBe(false);
  });

  it('fails closed when guest data cannot be inspected instead of falling back to unfiltered adoption', async () => {
    const malformed = harness({
      readDbSummary: () => {
        throw new Error('database disk image is malformed');
      },
    });
    await expect(resolveGuestAdoption(malformed.deps, OWNER, undefined)).rejects.toMatchObject({
      step: 'inspect',
      code: 'UNKNOWN',
    });
    await expect(resolveGuestAdoption(malformed.deps, OWNER, { observe: true })).resolves.toEqual({
      kind: 'waiting',
    });
    expect(guestAdoptionDefersNativeTransfer(malformed.deps, OWNER)).toBe(true);
    expect(guestAdoptionDefersNativeTransfer(malformed.deps, GUEST)).toBe(false);
    expect(guestAdoptionDefersNativeTransfer(malformed.deps, '   ')).toBe(false);

    const unreadableMemory = harness({
      countMemoryFiles: () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      },
    });
    await expect(resolveGuestAdoption(unreadableMemory.deps, OWNER, undefined)).rejects.toMatchObject({
      step: 'inspect',
      code: 'EACCES',
    });
    expect(guestAdoptionDefersNativeTransfer(unreadableMemory.deps, OWNER)).toBe(true);

    const unreadableClaim = harness({
      readGuestDataOwner: () => ({ status: 'unreadable' }),
    });
    await expect(resolveGuestAdoption(unreadableClaim.deps, OWNER, undefined)).rejects.toMatchObject({
      step: 'inspect',
      code: 'UNKNOWN',
    });
    expect(guestAdoptionDefersNativeTransfer(unreadableClaim.deps, OWNER)).toBe(true);
    await expect(resolveGuestAdoption(unreadableClaim.deps, OWNER, { accept: false })).resolves.toEqual({
      kind: 'declined',
    });
    expect(unreadableClaim.deps.keepNativeSubscriptionsWithGuest).not.toHaveBeenCalled();

    const unreadableRecord = harness({
      readRecord: () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      },
    });
    await expect(resolveGuestAdoption(unreadableRecord.deps, OWNER, undefined)).rejects.toMatchObject({
      step: 'inspect',
      code: 'EACCES',
    });
    await expect(resolveGuestAdoption(unreadableRecord.deps, OWNER, { observe: true })).resolves.toEqual({
      kind: 'waiting',
    });
    expect(guestAdoptionDefersNativeTransfer(unreadableRecord.deps, OWNER)).toBe(true);

    let partialTargetPresent = true;
    const interruptedLegacy = harness({
      isDbEmpty: () => {
        if (partialTargetPresent) throw new Error('file is not a database');
        return true;
      },
      recoverDatabasePublication: vi.fn(async () => {
        partialTargetPresent = false;
        interruptedLegacy.files.delete(`/data/${OWNER}.db`);
        return true;
      }),
    });
    interruptedLegacy.files.add(`/data/${OWNER}.db`);
    expect(guestAdoptionDefersNativeTransfer(interruptedLegacy.deps, OWNER)).toBe(true);
    await expect(resolveGuestAdoption(interruptedLegacy.deps, OWNER, undefined)).resolves.toMatchObject({
      kind: 'decision-required',
    });
    expect(interruptedLegacy.deps.recoverDatabasePublication).toHaveBeenCalledWith(OWNER);

    const readableUncommittedTarget = harness({ isDbEmpty: () => false });
    readableUncommittedTarget.files.add(`/data/${OWNER}.db`);
    readableUncommittedTarget.files.add(`/data/${OWNER}.db.local-profile-copy-pending`);
    expect(guestAdoptionDefersNativeTransfer(readableUncommittedTarget.deps, OWNER)).toBe(true);

    const malformedPendingMarker = harness({
      recoverDatabasePublication: vi.fn(async () => {
        throw new Error('database copy pending marker is malformed');
      }),
    });
    await expect(resolveGuestAdoption(malformedPendingMarker.deps, OWNER, undefined)).resolves.toEqual({
      kind: 'not-applicable',
    });
    await expect(resolveGuestAdoption(malformedPendingMarker.deps, OWNER, { accept: false })).resolves.toEqual({
      kind: 'not-applicable',
    });
    expect(malformedPendingMarker.records.has(OWNER)).toBe(false);

    const ambiguousTarget = harness({
      isDbEmpty: () => {
        throw new Error('file is not a database');
      },
      recoverDatabasePublication: vi.fn(async () => false),
    });
    ambiguousTarget.files.add(`/data/${OWNER}.db`);
    await expect(resolveGuestAdoption(ambiguousTarget.deps, OWNER, undefined)).resolves.toEqual({
      kind: 'not-applicable',
    });
    await expect(resolveGuestAdoption(ambiguousTarget.deps, OWNER, { accept: false })).resolves.toEqual({
      kind: 'not-applicable',
    });
    expect(ambiguousTarget.records.has(OWNER)).toBe(false);

    const corruptExistingAccount = harness({
      isDbEmpty: () => {
        throw Object.assign(new Error('database disk image is malformed'), { code: 'SQLITE_CORRUPT' });
      },
    });
    corruptExistingAccount.files.add(`/data/${OWNER}.db`);
    await expect(resolveGuestAdoption(corruptExistingAccount.deps, OWNER, undefined)).resolves.toEqual({
      kind: 'not-applicable',
    });

    const busyTarget = harness({
      isDbEmpty: () => {
        throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      },
    });
    busyTarget.files.add(`/data/${OWNER}.db`);
    await expect(resolveGuestAdoption(busyTarget.deps, OWNER, undefined)).rejects.toMatchObject({
      step: 'inspect',
      code: 'SQLITE_BUSY',
    });
    expect(guestAdoptionDefersNativeTransfer(busyTarget.deps, OWNER)).toBe(true);

    const recoveryLocked = harness({
      recoverDatabasePublication: vi.fn(async () => {
        throw Object.assign(new Error('lock timeout'), { code: 'SQLITE_BUSY' });
      }),
    });
    await expect(resolveGuestAdoption(recoveryLocked.deps, OWNER, undefined)).rejects.toMatchObject({
      step: 'database',
      code: 'SQLITE_BUSY',
    });
    await expect(resolveGuestAdoption(recoveryLocked.deps, OWNER, { observe: true })).resolves.toEqual({
      kind: 'waiting',
    });

    const staleMarkerOnly = harness();
    await expect(resolveGuestAdoption(staleMarkerOnly.deps, OWNER, { accept: false })).resolves.toEqual({
      kind: 'declined',
    });
    expect(staleMarkerOnly.deps.recoverDatabasePublication).toHaveBeenCalledWith(OWNER);
  });

  it('lets the person opt out even when the guest content can no longer be read', async () => {
    const unreadable = harness({
      readDbSummary: () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      },
    });
    await expect(resolveGuestAdoption(unreadable.deps, OWNER, { accept: false })).resolves.toEqual({
      kind: 'declined',
    });
    expect(parseGuestAdoptionRecord(unreadable.records.get(OWNER) ?? null)).toMatchObject({ status: 'declined' });
    expect(unreadable.deps.keepNativeSubscriptionsWithGuest).toHaveBeenCalledWith(OWNER);
    expect(unreadable.deps.adoptDatabase).not.toHaveBeenCalled();
    await expect(resolveGuestAdoption(unreadable.deps, OWNER, undefined)).resolves.toEqual({ kind: 'declined' });

    const unclear = harness({
      readGuestDataOwner: () => {
        throw new Error('owner marker unreadable');
      },
    });
    await expect(resolveGuestAdoption(unclear.deps, OWNER, { accept: false })).resolves.toEqual({
      kind: 'declined',
    });
    expect(unclear.deps.keepNativeSubscriptionsWithGuest).not.toHaveBeenCalled();
  });
});
