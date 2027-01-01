import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  GUEST_ADOPTION_DECISION_REQUIRED,
  GUEST_ADOPTION_FAILED,
  GUEST_ADOPTION_FAILED_MESSAGE,
} from '../../shared/guestAdoption.js';

const logged = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }));

vi.mock('electron', () => ({ app: { getPath: () => '/fixture/user-data' } }));
vi.mock('../logger.js', () => ({ createLogger: () => logged }));

import { ownerScopedPath } from '../dataOwnerPath.js';
import { GuestAdoptionStepError } from '../guestAdoptionCore.js';
import {
  resolveGuestAdoptionBeforeEnsure,
  setGuestAdoptionOwnerDbProbe,
  shouldDeferLocalNativeProviderTransfer,
} from '../guestAdoption.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../localDb/client/current.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { createOwnerEnsureCoordinator } from '../localDb/ipc/ownerEnsureCoordinator.js';
import { createProductionLocalProfileDataMigrationDeps } from '../localProfileDataMigration.js';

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

  it('treats skipped resolutions as handled and routes inspect errors to the retry or skip screen', async () => {
    logged.warn.mockClear();
    logged.error.mockClear();
    const skippedQuiet = await resolveGuestAdoptionBeforeEnsure(
      'owner-a',
      migrationDeps,
      undefined,
      () => undefined,
      async () => ({ kind: 'skipped' }),
    );
    expect(skippedQuiet).toEqual({ kind: 'handled' });
    expect(logged.warn).not.toHaveBeenCalled();

    const inspectFailed = await resolveGuestAdoptionBeforeEnsure(
      'owner-a',
      migrationDeps,
      undefined,
      () => undefined,
      async () => {
        throw new GuestAdoptionStepError('inspect', 'SQLITE_BUSY');
      },
    );
    expect(inspectFailed).toEqual({
      kind: 'blocked',
      result: { ready: false, error: { code: GUEST_ADOPTION_FAILED, message: GUEST_ADOPTION_FAILED_MESSAGE } },
    });
    expect(logged.error).toHaveBeenCalledWith(
      'guest content adoption failed; waiting for retry or skip',
      { step: 'inspect', code: 'SQLITE_BUSY' },
    );

    const skippedAfterFailure = await resolveGuestAdoptionBeforeEnsure(
      'owner-a',
      migrationDeps,
      { accept: false },
      () => undefined,
      async () => ({ kind: 'declined' }),
    );
    expect(skippedAfterFailure).toEqual({ kind: 'handled' });

    logged.warn.mockClear();
    const escapedAdopted = await resolveGuestAdoptionBeforeEnsure(
      'owner-a',
      migrationDeps,
      { accept: false },
      () => undefined,
      async () => ({ kind: 'adopted', databaseCheckErrorCode: 'EIO' }),
    );
    expect(escapedAdopted).toEqual({ kind: 'handled' });
    expect(logged.warn).toHaveBeenCalledWith(
      'guest adoption post-check skipped after user opt-out',
      { step: 'database', code: 'EIO' },
    );

    expect(shouldDeferLocalNativeProviderTransfer('local-v1')).toBe(false);
    expect(shouldDeferLocalNativeProviderTransfer('')).toBe(false);
  });

  it('blocks database startup when an unfinished publication cannot be recovered', async () => {
    logged.error.mockClear();
    const outcome = await resolveGuestAdoptionBeforeEnsure(
      'owner-a',
      migrationDeps,
      undefined,
      () => undefined,
      async () => ({ kind: 'publication-recovery-failed', code: 'EBUSY' }),
    );
    expect(outcome).toEqual({
      kind: 'blocked',
      result: {
        ready: false,
        error: {
          code: 'DB_INIT_FAILED',
          message: 'unfinished local database publication could not be recovered',
        },
      },
    });
    expect(logged.error).toHaveBeenCalledWith(
      'unfinished target database publication could not be recovered',
      { step: 'database', code: 'EBUSY' },
    );
  });

  it('lets observer windows reach ready for an adopted account after worker DbClient takes over and releases the main connection', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-adoption-observer-takeover-'));
    const ownerId = 'owner-adopted';
    let mainDbOwner: string | null = null;
    try {
      const ownerDir = ownerScopedPath(tmpDir, ownerId);
      fs.mkdirSync(ownerDir, { recursive: true });
      fs.writeFileSync(
        path.join(ownerDir, 'guest-adoption.json'),
        JSON.stringify({
          status: 'adopted',
          decidedAt: 1,
          selection: {
            tasks: true,
            projects: true,
            schedules: true,
            memory: true,
            partners: true,
            customProviders: true,
            nativeSubscriptions: true,
          },
        }),
      );
      const deps = createProductionLocalProfileDataMigrationDeps(tmpDir, 'fixture');
      setGuestAdoptionOwnerDbProbe((id) => mainDbOwner === id);
      const run = createOwnerEnsureCoordinator({
        isOwnerCurrent: () => true,
        beforeEnsureReady: async (id, _recovery, request) => {
          const outcome = await resolveGuestAdoptionBeforeEnsure(
            id,
            deps,
            request?.guestAdoption,
            () => undefined,
          );
          if (outcome.kind === 'blocked') return outcome.result;
          return undefined;
        },
        ensureReady: async () => ({ ready: true }),
        discardReadyOwner: vi.fn(),
      });

      await expect(
        run(ownerId, undefined, { guestAdoption: { observe: true } }),
      ).resolves.toMatchObject({
        ready: false,
        error: { code: GUEST_ADOPTION_DECISION_REQUIRED },
      });

      mainDbOwner = ownerId;
      await expect(
        run(ownerId, undefined, { guestAdoption: { observe: true } }),
      ).resolves.toEqual({ ready: true });

      setCurrentDbClient({} as DbClient, ownerId);
      mainDbOwner = null;
      await expect(
        run(ownerId, undefined, { guestAdoption: { observe: true } }),
      ).resolves.toEqual({ ready: true });
    } finally {
      clearCurrentDbClient();
      setGuestAdoptionOwnerDbProbe(() => false);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
