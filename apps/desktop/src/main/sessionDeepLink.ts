import { buildTaskDeepLink } from '../shared/deepLinkSchemes';

export function buildSessionDeepLink(
  sessionId: string,
  opts?: { deviceId?: string | null },
): string {
  return buildTaskDeepLink(sessionId, opts?.deviceId);
}
