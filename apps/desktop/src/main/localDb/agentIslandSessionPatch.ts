import { dbToMakerEngineKind, isDbEngineKind } from '../../shared/agentKindConversion.js';

export interface AgentIslandSessionPatch {
  status?: unknown;
  title?: unknown;
  workingDir?: unknown;
  projectDir?: unknown;
  workspaceKind?: unknown;
  agentKind?: unknown;
  providerId?: unknown;
  hiddenAt?: unknown;
  notificationsMuted?: unknown;
  clearedAt?: unknown;
}

export function notifyAgentIslandSessionPatch(
  sessionId: string,
  patch: AgentIslandSessionPatch,
  isCurrent?: () => boolean,
): void {
  void import('../agent-island/service.js')
    .then(({ getAgentIslandService }) => {
      if (isCurrent?.() === false) return;
      const service = getAgentIslandService();
      if (!service) return;
      if (patch.notificationsMuted !== undefined) {
        service.handleNotificationMuteChanged();
      }
      if (patch.clearedAt != null) service.forgetRestoredAwaitingQuestion(sessionId);
      const { status } = patch;
      if (status === 'active' || status === 'archived' || status === 'deleted') {
        service.handleSessionStatusChanged(sessionId, status);
        if (status !== 'active') return;
      }
      if (patch.hiddenAt !== undefined && patch.hiddenAt !== null) {
        service.handleSessionClosed(sessionId);
        return;
      }
      const hasAgentKind = Object.prototype.hasOwnProperty.call(patch, 'agentKind');
      const hasProviderId = Object.prototype.hasOwnProperty.call(patch, 'providerId');
      const normalizedAgentKind = hasAgentKind ? toMakerEngineKind(patch.agentKind) : undefined;
      const normalizedProviderId = hasProviderId ? toNullableString(patch.providerId) : undefined;
      const hasMetadataPatch =
        Object.prototype.hasOwnProperty.call(patch, 'title') ||
        Object.prototype.hasOwnProperty.call(patch, 'workingDir') ||
        Object.prototype.hasOwnProperty.call(patch, 'projectDir') ||
        Object.prototype.hasOwnProperty.call(patch, 'workspaceKind') ||
        normalizedAgentKind !== undefined ||
        normalizedProviderId !== undefined;
      if (!hasMetadataPatch) return;
      service.handleSessionMetadataPatch(sessionId, {
        title: toNullableString(patch.title),
        workingDir: toNullableString(patch.workingDir),
        projectDir: toNullableString(patch.projectDir),
        workspaceKind: toNullableString(patch.workspaceKind),
        ...(normalizedAgentKind !== undefined ? { agentKind: normalizedAgentKind } : {}),
        ...(normalizedProviderId !== undefined ? { providerId: normalizedProviderId } : {}),
      });
    })
    .catch(() => undefined);
}

function toMakerEngineKind(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (isDbEngineKind(trimmed)) return dbToMakerEngineKind(trimmed);
  if (trimmed === 'claude-code') return trimmed;
  return undefined;
}

function toNullableString(value: unknown): string | null | undefined {
  if (value === null || typeof value === 'string') return value;
  return undefined;
}

export interface AgentIslandCompanionChangeSink {
  companionChanged: (botId: string) => void;
  groupChanged: (groupId: string) => void;
  inboxFactsChanged: (sessionId: string, turnInboxPolicy?: 'silent' | 'notify' | null) => void;
}

let companionChangeSink: AgentIslandCompanionChangeSink | null = null;

export function setAgentIslandCompanionChangeSink(sink: AgentIslandCompanionChangeSink | null): void {
  companionChangeSink = sink;
}

export function notifyAgentIslandBotGroupChanged(groupId: string): void {
  companionChangeSink?.groupChanged(groupId);
}

export function notifyAgentIslandInboxFactsChanged(
  sessionId: string,
  turnInboxPolicy?: 'silent' | 'notify' | null,
): void {
  if (turnInboxPolicy !== undefined) {
    companionChangeSink?.inboxFactsChanged(sessionId, turnInboxPolicy);
    return;
  }
  companionChangeSink?.inboxFactsChanged(sessionId);
}

export function notifyAgentIslandCompanionChanged(botId: string): void {
  companionChangeSink?.companionChanged(botId);
}
