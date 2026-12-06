import { AsyncLocalStorage } from 'node:async_hooks';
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
  // Catalog probes share the pool without writing diagnostics or opening prompts.
  const catalogProbe = new AsyncLocalStorage<boolean>();
  const log = (level: keyof PoolDeps['logger']): PoolDeps['logger']['info'] => (...args) => {
    if (!catalogProbe.getStore()) ports.logger[level](...args);
  };
  const logger = { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
  const pool = new ConnectionPool({
    logger, hostKeys: trust, captureDialAdmission,
    async requestPassphrase(config, signal) {
      if (catalogProbe.getStore()) {
        throw createIpcError('SSH_PASSPHRASE_REQUIRED', 'Connect to the SSH host to unlock the private key');
      }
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
  const connecting = new Map<string, { abort: AbortController; callers: number; interactive: boolean }>();

  async function connect(id: string, signal: AbortSignal, assertAdmitted: () => void, interactive: boolean) {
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
    if (!interactive && ['connecting', 'authenticating'].includes(host.getStatus())) {
      throw createIpcError('PRECONDITION_FAILED', 'An SSH connection is already being established; try again');
    }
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
        confirmHostKey: interactive ? async (candidate, isCurrent, attemptSignal) => {
          const confirmation = await ask({
            method: 'ssh.hostKey', ...target, previous: candidate.expected, fingerprint: candidate.fingerprint,
          }, attemptSignal);
          const canCommit = () => { check(); confirmation.assertCurrent(); return isCurrent(); };
          if (confirmation.answer !== true || !canCommit()) return false;
          await trust.pin(candidate.key, candidate.fingerprint, candidate.expected, canCommit);
          return canCommit();
        } : undefined,
      });
      check();
      return host;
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

  async function open(id: string, interactive: boolean, requestSignal?: AbortSignal) {
    const assertAdmitted = captureDialAdmission();
    const generation = connecting.get(id) ?? { abort: new AbortController(), callers: 0, interactive };
    if (generation.interactive !== interactive) {
      throw createIpcError('PRECONDITION_FAILED', 'An SSH connection is already being established; try again');
    }
    connecting.set(id, generation);
    generation.callers++;
    const signal = AbortSignal.any([lifetime.signal, generation.abort.signal, ...(requestSignal ? [requestSignal] : [])]);
    try {
      return await connect(id, signal, assertAdmitted, interactive);
    } finally {
      if (--generation.callers === 0 && connecting.get(id) === generation) connecting.delete(id);
    }
  }

  return {
    get: (id: string) => pool.get(id),
    captureAdmission: captureDialAdmission,
    async connect(id: string, requestSignal?: AbortSignal) {
      return (await open(id, true, requestSignal)).snapshot();
    },
    connectForCatalog: (id: string, signal?: AbortSignal) => catalogProbe.run(true, () => open(id, false, signal)),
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
