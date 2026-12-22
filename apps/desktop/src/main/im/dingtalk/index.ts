import type { DingTalkIM } from '@cindy/im';

import { createImOrchestrator, type ImOrchestrator } from '../shared/orchestrator';
import type { ImOrchestratorConfig } from '../shared/types';
import { buildDingTalkAdapter } from './adapter';

export interface WireDingTalkOrchestratorOptions {
  instanceKey?: string;
  companionBotId?: string | (() => string | null);
}

export function wireDingTalkOrchestrator(
  dingtalkIm: DingTalkIM,
  config: ImOrchestratorConfig,
  options: WireDingTalkOrchestratorOptions = {},
): ImOrchestrator {
  return createImOrchestrator(
    buildDingTalkAdapter(dingtalkIm, config, {
      ...(options.companionBotId ? { companionBotId: options.companionBotId } : {}),
    }),
    {
      ...(options.instanceKey ? { instanceKey: options.instanceKey } : {}),
      ...(options.companionBotId ? { companionBotId: options.companionBotId } : {}),
    },
  );
}
