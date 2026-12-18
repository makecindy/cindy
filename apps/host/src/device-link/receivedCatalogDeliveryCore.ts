import type { InvokeResultPayload, OutboundSendGuard } from '@cindy/device-link';

const checks = new WeakMap<AbortSignal, Array<() => boolean>>();
const permits = new WeakMap<object, (peer: string) => boolean>();
const revokedPayload: InvokeResultPayload = {
  ok: false, error: { code: 'IPC_ERROR', message: '[PERMISSION_DENIED] Provider catalog delivery expired' },
};

export function registerCatalogCheck(signal: AbortSignal, check: () => boolean) {
  const current = checks.get(signal) ?? [];
  current.push(check);
  checks.set(signal, current);
}

export function sealCatalogReply(result: unknown, controller: string, scope: AbortController, authorize: () => void, scrub?: () => void) {
  if (!result || typeof result !== 'object') return;
  const guards = checks.get(scope.signal);
  checks.delete(scope.signal);
  const expire = () => {
    if (permits.get(result) !== current) return;
    permits.delete(result);
    scope.abort();
    scrub?.();
  };
  let used = false;
  const current = (peer: string) => {
    if (!used) {
      used = true;
      queueMicrotask(expire);
    }
    if (peer !== controller || scope.signal.aborted) return false;
    try {
      authorize();
      return guards?.every(check => check()) ?? true;
    } catch {
      return false;
    }
  };
  permits.set(result, current);
  setImmediate(expire);
}

export function catalogSendGuard(peer: string, result: unknown): OutboundSendGuard & { revokedPayload: InvokeResultPayload } {
  return {
    isAuthorized: () => !!result && typeof result === 'object' && permits.get(result)?.(peer) === true,
    revokedPayload,
  };
}
