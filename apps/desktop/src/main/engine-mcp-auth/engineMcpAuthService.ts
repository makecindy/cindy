import path from 'node:path';
import {
  activeOwnerScopeKey,
  isAppSessionBoundaryPending,
  onAppSessionCommitted,
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { ENGINE_MCP_AUTH_ID } from '@cindy/maker-shared/engine-mcp-auth';
import { onSessionRuntimeTerminated } from '../localDb/sessionRuntimeCleanup.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { createEngineMcpAuth, type EngineMcpAuthPorts } from './engineMcpAuthCore.js';

const HASH = /^[a-f0-9]{32}$/;
const MAX_DISMISSED = 200;

function parseRequest(input: unknown): { id: string; sessionId?: string } {
  const { id, sessionId } = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  if (typeof id !== 'string' || !ENGINE_MCP_AUTH_ID.test(id)
    || (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId || sessionId.length > 512))) {
    throwIpcError('INVALID_PARAMS', 'Invalid service notice');
  }
  return { id, ...(sessionId === undefined ? {} : { sessionId: sessionId as string }) };
}

export interface EngineMcpAuthServicePorts extends Pick<EngineMcpAuthPorts,
  'canOpenBrowser' | 'openExternal' | 'sshHostName' | 'publish'> {
  assertWritable?: () => void;
  holdGeneration?: () => number;
}

export function createEngineMcpAuthService(ports: EngineMcpAuthServicePorts) {
  const log = createLogger('engine-mcp-auth');
  const store = createOverrideSettingsFile<{ dismissed: Record<string, string> }>({
    filePath: () => path.join(ownerScopedUserDataPath(), 'engine-mcp-auth.json'),
    defaults: { dismissed: {} },
    normalize: raw => {
      const dismissed = (raw as { dismissed?: unknown } | null)?.dismissed;
      return {
        dismissed: Object.fromEntries(Object.entries(dismissed && typeof dismissed === 'object' ? dismissed : {})
          .filter(([id, key]) => HASH.test(id) && typeof key === 'string' && HASH.test(key))
          .slice(-MAX_DISMISSED)),
      };
    },
    scopeKey: activeOwnerScopeKey,
    log,
    label: 'engine MCP authorization',
    logLoadedValue: false,
    logReadErrorDetails: false,
    maxBytes: 64 * 1024,
    assertWritable: ports.assertWritable,
  });
  const holdGeneration = ports.holdGeneration ?? (() => 0);
  const auth = createEngineMcpAuth({
    ...ports,
    captureScope() {
      const owner = activeOwnerScopeKey();
      const hold = holdGeneration();
      return {
        isCurrent: () => owner === activeOwnerScopeKey() && hold === holdGeneration() && !isAppSessionBoundaryPending(),
      };
    },
    readDismissed: () => store.read().dismissed,
    async updateDismissed(mutate) {
      const owner = activeOwnerScopeKey();
      await store.updateAtomic(current => {
        ports.assertWritable?.();
        if (owner !== activeOwnerScopeKey()) throw new Error('MCP authorization owner changed');
        return { dismissed: mutate(current.value.dismissed) };
      });
    },
    warn: operation => log.warn('engine MCP authorization operation failed', { operation }),
  });
  const stopWatching = onAppSessionCommitted(() => auth.reset());
  const stopCleanup = onSessionRuntimeTerminated(sessionId => auth.forgetSession(sessionId));
  return {
    openRuntime: auth.openRuntime,
    handleList: () => ({ notices: auth.list() }),
    async handleLogin(input: unknown, assertAccess?: () => void) {
      const { id, sessionId } = parseRequest(input);
      const assertAllowed = () => {
        ports.assertWritable?.();
        assertAccess?.();
      };
      assertAllowed();
      return auth.login(id, sessionId, () => {
        try {
          assertAllowed();
          return true;
        } catch {
          return false;
        }
      });
    },
    async handleDismiss(input: unknown) {
      const { id } = parseRequest(input);
      ports.assertWritable?.();
      return auth.dismiss(id);
    },
    dispose() {
      stopWatching();
      stopCleanup();
      auth.reset();
    },
  };
}

export type EngineMcpAuthService = ReturnType<typeof createEngineMcpAuthService>;
