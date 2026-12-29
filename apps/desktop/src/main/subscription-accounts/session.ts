import type { AgentEvent, NativeSubscriptionAccount } from '@cindy/maker-core';
import type { OpenAiGroupProbeResult } from '../../shared/openAiAccountGroup.js';
import { getSessionProvider, hasSessionProvider } from '../maker-host/session-provider-store.js';

interface SessionSubscriptionAccountBinding {
  account: NativeSubscriptionAccount;
  poolAccountId: string;
  mixedOpenAiPool: boolean;
  deviceHosted: boolean;
  abort: AbortController;
}
const sessions = new Map<string, SessionSubscriptionAccountBinding>();

export function registerSessionSubscriptionAccount(
  sessionId: string | undefined,
  account: NativeSubscriptionAccount,
  poolAccountId = account.id,
  { mixedOpenAiPool = false, deviceHosted = false }: { mixedOpenAiPool?: boolean; deviceHosted?: boolean } = {},
): () => void {
  if (!sessionId) return () => {};
  account.assertCurrent();
  const previous = sessions.get(sessionId);
  const binding = { account, poolAccountId, mixedOpenAiPool, deviceHosted, abort: new AbortController() };
  sessions.set(sessionId, binding);
  previous?.abort.abort();
  return () => {
    binding.abort.abort();
    if (sessions.get(sessionId) === binding) sessions.delete(sessionId);
  };
}

export function getSessionSubscriptionAccountSignal(
  sessionId: string | null | undefined,
): AbortSignal | undefined {
  return sessionId ? sessions.get(sessionId)?.abort.signal : undefined;
}

export function readSessionSubscriptionAccountBinding(
  sessionId: string | null | undefined,
): SessionSubscriptionAccountBinding | undefined {
  const binding = sessionId ? sessions.get(sessionId) : undefined;
  binding?.account.assertCurrent();
  return binding;
}

export function getSessionSubscriptionAccount(
  sessionId: string | null | undefined,
): NativeSubscriptionAccount | undefined {
  return readSessionSubscriptionAccountBinding(sessionId)?.account;
}

export function peekSessionSubscriptionPoolAccountId(
  sessionId: string | null | undefined,
): string | undefined {
  return sessionId ? sessions.get(sessionId)?.poolAccountId : undefined;
}

interface PoolSessionExecution {
  providerId: string;
  connectionId: string;
  assertCurrent(model?: string): void;
}

interface PoolExecutionRoute extends PoolSessionExecution {
  logicalModel?(wireModel: string): string;
  captureTurnRejection(): ((result: OpenAiGroupProbeResult) => void) | undefined;
}

interface NativePoolSessionExecution extends PoolSessionExecution {
  account: NativeSubscriptionAccount;
}

const executions = new Map<string, PoolExecutionRoute | NativePoolSessionExecution>();

function bindPoolSessionExecution(
  sessionId: string | undefined,
  route: PoolExecutionRoute | NativePoolSessionExecution,
): () => void {
  if (!sessionId) return () => {};
  executions.set(sessionId, route);
  return () => { if (executions.get(sessionId) === route) executions.delete(sessionId); };
}

export function bindPoolExecutionRoute(sessionId: string | undefined, route: PoolExecutionRoute): () => void {
  if (sessionId) route.assertCurrent();
  return bindPoolSessionExecution(sessionId, route);
}

export function bindNativePoolSessionExecution(sessionId: string | undefined, route: NativePoolSessionExecution): () => void {
  return bindPoolSessionExecution(sessionId, route);
}

export function readPoolSessionExecution(sessionId: string | null | undefined) {
  return sessionId ? executions.get(sessionId) : undefined;
}

export function isPoolSessionExecutionCurrent(
  sessionId: string | undefined, route: PoolSessionExecution,
  providerId: string | null | undefined, model?: string,
): boolean {
  if (!sessionId || readPoolSessionExecution(sessionId) !== route || route.providerId !== providerId ||
    (hasSessionProvider(sessionId) && getSessionProvider(sessionId) !== providerId)) return false;
  try { route.assertCurrent(model); } catch { return false; }
  return true;
}

export function readPoolExecutionRoute(sessionId: string | null | undefined) {
  const route = readPoolSessionExecution(sessionId);
  return route && 'captureTurnRejection' in route ? route : undefined;
}

export function isLocalAccountPoolTurn(sessionId: string): boolean {
  return readPoolExecutionRoute(sessionId) !== undefined || sessions.get(sessionId)?.mixedOpenAiPool === true;
}

export const poolFailuresAfterOutput = new WeakSet<AgentEvent>();
