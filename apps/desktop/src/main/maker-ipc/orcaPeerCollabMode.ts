import {
  resolveOrcaPeerCollabEffectiveEnabled,
  type OrcaPeerCollabSettingsState,
} from '../maker-host/orcaPeerCollabSettingsCore.js';

export function isOrcaPeerCollabEnabled(
  settingsState?: OrcaPeerCollabSettingsState | null,
  envValue: string | undefined = process.env.CINDY_ORCA_PEER_COLLAB,
): boolean {
  return resolveOrcaPeerCollabEffectiveEnabled(settingsState ?? null, envValue);
}
