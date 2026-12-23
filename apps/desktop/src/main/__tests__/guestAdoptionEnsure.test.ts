import { describe, expect, it, vi } from 'vitest';

import {
  GUEST_ADOPTION_DECISION_REQUIRED,
  GUEST_ADOPTION_FAILED,
  GUEST_ADOPTION_FAILED_MESSAGE,
} from '../../shared/guestAdoption.js';

const logged = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }));

vi.mock('electron', () => ({ app: { getPath: () => '/fixture/user-data' } }));
vi.mock('../logger.js', () => ({ createLogger: () => logged }));

import { GuestAdoptionStepError } from '../guestAdoptionCore.js';
import {
  resolveGuestAdoptionBeforeEnsure,
  shouldDeferLocalNativeProviderTransfer,
} from '../guestAdoption.js';
import { createProductionLocalProfileDataMigrationDeps } from '../localProfileDataMigration.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../profile/profileRegistryModel.js';

const migrationDeps = createProductionLocalProfileDataMigrationDeps('/fixture/user-data', 'fixture');

describe('guest adoption before ensure', () => {
  it('hands the window a fixed message and logs only the step and a safe code', async () => {
    const rawPath = '/Users/fixture-person/Library/Application Support/guest.db';
    const outcome = await resolveGuestAdoptionBeforeEnsure(
      'owner-a',
      migrationDeps,
      { accept: false },
      () => undefined,
      async () => {
        throw new GuestAdoptionStepError('files', 'EACCES');
      },
    );
    expect(outcome).toEqual({
      kind: 'blocked',
      result: { ready: false, error: { code: GUEST_ADOPTION_FAILED, message: GUEST_ADOPTION_FAILED_MESSAGE } },
    });
    expect(logged.error).toHaveBeenCalledTimes(1);
    expect(logged.error.mock.calls[0]?.[1]).toEqual({ step: 'files', code: 'EACCES' });

    logged.error.mockClear();
    const unexpected = await resolveGuestAdoptionBeforeEnsure(
      'owner-a',
      migrationDeps,
      undefined,
      () => undefined,
      async () => {
        throw new Error(`EPERM: operation not permitted, open '${rawPath}'`);
      },
    );
    expect(JSON.stringify(unexpected)).not.toContain('fixture-person');
    expect(JSON.stringify(logged.error.mock.calls)).not.toContain('fixture-person');
    expect(logged.error.mock.calls[0]?.[1]).toEqual({ step: 'unexpected', code: 'EPERM' });
  });

  it('keeps other windows waiting while a carry is unfinished', async () => {
    const outcome = await resolveGuestAdoptionBeforeEnsure(
      'owner-a',
      migrationDeps,
      { observe: true },
      () => undefined,
      async () => ({ kind: 'waiting' }),
    );
    expect(outcome).toMatchObject({
      kind: 'blocked',
      result: { ready: false, error: { code: GUEST_ADOPTION_DECISION_REQUIRED } },
    });
  });

  it('blocks with retry/skip instead of falling back to legacy adoption when initial inspection fails', async () => {
    logged.error.mockClear();
    const outcome = await resolveGuestAdoptionBeforeEnsure(
      'owner-a',
      migrationDeps,
      undefined,
      () => undefined,
      async () => {
        throw new GuestAdoptionStepError('inspect', 'EACCES');
      },
    );
    expect(outcome).toEqual({
      kind: 'blocked',
      result: { ready: false, error: { code: GUEST_ADOPTION_FAILED, message: GUEST_ADOPTION_FAILED_MESSAGE } },
    });
    expect(logged.error).toHaveBeenCalledTimes(1);
    expect(logged.error.mock.calls[0]?.[1]).toEqual({ step: 'inspect', code: 'EACCES' });
  });

  it('never defers native subscription transfer for guest or blank owners', () => {
    expect(shouldDeferLocalNativeProviderTransfer(LOCAL_PROFILE_DATA_OWNER_ID)).toBe(false);
    expect(shouldDeferLocalNativeProviderTransfer('')).toBe(false);
    expect(shouldDeferLocalNativeProviderTransfer('  owner-a  ')).toBe(false);
  });
});
