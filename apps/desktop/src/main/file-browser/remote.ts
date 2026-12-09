import {
  FileServiceClient,
  FileServiceRpcError,
  type FileServiceStream,
} from '@cindy/remote-file-service/client';
import {
  FILE_SERVICE_BUNDLE_VERSION,
  FILE_SERVICE_SCHEMA_VERSION,
} from '@cindy/remote-file-service/protocol';
import type { FsRpcEvent, FsRpcMethods } from '@cindy/remote-file-service/protocol';

import { createLogger, type Logger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const log = createLogger('file-browser/remote');

export interface RemoteFsHost {
  execStream(cmd: string, opts?: { env?: Record<string, string> }): Promise<FileServiceStream>;
}

export interface RemoteFsProbe {
  nodeReady: boolean;
  installed: boolean;
  schemaVersion: number | null;
  bundleVersion: string | null;
  binaryPath: string;
  nodeBinaryPath: string;
  rgPath: string | null;
}

export interface RemoteFsDeps {
  ensureHostReady(hostId: string): Promise<void>;
  getHost(hostId: string): RemoteFsHost;
  probe(hostId: string): Promise<RemoteFsProbe>;
  install(hostId: string): Promise<{ ready: boolean; error?: string }>;
  logger?: Logger;
}

function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}


const IDEMPOTENT_RETRY_METHODS = new Set<string>([
  'listDir',
  'readFile',
  'readFileChunk',
  'stat',
  'statAbs',
  'readFileChunkAbs',
  'listAllFiles',
  'watchStart',
  'watchStop',
  'searchCancel',
  'handshake',
  'inspectSlackFile',
]);

export class RemoteFileBrowserManager {
  private readonly deps: RemoteFsDeps;
  private readonly log: Logger;
  private readonly clients = new Map<string, Promise<FileServiceClient>>();
  private readonly endpointGenerations = new Map<string, number>();
  private readonly hostListeners = new Map<string, Set<(evt: FsRpcEvent) => void>>();
  private readonly connectListeners = new Map<string, Set<() => void>>();

  constructor(deps: RemoteFsDeps) {
    this.deps = deps;
    this.log = deps.logger ?? log;
  }

  private currentEndpointGeneration(hostId: string): number {
    return this.endpointGenerations.get(hostId) ?? 0;
  }

  private advanceEndpointGeneration(hostId: string): void {
    this.endpointGenerations.set(hostId, this.currentEndpointGeneration(hostId) + 1);
  }

  private assertCurrentEndpointGeneration(hostId: string, generation: number): void {
    if (this.currentEndpointGeneration(hostId) !== generation) {
      throw new FileServiceRpcError(
        'ENDPOINT_STALE',
        `remote file-service endpoint changed while work was in flight: ${hostId}`,
      );
    }
  }

  async request<M extends keyof FsRpcMethods>(
    hostId: string,
    method: M,
    params: FsRpcMethods[M]['params'],
    options?: { beforeSend?: () => void | Promise<void> },
  ): Promise<FsRpcMethods[M]['result']> {
    const generation = this.currentEndpointGeneration(hostId);
    const client = await this.getClient(hostId, generation);
    this.assertCurrentEndpointGeneration(hostId, generation);
    if (options?.beforeSend) {
      await options.beforeSend();
      this.assertCurrentEndpointGeneration(hostId, generation);
    }
    try {
      const result = await client.request(method, params);
      this.assertCurrentEndpointGeneration(hostId, generation);
      return result;
    } catch (err) {
      this.assertCurrentEndpointGeneration(hostId, generation);
      const code = (err as FileServiceRpcError)?.code;
      if (
        (code === 'CHANNEL_CLOSED' || code === 'CHANNEL_ERROR') &&
        IDEMPOTENT_RETRY_METHODS.has(method as string)
      ) {
        this.log.warn('file-service channel lost, rebuilding', { hostId, method });
        this.clients.delete(hostId);
        const rebuilt = await this.getClient(hostId, generation);
        if (options?.beforeSend) {
          await options.beforeSend();
          this.assertCurrentEndpointGeneration(hostId, generation);
        }
        const result = await rebuilt.request(method, params);
        this.assertCurrentEndpointGeneration(hostId, generation);
        return result;
      }
      if (code === 'CHANNEL_CLOSED' || code === 'CHANNEL_ERROR') {
        this.clients.delete(hostId);
      }
      throw err;
    }
  }

  onHostConnected(hostId: string, cb: () => void): () => void {
    let set = this.connectListeners.get(hostId);
    if (!set) {
      set = new Set();
      this.connectListeners.set(hostId, set);
    }
    set.add(cb);
    return () => {
      set.delete(cb);
      if (set.size === 0) this.connectListeners.delete(hostId);
    };
  }

