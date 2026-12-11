import type { BrowserWindow, WebContents } from 'electron';

import type { WindowConfirmOptions } from '../mainConfirmation.js';
import type { GhostExternalLinkGate } from './previewGate.js';

export interface GhostExternalLinkNavigationLogger {
  debug(message: string, meta: Record<string, unknown>): void;
  warn(message: string, meta: Record<string, unknown>): void;
}

export interface GhostExternalLinkNavigationDeps {
  gate: GhostExternalLinkGate;
  resolveOwner(hostContents: WebContents): BrowserWindow | null;
  confirmInWindow(owner: BrowserWindow, options: WindowConfirmOptions): Promise<boolean>;
  openExternal(url: string): Promise<void>;
  translate(key: string): string;
  logger: GhostExternalLinkNavigationLogger;
  isOwnerActive(): boolean;
}

export interface GhostExternalLinkNavigationParams {
  ghostId: string;
  url: string;
  hostContents: WebContents;
  guestContents: WebContents;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function guestStillBelongsToHost(guestContents: WebContents, hostContents: WebContents): boolean {
  if (guestContents.isDestroyed() || hostContents.isDestroyed()) return false;
  return guestContents.hostWebContents === hostContents;
}

async function openExternalBestEffort(
  ghostId: string,
  url: string,
  deps: GhostExternalLinkNavigationDeps,
): Promise<void> {
  if (!deps.isOwnerActive()) return;
  try {
    await deps.openExternal(url);
  } catch (error) {
    deps.logger.warn('ghost external link open failed', {
      ghostId,
      error: errorMessage(error),
    });
  }
}

export async function runGhostExternalLinkNavigation(
  params: GhostExternalLinkNavigationParams,
  deps: GhostExternalLinkNavigationDeps,
): Promise<void> {
  if (!deps.isOwnerActive()) return;
  const outcome = deps.gate.request({
    ghostId: params.ghostId,
    url: params.url,
    isPanelFocused: () => !params.guestContents.isDestroyed() && params.guestContents.isFocused(),
  });
  if (outcome.action === 'reject') {
    deps.logger.debug('ghost external link rejected', {
      ghostId: params.ghostId,
      reason: outcome.reason,
    });
    return;
  }
  if (outcome.action === 'direct-open') {
    await openExternalBestEffort(params.ghostId, outcome.url, deps);
    return;
  }

  const confirmedUrl = outcome.url;
  let shouldOpen = false;
  try {
    if (!deps.isOwnerActive()) return;
    if (!guestStillBelongsToHost(params.guestContents, params.hostContents)) return;
    const owner = deps.resolveOwner(params.hostContents);
    if (!owner || owner.isDestroyed()) return;

    let confirmed: boolean;
    try {
      confirmed = await deps.confirmInWindow(owner, {
        title: deps.translate('ghostPanel.externalLinkConfirm.title'),
        message: deps.translate('ghostPanel.externalLinkConfirm.message'),
        detail: confirmedUrl,
        confirmText: deps.translate('ghostPanel.externalLinkConfirm.open'),
        cancelText: deps.translate('ghostPanel.externalLinkConfirm.cancel'),
      });
    } catch (error) {
      if (!deps.isOwnerActive()) return;
      deps.logger.warn('ghost external link confirmation failed', {
        ghostId: params.ghostId,
        error: errorMessage(error),
      });
      return;
    }
    if (!confirmed) return;
    if (!deps.isOwnerActive()) return;
    if (!guestStillBelongsToHost(params.guestContents, params.hostContents)) return;
    if (owner.isDestroyed()) return;
    if (!deps.gate.isGhostAvailable(params.ghostId)) return;
    shouldOpen = true;
  } finally {
    deps.gate.releaseConfirmation(params.ghostId);
  }
  if (shouldOpen) {
    await openExternalBestEffort(params.ghostId, confirmedUrl, deps);
  }
}
