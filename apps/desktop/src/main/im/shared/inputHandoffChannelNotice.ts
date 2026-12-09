import type { Session } from '@cindy/maker-core';

interface Route {
  session: Session;
  deliver(text: string): Promise<unknown>;
  cleanup(): void;
}

const routes = new Map<string, Route>();

const notices = new Map<string, { sessionId: string; handled: Promise<boolean>; isCurrent: () => boolean }>();

export function notifyInputHandoffOnce(
  sessionId: string,
  requestId: string,
  notify: () => Promise<boolean>,
  isCurrent: () => boolean = () => true,
): Promise<boolean> {
  const previous = notices.get(requestId);
  if (previous) return previous.sessionId === sessionId ? previous.handled : Promise.resolve(true);
  const handled = Promise.resolve().then(notify);
  notices.set(requestId, { sessionId, handled, isCurrent });
  return handled;
}

export function getInputHandoffNoticeOwnership(sessionId: string, requestId: string): Promise<boolean> | undefined {
  const notice = notices.get(requestId);
  return notice?.sessionId === sessionId && notice.isCurrent() ? notice.handled : undefined;
}

export function forgetInputHandoffNotice(sessionId: string, requestId: string): void {
  if (notices.get(requestId)?.sessionId === sessionId) notices.delete(requestId);
}

export function bindInputHandoffChannelNotice(
  session: Session,
  deliver: (text: string) => Promise<unknown>,
): void {
  routes.get(session.id)?.cleanup();
  let offStatus: (() => void) | undefined;
  const cleanup = (): void => {
    offStatus?.();
    if (routes.get(session.id)?.cleanup === cleanup) routes.delete(session.id);
  };
  offStatus = session.onStatusChange?.((status) => {
    if (status === 'closed' || status === 'error') cleanup();
  });
  routes.set(session.id, { session, deliver, cleanup });
}

export function sendInputHandoffChannelNotice(
  sessionId: string,
  text: string,
  log: { warn(message: string): void },
): boolean {
  const route = routes.get(sessionId);
  if (!route) return false;
  try {
    void route.deliver(text).then((result) => {
      if (result === false) log.warn('input handoff channel notice was not delivered');
    }, () => log.warn('input handoff channel notice delivery failed'));
  } catch {
    log.warn('input handoff channel notice delivery failed');
  }
  return true;
}

export function clearInputHandoffChannelNotices(): void {
  for (const route of [...routes.values()]) route.cleanup();
  notices.clear();
}
