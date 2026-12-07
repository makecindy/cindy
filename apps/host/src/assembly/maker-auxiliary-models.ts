import {
  MAKER_AUXILIARY_MODELS_RESULT_FIELDS, makerAuxiliaryModelsIpcBindings, type MakerAuxiliaryModelsDeps,
} from '../ipc-bindings/maker-auxiliary-models.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export type HostAuxiliaryModelsAssemblyPorts = MakerAuxiliaryModelsDeps['auxiliaryModels'];

export const makerAuxiliaryModelsFamily: HostFamilyAssembly = {
  family: 'maker-auxiliary-models',
  resultFields: MAKER_AUXILIARY_MODELS_RESULT_FIELDS,
  bind: ctx => makerAuxiliaryModelsIpcBindings({ auxiliaryModels: ctx.auxiliaryModels }),
  replyChannels: [
    'maker:auxiliary-model-health:dismiss', 'maker:auxiliary-model-health:get', 'maker:auxiliary-model-route-health:get',
    'maker:auxiliary-model-settings:get', 'maker:auxiliary-model-settings:set', 'maker:auxiliary-model-settings:test',
  ],
  replyScope: () => captureReplyIdentity(),
};
