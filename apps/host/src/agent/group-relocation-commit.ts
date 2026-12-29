import {
  applyAgentSwitchWithBoundaryAtomicallyWithPorts,
  type AgentSwitchFallbackPorts,
} from '../../../desktop/src/main/localDb/agentSwitchRows.ts';
import { withVerifiedContextWindow } from '../../../desktop/src/main/maker-ipc/agentSwitchDepsCore.ts';
import type { MakerSessionAgentSwitchHandlerDeps } from '../../../desktop/src/main/maker-ipc/sessionAgentSwitchHandler.ts';

export type HostGroupRelocationCommit = NonNullable<MakerSessionAgentSwitchHandlerDeps['groupRelocationCommit']>;

export const HOST_GROUP_RELOCATION_COMMIT_NOTES = Object.freeze({
  window: 'The atomic row write takes the same verified context window as the separate Host row write, so a move does not keep the source model window.',
  check: 'Callers that guard the row write with an extra check guard this commit the same way.',
});

export function hostGroupRelocationCommit<OwnerScope>(
  ports: AgentSwitchFallbackPorts<OwnerScope>,
  pendingHandoff: { reload(sessionId: string): void },
  resolveConfiguredContextWindow: Parameters<typeof withVerifiedContextWindow>[1],
): HostGroupRelocationCommit {
  return {
    apply: (sessionId, patch, content, admission) =>
      applyAgentSwitchWithBoundaryAtomicallyWithPorts(
        sessionId, withVerifiedContextWindow(patch, resolveConfiguredContextWindow), content, ports, admission,
      ),
    reloadPendingHandoff: sessionId => pendingHandoff.reload(sessionId),
  };
}

export function guardHostGroupRelocationCommit(
  commit: HostGroupRelocationCommit | undefined,
  check: () => void,
): HostGroupRelocationCommit | undefined {
  return commit && {
    apply: (...args) => { check(); return commit.apply(...args); },
    reloadPendingHandoff: sessionId => commit.reloadPendingHandoff(sessionId),
  };
}
