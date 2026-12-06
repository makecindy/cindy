import { TerminalNotFoundError } from '../../../desktop/src/main/terminal/hostTerminalService.js';

/** Host terminal IPC family assembly. The PTY implementation stays in the
 * platform-neutral window terminal core so the binding remains Electron-free. */
export { createHostWindowTerminal } from '../window-terminal.js';
export type { HostWindowTerminalDeps } from '../window-terminal.js';

const TERMINAL_PUBLIC_READ_PATHS = new Set([
  '/api/terminal/list', '/api/terminal/list-available-shells', '/api/terminal/get-default-shell-pref',
]);
export const TERMINAL_HOLD_PATHS = new Set([
  '/api/terminal/list', '/api/terminal/read', '/api/terminal/list-available-shells', '/api/terminal/get-default-shell-pref',
  '/api/terminal/stop', '/api/terminal/dispose', '/api/terminal/shutdown',
]);

type TerminalReply = { status: number; body: unknown };

export async function routeHostTerminal(input: {
  pathname: string;
  body: unknown;
  trustedNativeClient: boolean;
  held: boolean;
  service?: {
    invoke(pathname: string, body: unknown): Promise<unknown>;
    captureReplyScope?(pathname: string, body: unknown): (() => boolean) | undefined;
  };
}): Promise<TerminalReply & { finalizeReply?: () => TerminalReply }> {
  const { pathname } = input;
  if (!pathname.startsWith('/api/terminal/')) return { status: 404, body: { error: 'not_found' } };
  if (input.held && !TERMINAL_HOLD_PATHS.has(pathname)) return { status: 409, body: { error: 'HOST_PROFILE_IN_USE_BY_DESKTOP' } };
  if (!TERMINAL_PUBLIC_READ_PATHS.has(pathname) && !input.trustedNativeClient) return { status: 403, body: { error: 'PERMISSION_DENIED' } };
  if (!input.service) return { status: 412, body: { error: 'HOST_TERMINAL_UNAVAILABLE' } };
  const isCurrent = input.service.captureReplyScope?.(pathname, input.body);
  let reply: TerminalReply;
  try {
    reply = { status: 200, body: await input.service.invoke(pathname, input.body) };
  } catch (error) {
    if (!(error instanceof TerminalNotFoundError)) throw error;
    reply = { status: 404, body: { error: 'TERMINAL_NOT_FOUND' } };
  }
  return isCurrent ? { ...reply, finalizeReply: () => isCurrent()
    ? reply : { status: 409, body: { error: 'owner_scope_changed' } } } : reply;
}
