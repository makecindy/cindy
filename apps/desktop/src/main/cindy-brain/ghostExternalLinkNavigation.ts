import type { WebContents } from 'electron';

import type { GhostExternalLinkGate } from './previewGate.js';

export interface GhostExternalLinkNavigationLogger {
  debug(message: string, meta: Record<string, unknown>): void;
  warn(message: string, meta: Record<string, unknown>): void;
}

export interface GhostExternalLinkNavigationDeps {
  gate: GhostExternalLinkGate;
  openExternal(url: string): Promise<void>;
  logger: GhostExternalLinkNavigationLogger;
  /** Captured attach owner is still the committed active owner. */
  isOwnerActive(): boolean;
}

export interface GhostExternalLinkNavigationParams {
  ghostId: string;
  url: string;
  /** did-attach-webview 事件所属的宿主 renderer。 */
  hostContents: WebContents;
  /** 发起 will-navigate 的 Ghost guest。 */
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

/**
 * 执行一次 Ghost 主 frame 的 will-navigate 外链导航。
 *
 * 纯策略（URL、焦点、限速、插件可用性）由 GhostExternalLinkGate 决定；
 * 这里先校验 guest 仍归属原宿主且 owner 仍活跃，过闸后直接在系统浏览器打开。
 */
export async function runGhostExternalLinkNavigation(
  params: GhostExternalLinkNavigationParams,
  deps: GhostExternalLinkNavigationDeps,
): Promise<void> {
  if (!deps.isOwnerActive()) return;
  if (!guestStillBelongsToHost(params.guestContents, params.hostContents)) return;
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
  await openExternalBestEffort(params.ghostId, outcome.url, deps);
}
