import type { AgentKind, CustomProviderConfig } from '@cindy/model-providers';
import { createLogger } from '../logger.js';
import { UNRECOVERABLE_PROVIDER_CREDENTIAL } from '../secrets/providerCredentialState.js';

export class CustomProviderMigrationHeldError extends Error {
  constructor() {
    super('custom provider header migration deferred while the profile is held');
  }
}

type MigrationCredentialFailureCode =
  | 'existing_headers_unreadable'
  | 'encryption_failed'
  | 'rollback_failed';

class CustomProviderHeaderMigrationCredentialError extends Error {
  readonly code: MigrationCredentialFailureCode;
  constructor(code: MigrationCredentialFailureCode) {
    super(`custom provider header migration failed (${code})`);
    this.code = code;
  }
}

export function createCustomProviderHeaderService(ports: {
  readCustomProviderHeadersForMutation: typeof import('../secrets/providerSecretStore.js').readCustomProviderHeadersForMutation;
  removeCustomProviderHeaders: typeof import('../secrets/providerSecretStore.js').removeCustomProviderHeaders;
  storeCustomProviderHeaders: typeof import('../secrets/providerSecretStore.js').storeCustomProviderHeaders;
  listCustomProviders: typeof import('./custom-provider-store.js').listCustomProviders;
  listCustomProvidersWithRowIdentity?: typeof import('./custom-provider-store.js').listCustomProvidersWithRowIdentity;
  updateCustomProvider: typeof import('./custom-provider-store.js').updateCustomProvider;
  getCurrentDbClientUserId: typeof import('../localDb/client/current.js').getCurrentDbClientUserId;
}) {
const { readCustomProviderHeadersForMutation, removeCustomProviderHeaders, storeCustomProviderHeaders, listCustomProviders, listCustomProvidersWithRowIdentity, updateCustomProvider, getCurrentDbClientUserId } = ports;
const log = createLogger('custom-provider-headers');
const failedMigrationStates = new Map<string, MigrationCredentialFailureCode>();

function recordFailedMigration(providerId: string, code: MigrationCredentialFailureCode): void {
  if (failedMigrationStates.get(providerId) === code) return;
  failedMigrationStates.set(providerId, code);
  log.warn('custom provider legacy header migration failed; isolating provider', {
    operation: 'listCustomProvidersWithSecureHeaders',
    providerId,
    code,
  });
}

function clearFailedMigration(providerId: string): void {
  if (!failedMigrationStates.delete(providerId)) return;
  log.info('custom provider legacy header migration recovered', {
    operation: 'listCustomProvidersWithSecureHeaders',
    providerId,
  });
}

function markLegacyAgentsUnknown(
  config: CustomProviderConfig,
  legacyAgents: readonly AgentKind[],
): CustomProviderConfig {
  const hydrated = hydrateCustomProviderHeaders(config);
  const runtimes = { ...hydrated.runtimes };
  for (const agent of legacyAgents) {
    const runtime = runtimes[agent];
    if (!runtime) continue;
    const { headers: _dropped, ...rest } = runtime;
    runtimes[agent] = { ...rest, headersState: 'unknown' };
  }
  return { ...hydrated, runtimes };
}






const CUSTOM_PROVIDER_RUNTIME_AGENTS: readonly AgentKind[] = [
  'claude-code',
  'codex',
  'pi',
];

type CustomProviderHeaderSecrets = Partial<
  Record<AgentKind, Record<string, string>>
>;

function splitCustomProviderHeaders(config: CustomProviderConfig): {
  config: CustomProviderConfig;
  headers: CustomProviderHeaderSecrets;
} {
  const runtimes = { ...config.runtimes };
  const headers: CustomProviderHeaderSecrets = {};
  for (const agent of CUSTOM_PROVIDER_RUNTIME_AGENTS) {
    const runtime = runtimes[agent];
    if (!runtime) continue;
    const values = runtime.headers && Object.keys(runtime.headers).length > 0
      ? { ...runtime.headers }
      : undefined;
    if (values) headers[agent] = values;
    const { headers: _removed, ...persistedRuntime } = runtime;
    runtimes[agent] = persistedRuntime;
  }
  return { config: { ...config, runtimes }, headers };
}

function hydrateCustomProviderHeaders(
  config: CustomProviderConfig,
): CustomProviderConfig {
  const runtimes = { ...config.runtimes };
  for (const agent of CUSTOM_PROVIDER_RUNTIME_AGENTS) {
    const runtime = runtimes[agent];
    if (!runtime) continue;
    try {
      const headers = readCustomProviderHeadersForMutation(config.id, agent);
      if (headers === UNRECOVERABLE_PROVIDER_CREDENTIAL) {
        runtimes[agent] = { ...runtime, headersState: 'unknown' };
      } else if (headers && Object.keys(headers).length > 0) {
        runtimes[agent] = { ...runtime, headers, headersState: 'configured' };
      }
    } catch {
      runtimes[agent] = { ...runtime, headersState: 'unknown' };
    }
  }
  return { ...config, runtimes };
}

type HeaderSnapshot = {
  agent: AgentKind;
  previous: Record<string, string> | null;
};

function sameHeaders(
  current: Record<string, string> | null,
  written: Record<string, string> | undefined,
): boolean {
  if (!written) return false;
  const canonical = (value: Record<string, string>): string =>
    JSON.stringify(Object.keys(value).sort().map((key) => [key, value[key]]));
  return canonical(current ?? {}) === canonical(written);
}

function restoreHeaderSnapshots(
  providerId: string,
  snapshots: readonly HeaderSnapshot[],
  written: Partial<Record<AgentKind, Record<string, string>>>,
  assertWritable?: () => void,
): boolean {
  let restored = true;
  for (const { agent, previous } of [...snapshots].reverse()) {
    assertWritable?.();
    let current: ReturnType<typeof readCustomProviderHeadersForMutation>;
    try {
      current = readCustomProviderHeadersForMutation(providerId, agent);
    } catch {
      restored = false;
      continue;
    }
    if (current === UNRECOVERABLE_PROVIDER_CREDENTIAL || !sameHeaders(current, written[agent])) {
      continue;
    }
    if (previous) {
      if (!storeCustomProviderHeaders(providerId, agent, previous)) restored = false;
    } else if (!removeCustomProviderHeaders(providerId, agent).success) {
      restored = false;
    }
  }
  return restored;
}

const migrationQueues = new Map<string, Promise<void>>();

function runMigrationSerially<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = migrationQueues.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(() => undefined, () => undefined);
  migrationQueues.set(key, tail);
  void tail.then(() => {
    if (migrationQueues.get(key) === tail) migrationQueues.delete(key);
  });
  return run;
}

