import type { EngineKind } from '@cindy/maker-core';
import { builtinAgentKindOrNull } from '../maker-host/engineKind.js';
import type { CapturedLiveQuotaRecovery } from './makerSendTransaction.js';
import { createMessage } from '../localDb/ipc/messages.js';
import { touchUserSendInDb } from '../localDb/ipc/sessions.js';
import {
  AgentInputCoordinator as InputCoordinator,
  type AgentInputCoordinatorDeps as CoreDeps,
} from './agent-input-coordinator.js';

export * from './agent-input-coordinator.js';

export type AgentInputCoordinatorDeps = Omit<CoreDeps, 'createUserMessage' | 'touchUserSend'> & {
  createUserMessage?: CoreDeps['createUserMessage'];
  touchUserSend?: CoreDeps['touchUserSend'];
};

export function desktopInputEngineLookups(
  getSession: (sessionId: string) => { agentKind: EngineKind } | null,
) {
  return {
    getRecoveryAgentKind: (sessionId: string) => getSession(sessionId)?.agentKind ?? null,
    getAgentKind: (sessionId: string) => builtinAgentKindOrNull(getSession(sessionId)?.agentKind),
  };
}

export class AgentInputCoordinator extends InputCoordinator {
  constructor(deps: AgentInputCoordinatorDeps, captureLiveQuotaRecovery?: (sessionId: string) => CapturedLiveQuotaRecovery | undefined) {
    super({
      ...deps,
      createUserMessage: deps.createUserMessage ?? createMessage,
      touchUserSend: deps.touchUserSend ?? touchUserSendInDb,
    }, captureLiveQuotaRecovery);
  }
}
