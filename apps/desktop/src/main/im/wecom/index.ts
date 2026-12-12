import type { WecomIM } from '@cindy/im';

import { createImOrchestrator, type ImOrchestrator } from '../shared/orchestrator';
import type { ImOrchestratorConfig } from '../shared/types';
import { buildWecomAdapter } from './adapter';

export interface WireWecomOrchestratorOptions {
  instanceKey?: string;
  companionBotId?: string | (() => string | null);
}

export function wireWecomOrchestrator(
  wecomIm: WecomIM,
  config: ImOrchestratorConfig,
  options: WireWecomOrchestratorOptions = {},
): ImOrchestrator {
  return createImOrchestrator(
    buildWecomAdapter(wecomIm, null, config, {
      ...(options.companionBotId ? { companionBotId: options.companionBotId } : {}),
    }),
    {
      ...(options.instanceKey ? { instanceKey: options.instanceKey } : {}),
      ...(options.companionBotId ? { companionBotId: options.companionBotId } : {}),
    },
  );
}
