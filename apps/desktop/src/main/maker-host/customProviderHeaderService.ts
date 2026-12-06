import type { AgentKind, CustomProviderConfig } from '@cindy/model-providers';
import { UNRECOVERABLE_PROVIDER_CREDENTIAL } from '../secrets/providerCredentialState.js';

/**
 * A write port refused because another process (the desktop) currently owns this profile.
 * The migration stops writing and answers from the in-memory view; the next read outside the
 * hold completes it, so no credential is lost and nothing is written behind the desktop's back.
 */
export class CustomProviderMigrationHeldError extends Error {
  constructor() {
    super('custom provider header migration deferred while the profile is held');
  }
}

/** Preserve Desktop's encrypted migration and rollback on every launcher. */
export function createCustomProviderHeaderService(ports: {
  readCustomProviderHeadersForMutation: typeof import('../secrets/providerSecretStore.js').readCustomProviderHeadersForMutation;
  removeCustomProviderHeaders: typeof import('../secrets/providerSecretStore.js').removeCustomProviderHeaders;
  storeCustomProviderHeaders: typeof import('../secrets/providerSecretStore.js').storeCustomProviderHeaders;
  listCustomProviders: typeof import('./custom-provider-store.js').listCustomProviders;
  /** Optional raw-row listing: when present the scrub CASes instead of overwriting edits. */
  listCustomProvidersWithRowIdentity?: typeof import('./custom-provider-store.js').listCustomProvidersWithRowIdentity;
  updateCustomProvider: typeof import('./custom-provider-store.js').updateCustomProvider;
  getCurrentDbClientUserId: typeof import('../localDb/client/current.js').getCurrentDbClientUserId;
}) {
const { readCustomProviderHeadersForMutation, removeCustomProviderHeaders, storeCustomProviderHeaders, listCustomProviders, listCustomProvidersWithRowIdentity, updateCustomProvider, getCurrentDbClientUserId } = ports;






const CUSTOM_PROVIDER_RUNTIME_AGENTS: readonly AgentKind[] = [
  'claude-code',
  'codex',
  'pi',
];

type CustomProviderHeaderSecrets = Partial<
  Record<AgentKind, Record<string, string>>
>;

/** Return a clone safe to persist plus the header values that must be encrypted. */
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

/** Hydrate safeStorage-only runtime headers into a config used by routing/UI/Pi. */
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
        // 密文头存在但解不开：与读失败同样标为 unknown，由用户重填后覆盖。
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

/** Canonical compare of two header maps (key order must not matter). */
function sameHeaders(
  current: Record<string, string> | null,
  written: Record<string, string> | undefined,
): boolean {
  if (!written) return false;
  const canonical = (value: Record<string, string>): string =>
    JSON.stringify(Object.keys(value).sort().map((key) => [key, value[key]]));
  return canonical(current ?? {}) === canonical(written);
}

/**
 * Roll back only the credentials this attempt wrote and that are still its value. A concurrent
 * migration may already have stored (the same or a newer) header file; deleting or overwriting
 * that copy would leave the user with neither plaintext nor ciphertext.
 */
function restoreHeaderSnapshots(
  providerId: string,
  snapshots: readonly HeaderSnapshot[],
  written: Partial<Record<AgentKind, Record<string, string>>>,
  assertWritable?: () => void,
): boolean {
  let restored = true;
  for (const { agent, previous } of [...snapshots].reverse()) {
    // The rollback is a write too: a hold that began mid-migration must stop it as well.
    assertWritable?.();
    let current: ReturnType<typeof readCustomProviderHeadersForMutation>;
    try {
      current = readCustomProviderHeadersForMutation(providerId, agent);
    } catch {
      restored = false;
      continue;
    }
    if (current === UNRECOVERABLE_PROVIDER_CREDENTIAL || !sameHeaders(current, written[agent])) {
      // Not this attempt's value any more: leave it to whoever wrote it.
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

// One queue per (owner, provider): the whole encrypt -> CAS scrub -> rollback sequence is
// serialized so concurrent loads cannot roll back each other's freshly encrypted headers.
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

/**
 * Load runtime-ready configs and lazily migrate legacy plaintext headers.
 * The encrypted write happens before the SQLite scrub; any scrub failure rolls
 * safeStorage back so the next load can retry without losing credentials.
 *
 * migrate: false is the read-only projection used while a desktop holds the profile: the same
 * list and owner check, the headers stripped in memory, and no credential/SQLite write of any
 * kind. A write port that still refuses mid-migration (the hold started after the read) ends the
 * attempt the same way, with the in-memory view for that provider.
 */
async function listCustomProvidersWithSecureHeaders(
  options: { migrate?: boolean; assertWritable?: () => void } = {},
): Promise<CustomProviderConfig[]> {
  const migrate = options.migrate !== false;
  const assertWritable = options.assertWritable;
  // 把整段迁移(读 → 写密文头 → scrub 明文)绑定到发起时的数据 owner。configs 读自 owner A
  // 的库;若迁移期间用户切到账号 B,storeCustomProviderHeaders / updateCustomProvider 会按
  // **调用时**的当前 owner 解析,可能把 A 的 Authorization 头写进 B 的 safe-storage 命名空间、
  // 或改到 B 的库(codex review P1)。故任一写入前复核 owner 未变,变了即 abort 整个流程
  // (下次在稳定 owner 下重试;已在 A 下写入的密文头位于 A 命名空间、正确且幂等,无需——也
  // 不能——在 B 上回滚)。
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
  /**
   * One provider inside its critical section. Re-read the row and the encrypted state first: a
   * concurrent load may have finished the migration (or changed the row), and this attempt must
   * decide from what is on disk now, not from what it read before waiting.
   */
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
    // Deleted while we waited: the row is gone, so nothing may be published for it and no
    // credential may be written (the caller drops it from this answer).
    if (!fresh) return null;
    const split = splitCustomProviderHeaders(fresh.config);
    const legacyAgents = CUSTOM_PROVIDER_RUNTIME_AGENTS.filter(
      (agent) => split.headers[agent] && Object.keys(split.headers[agent]!).length > 0,
    );
    // A peer load already scrubbed this provider: nothing left to migrate.
    if (legacyAgents.length === 0) return hydrateCustomProviderHeaders(fresh.config);
    const snapshots: HeaderSnapshot[] = [];
    const written: Partial<Record<AgentKind, Record<string, string>>> = {};
    try {
      hooks.assertSameOwner('header encryption');
      for (const agent of legacyAgents) {
        // Same turn as the encrypted write: a hold that began after `migrate` was decided
        // must not produce even the safeStorage file.
        hooks.assertWritable?.();
        const previous = readCustomProviderHeadersForMutation(loaded.id, agent);
        // 解不开的旧密文头没有可回滚的快照：保持此前抛错中止迁移的语义，不覆盖它。
        if (previous === UNRECOVERABLE_PROVIDER_CREDENTIAL) {
          throw new Error(`existing ${agent} custom provider headers are unreadable`);
        }
        const value = split.headers[agent]!;
        if (!storeCustomProviderHeaders(loaded.id, agent, value)) {
          throw new Error(`failed to encrypt ${agent} custom provider headers`);
        }
        snapshots.push({ agent, previous });
        written[agent] = value;
      }
      hooks.assertSameOwner('config scrub');
      hooks.assertWritable?.();
      // The scrub CASes on the row this attempt just re-read: if another writer renamed or
      // edited the provider meanwhile, zero rows match and its values are kept.
      const updated = await updateCustomProvider(loaded.id, split.config, undefined, {
        ...(hooks.assertWritable ? { assertWritable: hooks.assertWritable } : {}),
        ...(fresh.identity ? { expectedRow: fresh.identity } : {}),
      });
      if (!updated) throw new Error(`custom provider '${loaded.id}' disappeared during migration`);
      return hydrateCustomProviderHeaders(updated);
    } catch (err) {
      if (err instanceof CustomProviderMigrationHeldError) {
        // 桌面在迁移开始后接管了资料:不再写、也不回滚(回滚同样是写),这一份按只读视图回答,
        // 下次 hold 结束后重读会幂等补齐。
        return hydrateCustomProviderHeaders(split.config);
      }
      // owner 已切换:不能在 B 上回滚(会污染 B 命名空间);A 下已写入的密文头正确且幂等,
      // 留待下次稳定 owner 重迁。仅在 owner 未变时才回滚部分写入。
      let restored = true;
      if (!hooks.ownerChanged()) {
        try {
          restored = restoreHeaderSnapshots(loaded.id, snapshots, written, hooks.assertWritable);
        } catch (rollbackErr) {
          if (rollbackErr instanceof CustomProviderMigrationHeldError) {
            // The desktop took the profile before the rollback could run: the partial
            // encrypted headers stay for the next read to finish idempotently.
            return hydrateCustomProviderHeaders(split.config);
          }
          throw rollbackErr;
        }
      }
      if (!restored) {
        throw new Error(
          `custom provider '${loaded.id}' header migration failed and could not be rolled back`,
          { cause: err },
        );
      }
      throw err;
    }
  }

  const result: CustomProviderConfig[] = [];
  for (const { config: original } of entries) {
    const split = splitCustomProviderHeaders(original);
    const legacyAgents = CUSTOM_PROVIDER_RUNTIME_AGENTS.filter(
      (agent) => split.headers[agent] && Object.keys(split.headers[agent]!).length > 0,
    );
    if (!migrate || legacyAgents.length === 0) {
      result.push(hydrateCustomProviderHeaders(split.config));
      continue;
    }
    // Encrypt -> CAS scrub -> rollback is one critical section per (owner, provider).
    const migrated = await runMigrationSerially(`${ownerAtStart ?? 'none'}:${original.id}`, () =>
      migrateProviderHeaders(original, { assertWritable, assertSameOwner, ownerChanged }));
    if (migrated) result.push(migrated);
  }
  return result;
}

return { CUSTOM_PROVIDER_RUNTIME_AGENTS, splitCustomProviderHeaders, hydrateCustomProviderHeaders, listCustomProvidersWithSecureHeaders };
}
export type CustomProviderHeaderSecrets = Partial<Record<AgentKind, Record<string, string>>>;
