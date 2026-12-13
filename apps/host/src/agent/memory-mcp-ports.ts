import { holdError, releaseFailure, type ProfileHold } from './profile-hold.js';

import type { MakerMemoryManager } from '@cindy/maker-core';
import type { MemoryMcpDeps, SessionSearchFn } from '@cindy/mcps';
import { AsyncLocalStorage } from 'node:async_hooks';

import { searchSessionsWithBotScopeCore } from '../../../desktop/src/main/maker-host/sessionSearchCore.ts';
import { resolveHelperSurface } from '../../../desktop/src/main/mcp-integrations/helperSurface.ts';
import { tryGetDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.ts';
import { getPluginHostToolCaller } from '../../../desktop/src/main/mcp-integrations/hostToolCaller.ts';
import { assertSharedGuestMemoryAllowed } from '../../../desktop/src/main/maker-host/sharedGuestMemoryGuard.js';
import { explicitPorts } from './explicit-ports.ts';
import { LOGGER } from './runtime.ts';
import { HOST_PROFILE_IN_USE_BY_DESKTOP } from './profile-coexistence.js';

export interface HostMemoryMcpPortInput {
  readsAccountHistory(sessionId: string | undefined): Promise<boolean>;
  deviceId(): string;
  searchProviders?: MemoryMcpDeps['searchProviders'];
  beginWrite?: MemoryMcpDeps['beginWrite'];
  beginRead?: MemoryMcpDeps['beginRead'];
  profileHold?(): ProfileHold | null;
}

export function createHostSessionSearch(input: HostMemoryMcpPortInput): SessionSearchFn {
  return async (query, opts = {}) => {
    const dbClient = tryGetDbClient();
    if (!dbClient || isAppSessionBoundaryPending() || !opts.callerSessionId)
      throw new Error('Task history caller unavailable');
    if (await resolveHelperSurface(dbClient, opts.callerSessionId) === 'restricted')
      throw new Error('Task history search is unavailable for this task');
    if (isAppSessionBoundaryPending() || dbClient !== tryGetDbClient())
      throw new Error('Task history caller unavailable');
    const hits = await searchSessionsWithBotScopeCore(query, opts, {
      botAccountWide: await input.readsAccountHistory(opts.callerSessionId),
      readDeviceId: input.deviceId,
    });
    if (isAppSessionBoundaryPending() || dbClient !== tryGetDbClient())
      throw new Error('Task history caller unavailable');
    if (await resolveHelperSurface(dbClient, opts.callerSessionId) === 'restricted')
      throw new Error('Task history search is unavailable for this task');
    if (isAppSessionBoundaryPending() || dbClient !== tryGetDbClient())
      throw new Error('Task history caller unavailable');
    return hits;
  };
}

export async function hostAccountDataAccess<T>(sessionId: string | undefined, operation: (assertCurrent: () => Promise<void>) => Promise<T>): Promise<T> {
  const dbClient = tryGetDbClient();
  const plugin = !sessionId ? getPluginHostToolCaller() : undefined;
  if (!dbClient || (!sessionId && !plugin)) throw new Error('Account data caller unavailable');
  const assertDbCurrent = () => {
    if (isAppSessionBoundaryPending() || dbClient !== tryGetDbClient()) throw new Error('Account changed');
  };
  const assertAccess = async () => {
    plugin?.assertCurrent();
    assertDbCurrent();
    if (sessionId) {
      if (await resolveHelperSurface(dbClient, sessionId) === 'restricted')
        throw new Error('Account data is unavailable for this task');
      assertDbCurrent();
    }
  };
  if (sessionId) await assertAccess();
  else assertDbCurrent();
  const result = await operation(assertAccess);
  await assertAccess();
  return result;
}

export function hostMemoryMcpPorts(manager: MakerMemoryManager, input: HostMemoryMcpPortInput): Omit<MemoryMcpDeps, 'workdir'> {
  const memoryCall = new AsyncLocalStorage<{ admitted: boolean }>();
  return explicitPorts<Omit<MemoryMcpDeps, 'workdir'>>({
    getManager: () => {
      const admission = memoryCall.getStore();
      if (admission && !admission.admitted) {
        const held = input.profileHold?.();
        if (held) throw holdError(held);
        admission.admitted = true;
      }
      return manager;
    },
    withAccountDataAccess: (sessionId, operation) => hostAccountDataAccess(sessionId, async assertCurrent => {
      assertSharedGuestMemoryAllowed(sessionId);
      const result = await memoryCall.run({ admitted: false }, () => operation(async () => {
        assertSharedGuestMemoryAllowed(sessionId);
        await assertCurrent();
      }));
      if (!result || typeof result !== 'object' || !('isError' in result) || result.isError !== true
        || !('content' in result) || !Array.isArray(result.content)) return result;
      const block = result.content[0];
      if (block?.type !== 'text' || typeof block.text !== 'string') return result;
      try {
        const body = JSON.parse(block.text);
        if (body?.code === 'PRECONDITION_FAILED' && body.reason === 'HOST_PROFILE_RELEASE_FAILED') {
          return { ...result, content: [{ type: 'text', text: JSON.stringify({ ...body, ...releaseFailure() }) }] };
        }
        if (body?.code === 'INTERNAL' && typeof body.message === 'string'
          && body.message.startsWith(`[PRECONDITION_FAILED] ${HOST_PROFILE_IN_USE_BY_DESKTOP}`)) {
          return { ...result, content: [{ type: 'text', text: JSON.stringify({ ...body, code: 'PRECONDITION_FAILED' }) }] };
        }
      } catch { }
      return result;
    }),
    searchProviders: input.searchProviders,
    beginWrite: input.beginWrite,
    beginRead: input.beginRead,
    getSessionContext: undefined,
    searchSessions: createHostSessionSearch(input),
    logger: LOGGER.child('mcp/cindy_memory'),
  });
}
