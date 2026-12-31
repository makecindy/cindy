export * from '@cindy/maker-shared/botGroupChat';

import { isReadOnlyProjectGroupLane, type BotGroupFailure } from '@cindy/maker-shared/botGroupChat';

export type BotGroupSendResult = { ok: true; messageId: string }
  | (BotGroupFailure & { retryAt?: number; postRateLimited?: true });

export const BOT_PLAN_WORKDIR_UNAVAILABLE_MARKER = '[BOT_GROUP_WORKDIR_UNAVAILABLE]';
export const READ_ONLY_ENGINE_UNSUPPORTED_MESSAGE = 'Read-only project access requires a supported local engine';

export function isBotPlanWorkDirUnavailableText(value: unknown): boolean {
  return typeof value === 'string' && value.includes(BOT_PLAN_WORKDIR_UNAVAILABLE_MARKER);
}

export function isReadOnlyGroupEngineUnsupported(route: {
  agentKind?: string | null;
  harness?: string | null;
  agentDeviceId?: string | null;
}): boolean {
  const kind = route.agentKind ?? route.harness ?? null;
  return kind === 'acp' || !!route.agentDeviceId;
}

export function isReadOnlyLaneEngineUnsupported(
  routeKey: string | null | undefined,
  route: { agentKind?: string | null; harness?: string | null; agentDeviceId?: string | null },
): boolean {
  return isReadOnlyProjectGroupLane(routeKey) && isReadOnlyGroupEngineUnsupported(route);
}
