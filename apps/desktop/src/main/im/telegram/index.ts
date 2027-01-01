import type { TelegramIM } from '@cindy/im';
import { IM_DEFAULT_EFFORT_OVERRIDES, IM_DEFAULT_SETTINGS } from '../../../shared/imDefaultSettings.js';

import { createLogger } from '../../logger';
import {
  captureImAccountGeneration,
  isImAccountScopeClosedError,
  runInImAccountGeneration,
} from '../accountBoundary';
import { createImOrchestrator, type ImOrchestrator } from '../shared/orchestrator';
import type { ImOrchestratorConfig } from '../shared/types';
import { buildTelegramAdapter } from './adapter';
import type { TelegramAdapterOptions } from './adapter.js';
import { recordTelegramGroupMessage } from './groupWindow';

const log = createLogger('main:im:telegram');

export const TELEGRAM_ORCHESTRATOR_CONFIG: ImOrchestratorConfig = {
  agentKind: IM_DEFAULT_SETTINGS.agentKind,
  defaultModel: IM_DEFAULT_SETTINGS.agents[IM_DEFAULT_SETTINGS.agentKind].model,
  defaultPermissionMode: 'auto',
  effortOverrides: IM_DEFAULT_EFFORT_OVERRIDES,
};

export interface WireTelegramOrchestratorOptions {
  instanceKey?: string;
  companionBotId?: string | (() => string | null);
  guestFallbackAllowed?: (botContextId: string, chatId: string) => boolean;
  registerSessionAuth?(config: ImOrchestratorConfig): void;
  ambientReplyJudge?: TelegramAdapterOptions['ambientReplyJudge'];
  supportsChannelTools?: TelegramAdapterOptions['supportsChannelTools'];
  historyMediaToolsAvailable?: TelegramAdapterOptions['historyMediaToolsAvailable'];
  describeSelfForAmbientJudge?: TelegramAdapterOptions['describeSelfForAmbientJudge'];
}

export function wireTelegramOrchestrator(
  telegramIm: TelegramIM,
  config: ImOrchestratorConfig,
  options: WireTelegramOrchestratorOptions = {},
): ImOrchestrator {
  const orchestrator = createImOrchestrator(
    buildTelegramAdapter(telegramIm, config, {
      ...(options.companionBotId
        ? {
            companionBotId: options.companionBotId,
            describeSelfForAmbientJudge: options.describeSelfForAmbientJudge,
          }
        : {}),
      ambientReplyJudge: options.ambientReplyJudge,
      supportsChannelTools: options.supportsChannelTools,
      historyMediaToolsAvailable: options.historyMediaToolsAvailable,
    }),
    {
      ...(options.instanceKey ? { instanceKey: options.instanceKey } : {}),
      ...(options.companionBotId ? { companionBotId: options.companionBotId } : {}),
      ...(options.guestFallbackAllowed ? { guestFallbackAllowed: options.guestFallbackAllowed } : {}),
    },
  );
  options.registerSessionAuth?.(config);

  const offGroupWindow = telegramIm.onGroupWindowMessage((entry) => {
    const generation = captureImAccountGeneration();
    if (generation === null) return;
    void runInImAccountGeneration(generation, () => recordTelegramGroupMessage(entry)).catch(
      (err) => {
        if (isImAccountScopeClosedError(err)) return;
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`telegram group window record failed (non-fatal): ${msg}`);
      },
    );
  });
  return { ...orchestrator, unregister() { offGroupWindow(); orchestrator.unregister(); } };
}
