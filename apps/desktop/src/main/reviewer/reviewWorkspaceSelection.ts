import path from 'node:path';

import { BrowserWindow, dialog, type IpcMainInvokeEvent } from 'electron';

import { t } from '../i18n.desktop.js';
import { confirmThreeInWindow } from '../mainConfirmation.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import type { LoadedReviewEvidence } from './reviewEvidence.js';

export function shouldSelectReviewWorkspace(
  evidence: Pick<LoadedReviewEvidence, 'workspace' | 'branch' | 'artifacts' | 'focusPath'>,
  deviceLinkInvoke: boolean,
): boolean {
  const workspace = evidence.workspace;
  return !deviceLinkInvoke && !!workspace &&
    (!workspace.disabledReason || workspace.disabledReason === 'non-git') &&
    !workspace.dirty && !evidence.branch &&
    evidence.artifacts.length === 0 && !evidence.focusPath;
}

export async function selectReviewWorkspace(
  event: IpcMainInvokeEvent,
  workingDir: string,
): Promise<string | null> {
  assertTrustedAppRendererEvent(event);
  const parent = BrowserWindow.fromWebContents(event.sender);
  if (!parent || parent.isDestroyed()) return null;
  const choice = await confirmThreeInWindow(parent, {
    title: t('review.workspaceSelection.title'),
    message: t('review.workspaceSelection.message'),
    detail: workingDir,
    confirmText: t('review.workspaceSelection.choose'),
    tertiaryText: t('review.workspaceSelection.current'),
    cancelText: t('review.workspaceSelection.cancel'),
  });
  if (parent.isDestroyed() || choice === 'cancel') return null;
  if (choice === 'tertiary') return workingDir;
  const picked = await dialog.showOpenDialog(parent, {
    title: t('review.workspaceSelection.title'),
    buttonLabel: t('review.workspaceSelection.open'),
    defaultPath: path.dirname(workingDir),
    properties: ['openDirectory'],
  });
  return !parent.isDestroyed() && !picked.canceled && picked.filePaths[0] ? picked.filePaths[0] : null;
}
