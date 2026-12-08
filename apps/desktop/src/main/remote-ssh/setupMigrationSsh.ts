import { hostKeyId, type HostConfig } from '@cindy/maker-remote-ssh';
import type { SetupSnapshotSshHost, SetupTransferSshResult } from '@cindy/device-link';

import { createLogger } from '../logger.js';
import {
  addRemoteSshHost,
  ensureRemoteHostReady,
  getRemoteSshHostKeyStore,
  getRemoteSshPool,
  getRemoteSshPoolHydrated,
  removeRemoteSshHost,
} from './index.js';
import { getSshHostDisplayName } from './ssh-host-prefs-store.js';
import { AUTHORIZE_SCRIPT, isLoopbackSshHostname, shellQuote } from './setupMigrationSshScript.js';
import { isDeviceHostKeyAlias } from '../ssh-access/deviceHostNames.js';

const log = createLogger('setup-migration-ssh');
const AUTHORIZE_TIMEOUT_MS = 20_000;
const CONCURRENCY = 4;

export async function listSetupSshHosts(): Promise<SetupSnapshotSshHost[]> {
  const pool = await getRemoteSshPoolHydrated();
  const trust = await getRemoteSshHostKeyStore().readSnapshot().catch(() => null);
  const out: SetupSnapshotSshHost[] = [];
  for (const snapshot of pool.list()) {
    const config = snapshot.config;
    if (isLoopbackSshHostname(config.hostname)) continue;
    if (config.managedByCindy && isDeviceHostKeyAlias(config.hostKeyAlias)) continue;
    const hostKey = trust?.get(hostKeyId(config.hostname, config.port)) ?? null;
    out.push({
      id: config.id,
      displayName: getSshHostDisplayName(config.id),
      hostname: config.hostname,
      port: config.port,
      user: config.user,
      hostKey,
    });
  }
  return out;
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        out[index] = await fn(items[index]);
      }
    }),
  );
  return out;
}

function failureCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)) return code;
  const message = error instanceof Error ? error.message : String(error);
  return /^\[([A-Z][A-Z0-9_]{1,63})\]/.exec(message)?.[1] ?? 'SSH_AUTHORIZE_FAILED';
}

export async function authorizeSetupSshKey(
  hosts: readonly string[],
  publicKey: string,
): Promise<SetupTransferSshResult[]> {
  await getRemoteSshPoolHydrated();
  return mapLimit(hosts, CONCURRENCY, async (id): Promise<SetupTransferSshResult> => {
    const host = getRemoteSshPool().get(id);
    if (!host || isLoopbackSshHostname(host.config.hostname)) {
      return { host: id, outcome: 'failed', code: 'SSH_HOST_NOT_FOUND' };
    }
    try {
      await ensureRemoteHostReady(id);
      const ready = getRemoteSshPool().get(id);
      if (!ready) return { host: id, outcome: 'failed', code: 'SSH_HOST_NOT_FOUND' };
      const result = await ready.exec(`sh -c ${shellQuote(AUTHORIZE_SCRIPT)}`, {
        input: publicKey,
        timeoutMs: AUTHORIZE_TIMEOUT_MS,
        label: 'setup authorize key',
      });
      const answer = result.stdout.trim().split('\n').pop();
      if (result.exitCode === 0 && answer === 'ADDED') return { host: id, outcome: 'added' };
      if (result.exitCode === 0 && answer === 'PRESENT') return { host: id, outcome: 'present' };
      return { host: id, outcome: 'failed', code: 'SSH_AUTHORIZE_FAILED' };
    } catch (error) {
      log.warn('setup ssh authorize failed', { host: id, code: failureCode(error) });
      return { host: id, outcome: 'failed', code: failureCode(error) };
    }
  });
}

export type SetupSshAddOutcome =
  | { outcome: 'done' }
  | { outcome: 'failed'; code: string; addedUnverified?: true };

export async function addAndCheckSetupSshHost(
  host: SetupSnapshotSshHost,
  identityFile: string,
): Promise<SetupSshAddOutcome> {
  try {
    if (host.hostKey) {
      const store = getRemoteSshHostKeyStore();
      const id = hostKeyId(host.hostname, host.port);
      if (!(await store.readSnapshot()).has(id)) await store.set(id, host.hostKey);
    }
    await addRemoteSshHost({
      id: host.id,
      displayName: host.displayName,
      hostname: host.hostname,
      port: host.port,
      user: host.user,
      authMethod: 'key' satisfies HostConfig['authMethod'],
      identityFile,
    });
  } catch (error) {
    return { outcome: 'failed', code: failureCode(error) };
  }
  try {
    await ensureRemoteHostReady(host.id);
    return { outcome: 'done' };
  } catch (error) {
    const code = failureCode(error);
    let addedUnverified: true | undefined;
    try {
      await getRemoteSshPool().disconnect(host.id).catch(() => {});
      await removeRemoteSshHost({ id: host.id });
    } catch (rollbackError) {
      addedUnverified = true;
      log.warn('setup ssh rollback failed after connectivity check error', {
        host: host.id,
        code,
        rollbackCode: failureCode(rollbackError),
      });
    }
    return { outcome: 'failed', code, ...(addedUnverified ? { addedUnverified } : {}) };
  } finally {
    await getRemoteSshPool().disconnect(host.id).catch(() => {});
  }
}

export async function localSshHostIds(): Promise<Set<string>> {
  const pool = await getRemoteSshPoolHydrated();
  return new Set(pool.list().map((snapshot) => snapshot.config.id));
}
