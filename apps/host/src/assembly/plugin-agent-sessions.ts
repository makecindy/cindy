import { randomUUID } from 'node:crypto';
import { remoteSessionCreationSchema } from '../../../desktop/src/shared/remoteSessionCreation.js';
import type { createHostSessionHandoff } from '../agent/session-handoff.js';
import type { HostPluginAgentTaskSessions } from '../plugins/pluginAgentRequestCore.js';

export type HostPluginAgentHandoff = Pick<ReturnType<typeof createHostSessionHandoff>, 'create'>;

const ROUTE_CODES = new Set(['PROVIDER_ROUTE_UNAVAILABLE', 'UNSUPPORTED_CAPABILITY', 'BUDGET_MODEL_REQUIRES_API_MODE']);

export function createHostPluginAgentTaskSessions(deps: { handoff(): HostPluginAgentHandoff | null }): HostPluginAgentTaskSessions {
  return {
    async create(input, guard) {
      const handoff = deps.handoff();
      if (!handoff) return { ok: false, errorCode: 'HOST_NOT_READY', message: 'Task creation is not ready on this Host.' };
      const parsed = remoteSessionCreationSchema.safeParse(input);
      if (!parsed.success) {
        return { ok: false, errorCode: 'SESSION_UNAVAILABLE', message: 'This task cannot start a new task on this Host.' };
      }
      const created = await handoff.create(randomUUID(), parsed.data, () => guard());
      if (created.ok) return { ok: true, sessionId: created.targetSessionId };
      return {
        ok: false,
        errorCode: ROUTE_CODES.has(created.errorCode) ? 'MODEL_UNAVAILABLE'
          : created.errorCode === 'DELIVERY_UNKNOWN' ? 'DELIVERY_UNKNOWN' : 'SESSION_UNAVAILABLE',
        message: created.message,
      };
    },
  };
}
