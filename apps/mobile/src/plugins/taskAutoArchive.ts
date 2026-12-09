import { createGhostCardTaskAutoArchive } from '@cindy/maker-shared/ghost-card-task-archive';
import { isHookSchedulerOrigin, readMessageSourcePlugin } from '@cindy/maker-shared/message-source';
import type { RemoteMessage } from '@/session/types';

export const taskAutoArchive = createGhostCardTaskAutoArchive();

export function lastUserAuthoredClientId(messages: readonly RemoteMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m.role !== 'user' || readMessageSourcePlugin(m.agentMeta)) continue;
    const meta = m.agentMeta;
    const origin = meta?.origin;
    if (origin !== undefined && origin !== null && !isHookSchedulerOrigin(origin)) continue;
    if (meta?.autoResume === true) continue;
    const parent = meta?.parentToolUseId ?? meta?.parent_tool_use_id;
    if (typeof parent === 'string' && parent.trim()) continue;
    return m.clientId;
  }
  return null;
}
