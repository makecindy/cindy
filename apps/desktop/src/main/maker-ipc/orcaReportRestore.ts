import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';

type OrcaReportMembers = NonNullable<NonNullable<AgentInputQueuedMessage['orcaReportDelivery']>['members']>;

/** A restored report must still point to the same active Workers, including every
 * member of a coalesced delivery. Its queue snapshot alone conveys no authority. */
export function readOrcaReportMembers(item: AgentInputQueuedMessage): OrcaReportMembers | undefined {
  if (!item.orcaReportDelivery || item.origin?.kind !== 'orca' || !item.origin.senderSessionId) return undefined;
  const evidence = item.orcaReportDelivery.members ?? [{ clientId: item.clientId,
    workerId: item.orcaReportDelivery.workerId, senderSessionId: item.origin.senderSessionId }];
  if (!Array.isArray(evidence) || evidence.length === 0 || evidence.length > 8
    || evidence.length !== (item.origin.autoBridgeBatchCount ?? 1)
    || new Set(evidence.map(member => member?.clientId)).size !== evidence.length
    || evidence[0]?.clientId !== item.clientId || evidence[0]?.workerId !== item.orcaReportDelivery.workerId
    || evidence[0]?.senderSessionId !== item.origin.senderSessionId) return undefined;
  return evidence.every(member => member && typeof member.clientId === 'string' && !!member.clientId
    && typeof member.workerId === 'string' && !!member.workerId
    && typeof member.senderSessionId === 'string' && !!member.senderSessionId) ? evidence : undefined;
}

export function hasCurrentOrcaReportMembers(
  members: OrcaReportMembers,
  workers: readonly { id: string; sessionId: string }[],
): boolean {
  return members.every(member => workers.some(worker =>
    worker.id === member.workerId && worker.sessionId === member.senderSessionId));
}
