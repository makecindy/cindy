export const PROTOCOL_VERSION = 1 as const;

export const PI_MANAGER_BUNDLE_VERSION = '0.1.5' as const;

export type RpcId = number;

export interface RpcError {
  code: RpcErrorCode;
  message: string;
  data?: unknown;
}

export type RpcErrorCode =
  | 'INVALID_PROTOCOL_VERSION'
  | 'UNKNOWN_METHOD'
  | 'INVALID_PARAMS'
  | 'NOT_INITIALIZED'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_ALREADY_EXISTS'
  | 'SESSION_KILL_SURVIVED'
  | 'SESSION_LIMIT_EXCEEDED'
  | 'SERVER_BUSY'
  | 'INTERNAL';

export interface RpcRequest<P = unknown> {
  type: 'request';
  id: RpcId;
  method: string;
  params: P;
}

export interface RpcResponse<R = unknown> {
  type: 'response';
  id: RpcId;
  result?: R;
  error?: RpcError;
}

export interface RpcNotification<P = unknown> {
  type: 'notification';
  method: string;
  params: P;
}

export type RpcMessage = RpcRequest | RpcResponse | RpcNotification;

export const METHODS = {
  PROTOCOL_HELLO: 'protocol/hello',

  PI_ENSURE: 'pi/ensure',
  PI_KILL: 'pi/kill',
  PI_LIST: 'pi/list',
  PI_SHUTDOWN: 'pi/shutdown',
} as const;

export type MethodName = (typeof METHODS)[keyof typeof METHODS];

export const NOTIFICATIONS = {
  SESSION_CLOSED: 'session/closed',
} as const;

export type NotificationName = (typeof NOTIFICATIONS)[keyof typeof NOTIFICATIONS];

export interface HelloParams {
  protocolVersion: number;
  clientId?: string;
}

export interface HelloResult {
  protocolVersion: number;
  managerVersion?: string;
}

export interface PiEnsureParams {
  sessionId: string;
  cmd: string;
  env: Record<string, string>;
  envHash: string;
  restart: boolean;
}

export interface PiEnsureResult {
  sessionId: string;
  sockPath: string;
  isReattach: boolean;
}

export interface PiKillParams {
  sessionId: string;
}

export interface PiListEntry {
  sessionId: string;
  pid: number;
  sockPath: string;
  envHash: string;
  lastActivity: number;
  startedAt: number;
  isAttached: boolean;
  ageMs: number;
  lastActivityMs: number;
}

export interface PiListResult {
  sessions: PiListEntry[];
}

export interface SessionClosedNotification {
  sessionId: string;
  reason: 'completed' | 'killed' | 'idle_timeout' | 'error';
  detail?: string;
}

export function isRpcMessage(value: unknown): value is RpcMessage {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v.type === 'request') {
    return Number.isSafeInteger(v.id) && typeof v.method === 'string';
  }
  if (v.type === 'response') {
    return Number.isSafeInteger(v.id);
  }
  if (v.type === 'notification') {
    return typeof v.method === 'string';
  }
  return false;
}

export function isRpcRequest(value: RpcMessage): value is RpcRequest {
  return value.type === 'request';
}

export function isRpcResponse(value: RpcMessage): value is RpcResponse {
  return value.type === 'response';
}

export function isRpcNotification(value: RpcMessage): value is RpcNotification {
  return value.type === 'notification';
}

export function makeRpcError(code: RpcErrorCode, message: string, data?: unknown): RpcError {
  return { code, message, ...(data !== undefined ? { data } : {}) };
}
