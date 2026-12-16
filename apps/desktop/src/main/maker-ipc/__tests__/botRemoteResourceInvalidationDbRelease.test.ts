import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DbClient } from '../../localDb/client/DbClient.js';

const h = vi.hoisted(() => ({
  boundaryPending: false,
  ownerScope: 'owner-a',
  tap: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../device-link/broadcast-tap.js', () => ({
  getSafeDataOwnerPushStamp: () => ({ dataOwnerId: h.ownerScope, epoch: 1 }),
  tapWindowBroadcast: h.tap,
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => h.ownerScope,
  isAppSessionBoundaryPending: () => h.boundaryPending,
  ownerScopedUserDataPath: () => '/owner-a',
}));
vi.mock('../botTaskResponsibility.js', () => ({
  readTaskResponsibilities: async () => ({}),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: h.warn, error: vi.fn() }),
}));

import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { scheduleBotRemoteResourceChangedForSession } from '../botRemoteResourceInvalidation.js';

type LinkRow = { botId: string; role: string; routeKey: string | null };
type LinkLookup = (count: number) => Promise<LinkRow[]>;

const canonicalLink: LinkRow = { botId: 'bot-1', role: 'canonical', routeKey: null };
const lookupFailure = 'resolve teammate Session invalidation failed';

function installDbClient(lookup: LinkLookup): DbClient {
  const client = {
    drizzle: { select: () => ({ from: () => ({ where: () => ({ limit: lookup }) }) }) },
  } as unknown as DbClient;
  setCurrentDbClient(client, 'owner-a');
  return client;
}

function deferredLookup() {
  let resolve!: (rows: LinkRow[]) => void;
  let reject!: (error: Error) => void;
  const pending = new Promise<LinkRow[]>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { lookup: vi.fn<LinkLookup>(() => pending), resolve, reject };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('Bot remote resource invalidation across database release', () => {
  const unhandled = vi.fn();

  beforeEach(() => {
    h.boundaryPending = false;
    h.ownerScope = 'owner-a';
    h.tap.mockReset();
    h.warn.mockReset();
    unhandled.mockReset();
    process.on('uncaughtException', unhandled);
    process.on('unhandledRejection', unhandled);
  });

  afterEach(() => {
    process.off('uncaughtException', unhandled);
    process.off('unhandledRejection', unhandled);
    clearCurrentDbClient();
  });

  it('keeps notifying the roster and the profile while the database stays ready', async () => {
    const lookup = vi.fn<LinkLookup>(async () => [canonicalLink]);
    const notifyProfile = vi.fn();
    installDbClient(lookup);

    scheduleBotRemoteResourceChangedForSession('session-1', undefined, notifyProfile);
    await settle();

    expect(lookup).toHaveBeenCalledExactlyOnceWith(1);
    expect(h.tap).toHaveBeenCalledExactlyOnceWith(
      'maker:remote-resources:changed',
      expect.objectContaining({ collectionId: 'teammates', resourceRefs: [expect.objectContaining({ id: 'bot-1' })] }),
      expect.objectContaining({ dataOwnerId: 'owner-a' }),
    );
    expect(notifyProfile).toHaveBeenCalledExactlyOnceWith('bot-1');
    expect(h.warn).not.toHaveBeenCalled();
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('survives a database released before the deferred lookup runs and notifies again once it is back', async () => {
    const lookup = vi.fn<LinkLookup>(async () => [canonicalLink]);
    const notifyProfile = vi.fn();
    const released = installDbClient(lookup);

    scheduleBotRemoteResourceChangedForSession('session-1', undefined, notifyProfile);
    clearCurrentDbClient(released);
    await settle();

    expect(unhandled).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(h.tap).not.toHaveBeenCalled();
    expect(notifyProfile).not.toHaveBeenCalled();
    expect(h.warn).toHaveBeenCalledExactlyOnceWith(lookupFailure, { error: 'DbClient not ready' });

    installDbClient(lookup);
    scheduleBotRemoteResourceChangedForSession('session-1', undefined, notifyProfile);
    await settle();

    expect(lookup).toHaveBeenCalledExactlyOnceWith(1);
    expect(h.tap).toHaveBeenCalledOnce();
    expect(notifyProfile).toHaveBeenCalledExactlyOnceWith('bot-1');
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('reports an unexpected failure raised while the lookup starts instead of crashing or hiding it', async () => {
    const client = {
      get drizzle(): never { throw new Error('query builder exploded'); },
    } as unknown as DbClient;
    setCurrentDbClient(client, 'owner-a');

    scheduleBotRemoteResourceChangedForSession('session-1');
    await settle();

    expect(unhandled).not.toHaveBeenCalled();
    expect(h.tap).not.toHaveBeenCalled();
    expect(h.warn).toHaveBeenCalledExactlyOnceWith(lookupFailure, { error: 'query builder exploded' });
  });

  it('preserves safe diagnostic codes and hides malformed input when a lookup fails', async () => {
    const failure = Object.assign(new Error('lookup\nfailed', { cause: new SyntaxError('private input') }), {
      code: 'SQLITE_ERROR',
    });
    installDbClient(() => { throw failure; });

    scheduleBotRemoteResourceChangedForSession('session-1');
    await settle();

    expect(unhandled).not.toHaveBeenCalled();
    expect(h.tap).not.toHaveBeenCalled();
    expect(h.warn).toHaveBeenCalledExactlyOnceWith(lookupFailure, { error: 'lookup failed (SQLITE_ERROR) <- SyntaxError' });
  });

  it('reports a lookup that the released database rejects mid-flight and sends nothing', async () => {
    const { lookup, reject } = deferredLookup();
    const notifyProfile = vi.fn();
    const released = installDbClient(lookup);

    scheduleBotRemoteResourceChangedForSession('session-1', undefined, notifyProfile);
    await settle();
    expect(lookup).toHaveBeenCalledExactlyOnceWith(1);

    clearCurrentDbClient(released);
    reject(new Error('db worker transport closed'));
    await settle();

    expect(unhandled).not.toHaveBeenCalled();
    expect(h.tap).not.toHaveBeenCalled();
    expect(notifyProfile).not.toHaveBeenCalled();
    expect(h.warn).toHaveBeenCalledExactlyOnceWith(lookupFailure, { error: 'db worker transport closed' });
  });

  it.each([
    ['the account switches', () => { h.ownerScope = 'owner-b'; }],
    ['the app is leaving the account', () => { h.boundaryPending = true; }],
  ])('drops a lookup that resolves after %s', async (_name, leaveAccount) => {
    const { lookup, resolve } = deferredLookup();
    const notifyProfile = vi.fn();
    installDbClient(lookup);

    scheduleBotRemoteResourceChangedForSession('session-1', undefined, notifyProfile);
    await settle();
    expect(lookup).toHaveBeenCalledExactlyOnceWith(1);

    leaveAccount();
    resolve([canonicalLink]);
    await settle();

    expect(h.tap).not.toHaveBeenCalled();
    expect(notifyProfile).not.toHaveBeenCalled();
    expect(h.warn).not.toHaveBeenCalled();
    expect(unhandled).not.toHaveBeenCalled();
  });
});
