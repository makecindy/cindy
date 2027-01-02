import { createHash } from 'node:crypto';
import { hasAuthorizationHeader, type CustomMcpConfig, type CustomMcpOAuthState } from '../../../desktop/src/shared/customMcp.js';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.js';
import { AppConnection } from '../../../desktop/src/main/mcp-apps/connection.js';
import { MCP_TOOL_SCHEMA_INVALID, McpToolSchemaError } from '../../../desktop/src/shared/customMcp.js';
import { authorizedFetch, login, type McpOAuth } from '../../../desktop/src/main/mcp-apps/oauth.js';
import { createLogger } from '../../../desktop/src/main/logger.js';

type StoredOAuth = { binding?: string; value?: string; needsRelogin?: boolean };
type HostMcpOAuth = McpOAuth & { binding: string; state(): CustomMcpOAuthState; markRelogin(): void };

export interface HostCustomMcpOAuthCredentials {
  read(key: string): string | null;
  write?(key: string, value: string, assertCommit?: () => void): void;
  remove?(key: string, assertCommit?: () => void): void;
}

export interface HostCustomMcpOAuthPorts {
  ownerId: string;
  credentials: HostCustomMcpOAuthCredentials;
  readCustomMcpToken(id: string): string | null;
  readCommittedToken?(id: string): string | null;
  getCustomMcpServer(id: string): Promise<CustomMcpConfig | null>;
  openExternal?(url: string): Promise<void>;
  isCurrent(): boolean;
  assertCurrent(): void;
  isProfileHeld(): boolean;
  profileHoldGeneration(): number;
  assertWritable(): void;
  onProfileHold?(listener: () => void): () => void;
  onRelogin?(): void;
  reportCorruptRecord?(): void;
  now?(): number;
}

const log = createLogger('host-mcp-oauth');

export function hostCustomMcpOAuthStorageKey(ownerId: string, mcpId: string): string {
  const digest = createHash('sha256').update(mcpId).digest('hex');
  return `owner_${dataOwnerStorageKey(ownerId)}_private_mcp_oauth_${digest}`;
}

function parseStoredOAuth(raw: string | null): StoredOAuth | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as StoredOAuth
      : undefined;
  } catch {
    return undefined;
  }
}

