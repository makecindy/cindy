import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.ts';

export function lockSessionRoute(route) {
  return (sessionId, ...args) => withSendToSessionLock(sessionId, () => route(sessionId, ...args));
}
