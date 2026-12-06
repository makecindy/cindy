import {
  ConnectionPool, defaultManagedSshConfigPath, defaultSshConfigPath, readSshConfigDetailed,
} from '@cindy/maker-remote-ssh';
import { createIpcError, isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { createHostSshAdmission, createHostSshTrustStore, type HostSshTrustPorts } from './host-key-store.js';
import type { SshWindowRequest } from '@cindy/maker-shared/host-ssh-window';

type PoolDeps = ConstructorParameters<typeof ConnectionPool>[0];

export function createHostSshPool(ports: HostSshTrustPorts & {
  logger: PoolDeps['logger'];
  requestWindow: (request: SshWindowRequest, signal: AbortSignal) => Promise<{
    answer: unknown;
    assertCurrent(): void;
  }>;
  configFiles?: { user: string; managed: string };
}) {
  const lifetime = new AbortController();
  const admission = createHostSshAdmission(ports);
  const captureDialAdmission = () => {
    const assertAdmitted = admission();
    return () => { lifetime.signal.throwIfAborted(); assertAdmitted(); };
  };
  const trust = createHostSshTrustStore(ports);
  const pool = new ConnectionPool({
    logger: ports.logger, hostKeys: trust, captureDialAdmission,
    async requestPassphrase(config, signal) {
      const promptSignal = AbortSignal.any([signal, AbortSignal.timeout(110_000)]);
      const { answer, assertCurrent } = await ports.requestWindow({
        method: 'ssh.passphrase', host: config.hostname, port: config.port,
      }, promptSignal);
      promptSignal.throwIfAborted();
      assertCurrent();
      return typeof answer === 'string' && answer.length <= 4096 ? answer : null;
    },
  });
  let hydrateTail = Promise.resolve();
  // An alias's in-flight callers share a generation. Disconnect aborts that
  // generation before touching the pool, including callers still reading config.
  const connecting = new Map<string, { abort: AbortController; callers: number }>();

  async function connect(id: string, signal: AbortSignal, assertAdmitted: () => void) {
    const check = () => { assertAdmitted(); signal.throwIfAborted(); };
    const refresh = hydrateTail.then(async () => {
      check();
      const config = await readSshConfigDetailed(ports.configFiles?.user ?? defaultSshConfigPath(), {
        managedConfigPath: ports.configFiles?.managed ?? defaultManagedSshConfigPath(),
      });
      check();
      if (config.diagnostic) throw createIpcError('SSH_CONFIG_IO_FAILED', 'Cannot read SSH configuration');
      if (!config.hosts.some(host => host.id === id)) throw createIpcError('SSH_HOST_NOT_FOUND', 'SSH alias was not found');
      await pool.hydrate(config.hosts);
      // A concurrently disposed pool can still finish a hydrate; never leave those entries usable.
      if (lifetime.signal.aborted) await pool.dispose();
      check();
    });
    hydrateTail = refresh.catch(() => undefined);
    await refresh;
    check();
    const host = pool.get(id);
    if (!host) throw createIpcError('SSH_HOST_NOT_FOUND', 'SSH alias was not found');
    const target = { host: host.config.hostname, port: host.config.port };
    const ask = async (request: SshWindowRequest, attemptSignal?: AbortSignal) => {
      check();
      const promptSignal = AbortSignal.any([signal, AbortSignal.timeout(110_000), ...(attemptSignal ? [attemptSignal] : [])]);
      const reply = await ports.requestWindow(request, promptSignal);
      promptSignal.throwIfAborted();
      check();
      return reply;
    };
    try {
      await host.connect({
        allowFirstTrust: false,
        signal,
        async confirmHostKey(candidate, isCurrent, attemptSignal) {
          const confirmation = await ask({
            method: 'ssh.hostKey', ...target, previous: candidate.expected, fingerprint: candidate.fingerprint,
          }, attemptSignal);
          const canCommit = () => { check(); confirmation.assertCurrent(); return isCurrent(); };
          if (confirmation.answer !== true || !canCommit()) return false;
          await trust.pin(candidate.key, candidate.fingerprint, candidate.expected, canCommit);
          return canCommit();
        },
      });
      check();
      return host.snapshot();
    } catch (error) {
      check();
      const code = (error as { code?: unknown })?.code;
      if (code === 'SSH_HOST_UNVERIFIED' || code === 'SSH_HOST_KEY_MISMATCH') {
        throw createIpcError(code, code === 'SSH_HOST_UNVERIFIED' ? 'SSH host key was not confirmed' : 'SSH host key changed');
      }
      if (isIpcError(error)) throw error;
      throw createIpcError('SSH_CONNECT_FAILED', 'Could not connect to the configured SSH host');
    }
  }

  return {
    get: (id: string) => pool.get(id),
    async connect(id: string, requestSignal?: AbortSignal) {
      const assertAdmitted = captureDialAdmission();
      const generation = connecting.get(id) ?? { abort: new AbortController(), callers: 0 };
      connecting.set(id, generation);
      generation.callers++;
      const signal = AbortSignal.any([lifetime.signal, generation.abort.signal, ...(requestSignal ? [requestSignal] : [])]);
      try {
        return await connect(id, signal, assertAdmitted);
      } finally {
        if (--generation.callers === 0 && connecting.get(id) === generation) connecting.delete(id);
      }
    },
    async disconnect(id: string) {
      try {
        captureDialAdmission()();
      } finally {
        const previous = connecting.get(id);
        connecting.delete(id);
        previous?.abort.abort(createIpcError('CONNECTION_CANCELLED', 'SSH connection cancelled by disconnect'));
        await pool.disconnect(id);
      }
      return pool.get(id)?.snapshot() ?? null;
    },
    async close() {
      lifetime.abort();
      await pool.dispose();
      await hydrateTail;
    },
  };
}
