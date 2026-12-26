import { describe, expect, it, vi } from 'vitest';
import { createGhostSecretStore, type GhostSecretStorageIo } from '../../secrets/ghostSecretStoreCore.js';
import { handleGhostSecretsRequest, type GhostSecretsVault } from '../runtime/ghostSecretsEndpoint.js';
import {
  deriveGhostSecretTail,
  ghostSecretHintStorageKey,
  ghostSecretStorageKey,
} from '../../../shared/providerSecrets.js';
import { ghostSavedCredentialReferenceKey } from '../../../shared/pluginAccountReuse.js';
import { canUseGithubHostCredentials } from '../GhostManager.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

type RemovalFailure = 'result' | 'throw';
const failureModes: RemovalFailure[] = ['result', 'throw'];

function createIo(initial: Record<string, string> = {}) {
  const records = new Map(Object.entries(initial));
  const failures = new Map<string, RemovalFailure>();
  const removeCalls: string[] = [];
  const io: GhostSecretStorageIo & {
    records: Map<string, string>;
    failures: Map<string, RemovalFailure>;
    removeCalls: string[];
  } = {
    records,
    failures,
    removeCalls,
    isAvailable: () => true,
    read: (key) => records.get(key) ?? null,
    readStrict: (key) => records.get(key) ?? null,
    saved: (key) => records.has(key),
    write: (key, value) => {
      records.set(key, value);
      return true;
    },
    remove: (key) => {
      removeCalls.push(key);
      const failure = failures.get(key);
      if (failure === 'throw') {
        throw new Error('disk failure fake-old-secret-value /private/fixture/secret.enc');
      }
      if (failure === 'result') return { success: false, error: 'remove_failed' };
      records.delete(key);
      return { success: true };
    },
    list: () => [...records.keys()],
  };
  return io;
}

function secretKeys(instanceKey: string, secretKey: string) {
  return {
    value: ghostSecretStorageKey(instanceKey, secretKey),
    hint: ghostSecretHintStorageKey(instanceKey, secretKey),
    legacyHint: 'ghost_hint__local__' + instanceKey + '_' + secretKey,
  };
}

function referenceKey(instanceKey: string, secretKey: string): string {
  return ghostSecretStorageKey(instanceKey, ghostSavedCredentialReferenceKey(secretKey));
}

function productionVault(store: ReturnType<typeof createGhostSecretStore>): GhostSecretsVault {
  return {
    saved: (id, key) => store.readGhostSecret(id, key) !== null,
    tail: (id, key) => store.readGhostSecretTail(id, key),
    store: (id, key, value) => store.storeGhostSecret(id, key, value),
    remove: (id, key) => {
      store.removeGhostSecret(id, key, { strict: true });
    },
  };
}

function deleteRequest(vault: GhostSecretsVault, overrides: {
  isCurrent?: () => boolean;
  log?: { warn(message: string, meta?: Record<string, unknown>): void };
} = {}) {
  return handleGhostSecretsRequest({
    method: 'DELETE',
    pathname: '/secrets/token',
    ghostId: 'demo',
    userSecretKeys: ['token'],
    vault,
    readBodyText: async () => '',
    isCurrent: overrides.isCurrent ?? (() => true),
    log: overrides.log,
  });
}

function saveRequest(method: 'PUT' | 'POST', vault: GhostSecretsVault, log?: {
  warn(message: string, meta?: Record<string, unknown>): void;
}) {
  return handleGhostSecretsRequest({
    method,
    pathname: '/secrets/token',
    ghostId: 'demo',
    userSecretKeys: ['token'],
    vault,
    readBodyText: async () => '{"value":"fake-new-secret-value-1234"}',
    isCurrent: () => true,
    log,
  });
}