  onHostEvent(hostId: string, cb: (evt: FsRpcEvent) => void): () => void {
    let set = this.hostListeners.get(hostId);
    if (!set) {
      set = new Set();
      this.hostListeners.set(hostId, set);
    }
    set.add(cb);
    return () => {
      set.delete(cb);
      if (set.size === 0) this.hostListeners.delete(hostId);
    };
  }

  async disposeHost(hostId: string): Promise<void> {
    this.advanceEndpointGeneration(hostId);
    const pending = this.clients.get(hostId);
    if (!pending) return;
    this.clients.delete(hostId);
    void pending.then((client) => client.dispose()).catch(() => undefined);
  }

  async disposeAll(): Promise<void> {
    const ids = [...this.clients.keys()];
    await Promise.allSettled(ids.map((id) => this.disposeHost(id)));
  }

  private getClient(hostId: string, generation: number): Promise<FileServiceClient> {
    const existing = this.clients.get(hostId);
    if (existing) {
      return existing.then((c) => {
        this.assertCurrentEndpointGeneration(hostId, generation);
        if (!c.isDead) return c;
        if (this.clients.get(hostId) === existing) this.clients.delete(hostId);
        return this.getClient(hostId, generation);
      });
    }
    const building = this.buildClient(hostId, generation);
    this.clients.set(hostId, building);
    building.catch(() => {
      if (this.clients.get(hostId) === building) this.clients.delete(hostId);
    });
    return building;
  }

  private async buildClient(hostId: string, generation: number): Promise<FileServiceClient> {
    await this.deps.ensureHostReady(hostId);
    this.assertCurrentEndpointGeneration(hostId, generation);

    let probe = await this.deps.probe(hostId);
    this.assertCurrentEndpointGeneration(hostId, generation);
    const needsInstall =
      !probe.installed ||
      probe.schemaVersion !== FILE_SERVICE_SCHEMA_VERSION ||
      probe.bundleVersion !== FILE_SERVICE_BUNDLE_VERSION;
    if (needsInstall) {
      if (!probe.nodeReady) {
        throw new FileServiceRpcError(
          'NODE_MISSING',
          'remote bundled node not installed; send a message in this session first to bootstrap the remote agent',
        );
      }
      this.log.info('file-service install/upgrade', {
        hostId,
        installed: probe.installed,
        remoteSchema: probe.schemaVersion,
        localSchema: FILE_SERVICE_SCHEMA_VERSION,
        remoteBundle: probe.bundleVersion,
        localBundle: FILE_SERVICE_BUNDLE_VERSION,
      });
      const r = await this.deps.install(hostId);
      this.assertCurrentEndpointGeneration(hostId, generation);
      if (!r.ready) {
        throw new FileServiceRpcError('INSTALL_FAILED', r.error ?? 'file-service install failed');
      }
      probe = await this.deps.probe(hostId);
      this.assertCurrentEndpointGeneration(hostId, generation);
    }

    this.assertCurrentEndpointGeneration(hostId, generation);
    const host = this.deps.getHost(hostId);
    const rgArg = probe.rgPath ? ` --rg ${shq(probe.rgPath)}` : '';
    const stream = await host.execStream(
      `${shq(probe.nodeBinaryPath)} ${shq(probe.binaryPath)}${rgArg}`,
    );
    try {
      this.assertCurrentEndpointGeneration(hostId, generation);
    } catch (err) {
      try { stream.kill(); } catch { }
      throw err;
    }
    const client = new FileServiceClient({ stream, logger: this.log });
    try {
      const info = await client.connect();
      this.assertCurrentEndpointGeneration(hostId, generation);
      this.log.info('file-service connected', { hostId, ...info });
      client.onEvent((evt) => {
        const set = this.hostListeners.get(hostId);
        if (!set) return;
        for (const cb of set) cb(evt);
      });
      const connectSet = this.connectListeners.get(hostId);
      if (connectSet) {
        for (const cb of connectSet) {
          try {
            cb();
          } catch (err) {
            this.log.warn('onHostConnected callback threw', { hostId, error: String(err) });
          }
        }
      }
      return client;
    } catch (err) {
      client.dispose();
      if ((err as FileServiceRpcError)?.code === 'SCHEMA_MISMATCH') {
        this.log.warn('handshake schema mismatch, forcing reinstall', { hostId });
        this.assertCurrentEndpointGeneration(hostId, generation);
        await this.deps.install(hostId);
        this.assertCurrentEndpointGeneration(hostId, generation);
      }
      throw err;
    }
  }
}

export function throwRemoteFsIpcError(err: unknown): never {
  const e = err as FileServiceRpcError;
  const message = e?.message ? String(e.message) : String(err);
  throwIpcError('REMOTE_FS_UNAVAILABLE', message);
}
