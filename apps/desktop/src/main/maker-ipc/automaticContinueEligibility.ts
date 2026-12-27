import type { ProviderGroupEligibilityContext } from '../provider-group/service.js';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { parseOrcaRemoteLead } from '../../shared/orcaRemoteWorker.js';

export function isQuotaScheduleCurrent(schedule: { status: string; targetSessionId?: string | null } | undefined,
  sessionId: string): boolean {
  return schedule?.status === 'active' && (!schedule.targetSessionId || schedule.targetSessionId === sessionId);
}

export function createScheduledQuotaDispatchGuard(deps: {
  origin(sessionId: string, clientId: string): AgentInputQueuedMessage['origin'];
  isScheduleActive(scheduleId: string, sessionId: string): Promise<boolean>;
  reject(): never;
}) {
  return async (sessionId: string, sendOpts: unknown): Promise<void> => {
    const clientId = (sendOpts as { persistUserMessage?: { clientId?: string } } | undefined)?.persistUserMessage?.clientId;
    if (!clientId) return;
    const origin = deps.origin(sessionId, clientId);
    if (origin?.kind !== 'scheduler') return;
    if (!await deps.isScheduleActive(origin.scheduleId, sessionId) || deps.origin(sessionId, clientId) !== origin) deps.reject();
  };
}

interface SessionSnapshot {
  source?: string | null;
  status?: string;
  orcaRole?: string | null;
  orcaRemoteLead?: string | null;
  agentDeviceId?: string | null;
  remoteHostId?: string | null;
}

export interface CompanionFailoverSnapshot {
  role: string;
  profileStatus: string;
  hiddenAt: number | null;
  shadowed: boolean;
}

const STARTUP_RESUMABLE_BOT_ROLES = new Set([
  'canonical',
  'delegation',
  'routine',
  'channel',
  'thread',
]);

export function isActiveCompanionFailoverSession(companion: CompanionFailoverSnapshot | null): boolean {
  return !!companion && (companion.role === 'canonical' || companion.role === 'thread')
    && companion.profileStatus === 'active' && companion.hiddenAt === null && !companion.shadowed;
}

export function isStartupResumableBotSession(companion: CompanionFailoverSnapshot | null): boolean {
  if (!companion) return false;
  if (!STARTUP_RESUMABLE_BOT_ROLES.has(companion.role)) return false;
  if (companion.profileStatus !== 'active' || companion.hiddenAt !== null) return false;
  if ((companion.role === 'canonical' || companion.role === 'routine') && companion.shadowed) return false;
  return true;
}

export interface AutomaticContinueOptions {
  accountSwitch?: boolean;
}

export function createAutomaticContinueEligibility(deps: {
  ownerEpoch(): string;
  isPaused(sessionId: string): boolean;
  readSession(sessionId: string): Promise<SessionSnapshot | null>;
  isShared(sessionId: string): boolean;
  goalOwnsRecovery(sessionId: string): Promise<boolean>;
  readCompanion(sessionId: string): Promise<CompanionFailoverSnapshot | null>;
  ownsCompanionInput(sessionId: string, context: ProviderGroupEligibilityContext): boolean;
  ownsScheduledQuotaInput?(sessionId: string, clientId?: string): boolean;
}) {
  async function eligible(sessionId: string, context?: ProviderGroupEligibilityContext,
    options?: AutomaticContinueOptions): Promise<boolean> {
    const owner = deps.ownerEpoch();
    if (deps.isPaused(sessionId)) return false;
    const row = await deps.readSession(sessionId);
    if (!row || (!context && (!!parseOrcaRemoteLead(row.orcaRemoteLead)
      || (row.orcaRole === 'worker' && !options?.accountSwitch)))) return false;
    const ownsQuota = () => !!row.agentDeviceId && !row.remoteHostId
      && (!context || context.kind === 'before-send' || (context.kind === 'failure' && context.token !== undefined))
      && (deps.ownsScheduledQuotaInput?.(sessionId, context?.kind === 'before-send' ? context.clientId : undefined) ?? false);
    const ownsInput = () => ownsQuota() || (!!context && deps.ownsCompanionInput(sessionId, context));
    if (row.source === 'bot') {
      if ((!ownsQuota() && (!context || (context.kind !== 'failure' && context.kind !== 'before-send'))) || row.status !== 'active') return false;
      if (context?.kind === 'failure'
        && (context.reason === 'remote_agent_lost' || context.reason === 'remote_agent_closed')) return false;
      const companion = await deps.readCompanion(sessionId);
      if (!isActiveCompanionFailoverSession(companion)) return false;
      if (deps.ownerEpoch() !== owner || deps.isPaused(sessionId)
        || !ownsInput()) return false;
    }
    if (deps.isShared(sessionId) && (!context || context.kind === 'rebalance' || context.kind === 'reconnect'
      || (context.kind === 'restart' && !context.verifiedGroup) || row.source === 'bot')) return false;
    if (await deps.goalOwnsRecovery(sessionId)) return false;
    return row.source !== 'bot' || (deps.ownerEpoch() === owner && !deps.isPaused(sessionId)
      && !deps.isShared(sessionId) && ownsInput());
  }
  return {
    usageLimit: (sessionId: string, options?: AutomaticContinueOptions) => eligible(sessionId, undefined, options),
    providerGroup: (sessionId: string, context: ProviderGroupEligibilityContext) => eligible(sessionId, context),
  };
}
