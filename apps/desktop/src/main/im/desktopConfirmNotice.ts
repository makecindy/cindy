import type { GhostGrantLane } from '../cindy-brain/ghostGrantConfirmBridge';
import { imText } from './shared/imText.desktop';

const K = 'imBot.text.shared.desktopConfirm';

export type DesktopConfirmSubject = 'githubIssue' | 'renameSessions' | 'pluginFileGrant' | 'mediaPathReveal';

export function desktopConfirmSubject(subject: DesktopConfirmSubject): string {
  return imText(`${K}.subject.${subject}`);
}

export function ghostGrantConfirmSubject(lane: GhostGrantLane): DesktopConfirmSubject {
  return lane === 'reveal_path' ? 'mediaPathReveal' : 'pluginFileGrant';
}

export interface DesktopConfirmNoticeDeps {
  getFeishuOpenId(sessionId: string): Promise<string | null>;
  sendFeishuText(openId: string, markdown: string): Promise<unknown>;
  isSuppressed?(sessionId: string): boolean;
  logWarn?(message: string): void;
}

export interface FeishuNoticeTargetDeps {
  findBinding(sessionId: string): { channel: string; userId: string } | null;
  getSessionOpenId(sessionId: string): Promise<string | null>;
}

export async function resolveFeishuNoticeTarget(
  deps: FeishuNoticeTargetDeps,
  sessionId: string,
): Promise<string | null> {
  const bound = deps.findBinding(sessionId);
  if (bound?.channel === 'feishu' && bound.userId) return bound.userId;
  return deps.getSessionOpenId(sessionId);
}

export function buildDesktopConfirmNoticeText(what: string): string {
  return imText(`${K}.notice`, { what });
}

export function buildInputHandoffNoticeText(taskTitle: string): string {
  return imText(`${K}.inputHandoff`, { taskTitle });
}

export function createDesktopConfirmNotifier(
  deps: DesktopConfirmNoticeDeps,
  buildText: (what: string) => string = buildDesktopConfirmNoticeText,
): (sessionId: string, what: string) => Promise<boolean> {
  return async (sessionId, what) => {
    if (deps.isSuppressed?.(sessionId)) return true;
    let handled = false;
    try {
      const openId = await deps.getFeishuOpenId(sessionId);
      if (deps.isSuppressed?.(sessionId)) return true;
      if (!openId) return false;
      handled = true;
      await deps.sendFeishuText(openId, buildText(what));
    } catch (err) {
      deps.logWarn?.(
        `desktop-confirm IM notice failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return handled;
  };
}
