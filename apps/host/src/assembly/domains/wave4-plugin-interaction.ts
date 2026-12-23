import { wave4PluginConfirmations } from '../wave4-plugin-confirmations.js';
import { wave4PluginInteraction } from '../wave4-plugin-interaction.js';

export const families = [
  wave4PluginConfirmations,
  wave4PluginInteraction,
] as const;
