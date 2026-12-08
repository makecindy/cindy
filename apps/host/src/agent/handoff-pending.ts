import { createAgentHandoffPending } from '../../../desktop/src/main/maker-ipc/agentHandoffPending.ts';
import { markLatestAgentHandoffConsumedWithPorts } from '../../../desktop/src/main/localDb/agentHandoffPendingQueries.ts';
import type { CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.ts';
import { messageToCamel } from '../../../desktop/src/main/localDb/mapper.ts';
import { writeMessageContentRow } from '../../../desktop/src/main/localDb/messageMutations.ts';
import { hostChatAttachments } from '../media-store.js';

export function createHostAgentHandoffPending(deps: {
  getOwner(): CurrentDbClientSnapshot | null;
  publish(event: Record<string, unknown>): void;
  log: { warn(message: string, fields?: Record<string, unknown>): void };
}) {
  const scopeKey = (owner: CurrentDbClientSnapshot | null) => (owner ? `${owner.userId}:${owner.clientEpoch}` : undefined);
  return createAgentHandoffPending({
    markLatestAgentHandoffConsumed: (sessionId, assertCommit) => {
      const owner = deps.getOwner();
      if (!owner) throw new Error('DbClient not ready');
      const check = () => {
        assertCommit?.();
        if (deps.getOwner() !== owner) throw new Error('Handoff owner changed');
      };
      return markLatestAgentHandoffConsumedWithPorts({
        captureOwnerBroadcastScope: () => ({ ownerScopeKey: scopeKey(owner) }),
        async updateAgentSwitchBoundaryContent(id, clientId, content, scope) {
          const row = await writeMessageContentRow(owner.client, id, clientId, content, undefined, check);
          if (!row) return;
          if (!assertCommit) {
            await hostChatAttachments.commitMessageMediaRefs({ sessionId: id, role: row.role, content: row.content }, owner.client.drizzle);
          }
          if (scope?.ownerScopeKey !== scopeKey(deps.getOwner())) return;
          check();
          const message = messageToCamel(row);
          deps.publish({ type: 'message_created', sessionId: id, messageId: message.id, message });
        },
      }, sessionId, check);
    },
    log: deps.log,
  });
}
