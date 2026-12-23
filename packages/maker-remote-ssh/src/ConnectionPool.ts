import { EventEmitter } from 'node:events';

import { RemoteHost, type ConnectOpts, type RemoteHostDeps, type StatusListener } from './RemoteHost.js';
import type { HostKeyStore } from './hostKeys.js';
import { effectiveAuthenticationFingerprint } from './sshAuthentication.js';
import type { HostConfig, HostConnectionConfig, HostSnapshot } from './types.js';

export interface ConnectionPoolDeps {
  logger: RemoteHostDeps['logger'];
  hostKeys?: HostKeyStore;
  captureDialAdmission?: RemoteHostDeps['captureDialAdmission'];
  requestPassphrase?: RemoteHostDeps['requestPassphrase'];
  captureReconnectTarget?: RemoteHostDeps['captureReconnectTarget'];
  formatHostKeyError?: RemoteHostDeps['formatHostKeyError'];
  formatAgentUnavailableError?: RemoteHostDeps['formatAgentUnavailableError'];
}

export class ConnectionPool {
  private hosts = new Map<string, RemoteHost>();
  private events = new EventEmitter();
  private readonly deps: ConnectionPoolDeps;

  constructor(deps: ConnectionPoolDeps) {
    this.deps = deps;
  }

  async hydrate(configs: HostConfig[], check: () => void = () => {}): Promise<void> {
    const incoming = new Set<string>();
    for (const config of configs) {
      if (incoming.has(config.id)) throw new Error(`duplicate host id: ${config.id}`);
      incoming.add(config.id);
    }
    for (const [id, host] of [...this.hosts]) {
      if (!incoming.has(id) && this.hosts.get(id) === host) {
        check();
        this.hosts.delete(id);
        await host.dispose();
        check();
      }
    }
    for (const cfg of configs) {
      check();
      const existing = this.hosts.get(cfg.id);
      if (existing) {
        if (connectionFieldsChanged(existing.config, cfg)) {
          await existing.disconnect();
          check();
        }
        existing.updateConfig(cfg);
      } else {
        this.register(cfg);
      }
    }
  }

  add(cfg: HostConfig): RemoteHost {
    if (this.hosts.has(cfg.id)) {
      throw new Error(`host already exists: ${cfg.id}`);
    }
    return this.register(cfg);
  }

  async remove(id: string): Promise<void> {
    const host = this.hosts.get(id);
    if (!host) return;
    this.hosts.delete(id);
    await host.dispose();
  }

  get(id: string): RemoteHost | undefined {
    return this.hosts.get(id);
  }

  list(): HostSnapshot[] {
    return Array.from(this.hosts.values()).map((h) => h.snapshot());
  }

  async connect(id: string, options?: ConnectOpts): Promise<void> {
    const host = this.requireHost(id);
    await host.connect(options);
  }

  async disconnect(id: string): Promise<void> {
    const host = this.hosts.get(id);
    if (host) await host.disconnect();
  }

  retryAfterNetworkChange(): string[] {
    const retried: string[] = [];
    for (const [id, host] of this.hosts) if (host.retryAfterNetworkChange()) retried.push(id);
    return retried;
  }

  onAnyStatus(listener: StatusListener): () => void {
    this.events.on('status', listener);
    return () => this.events.off('status', listener);
  }

  async dispose(): Promise<void> {
    const all = Array.from(this.hosts.values());
    this.hosts.clear();
    await Promise.all(all.map((h) => h.dispose().catch(() => undefined)));
  }

  private register(cfg: HostConfig): RemoteHost {
    const host = new RemoteHost(cfg, {
      logger: this.deps.logger,
      hostKeys: this.deps.hostKeys,
      captureDialAdmission: this.deps.captureDialAdmission,
      requestPassphrase: this.deps.requestPassphrase,
      captureReconnectTarget: this.deps.captureReconnectTarget,
      formatHostKeyError: this.deps.formatHostKeyError,
      formatAgentUnavailableError: this.deps.formatAgentUnavailableError,
    });
    host.onStatus((snap) => { if (this.hosts.get(cfg.id) === host) this.events.emit('status', snap); });
    this.hosts.set(cfg.id, host);
    return host;
  }

  private requireHost(id: string): RemoteHost {
    const host = this.hosts.get(id);
    if (!host) throw new Error(`unknown host: ${id}`);
    return host;
  }
}

function proxyJumpIdentity(hop: HostConnectionConfig): unknown[] {
  return [
    hop.id,
    hop.hostname,
    hop.port,
    hop.user,
    hop.hostKeyAlias ?? null,
    hop.strictHostKeyChecking === true,
    effectiveAuthenticationFingerprint(hop),
    hop.sshAuthentication?.unsupportedReason ?? null,
  ];
}

export function connectionIdentity(config: HostConfig): string {
  return JSON.stringify([
    config.hostname, config.port, config.user, config.hostKeyAlias,
    config.strictHostKeyChecking, effectiveAuthenticationFingerprint(config),
    (config.proxyJump ?? []).map(proxyJumpIdentity),
  ]);
}

export function connectionFieldsChanged(left: HostConfig, right: HostConfig): boolean {
  return connectionIdentity(left) !== connectionIdentity(right);
}
