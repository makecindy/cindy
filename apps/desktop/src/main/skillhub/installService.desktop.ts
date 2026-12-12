import { app, shell } from 'electron';
import { getAppCapabilities } from '../appCapabilities.js';
import { getCurrentDataOwnerId, getCurrentUserId } from '../authManager';
import { download } from '../downloader/index.js';
import {
  clearIgnoredAutoSyncSkill,
  ignoreAutoSyncSkill,
  isKnownAutoSyncCandidateSkill,
  listIgnoredAutoSyncSkills,
} from './autoSyncPreferences';
import { skillhubApiFetch } from './hubApi';
import * as core from './installService';

export type { InstallParams, InstallProgressEvent, InstallResult, UninstallResult } from './installService';
export { cancelInstall, isInstalling } from './installService';

const ports = {
  userDataDir: () => app.getPath('userData'),
  getCurrentDataOwnerId: () => getCurrentDataOwnerId(),
  getCurrentUserId: () => getCurrentUserId(),
  canUseSkillHubCloud: () => getAppCapabilities().canUseSkillHubCloud,
  fetch: skillhubApiFetch,
  download,
  clearIgnoredAutoSyncSkill: (name, userId) => clearIgnoredAutoSyncSkill(name, userId),
  trashItem: (source: string) => shell.trashItem(source),
  listIgnoredAutoSyncSkills: userId => listIgnoredAutoSyncSkills(userId),
  ignoreAutoSyncSkill: (name, userId) => ignoreAutoSyncSkill(name, userId),
  isKnownAutoSyncCandidateSkill: (name, userId) => isKnownAutoSyncCandidateSkill(name, userId),
} satisfies core.SkillInstallPorts & core.SkillUninstallPorts;

export const install = core.install.bind(null, ports);
export const uninstall = core.uninstall.bind(null, ports);
export const retryUninstallCleanup = core.retryUninstallCleanup.bind(null, ports);
export const listPendingUninstallCleanups = core.listPendingUninstallCleanups.bind(null, ports);
