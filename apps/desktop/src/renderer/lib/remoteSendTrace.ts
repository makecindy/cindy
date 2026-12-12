import { createLogger } from '@/lib/logger';

const log = createLogger('remote-send-trace');

const MAX_TRACES = 200;

interface Trace {
  registeredAt: number;
  acceptedAt?: number;
  dispatchStartedAt?: number;
  attempts: number;
}

const traces = new Map<string, Trace>();

function shortId(clientId: string): string {
  return clientId.slice(0, 8);
}

export function traceRemoteSendRegistered(clientId: string): void {
  traces.delete(clientId);
  traces.set(clientId, { registeredAt: performance.now(), attempts: 0 });
  while (traces.size > MAX_TRACES) {
    const oldest = traces.keys().next().value;
    if (oldest === undefined) break;
    traces.delete(oldest);
  }
}

export function traceRemoteSendDispatching(clientId: string): void {
  const trace = traces.get(clientId);
  if (!trace) return;
  trace.attempts += 1;
  trace.dispatchStartedAt = performance.now();
}

export function traceRemoteSendAccepted(clientId: string): void {
  const trace = traces.get(clientId);
  if (!trace || trace.acceptedAt !== undefined) return;
  const now = performance.now();
  trace.acceptedAt = now;
  log.debug(
    `remote send accepted client=${shortId(clientId)}` +
      ` clickToAcceptedMs=${Math.round(now - trace.registeredAt)}` +
      ` lastDispatchMs=${trace.dispatchStartedAt === undefined ? -1 : Math.round(now - trace.dispatchStartedAt)}` +
      ` attempts=${trace.attempts}`,
  );
}

export function traceRemoteSendEcho(clientId: string, role: string): void {
  if (role !== 'user') return;
  const trace = traces.get(clientId);
  if (!trace) return;
  traces.delete(clientId);
  const now = performance.now();
  log.debug(
    `remote send echoed client=${shortId(clientId)}` +
      ` clickToEchoMs=${Math.round(now - trace.registeredAt)}` +
      ` acceptedToEchoMs=${trace.acceptedAt === undefined ? -1 : Math.round(now - trace.acceptedAt)}`,
  );
}

export function traceRemoteSendDropped(clientId: string): void {
  traces.delete(clientId);
}
