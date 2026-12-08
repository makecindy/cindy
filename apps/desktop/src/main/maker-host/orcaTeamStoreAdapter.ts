import type { OrcaBridgeMcpDeps, OrcaWorkerLink } from '@cindy/orca-workflow';

import type { OrcaWorkerLinkRecord, OrcaWorkerStatus } from '../localDb/orcaTeamStore.js';

export interface OrcaTeamStoreAdapterDeps {
  getWorkerLink(input: { workerId?: string; workerSessionId?: string }): Promise<OrcaWorkerLinkRecord | null>;
  updateWorkerStatus(workerId: string, status: OrcaWorkerStatus): Promise<void>;
  markKnownOrcaWorkerSession(workerSessionId: string): void;
  broadcastOrcaWorkerChanged(leadSessionId: string): void;
  logger: { debug(message: string, meta?: Record<string, unknown>): void };
}

export function createOrcaTeamStoreAdapter(
  deps: OrcaTeamStoreAdapterDeps,
): NonNullable<OrcaBridgeMcpDeps['orcaTeamStore']> {
  return {
    getWorkerLink: async (input: { workerId?: string; workerSessionId?: string }) => {
      const link = await deps.getWorkerLink(input);
      if (!link) return null;
      deps.markKnownOrcaWorkerSession(link.workerSessionId);
      const leadSession: OrcaWorkerLink['leadSession'] = {
        sessionId: link.leadSession.sessionId,
        agentKind: link.leadSession.agentKind,
        workingDir: link.leadSession.workingDir,
        model: link.leadSession.model,
        providerId: link.leadSession.providerId ?? null,
        effort: link.leadSession.effort as
          | 'minimal'
          | 'low'
          | 'medium'
          | 'high'
          | 'xhigh'
          | 'max',
        permissionMode: link.leadSession.permissionMode as
          | 'ask'
          | 'auto'
          | 'bypassPermissions'
          | 'acceptEdits'
          | 'plan'
          | 'default',
        fastMode: link.leadSession.fastMode,
        sdkSessionId: link.leadSession.sdkSessionId,
        title: link.leadSession.title,
        remoteHostId: link.leadSession.remoteHostId ?? null,
      };
      const bridgeLink = {
        workerId: link.workerId,
        teamId: link.teamId,
        workflowId: link.teamId,
        workerSessionId: link.workerSessionId,
        leadSessionId: link.leadSessionId,
        leadSession,
      } satisfies OrcaWorkerLink & { teamId: string };
      return bridgeLink;
    },
    updateWorkerStatus: async (workerId: string, status: OrcaWorkerStatus) => {
      await deps.updateWorkerStatus(workerId, status);
      const link = await deps.getWorkerLink({ workerId });
      if (link) {
        deps.broadcastOrcaWorkerChanged(link.leadSessionId);
      } else {
        deps.logger.debug(
          'orcaTeamStoreAdapter.updateWorkerStatus: worker link 未找到，跳过 ORCA_WORKER_CHANGED 广播',
          { workerId },
        );
      }
    },
  };
}

export { createOrcaWorkerBridgeMcpProvider } from '@cindy/orca-workflow';
