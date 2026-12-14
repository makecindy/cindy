import type { AutoReviewDelegate, AutoReviewRequest, Session } from '@cindy/maker-core';
import { AUTO_REVIEW_LEAD_REVOKED, createAutoReviewIntentProjection } from '@cindy/maker-shared/auto-review-intent';
import { orcaWorkerAuthorizationScope, readActiveOrcaWorkerAuthorizationLink, readAutoReviewHistoryPage } from '../localDb/agentHandoffHistory.js';
import type { CurrentDbClientSnapshot } from '../localDb/client/current.js';

type PrepareReview = NonNullable<AutoReviewDelegate['prepareRequest']>;
type ReviewSession = Pick<Session, 'instanceId' | 'remoteHostId' | 'agentDeviceId' | 'isTurnRunning' |
  'getTurnGeneration' | 'stablePermissionModeState' | 'stablePlanModeState'>;
const { isSharedGuest } = createAutoReviewIntentProjection();

function turnStamp(session: ReviewSession): string | null {
  const permission = session.stablePermissionModeState;
  const plan = session.stablePlanModeState;
  if (permission?.mode !== 'auto' || plan?.enabled !== false || !session.isTurnRunning()) return null;
  return JSON.stringify([session.instanceId, session.getTurnGeneration(), permission.generation, plan.generation]);
}

function unverified(request: AutoReviewRequest): AutoReviewRequest {
  return { ...request, userIntent: '', authorizationError: 'Delegated authorization changed; retry against the current scope.' };
}

export function createOrcaLeadReviewContext(ports: {
  getOwner(): CurrentDbClientSnapshot | null;
  getSession(sessionId: string): ReviewSession | undefined;
  drainLeadHistory(leadSessionId: string): Promise<void> | undefined;
}): (resolve: PrepareReview) => PrepareReview {
  const revokedLinks = new WeakMap<ReviewSession, string>();

  return resolve => async request => {
    const id = request.sessionId;
    const owner = ports.getOwner();
    const session = id ? ports.getSession(id) : undefined;
    if (!id || !session || session.remoteHostId || session.agentDeviceId) return resolve(request);
    const permissionMode = session.stablePermissionModeState?.mode;
    if (permissionMode && permissionMode !== 'auto') return resolve(request);
    const turn = turnStamp(session);
    const prepared = await resolve(request);
    if (prepared.authorizationError || prepared.delegatedTask) return prepared;
    if (!owner || ports.getOwner() !== owner || ports.getSession(id) !== session) return unverified(prepared);

    const restored = typeof prepared.userIntent === 'object' ? prepared.userIntent[AUTO_REVIEW_LEAD_REVOKED] : undefined;
    const restoredScope = restored?.workerSessionId === id ? restored.scope : undefined;
    const db = owner.client.drizzle;
    const current = () => ports.getOwner() === owner && ports.getSession(id) === session && turnStamp(session) === turn;
    try {
      const link = await readActiveOrcaWorkerAuthorizationLink(db, id);
      if (ports.getOwner() !== owner || ports.getSession(id) !== session) return unverified(prepared);
      if (!link || link.executionDeviceId || link.remoteSessionId) {
        return restoredScope !== undefined || revokedLinks.has(session) ? unverified(prepared) : prepared;
      }
      if (!turn || !current()) return unverified(prepared);
      const scope = orcaWorkerAuthorizationScope(owner.clientEpoch, id, link);
      await ports.drainLeadHistory(link.leadSessionId);
      if (!current()) return unverified(prepared);
      const history = await readAutoReviewHistoryPage(link.leadSessionId, { db, allowOrcaLeadInheritance: false });
      if (!history.complete || !current()) return unverified(prepared);
      const latestLink = await readActiveOrcaWorkerAuthorizationLink(db, id);
      if (!latestLink || orcaWorkerAuthorizationScope(owner.clientEpoch, id, latestLink) !== scope || !current()) return unverified(prepared);

      const guest = history.messages.findLast(isSharedGuest);
      const priorRevocation = revokedLinks.get(session);
      if ((priorRevocation && priorRevocation !== scope) || (restoredScope !== undefined && restoredScope !== scope)) return unverified(prepared);
      const revoked = Boolean(guest || restoredScope === scope || priorRevocation);
      if (revoked) revokedLinks.set(session, scope);
      return {
        ...prepared,
        ...(revoked ? { userIntent: '' } : {}),
        orcaLeadAuthorization: {
          revoked,
          revision: JSON.stringify([turn, scope, guest?.rowid, guest?.clientId, guest?.createdAt]),
        },
      };
    } catch {
      return unverified(prepared);
    }
  };
}
