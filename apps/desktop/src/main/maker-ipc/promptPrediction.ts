import { activeOwnerScopeKey } from '../appSessionState.js';
import { getResolvedMainLocale } from '../i18n.desktop.js';
import { getMaker } from '../maker-host/index.js';
import { requestUtilityText } from '../utility-model/oneShotCandidates.js';
import { readAuxiliaryModelSettings } from '../utility-model/auxiliary-model-settings-store.js';
import { wasPromptPredictionSessionStopped } from './promptPredictionStopLedger.js';
import { generatePromptPredictionCore, type PromptPredictionParams } from './promptPredictionCore.js';

export type { PromptPredictionParams } from './promptPredictionCore.js';

export function generatePromptPrediction(params: PromptPredictionParams) {
  return generatePromptPredictionCore(params, {
    locale: getResolvedMainLocale, models: () => readAuxiliaryModelSettings().models,
    request: (prompt, options) => requestUtilityText(getMaker(), prompt, options),
    ownerScope: activeOwnerScopeKey, current: () => true, stopped: wasPromptPredictionSessionStopped,
  });
}