export function createHostCustomMcpOAuth(ports: HostCustomMcpOAuthPorts) {
  const entries = new Map<string, HostMcpOAuth>();
  const pending = new Set<string>();
  const corruptRecords = new Set<string>();
  const activeConnections = new Set<AppConnection>();
  let closed = false;
  let holdGeneration = ports.profileHoldGeneration();
  let cycleController = new AbortController();

  function abortCycle(reason: Error): void {
    if (!cycleController.signal.aborted) {
      cycleController.abort(reason);
    }
    for (const connection of activeConnections) {
      void connection.close().catch(() => {});
    }
    activeConnections.clear();
  }

  function syncCycle(): AbortSignal {
    const currentGeneration = ports.profileHoldGeneration();
    if (closed || !ports.isCurrent()) {
      abortCycle(new Error('MCP_OAUTH_CHANGED'));
      return cycleController.signal;
    }
    if (ports.isProfileHeld()) {
      holdGeneration = currentGeneration;
      abortCycle(new Error('MCP_OAUTH_STOPPED'));
      return cycleController.signal;
    }
    if (currentGeneration !== holdGeneration) {
      holdGeneration = currentGeneration;
      abortCycle(new Error('MCP_OAUTH_STOPPED'));
      cycleController = new AbortController();
      return cycleController.signal;
    }
    if (cycleController.signal.aborted) {
      cycleController = new AbortController();
    }
    return cycleController.signal;
  }

  const offProfileHold = ports.onProfileHold?.(() => {
    const currentGeneration = ports.profileHoldGeneration();
    if (ports.isProfileHeld() || currentGeneration !== holdGeneration) {
      holdGeneration = currentGeneration;
      abortCycle(new Error('MCP_OAUTH_STOPPED'));
    }
  });

  const readToken = (id: string) => (ports.readCommittedToken ?? ports.readCustomMcpToken)(id);

  function storageAvailable(): boolean {
    return typeof ports.credentials.write === 'function' && typeof ports.credentials.remove === 'function';
  }

  function assertOwnerActive(): void {
    if (closed || !ports.isCurrent()) {
      abortCycle(new Error('MCP_OAUTH_CHANGED'));
      throw new Error('MCP_OAUTH_CHANGED');
    }
    ports.assertCurrent();
  }

  function assertOperational(expectedHoldGeneration?: number, operationSignal?: AbortSignal): void {
    assertOwnerActive();
    const currentGeneration = ports.profileHoldGeneration();
    if (ports.isProfileHeld()) {
      holdGeneration = currentGeneration;
      abortCycle(new Error('MCP_OAUTH_STOPPED'));
      throw new Error('MCP_OAUTH_STOPPED');
    }
    if (currentGeneration !== holdGeneration) {
      holdGeneration = currentGeneration;
      abortCycle(new Error('MCP_OAUTH_STOPPED'));
    }
    if (expectedHoldGeneration !== undefined && currentGeneration !== expectedHoldGeneration) {
      throw new Error('MCP_OAUTH_STOPPED');
    }
    operationSignal?.throwIfAborted();
  }

  function writeStoredRecord(
    id: string,
    value: string,
    expectedPort: HostMcpOAuth | undefined,
    expectedHoldGeneration: number,
    operationSignal?: AbortSignal,
  ): void {
    const assertCommit = () => {
      assertOperational(expectedHoldGeneration, operationSignal);
      if (expectedPort && entries.get(id) !== expectedPort) throw new Error('MCP_OAUTH_CHANGED');
      if (expectedPort && readToken(id)) throw new Error('MCP_OAUTH_CHANGED');
      ports.assertWritable();
    };
    assertCommit();
    if (!storageAvailable()) throw new Error('MCP_OAUTH_STORAGE_FAILED');
    const key = hostCustomMcpOAuthStorageKey(ports.ownerId, id);
    if (value) ports.credentials.write!(key, value, assertCommit);
    else ports.credentials.remove!(key, assertCommit);
  }

  function readStoredRaw(key: string): string | null {
    try {
      const raw = ports.credentials.read(key);
      corruptRecords.delete(key);
      return raw;
    } catch {
      if (!corruptRecords.has(key)) {
        corruptRecords.add(key);
        if (ports.reportCorruptRecord) ports.reportCorruptRecord();
        else log.warn('MCP_OAUTH_CORRUPT_RECORD');
      }
      return null;
    }
  }

  function forgetMcpOAuth(id: string, next?: CustomMcpConfig): void {
    const capturedGeneration = ports.profileHoldGeneration();
    assertOperational(capturedGeneration);
    ports.assertWritable();
    if (!storageAvailable()) return;
    const key = hostCustomMcpOAuthStorageKey(ports.ownerId, id);
    if (next) {
      const stored = parseStoredOAuth(readStoredRaw(key));
      const previous = entries.get(id)?.binding ?? stored?.binding;
      if (!previous || previous === JSON.stringify([next.url, next.transport])) {
        if (next.headersUnreadable || hasAuthorizationHeader(next.headers) || readToken(id)) {
          entries.delete(id);
        }
        return;
      }
    }
    entries.delete(id);
    writeStoredRecord(id, '', undefined, capturedGeneration);
  }

  function oauthFor(config: CustomMcpConfig): HostMcpOAuth | undefined {
    if (
      closed ||
      !ports.isCurrent() ||
      !storageAvailable() ||
      config.transport === 'stdio' ||
      config.headersUnreadable ||
      hasAuthorizationHeader(config.headers) ||
      readToken(config.id)
    ) {
      return undefined;
    }
    const { id, url, transport } = config;
    const binding = JSON.stringify([url, transport]);
    const current = entries.get(id);
    if (current?.binding === binding) return current;
    const key = hostCustomMcpOAuthStorageKey(ports.ownerId, id);
    const assertEntryOwnerCurrent = () => {
      assertOwnerActive();
      if (entries.get(id) !== oauth || readToken(id)) {
        throw new Error('MCP_OAUTH_CHANGED');
      }
    };
    const assertEntryOperational = (expectedHoldGeneration?: number, operationSignal?: AbortSignal) => {
      assertOperational(expectedHoldGeneration, operationSignal);
      if (entries.get(id) !== oauth || readToken(id)) {
        throw new Error('MCP_OAUTH_CHANGED');
      }
    };
    const readRecord = (): StoredOAuth | undefined => {
      assertEntryOwnerCurrent();
      const record = parseStoredOAuth(readStoredRaw(key));
      return record?.binding === binding ? record : undefined;
    };
    const oauth: HostMcpOAuth = {
      binding,
      login,
      fetch: authorizedFetch,
      now: ports.now ?? Date.now,
      signal: () => syncCycle(),
      assertCurrent: () => assertEntryOperational(),
      read() {
        const record = readRecord();
        return typeof record?.value === 'string' ? record.value : '';
      },
      write(value) {
        const capturedGeneration = ports.profileHoldGeneration();
        writeStoredRecord(id, value ? JSON.stringify({ binding, value }) : '', oauth, capturedGeneration);
      },
      state() {
        const record = readRecord();
        if (record?.value) return 'connected';
        return record?.needsRelogin ? 'needs_relogin' : 'available';
      },
      markRelogin() {
        const capturedGeneration = ports.profileHoldGeneration();
        writeStoredRecord(id, JSON.stringify({ binding, needsRelogin: true }), oauth, capturedGeneration);
        if (!closed && ports.isCurrent() && entries.get(id) === oauth) {
          ports.onRelogin?.();
        }
      },
      async open(target) {
        const capturedGeneration = ports.profileHoldGeneration();
        assertEntryOperational(capturedGeneration);
        ports.assertWritable();
        if (!ports.openExternal) throw new Error('MCP_OAUTH_UNAVAILABLE');
        await ports.openExternal(target.href);
        assertEntryOperational(capturedGeneration);
      },
    };
    entries.set(id, oauth);
    return oauth;
  }

  function oauthState(config: CustomMcpConfig): CustomMcpOAuthState | undefined {
    const oauth = oauthFor(config);
    if (!oauth) return undefined;
    return oauth.state();
  }

  async function authorizeMcp(
    request: Pick<CustomMcpConfig, 'id' | 'url' | 'transport'>,
    callerSignal?: AbortSignal,
  ): Promise<void> {
    const capturedGeneration = ports.profileHoldGeneration();
    const cycleSignal = syncCycle();
    const operationSignal = callerSignal ? AbortSignal.any([cycleSignal, callerSignal]) : cycleSignal;
    assertOperational(capturedGeneration, operationSignal);
    ports.assertWritable();
    const config = await ports.getCustomMcpServer(request.id);
    assertOperational(capturedGeneration, operationSignal);
    if (!config || config.url !== request.url || config.transport !== request.transport) {
      throw new Error('MCP_OAUTH_CHANGED');
    }
    const baseOAuth = oauthFor(config);
    if (!baseOAuth || pending.has(config.id)) throw new Error('MCP_OAUTH_UNAVAILABLE');
    const boundOAuth: HostMcpOAuth = {
      ...baseOAuth,
      refreshKey: baseOAuth,
      signal: () => operationSignal,
      assertCurrent: () => {
        assertOperational(capturedGeneration, operationSignal);
        if (entries.get(config.id) !== baseOAuth || readToken(config.id)) {
          throw new Error('MCP_OAUTH_CHANGED');
        }
      },
      write(value) {
        writeStoredRecord(
          config.id,
          value ? JSON.stringify({ binding: baseOAuth.binding, value }) : '',
          baseOAuth,
          capturedGeneration,
          operationSignal,
        );
      },
      markRelogin() {
        writeStoredRecord(
          config.id,
          JSON.stringify({ binding: baseOAuth.binding, needsRelogin: true }),
          baseOAuth,
          capturedGeneration,
          operationSignal,
        );
        if (!closed && ports.isCurrent() && entries.get(config.id) === baseOAuth) {
          ports.onRelogin?.();
        }
      },
      async open(target) {
        assertOperational(capturedGeneration, operationSignal);
        if (entries.get(config.id) !== baseOAuth || readToken(config.id)) {
          throw new Error('MCP_OAUTH_CHANGED');
        }
        ports.assertWritable();
        if (!ports.openExternal) throw new Error('MCP_OAUTH_UNAVAILABLE');
        await ports.openExternal(target.href);
        assertOperational(capturedGeneration, operationSignal);
      },
    };
    pending.add(config.id);
    const connection = new AppConnection({ ...config, oauth: boundOAuth });
    activeConnections.add(connection);
    const onAbort = () => {
      void connection.close().catch(() => {});
    };
    operationSignal.addEventListener('abort', onAbort, { once: true });
    try {
      await connection.authorize();
      assertOperational(capturedGeneration, operationSignal);
      if (!boundOAuth.read()) throw new Error('MCP_OAUTH_REQUIRED');
      await connection.tools(operationSignal);
      assertOperational(capturedGeneration, operationSignal);
    } catch (error) {
      if (!operationSignal.aborted && error instanceof McpToolSchemaError) {
        log.warn(`tools/list ${MCP_TOOL_SCHEMA_INVALID}`);
        throw error;
      }
      log.warn('MCP_OAUTH_FAILED');
      if (operationSignal.aborted || (error instanceof Error && (error.message === 'MCP_OAUTH_CHANGED' || error.message === 'MCP_OAUTH_STOPPED'))) {
        throw error;
      }
      throw new Error('MCP_OAUTH_FAILED');
    } finally {
      operationSignal.removeEventListener('abort', onAbort);
      pending.delete(config.id);
      activeConnections.delete(connection);
      await connection.close().catch(() => {});
    }
  }

  function close(): void {
    if (closed) return;
    closed = true;
    offProfileHold?.();
    abortCycle(new Error('MCP_OAUTH_CHANGED'));
    entries.clear();
    pending.clear();
    corruptRecords.clear();
  }

  return {
    oauthFor,
    oauthState,
    authorizeMcp,
    forgetMcpOAuth,
    close,
  };
}
