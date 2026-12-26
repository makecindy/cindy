import { AsyncLocalStorage } from 'node:async_hooks';
import { realpathSync, statSync } from 'node:fs';
import type { SupportedLocale } from '../../../desktop/src/shared/locale.js';
import {
  ConnectionPool, connectionFieldsChanged, defaultManagedSshConfigPath, defaultSshConfigPath,
  readSshConfigDetailed, redactSshSensitiveText, type AgentUnavailableReason, type HostConfig,
  type ReadSshConfigOptions, type RemoteHost,
} from '@cindy/maker-remote-ssh';
import { formatSshAgentUnavailableMessage } from '../../../desktop/src/shared/sshAgentUnavailableMessage.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { createIpcError, isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import {
  captureHostSshReplyIdentity, createHostSshAdmission, createHostSshTrustStore, type HostSshTrustPorts,
} from './host-key-store.js';
import type { SshWindowRequest } from '@cindy/maker-shared/host-ssh-window';
import { waitForAction, type SharedAction } from './explicit-action.js';

type PoolDeps = ConstructorParameters<typeof ConnectionPool>[0];

export function pathRevision(file: string) {
  try {
    const target = realpathSync(file);
    const stat = statSync(target, { bigint: true });
    return [target, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('\0');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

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
  const assertOwner = captureHostSshReplyIdentity(ports);
  const assertReplyIdentity = () => { assertOwner(); lifetime.signal.throwIfAborted(); };
  const captureDialAdmission = () => {
    const assertAdmitted = admission();
    return () => { lifetime.signal.throwIfAborted(); assertAdmitted(); };
  };
  const trust = createHostSshTrustStore(ports);
  const catalogProbe = new AsyncLocalStorage<boolean>();
  const locale = new AsyncLocalStorage<SupportedLocale | undefined>();
  const log = (level: keyof PoolDeps['logger']): PoolDeps['logger']['info'] => (...args) => {
    if (!catalogProbe.getStore()) ports.logger[level](...args);
  };
  const logger = { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
  const hostI18n = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const formatAgentUnavailableError = (reason?: AgentUnavailableReason) =>
    formatSshAgentUnavailableMessage(
      key => hostI18n.t(key, locale.getStore()),
      reason,
    );
  async function readTarget(id: string, observations?: Omit<ReadSshConfigOptions, 'managedConfigPath'>) {
    const config = await readSshConfigDetailed(ports.configFiles?.user ?? defaultSshConfigPath(), {
      managedConfigPath: ports.configFiles?.managed ?? defaultManagedSshConfigPath(),
      ...observations,
    });
    if (config.diagnostic) throw createIpcError('SSH_CONFIG_IO_FAILED', 'Cannot read SSH configuration');
    const targets = config.hosts.filter(host => host.id === id);
    if (!targets.length) throw createIpcError('SSH_HOST_NOT_FOUND', 'SSH alias was not found');
    if (targets.length !== 1) throw createIpcError('SSH_CONFIG_IO_FAILED', 'SSH alias is ambiguous');
    return targets[0]!;
  }

  const targetChanged = () => createIpcError('PRECONDITION_FAILED', 'SSH connection configuration changed; disconnect and reconnect');
  async function captureConfiguredTarget(id: string, changed: () => Error, expected?: HostConfig) {
    const revisions = new Map<string, string | null>();
    const includes = new Map<string, { matches: readonly string[]; reread: () => string[] }>();
    const assertMatches = (expected: readonly string[], actual: readonly string[]) => {
      if (expected.length !== actual.length || expected.some((file, i) => file !== actual[i])) throw changed();
    };
    const assertBudget = () => {
      if (revisions.size + includes.size >= 256) throw changed();
    };
    const observe = (file: string) => {
      if (revisions.has(file)) return;
      assertBudget();
      revisions.set(file, pathRevision(file));
    };
    const assertCurrent = () => {
      try {
        for (const { matches, reread } of includes.values()) assertMatches(matches, reread());
        for (const [file, revision] of revisions) {
          if (pathRevision(file) !== revision) throw changed();
        }
      } catch {
        throw changed();
      }
    };
    try {
      if (expected) observe(trust.filePath);
      const current = await readTarget(id, expected ? { observePath: observe } : {
        observePath: observe,
        observeIncludeMatches(searchRoot, pattern, matches, reread) {
          const key = JSON.stringify([searchRoot, pattern]);
          const existing = includes.get(key);
          if (existing) {
            assertMatches(existing.matches, matches);
            return;
          }
          assertBudget();
          includes.set(key, { matches, reread });
        },
      });
      if (expected && connectionFieldsChanged(expected, current)) throw changed();
      if (current.authMethod === 'key' && current.identityFile) observe(current.identityFile);
      assertCurrent();
      return assertCurrent;
    } catch (error) {
      if (!expected && isIpcError(error)) throw error;
      throw changed();
    }
  }

  const pool = new ConnectionPool({
    logger, hostKeys: trust, captureDialAdmission,
    formatAgentUnavailableError,
    captureReconnectTarget: config => captureConfiguredTarget(config.id,
      () => createIpcError('PRECONDITION_FAILED', 'SSH target or fingerprint changed; the host was not dialed'), config),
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
  const connecting = new Map<string, { abort: AbortController; callers: number; interactive: boolean }>();

  async function connect(id: string, signal: AbortSignal, assertAdmitted: () => void, interactive: boolean) {
    const check = () => { assertAdmitted(); signal.throwIfAborted(); };
    check();
    const config = await readTarget(id);
    check();
    const existing = pool.get(id);
    if (existing && connectionFieldsChanged(existing.config, config)) {
      const status = existing.getStatus();
      if (!interactive || (status !== 'disconnected' && status !== 'failed')) throw targetChanged();
      existing.updateConfig(config);
    }
    const host = existing ?? pool.add(config);
    if (!interactive && ['connecting', 'authenticating', 'reconnecting'].includes(host.getStatus())) {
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
      if (!interactive && host.getStatus() === 'ready') {
        await host.assertReadyHostKeyCurrent();
        check();
        return host;
      }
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
      if (isIpcError(error)) {
        if (error.message.startsWith(`[${error.code}] `)) throw error;
        throw createIpcError(error.code, redactSshSensitiveText(host.config, error.message));
      }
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

  const catalogConnections = new Map<string, SharedAction<RemoteHost>>();
  const explicitConnections = new Map<string, SharedAction<RemoteHost>>();
  return {
    get: (id: string) => pool.get(id),
    directory: {
      configFiles: ports.configFiles,
      list: () => pool.list(),
      onStatus: pool.onAnyStatus.bind(pool),
      hydrate: (configs: HostConfig[], check: () => void) => pool.hydrate(configs, check),
      reloadTrust: () => trust.reload(),
      async pinDevice(alias: string, fingerprint: string, check: () => void) {
        check();
        trust.reload();
        const previous = await trust.get(alias);
        check();
        if (previous !== fingerprint && !await trust.pin(alias, fingerprint, previous, () => { check(); return true; }))
          throw targetChanged();
        check();
        return previous !== fingerprint;
      },
      pinned: async (alias: string) => (await trust.get(alias)) !== null,
      trusted(key: string) {
        trust.reload();
        return trust.get(key);
      },
      async pinFirst(key: string, fingerprint: string, check: () => void) {
        check();
        trust.reload();
        return trust.pin(key, fingerprint, null, () => { check(); return true; });
      },
    },
    captureAdmission: captureDialAdmission,
    assertReplyIdentity,
    ownerId: () => { assertReplyIdentity(); return ports.owner().dataOwnerId; },
    async assertConfigured(config: HostConfig) {
      const check = captureDialAdmission();
      const current = await readTarget(config.id);
      check();
      if (connectionFieldsChanged(config, current)) throw targetChanged();
    },
    async connect(id: string, requestSignal?: AbortSignal, requestLocale?: SupportedLocale) {
      return locale.run(requestLocale, async () => (await open(id, true, requestSignal)).snapshot());
    },
    async connectForCatalog(id: string, signal?: AbortSignal, requestLocale?: SupportedLocale) {
      return locale.run(requestLocale, async () => {
        const assertAdmitted = captureDialAdmission();
        const host = await waitForAction(catalogConnections, id, signal, shared =>
          catalogProbe.run(true, () => open(id, false, shared)));
        assertAdmitted();
        signal?.throwIfAborted();
        if (pool.get(id) !== host || host.getStatus() !== 'ready') {
          throw createIpcError('SSH_NOT_CONNECTED', 'The SSH connection changed');
        }
        return host;
      });
    },
    connectForExplicitAction: (id: string, signal?: AbortSignal, requestLocale?: SupportedLocale) =>
      locale.run(requestLocale, () =>
        waitForAction(explicitConnections, id, signal, shared => open(id, true, shared))),
    captureActionTarget: (config: HostConfig) => captureConfiguredTarget(config.id, targetChanged, config),
    capturePreferenceTarget: (id: string) => captureConfiguredTarget(id,
      () => createIpcError('PRECONDITION_FAILED', 'SSH configuration changed; reload before editing')),
    async disconnect(id: string) {
      try {
        captureDialAdmission()();
      } finally {
        const previous = connecting.get(id);
        catalogConnections.delete(id);
        connecting.delete(id);
        previous?.abort.abort(createIpcError('CONNECTION_CANCELLED', 'SSH connection cancelled by disconnect'));
        await pool.disconnect(id);
      }
      return pool.get(id)?.snapshot() ?? null;
    },
    async close() {
      lifetime.abort();
      await pool.dispose();
    },
  };
}
