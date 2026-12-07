import {
  MAKER_AUXILIARY_MODELS_RESULT_FIELDS, makerAuxiliaryModelsIpcBindings, type MakerAuxiliaryModelsDeps,
} from '../ipc-bindings/maker-auxiliary-models.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

/**
 * The six settings and health handlers of the one auxiliary-model service per Host process
 * (agent/auxiliary-models.ts `ipc`). main.ts builds that service before the context because every
 * agent graph's one-shot requests report to it as well.
 */
export type HostAuxiliaryModelsAssemblyPorts = MakerAuxiliaryModelsDeps['auxiliaryModels'];

export const makerAuxiliaryModelsFamily: HostFamilyAssembly = {
  family: 'maker-auxiliary-models',
  resultFields: MAKER_AUXILIARY_MODELS_RESULT_FIELDS,
  bind: ctx => makerAuxiliaryModelsIpcBindings({ auxiliaryModels: ctx.auxiliaryModels }),
  // A reply is written only while the owner and its generation are unchanged (the route's own check); a hold
  // alone does not refuse it.
  replyChannels: [
    'maker:auxiliary-model-health:dismiss', 'maker:auxiliary-model-health:get', 'maker:auxiliary-model-route-health:get',
    'maker:auxiliary-model-settings:get', 'maker:auxiliary-model-settings:set', 'maker:auxiliary-model-settings:test',
  ],
  replyScope: () => captureReplyIdentity(),
};