async function listCustomProvidersWithSecureHeaders(
  options: { migrate?: boolean; assertWritable?: () => void } = {},
): Promise<CustomProviderConfig[]> {
  const migrate = options.migrate !== false;
  const assertWritable = options.assertWritable;
  const ownerAtStart = getCurrentDbClientUserId();
  const ownerChanged = (): boolean => getCurrentDbClientUserId() !== ownerAtStart;
  const assertSameOwner = (stage: string): void => {
    if (ownerChanged()) {
      throw new Error(
        `custom provider header migration aborted: data owner changed during ${stage} ` +
          `(was ${ownerAtStart ?? 'none'}, now ${getCurrentDbClientUserId() ?? 'none'})`,
      );
    }
  };
  const entries = listCustomProvidersWithRowIdentity
    ? await listCustomProvidersWithRowIdentity()
    : (await listCustomProviders()).map(config => ({ config, identity: undefined }));
  assertSameOwner('provider load');
  async function migrateProviderHeaders(
    loaded: CustomProviderConfig,
    hooks: {
      assertWritable?: () => void;
      assertSameOwner: (stage: string) => void;
      ownerChanged: () => boolean;
    },
  ): Promise<CustomProviderConfig | null> {
    const freshEntries = listCustomProvidersWithRowIdentity
      ? await listCustomProvidersWithRowIdentity()
      : (await listCustomProviders()).map((config) => ({ config, identity: undefined }));
    hooks.assertSameOwner('provider reload');
    const fresh = freshEntries.find((entry) => entry.config.id === loaded.id);
    if (!fresh) return null;
    const split = splitCustomProviderHeaders(fresh.config);
    const legacyAgents = CUSTOM_PROVIDER_RUNTIME_AGENTS.filter(
      (agent) => split.headers[agent] && Object.keys(split.headers[agent]!).length > 0,
    );
    if (legacyAgents.length === 0) return hydrateCustomProviderHeaders(fresh.config);
    const snapshots: HeaderSnapshot[] = [];
    const written: Partial<Record<AgentKind, Record<string, string>>> = {};
    try {
      hooks.assertSameOwner('header encryption');
      for (const agent of legacyAgents) {
        hooks.assertWritable?.();
        let previous: ReturnType<typeof readCustomProviderHeadersForMutation>;
        try {
          previous = readCustomProviderHeadersForMutation(loaded.id, agent);
        } catch (readErr) {
          if (readErr instanceof CustomProviderMigrationHeldError || hooks.ownerChanged()) {
            throw readErr;
          }
          throw new CustomProviderHeaderMigrationCredentialError('existing_headers_unreadable');
        }
        if (previous === UNRECOVERABLE_PROVIDER_CREDENTIAL) {
          throw new CustomProviderHeaderMigrationCredentialError('existing_headers_unreadable');
        }
        const value = split.headers[agent]!;
        let stored: boolean;
        try {
          stored = storeCustomProviderHeaders(loaded.id, agent, value);
        } catch (storeErr) {
          if (storeErr instanceof CustomProviderMigrationHeldError || hooks.ownerChanged()) {
            throw storeErr;
          }
          throw new CustomProviderHeaderMigrationCredentialError('encryption_failed');
        }
        if (!stored) {
          throw new CustomProviderHeaderMigrationCredentialError('encryption_failed');
        }
        snapshots.push({ agent, previous });
        written[agent] = value;
      }
      hooks.assertSameOwner('config scrub');
      hooks.assertWritable?.();
      const updated = await updateCustomProvider(loaded.id, split.config, undefined, {
        ...(hooks.assertWritable ? { assertWritable: hooks.assertWritable } : {}),
        ...(fresh.identity ? { expectedRow: fresh.identity } : {}),
      });
      if (!updated) throw new Error(`custom provider '${loaded.id}' disappeared during migration`);
      return hydrateCustomProviderHeaders(updated);
    } catch (err) {
      if (err instanceof CustomProviderMigrationHeldError) {
        return hydrateCustomProviderHeaders(split.config);
      }
      let restored = true;
      if (!hooks.ownerChanged()) {
        try {
          restored = restoreHeaderSnapshots(loaded.id, snapshots, written, hooks.assertWritable);
        } catch (rollbackErr) {
          if (rollbackErr instanceof CustomProviderMigrationHeldError) {
            return hydrateCustomProviderHeaders(split.config);
          }
          if (err instanceof CustomProviderHeaderMigrationCredentialError && !hooks.ownerChanged()) {
            throw new CustomProviderHeaderMigrationCredentialError('rollback_failed');
          }
          throw rollbackErr;
        }
      }
      if (!restored) {
        if (err instanceof CustomProviderHeaderMigrationCredentialError && !hooks.ownerChanged()) {
          throw new CustomProviderHeaderMigrationCredentialError('rollback_failed');
        }
        throw new Error(
          `custom provider '${loaded.id}' header migration failed and could not be rolled back`,
          { cause: err },
        );
      }
      throw err;
    }
  }

  const activeIds = new Set(entries.map(({ config }) => config.id));
  for (const id of failedMigrationStates.keys()) {
    if (!activeIds.has(id)) failedMigrationStates.delete(id);
  }

  const result: CustomProviderConfig[] = [];
  for (const { config: original } of entries) {
    const split = splitCustomProviderHeaders(original);
    const legacyAgents = CUSTOM_PROVIDER_RUNTIME_AGENTS.filter(
      (agent) => split.headers[agent] && Object.keys(split.headers[agent]!).length > 0,
    );
    if (!migrate || legacyAgents.length === 0) {
      if (legacyAgents.length === 0) clearFailedMigration(original.id);
      result.push(hydrateCustomProviderHeaders(split.config));
      continue;
    }
    try {
      const migrated = await runMigrationSerially(`${ownerAtStart ?? 'none'}:${original.id}`, () =>
        migrateProviderHeaders(original, { assertWritable, assertSameOwner, ownerChanged }));
      clearFailedMigration(original.id);
      if (migrated) result.push(migrated);
    } catch (err) {
      if (ownerChanged() || !(err instanceof CustomProviderHeaderMigrationCredentialError)) {
        throw err;
      }
      recordFailedMigration(original.id, err.code);
      result.push(markLegacyAgentsUnknown(split.config, legacyAgents));
    }
  }
  return result;
}

return { CUSTOM_PROVIDER_RUNTIME_AGENTS, splitCustomProviderHeaders, hydrateCustomProviderHeaders, listCustomProvidersWithSecureHeaders };
}
export type CustomProviderHeaderSecrets = Partial<Record<AgentKind, Record<string, string>>>;
