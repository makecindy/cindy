import { WAVE4_PLUGIN_CONFIRMATIONS_IPC } from '../hostIpcEntries/wave4PluginConfirmations.js';
import { WAVE4_PLUGIN_INTERACTION_IPC } from '../hostIpcEntries/wave4PluginInteraction.js';

export const families = {
  'wave4-plugin-confirmations': WAVE4_PLUGIN_CONFIRMATIONS_IPC,
  'wave4-plugin-interaction': WAVE4_PLUGIN_INTERACTION_IPC,
};
