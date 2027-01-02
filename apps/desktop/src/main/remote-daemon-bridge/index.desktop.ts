import path from 'node:path';
import { app } from 'electron';
import { createLogger } from '../logger.js';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { configureRemoteDaemonBridge, getActiveRemoteDaemonBridge, isIndependentRemoteDaemonOptIn } from './bridgeCore.js';
import { developmentReleaseCandidates } from './developmentRelease.js';
import {
  consumeViewerUpgradeResumeHint,
  saveViewerUpgradeResumeHint,
  saveViewerUpgradeResumeHintSync,
  type ViewerUpgradeResumeHint,
} from './viewerUpgradeResume.js';

export * from './bridgeCore.js';

const log = createLogger('remote-daemon-bridge');

configureRemoteDaemonBridge({
  appVersion: () => app.getVersion(),
  packaged: () => {
    if (!app.isPackaged) return null;
    const executableDir = path.dirname(app.getPath('exe'));
    return {
      installDir: process.platform === 'darwin' ? path.resolve(executableDir, '../..') : executableDir,
      resourcesDir: process.resourcesPath,
    };
  },
  releaseCandidates: target => developmentReleaseCandidates(
    path.resolve(app.getAppPath(), '../remote-daemon/dist/release'), target, CURRENT_CINDY_REGION,
  ),
});

export interface ActiveViewerTargetSnapshot {
  ownerKey: string;
  deviceId: string;
  deviceName?: string;
  displayId?: string;
}

let activeViewerTargetProvider: (() => ActiveViewerTargetSnapshot | null) | null = null;

export function viewerResumeHintPath(): string {
  return path.join(app.getPath('userData'), 'remote-desktop-viewer-resume.json');
}

export function registerActiveViewerTargetProvider(
  provider: (() => ActiveViewerTargetSnapshot | null) | null,
): void {
  activeViewerTargetProvider = provider;
}

export function prepareRemoteDaemonForDesktopUpgrade(targetAppVersion: string): void {
  const activeClient = getActiveRemoteDaemonBridge();
  const attached = Boolean(activeClient && activeClient.isConnected);
  if (attached && activeClient) {
    try {
      activeClient.prepareForAppUpgrade(targetAppVersion);
    } catch (err) {
      log.warn('failed to notify remote daemon before upgrade', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (!attached && !isIndependentRemoteDaemonOptIn()) {
    return;
  }

  try {
    const viewerTarget = activeViewerTargetProvider?.();
    if (viewerTarget && viewerTarget.ownerKey && viewerTarget.deviceId) {
      saveViewerUpgradeResumeHintSync(viewerResumeHintPath(), {
        ownerKey: viewerTarget.ownerKey,
        deviceId: viewerTarget.deviceId,
        deviceName: viewerTarget.deviceName,
        displayId: viewerTarget.displayId,
        savedAt: Date.now(),
      });
    }
  } catch (err) {
    log.warn('failed to persist viewer upgrade resume hint', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function persistViewerResumeBeforeUpgrade(
  hint: Omit<ViewerUpgradeResumeHint, 'version' | 'savedAt'>,
): Promise<void> {
  await saveViewerUpgradeResumeHint(viewerResumeHintPath(), {
    ...hint,
    savedAt: Date.now(),
  });
}

export async function restoreViewerResumeAfterUpgrade(
  ownerKey: string,
): Promise<ViewerUpgradeResumeHint | null> {
  return consumeViewerUpgradeResumeHint(viewerResumeHintPath(), { ownerKey });
}
