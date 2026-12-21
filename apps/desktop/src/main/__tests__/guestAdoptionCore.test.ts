import { describe, expect, it, vi } from 'vitest';

import type { GuestAdoptionSelection } from '../../shared/guestAdoption.js';
import {
  guestAdoptionDefersNativeTransfer,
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
    readDbSummary: () => ({ tasks: 12, projects: 3, schedules: 0, customProviders: 2 }),
    isDbEmpty: () => true,
    isOwnerDbOpen: () => false,
    countMemoryFiles: (ownerId) => (ownerId === GUEST ? 4 : 0),
    copyOwnerFiles: vi.fn(async () => undefined),
    inspectNativeSubscriptions: () => 1,
    transferNativeSubscriptions: vi.fn(),
    keepNativeSubscriptionsWithGuest: vi.fn(),
    adoptDatabase: vi.fn(async (_ownerId, options) => {
      options.onProgress?.('copying', 0.5);
      options.onProgress?.('copying', 1);
      options.onProgress?.('pruning', 1);
      options.onProgress?.('publishing', 0);
      files.add(`/data/${OWNER}.db`);
      return { status: 'adopted' as const, sourceDb: `/data/${GUEST}.db`, targetDb: `/data/${OWNER}.db` };
    }),
    now: () => 1_700_000_000_000,
    ...overrides,
  };
  return { deps, records, files };
}

describe('guest adoption offer', () => {
  it('offers only the items the guest actually has', () => {
    const { deps } = harness();
    expect(inspectGuestAdoptionOffer(deps, OWNER)).toEqual({
      counts: { tasks: 12, projects: 3, schedules: 0, memory: 4, customProviders: 2, nativeSubscriptions: 1 },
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
      readDbSummary: () => ({ tasks: 0, projects: 0, schedules: 0, customProviders: 0 }),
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
        selection: { tasks: false, projects: true, schedules: false, customProviders: true },
      }),
    );
    expect(deps.copyOwnerFiles).toHaveBeenCalledWith(GUEST, OWNER, { projects: true, memory: true });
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
    await expect(resolveGuestAdoption(deps, OWNER, { accept: true, selection: ALL })).rejects.toThrow('disk full');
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

  it('falls back to the existing behaviour when there is nothing to ask', async () => {
    const { deps } = harness({ readGuestDataOwner: () => ({ status: 'claimed', ownerId: 'owner-b' }) });
    await expect(resolveGuestAdoption(deps, OWNER, undefined)).resolves.toEqual({ kind: 'not-applicable' });
    expect(guestAdoptionDefersNativeTransfer(deps, OWNER)).toBe(false);
  });

  it('does not block startup when the guest data cannot be inspected', async () => {
    const { deps } = harness({
      readDbSummary: () => {
        throw new Error('database disk image is malformed');
      },
    });
    await expect(resolveGuestAdoption(deps, OWNER, undefined)).resolves.toEqual({ kind: 'not-applicable' });
  });
});
