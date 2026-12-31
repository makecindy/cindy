import type { BrowserWindow, WebContents } from 'electron';

import { matchDeepLinkPrefix } from '../../shared/deepLinkSchemes.js';
import type { WindowConfirmOptions } from '../mainConfirmation.js';
import type { GhostExternalLinkGate } from './previewGate.js';

const ALLOWED_GHOST_IN_APP_DEEP_LINK_TYPES = new Set([
  'plugin',
  'local-plugin-share',
  'installed-plugin',
  'chat-message',
]);

const ALLOWED_GHOST_IN_APP_DEEP_LINK_ROUTE_RE = /^(?:plugin\/|plugin-share\/|plugins(?:[/?#]|$)|group-thread\/)/;

export function isAllowedGhostInAppDeepLinkRoute(url: string): boolean {
  const prefix = matchDeepLinkPrefix(url);
  if (prefix === null) return false;
  return ALLOWED_GHOST_IN_APP_DEEP_LINK_ROUTE_RE.test(url.slice(prefix.length));
}

export function isAllowedGhostInAppDeepLinkType(type: string): boolean {
  return ALLOWED_GHOST_IN_APP_DEEP_LINK_TYPES.has(type);
}

export interface GhostExternalLinkNavigationLogger {
  debug(message: string, meta: Record<string, unknown>): void;
  warn(message: string, meta: Record<string, unknown>): void;
}

export interface GhostExternalLinkNavigationDeps {
  gate: GhostExternalLinkGate;
  resolveOwner(hostContents: WebContents): BrowserWindow | null;
  confirmInWindow(owner: BrowserWindow, options: WindowConfirmOptions): Promise<boolean>;
  openExternal(url: string): Promise<void>;
  resolveInAppShareDeepLink?(url: string): Promise<string | null>;
  openInAppDeepLink?(url: string): void;
  translate(key: string): string;
  logger: GhostExternalLinkNavigationLogger;
  isOwnerActive(): boolean;
}

export interface GhostInAppLinkNavigationDeps {
  gate: GhostExternalLinkGate;
  openInAppDeepLink(url: string): void;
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

function openInAppBestEffort(
  ghostId: string,
  url: string,
  deps: Pick<GhostInAppLinkNavigationDeps, 'openInAppDeepLink' | 'logger' | 'isOwnerActive'>,
): void {
  if (!deps.isOwnerActive()) return;
  try {
    deps.openInAppDeepLink(url);
  } catch (error) {
    if (!deps.isOwnerActive()) return;
    deps.logger.warn('ghost in-app link open failed', {
      ghostId,
      error: errorMessage(error),
    });
  }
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

export function runGhostInAppLinkNavigation(
  params: GhostExternalLinkNavigationParams,
  deps: GhostInAppLinkNavigationDeps,
): void {
  if (!deps.isOwnerActive()) return;
  if (!guestStillBelongsToHost(params.guestContents, params.hostContents)) return;
  const outcome = deps.gate.requestInApp({
    ghostId: params.ghostId,
    url: params.url,
    isPanelFocused: () => !params.guestContents.isDestroyed() && params.guestContents.isFocused(),
  });
  if (outcome.action === 'reject') {
    deps.logger.debug('ghost in-app link rejected', {
      ghostId: params.ghostId,
      reason: outcome.reason,
    });
    return;
  }
  openInAppBestEffort(params.ghostId, outcome.url, deps);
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
  let inAppUrlToOpen: string | null = null;
  try {
    if (!deps.isOwnerActive()) return;
    if (!guestStillBelongsToHost(params.guestContents, params.hostContents)) return;
    const owner = deps.resolveOwner(params.hostContents);
    if (!owner || owner.isDestroyed()) return;

    if (deps.resolveInAppShareDeepLink && deps.openInAppDeepLink) {
      let candidate: string | null = null;
      try {
        candidate = await deps.resolveInAppShareDeepLink(confirmedUrl);
      } catch (error) {
        if (!deps.isOwnerActive()) return;
        deps.logger.debug('ghost share link resolution failed', {
          ghostId: params.ghostId,
          error: errorMessage(error),
        });
      }
      if (!deps.isOwnerActive()) return;
      if (!guestStillBelongsToHost(params.guestContents, params.hostContents)) return;
      if (owner.isDestroyed()) return;
      if (!deps.gate.isGhostAvailable(params.ghostId)) return;
      if (candidate) {
        inAppUrlToOpen = candidate;
      }
    }

    if (!inAppUrlToOpen) {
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
    }
  } finally {
    deps.gate.releaseConfirmation(params.ghostId);
  }
  if (inAppUrlToOpen && deps.openInAppDeepLink) {
    openInAppBestEffort(params.ghostId, inAppUrlToOpen, {
      openInAppDeepLink: deps.openInAppDeepLink,
      logger: deps.logger,
      isOwnerActive: deps.isOwnerActive,
    });
    return;
  }
  if (shouldOpen) {
    await openExternalBestEffort(params.ghostId, confirmedUrl, deps);
  }
}