describe('ghost secret removal through shared storage', () => {
  it.each(failureModes)('DELETE reports 500 when removing the stored value fails with %s', async (mode) => {
    const io = createIo({
      [secretKeys('demo', 'token').value]: 'fake-old-secret-value',
      [secretKeys('demo', 'token').hint]: 'alue',
      [secretKeys('demo', 'token').legacyHint]: 'alue',
      [referenceKey('demo', 'token')]: 'fake-reference-value',
    });
    io.failures.set(secretKeys('demo', 'token').value, mode);
    const log = { warn: vi.fn() };
    const store = createGhostSecretStore(io, { warn: log.warn });
    const result = await deleteRequest(productionVault(store), { log });
    expect(result).toEqual({ status: 500 });
    expect(result.body).toBeUndefined();
    const logs = JSON.stringify(log.warn.mock.calls);
    expect(logs).not.toContain('fake-old-secret-value');
    expect(logs).not.toContain('fake-reference-value');
    expect(logs).not.toContain('disk failure');
    expect(logs).not.toContain('/private/fixture');
  });

  it.each(failureModes)('DELETE reports 500 when clearing the old reference fails with %s', async (mode) => {
    const io = createIo({
      [secretKeys('demo', 'token').value]: 'fake-old-secret-value',
      [referenceKey('demo', 'token')]: 'fake-reference-value',
    });
    io.failures.set(referenceKey('demo', 'token'), mode);
    const log = { warn: vi.fn() };
    const store = createGhostSecretStore(io, { warn: log.warn });
    const result = await deleteRequest(productionVault(store), { log });
    expect(result).toEqual({ status: 500 });
    expect(result.body).toBeUndefined();
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('disk failure');
  });

  it.each(['PUT', 'POST'] as const)('%s reports 500 when clearing the old reference fails and keeps the stored value', async (method) => {
    for (const mode of failureModes) {
      const io = createIo({
        [secretKeys('demo', 'token').value]: 'fake-old-secret-value',
        [referenceKey('demo', 'token')]: 'fake-reference-value',
      });
      io.failures.set(referenceKey('demo', 'token'), mode);
      const log = { warn: vi.fn() };
      const store = createGhostSecretStore(io, { warn: log.warn });
      const result = await saveRequest(method, productionVault(store), log);
      expect(result, mode).toEqual({ status: 500 });
      expect(result.body, mode).toBeUndefined();
      expect(io.records.get(secretKeys('demo', 'token').value), mode).toBe('fake-new-secret-value-1234');
      expect(io.records.get(referenceKey('demo', 'token')), mode).toBe('fake-reference-value');
      const logs = JSON.stringify(log.warn.mock.calls);
      expect(logs, mode).not.toContain('fake-new-secret-value-1234');
      expect(logs, mode).not.toContain('fake-reference-value');
      expect(logs, mode).not.toContain('disk failure');
    }
  });

  it('DELETE returns 204 and removes the value, hints, and reference on normal success', async () => {
    const io = createIo({
      [secretKeys('demo', 'token').value]: 'fake-old-secret-value',
      [secretKeys('demo', 'token').hint]: 'alue',
      [secretKeys('demo', 'token').legacyHint]: 'alue',
      [referenceKey('demo', 'token')]: 'fake-reference-value',
    });
    const log = { warn: vi.fn() };
    const store = createGhostSecretStore(io, { warn: log.warn });
    expect(await deleteRequest(productionVault(store), { log })).toEqual({ status: 204 });
    expect(io.records.get(secretKeys('demo', 'token').value)).toBeUndefined();
    expect(io.records.get(secretKeys('demo', 'token').hint)).toBeUndefined();
    expect(io.records.get(secretKeys('demo', 'token').legacyHint)).toBeUndefined();
    expect(io.records.get(referenceKey('demo', 'token'))).toBeUndefined();
  });

  it.each(['PUT', 'POST'] as const)('%s returns 204 and clears the old reference on normal success', async (method) => {
    const io = createIo({
      [secretKeys('demo', 'token').value]: 'fake-old-secret-value',
      [referenceKey('demo', 'token')]: 'fake-reference-value',
    });
    const log = { warn: vi.fn() };
    const store = createGhostSecretStore(io, { warn: log.warn });
    expect(await saveRequest(method, productionVault(store), log)).toEqual({ status: 204 });
    expect(io.records.get(secretKeys('demo', 'token').value)).toBe('fake-new-secret-value-1234');
    expect(io.records.get(secretKeys('demo', 'token').hint)).toBe(deriveGhostSecretTail('fake-new-secret-value-1234'));
    expect(io.records.get(referenceKey('demo', 'token'))).toBeUndefined();
  });

  it('DELETE is idempotent when the secret and reference do not exist', async () => {
    const io = createIo();
    const log = { warn: vi.fn() };
    const store = createGhostSecretStore(io, { warn: log.warn });
    expect(() => store.removeGhostSecret('demo', 'token', { strict: true })).not.toThrow();
    expect(await deleteRequest(productionVault(store), { log })).toEqual({ status: 204 });
    expect(await deleteRequest(productionVault(store), { log })).toEqual({ status: 204 });
    expect(log.warn).not.toHaveBeenCalled();
  });

  it.each(failureModes)('keeps best-effort removal for other callers when remove fails with %s', (mode) => {
    const io = createIo({
      [secretKeys('demo', 'token').value]: 'fake-old-secret-value',
      [secretKeys('demo', 'token').hint]: 'alue',
      [secretKeys('demo', 'token').legacyHint]: 'alue',
    });
    for (const key of Object.values(secretKeys('demo', 'token'))) io.failures.set(key, mode);
    const log = { warn: vi.fn() };
    const store = createGhostSecretStore(io, { warn: log.warn });
    expect(() => store.removeGhostSecret('demo', 'token')).not.toThrow();
    expect(store.readGhostSecret('demo', 'token')).toBe('fake-old-secret-value');
  });

  it('strict removal surfaces a generic error without raw details', () => {
    for (const mode of failureModes) {
      const io = createIo({ [secretKeys('demo', 'token').value]: 'fake-old-secret-value' });
      io.failures.set(secretKeys('demo', 'token').value, mode);
      const store = createGhostSecretStore(io, { warn: vi.fn() });
      let failure: unknown;
      try {
        store.removeGhostSecret('demo', 'token', { strict: true });
      } catch (error) {
        failure = error;
      }
      expect(failure, mode).toBeInstanceOf(Error);
      const message = (failure as Error).message;
      expect(message, mode).not.toContain('fake-old-secret-value');
      expect(message, mode).not.toContain('disk failure');
      expect(message, mode).not.toContain('/private/fixture');
      expect(message, mode).not.toContain('remove_failed');
    }
  });

  it('keeps the 403 install guard before touching storage', async () => {
    const io = createIo({ [secretKeys('demo', 'token').value]: 'fake-old-secret-value' });
    io.failures.set(secretKeys('demo', 'token').value, 'throw');
    const log = { warn: vi.fn() };
    const store = createGhostSecretStore(io, { warn: log.warn });
    expect(await deleteRequest(productionVault(store), { log, isCurrent: () => false })).toEqual({ status: 403 });
    expect(io.removeCalls).toEqual([]);
  });
});

