import { TerminalJobLimitError, TerminalNotFoundError } from '../../../desktop/src/main/terminal/hostTerminalService.js';
import { captureReplyIdentity } from '../assembly/reply-scope.js';
import type { createHostWindowTerminal } from '../window-terminal.js';

export { createHostWindowTerminal } from '../window-terminal.js';
export type { HostWindowTerminalDeps } from '../window-terminal.js';

const TERMINAL_PUBLIC_READ_PATHS = new Set([
  '/api/terminal/list-available-shells', '/api/terminal/get-default-shell-pref',
]);
export const TERMINAL_HOLD_PATHS = new Set([
  '/api/terminal/list', '/api/terminal/read', '/api/terminal/list-available-shells', '/api/terminal/get-default-shell-pref',
  '/api/terminal/stop', '/api/terminal/dispose', '/api/terminal/shutdown',
]);

export function registerTerminalReplyPaths(paths: readonly string[]): ReadonlySet<string> {
  const claimed = new Set<string>();
  for (const pathname of paths) {
    if (claimed.has(pathname)) throw new Error(`Host terminal path ${pathname} has two reply scopes`);
    claimed.add(pathname);
  }
  return claimed;
}

const TERMINAL_REPLY_PATHS = registerTerminalReplyPaths([
  '/api/terminal/list', '/api/terminal/read', '/api/terminal/list-available-shells', '/api/terminal/get-default-shell-pref',
  '/api/terminal/create', '/api/terminal/write', '/api/terminal/resize', '/api/terminal/set-default-shell-pref',
  '/api/terminal/stop', '/api/terminal/dispose', '/api/terminal/restart',
]);

type TerminalReply = { status: number; body: unknown };

export async function routeHostTerminal(input: {
  pathname: string;
  body: unknown;
  trustedNativeClient: boolean;
  held: boolean;
  service?: Pick<ReturnType<typeof createHostWindowTerminal>, 'invoke' | 'replyIdentity'>;
}): Promise<TerminalReply & { finalizeReply?: () => TerminalReply }> {
  const { pathname } = input;
  if (!pathname.startsWith('/api/terminal/')) return { status: 404, body: { error: 'not_found' } };
  if (input.held && !TERMINAL_HOLD_PATHS.has(pathname)) return { status: 409, body: { error: 'HOST_PROFILE_IN_USE_BY_DESKTOP' } };
  if (!TERMINAL_PUBLIC_READ_PATHS.has(pathname) && !input.trustedNativeClient) return { status: 403, body: { error: 'PERMISSION_DENIED' } };
  if (!input.service) return { status: 412, body: { error: 'HOST_TERMINAL_UNAVAILABLE' } };
  const isCurrent = TERMINAL_REPLY_PATHS.has(pathname) ? captureReplyIdentity(...input.service.replyIdentity) : undefined;
  let reply: TerminalReply;
  try {
    reply = { status: 200, body: await input.service.invoke(pathname, input.body) };
  } catch (error) {
    if (error instanceof TerminalJobLimitError) {
      const code = 'TERMINAL_JOB_LIMIT';
      reply = { status: 409, body: { error: code, message: code } };
    } else if (error instanceof TerminalNotFoundError) {
      reply = { status: 404, body: { error: 'TERMINAL_NOT_FOUND' } };
    } else {
      throw error;
    }
  }
  return isCurrent ? { ...reply, finalizeReply: () => isCurrent()
    ? reply : { status: 409, body: { error: 'owner_scope_changed' } } } : reply;
}
