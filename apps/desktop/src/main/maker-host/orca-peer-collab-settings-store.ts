import path from 'node:path';
import type { OrcaPeerCollabSettingsView } from '@cindy/maker-shared/orca-peer-board-sync';
import { getUserDataDir } from '../userDataPath.js';
import {
  createOrcaPeerCollabSettingsService,
  ORCA_PEER_COLLAB_SETTINGS_FILENAME,
  type OrcaPeerCollabSettingsState,
} from './orcaPeerCollabSettingsCore.js';

const service = createOrcaPeerCollabSettingsService({
  getFilePath: () => path.join(getUserDataDir(), ORCA_PEER_COLLAB_SETTINGS_FILENAME),
});

export function readOrcaPeerCollabSettingsState(): OrcaPeerCollabSettingsState {
  return service.readState();
}

export function getOrcaPeerCollabSettingsView(): OrcaPeerCollabSettingsView {
  return service.getView();
}

export function isOrcaPeerCollabSettingEffectivelyEnabled(): boolean {
  return service.isEffectiveEnabled();
}

export function setOrcaPeerCollabSettingEnabled(enabled: boolean): OrcaPeerCollabSettingsView {
  return service.setEnabled(enabled);
}

export function onOrcaPeerCollabSettingsChanged(
  listener: (view: OrcaPeerCollabSettingsView, previousEffective: boolean) => void,
): () => void {
  return service.onChange(listener);
}

export function getDesktopOrcaPeerCollabSettingsService() {
  return service;
}
