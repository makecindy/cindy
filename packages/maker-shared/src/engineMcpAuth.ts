export const ENGINE_MCP_AUTH_LIST_CHANNEL = 'engine-mcp-auth:list';
export const ENGINE_MCP_AUTH_LOGIN_CHANNEL = 'engine-mcp-auth:login';
export const ENGINE_MCP_AUTH_DISMISS_CHANNEL = 'engine-mcp-auth:dismiss';

export type EngineMcpAuthEngine = 'codex' | 'claude-code';
export type EngineMcpAuthState = 'needs-login' | 'waiting' | 'reopen-task';
export type EngineMcpAuthAction = 'login' | 'start-task' | 'other-computer' | 'none';

export interface EngineMcpAuthNotice {
  id: string;
  service: string;
  engine: EngineMcpAuthEngine;
  reason: 'expired' | 'required';
  state: EngineMcpAuthState;
  action: EngineMcpAuthAction;
  computer: string | null;
  overSsh: boolean;
  loginFailed: boolean;
  sessionIds: string[];
}

export type EngineMcpAuthLoginStatus = 'opened' | 'waiting' | 'task-not-running' | 'open-failed' | 'unavailable';

export const ENGINE_MCP_AUTH_ID = /^[a-f0-9]{32}(:reopen)?$/;

const STATES: readonly string[] = ['needs-login', 'waiting', 'reopen-task'];
const ACTIONS: readonly string[] = ['login', 'start-task', 'other-computer', 'none'];

function parseNotice(raw: unknown): EngineMcpAuthNotice | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.id !== 'string' || !ENGINE_MCP_AUTH_ID.test(value.id)
    || typeof value.service !== 'string' || !value.service
    || (value.engine !== 'codex' && value.engine !== 'claude-code')
    || !STATES.includes(value.state as string) || !ACTIONS.includes(value.action as string)
    || !Array.isArray(value.sessionIds)) return null;
  return {
    id: value.id,
    service: value.service,
    engine: value.engine,
    reason: value.reason === 'expired' ? 'expired' : 'required',
    state: value.state as EngineMcpAuthState,
    action: value.action as EngineMcpAuthAction,
    computer: typeof value.computer === 'string' && value.computer ? value.computer : null,
    overSsh: value.overSsh === true,
    loginFailed: value.loginFailed === true,
    sessionIds: value.sessionIds.filter((id): id is string => typeof id === 'string'),
  };
}

export function parseEngineMcpAuthNotices(raw: unknown): EngineMcpAuthNotice[] {
  const notices = raw && typeof raw === 'object' ? (raw as { notices?: unknown }).notices : undefined;
  return Array.isArray(notices)
    ? notices.map(parseNotice).filter((notice): notice is EngineMcpAuthNotice => notice !== null) : [];
}

export type EngineMcpAuthTextKey =
  | 'reopen' | 'waiting' | 'loginFailed' | 'otherComputer' | 'startTask' | 'login';

export function engineMcpAuthTextKey(notice: EngineMcpAuthNotice): EngineMcpAuthTextKey {
  if (notice.state === 'reopen-task') return 'reopen';
  if (notice.state === 'waiting') return 'waiting';
  if (notice.action === 'other-computer') return 'otherComputer';
  if (notice.action === 'start-task') return 'startTask';
  return notice.loginFailed ? 'loginFailed' : 'login';
}
