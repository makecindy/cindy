import { parsedAuxiliaryModelRefs } from '../utility-model/resolveAuxiliaryModelChain.js';
import { auxiliaryChainSessionCandidatesFrom, type PluginTaskDefaultCandidate } from './pluginTaskDefaultRouteCore.js';

export {
  PLUGIN_TASK_LIGHT_EFFORTS, pluginTaskRouteAttempts, pluginTaskSelectionIsOpen, resolveLightestPluginTaskFallback,
  type PluginTaskDefaultCandidate,
} from './pluginTaskDefaultRouteCore.js';

export function auxiliaryChainSessionCandidates(refs: readonly string[]): PluginTaskDefaultCandidate[] {
  return auxiliaryChainSessionCandidatesFrom(parsedAuxiliaryModelRefs(refs));
}
