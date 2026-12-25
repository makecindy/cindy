import { attachPersonalCards } from './personalCards.js';
import type { FeishuIM } from '@cindy/im';

import { createImOrchestrator, type ImOrchestrator } from '../shared/orchestrator';
import type { ImOrchestratorConfig } from '../shared/types';
import { buildFeishuAdapterCore, type FeishuAdapterPorts } from './adapterCore';

export type FeishuOrchestratorConfig = ImOrchestratorConfig;

export interface WireFeishuOrchestratorOptions {
  adapterPorts: FeishuAdapterPorts;
  instanceKey?: string;
  inboundSource?: 'teammate';
  companionBotId?: string | (() => string | null);
}

export function wireFeishuOrchestrator(
  feishuIm: FeishuIM,
  config: ImOrchestratorConfig,
  options: WireFeishuOrchestratorOptions,
): ImOrchestrator {
  feishuIm.enableScheduledTopicUpgrade();
  const orchestrator = createImOrchestrator(
    buildFeishuAdapterCore(feishuIm, config, options.adapterPorts, {
      ...(options.companionBotId ? { companionBotId: options.companionBotId } : {}),
    }),
    {
      ...(options.instanceKey ? { instanceKey: options.instanceKey } : {}),
      ...(options.inboundSource ? { inboundSource: options.inboundSource } : {}),
      ...(options.companionBotId ? { companionBotId: options.companionBotId } : {}),
    },
  );
  const detach = attachPersonalCards(feishuIm, options.instanceKey, options.companionBotId,
    id => orchestrator.turnRunner.scheduledOutputTarget?.(id));
  return { ...orchestrator, unregister() { detach(); orchestrator.unregister(); } };
}