type SecretsCallback = (args: {
  ghostId: string;
  method: string;
  pathname: string;
  readBodyText: () => Promise<string>;
  isCurrent: () => boolean;
}) => Promise<{ status: number; body?: string }>;

const loadSecretsCallback = createGhostProductionCallbacks<{ handler: SecretsCallback }>({
  callbacks: { handler: ['setGhostSecretsHandler'] },
});

function indexHarness(io: GhostSecretStorageIo) {
  const log = { warn: vi.fn() };
  const store = createGhostSecretStore(io, { warn: log.warn });
  const emit = vi.fn();
  const ghost = {
    enabled: true,
    dir: '/plugins/demo',
    approval: { state: 'approved', revision: 'fixture-receipt' },
    manifest: {
      id: 'demo',
      name: 'Demo',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      slots: ['network'],
      network: {
        hosts: ['api.example.test'],
        secrets: [{
          key: 'token',
          source: 'user',
          label: 'Token',
          inject: { header: 'Authorization', format: 'Bearer {value}' },
        }],
      },
    },
  };
  const handler = loadSecretsCallback({
    findGhostForInstanceId: (id: string) => (id === 'demo' ? ghost : null),
    handleGhostSecretsRequest,
    readGhostSecret: store.readGhostSecret,
    readGhostSecretStrict: store.readGhostSecretStrict,
    readGhostSecretTail: store.readGhostSecretTail,
    storeGhostSecret: store.storeGhostSecret,
    removeGhostSecret: store.removeGhostSecret,
    getGhostSetupChangeBus: () => ({ emit }),
    broadcastGhostHostNotice: vi.fn(),
    getAuthState: () => ({ user: null }),
    canUseGithubHostCredentials,
    canUseGitlabHostCredentials: () => false,
    resolveConnectionAudienceForGhost: () => null,
    isConnectionSecretReady: () => false,
    getSharedGhCliTokenSource: () => ({ probeAvailability: async () => false }),
    glabCliTokenSource: { listLoggedInHosts: async () => [] },
    GHOST_NETWORK_MAX_CONNECTIONS_PER_DECL: 8,
    confirmInWindow: async () => true,
    getDeepLinkMainWindow: () => ({ isDestroyed: () => false }),
    t: (key: string) => key,
    log,
  }).handler;
  return { handler, emit, log };
}

describe('settings secrets callback uses strict removal through shared storage', () => {
  it.each(failureModes)('DELETE returns 500 and skips the change notification on %s failure', async (mode) => {
    const io = createIo({
      [secretKeys('demo', 'token').value]: 'fake-old-secret-value',
      [referenceKey('demo', 'token')]: 'fake-reference-value',
    });
    io.failures.set(secretKeys('demo', 'token').value, mode);
    const harness = indexHarness(io);
    const result = await harness.handler({
      ghostId: 'demo',
      method: 'DELETE',
      pathname: '/secrets/token',
      readBodyText: async () => '',
      isCurrent: () => true,
    });
    expect(result).toEqual({ status: 500 });
    expect(result.body).toBeUndefined();
    expect(harness.emit).not.toHaveBeenCalled();
    expect(JSON.stringify(harness.log.warn.mock.calls)).not.toContain('disk failure');
  });

  it('DELETE returns 204 and notifies on normal success', async () => {
    const io = createIo({
      [secretKeys('demo', 'token').value]: 'fake-old-secret-value',
      [referenceKey('demo', 'token')]: 'fake-reference-value',
    });
    const harness = indexHarness(io);
    const result = await harness.handler({
      ghostId: 'demo',
      method: 'DELETE',
      pathname: '/secrets/token',
      readBodyText: async () => '',
      isCurrent: () => true,
    });
    expect(result).toEqual({ status: 204 });
    expect(harness.emit).toHaveBeenCalledTimes(2);
    expect(io.records.get(secretKeys('demo', 'token').value)).toBeUndefined();
    expect(io.records.get(referenceKey('demo', 'token'))).toBeUndefined();
  });
});
