import { realpathSync } from 'node:fs';
import type { Maker } from '@cindy/maker-core';
import { and, desc, inArray, ne } from 'drizzle-orm';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../../desktop/src/main/localDb/schema.js';
import { createHelpAsk } from '../../../../desktop/src/main/maker-ipc/helpOperationsCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { DESKTOP_VISIBLE_SESSION_SOURCES } from '../../../../desktop/src/shared/sessionSource.js';
import type { RequestDocumentScope } from '../../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { createHostAutoReview } from '../auto-review.js';

export type SessionRequestScope = RequestDocumentScope & { assertBeforeCommit(): void };
export interface SessionRequestPorts {
  admission(): { profile: string; assertCurrent(): void; assertDeliveryCurrent?(): void } | null;
  holdGeneration(): number;
}

export function captureSessionRequest(ports: SessionRequestPorts, ctx: HostIpcHandlerContext,
  scope: SessionRequestScope, checkService: () => void) {
  const native = ctx.nativeHostInstance;
  const lease = ports.admission();
  const db = getCurrentDbClientSnapshot();
  const generation = ports.holdGeneration();
  const { document, owner } = scope.registration;
  if (!lease || lease.profile !== realpathSync.native(getUserDataDir()) || !db || !owner.dataOwnerId || db.userId !== owner.dataOwnerId)
    throwIpcError('PRECONDITION_FAILED', 'Session database unavailable');
  const signal = AbortSignal.any([ctx.signal, scope.signal, scope.registration.signal]);
  const deliver = () => {
    signal.throwIfAborted();
    const now = getActiveDataOwnerPushStamp();
    if (getDeviceLinkInvokeContext() || ctx.caller !== 'local' || !native || ctx.nativeHostInstance !== native || !document || ctx.callerDocument !== document ||
        !ctx.assertCallerAuthorized || !ctx.registerReplyCheck || isAppSessionBoundaryPending() ||
        now.dataOwnerId !== owner.dataOwnerId || now.ownerGeneration !== owner.ownerGeneration ||
        ctx.owner.dataOwnerId !== now.dataOwnerId || ctx.owner.ownerGeneration !== now.ownerGeneration ||
        ports.admission() !== lease || getCurrentDbClientSnapshot() !== db)
      throwIpcError('PRECONDITION_FAILED', 'Original session unavailable');
    ctx.assertCallerAuthorized();
    scope.assertCurrent();
    if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
    else lease.assertCurrent();
    checkService();
  };
  const write = () => {
    deliver();
    scope.assertBeforeCommit();
    lease.assertCurrent();
    if (generation !== ports.holdGeneration()) throwIpcError('PRECONDITION_FAILED', 'Profile hold changed');
  };
  write();
  ctx.registerReplyCheck!(() => { try { deliver(); return true; } catch { return false; } });
  return { db, signal, write, deliver };
}

type Review = ReturnType<typeof createHostAutoReview>;
interface HelpPorts extends SessionRequestPorts {
  maker(): Maker | null;
  autoReview(): Pick<Review, 'chain' | 'isOneShotRouteDisabled'> & {
    oneShot: Pick<Review['oneShot'], 'requestUtilityText' | 'agentSupportsOneShot'>;
  } | null;
}

export function createHelpAskRuntime(ports: HelpPorts) {
  return (operation: string, ctx: HostIpcHandlerContext, scope: SessionRequestScope) => {
    if (operation !== 'maker:help:ask') return null;
    const maker = ports.maker();
    const review = ports.autoReview();
    if (!maker || !review) throwIpcError('PRECONDITION_FAILED', 'Help service unavailable');
    const { db, signal, write, deliver } = captureSessionRequest(ports, ctx, scope, () => {
      if (maker !== ports.maker() || review !== ports.autoReview())
        throwIpcError('PRECONDITION_FAILED', 'Help service changed');
    });
    let used = false;
    let refused = false;
    const dispatch = () => {
      if (refused) throwIpcError('PRECONDITION_FAILED', 'Help dispatch already refused');
      try { write(); }
      catch (error) { refused = true; throw error; }
    };
    const ask = createHelpAsk({
      maker: {
        listAvailableAgents() { dispatch(); return maker.listAvailableAgents(); },
        getAgentAuthState(kind) { dispatch(); return maker.getAgentAuthState(kind); },
        oneShot(kind, prompt, options) {
          dispatch();
          return maker.oneShot(kind, prompt, { ...options, signal, beforeDispatch: async route => {
            dispatch();
            if (!await options?.beforeDispatch?.(route)) return false;
            dispatch();
            return true;
          } });
        },
      },
      agentSupportsOneShot: kind => review.oneShot.agentSupportsOneShot(kind),
      readOwnerScopeKey: activeOwnerScopeKey,
      isBoundaryPending: isAppSessionBoundaryPending,
      readAuxiliaryChain: () => ({
        source: review.chain.getEffectiveAuxiliaryModelChain().source,
        snapshot: review.chain.getEffectiveAuxiliaryModelChainSnapshot(),
      }),
      async readRecentSessionAgent() {
        dispatch();
        const [row] = await db.client.drizzle.select({ kind: sessions.agentKind }).from(sessions)
          .where(and(inArray(sessions.source, DESKTOP_VISIBLE_SESSION_SOURCES), ne(sessions.status, 'deleted')))
          .orderBy(desc(sessions.updatedAt)).limit(1);
        return row?.kind === 'cc' || row?.kind === 'claude-code' ? 'claude-code'
          : row?.kind === 'codex' || row?.kind === 'pi' ? row.kind : null;
      },
      requestUtilityText(prompt, options) {
        dispatch();
        return review.oneShot.requestUtilityText(maker, prompt, { ...options, signal, beforeDispatch: async () => {
          if (!await options.beforeDispatch()) return false;
          dispatch();
          return true;
        } });
      },
      isAgentOneShotRouteDisabled(kind, model) {
        dispatch();
        return review.isOneShotRouteDisabled(kind, model);
      },
    });
    return async (payload: unknown) => {
      if (used) throwIpcError('PRECONDITION_FAILED', 'Help request already attempted');
      used = true;
      write();
      const result = await ask(payload, deliver);
      deliver();
      if (refused) throwIpcError('PRECONDITION_FAILED', 'Help dispatch was refused');
      return result;
    };
  };
}
