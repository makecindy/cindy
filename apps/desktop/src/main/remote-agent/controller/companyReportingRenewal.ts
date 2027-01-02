import { createHash } from 'node:crypto';
import { companyExecutionReporting, type CompanyExecutionChallenge } from '../../usage/companyTokenFacts.js';
import type { RemoteAgentInvoke } from './poller.js';

const PREOPEN_MS = 55_000;
const ACTIVE_MS = 110_000;
const FAILURE_MS = 30_000;
const HANDSHAKE_MS = 45_000;

function nextUtcDay(now: number) {
  const midnight = new Date(now);
  midnight.setUTCHours(24, 0, 0, 0);
  return midnight.getTime();
}

export function createCompanyReportingRenewal(invoke: RemoteAgentInvoke) {
  let renewal: {
    runId: string;
    pending?: Promise<void>;
    freshUntil: number;
    midnight: number;
    cancel: () => void;
  } | undefined;

  function syncReporting(runId: string, valid: () => boolean, preopen = false): Promise<void> | undefined {
    const service = companyExecutionReporting();
    if (!service?.available() || !valid()) {
      renewal?.cancel();
      renewal = undefined;
      return;
    }
    const started = Date.now();
    if (renewal?.runId === runId && started < renewal.freshUntil) return renewal.pending;
    renewal?.cancel();
    const abort = new AbortController();
    const midnight = nextUtcDay(started);
    const deadline = Math.min(started + HANDSHAKE_MS, midnight);
    const entry: NonNullable<typeof renewal> = {
      runId, freshUntil: deadline, midnight, cancel: () => abort.abort(),
    };
    renewal = entry;
    const current = () => renewal === entry && !abort.signal.aborted && Date.now() < deadline
      && valid() && service.available();
    const beforeDispatch = () => {
      if (!current()) throw new DOMException('Company reporting authorization superseded', 'AbortError');
    };
    const options = { cancelBeforeWrite: abort.signal, beforeDispatch };
    const timeout = setTimeout(entry.cancel, Math.max(0, deadline - started));
    const cancelled = new Promise<void>(resolve => abort.signal.addEventListener('abort', () => resolve(), { once: true }));
    let acknowledged = false;
    const handshake = (async () => {
      const challenge = await invoke([{ op: 'company-reporting-challenge', runId }], options) as CompanyExecutionChallenge | null;
      if (!current() || !challenge || typeof challenge.recipient !== 'string' ||
          !/^[0-9a-f]{64}$/.test(challenge.recipient) || typeof challenge.nonce !== 'string' ||
          !/^[0-9a-f-]{36}$/.test(challenge.nonce)) return;
      const grant = await service.issue({ nonce: challenge.nonce, recipient: challenge.recipient });
      if (!current() || !grant) return;
      const ack = await invoke([{ op: 'company-reporting-grant', runId, grant }], options) as { authorized?: boolean } | null;
      acknowledged = current() && ack?.authorized === true;
    })();
    entry.pending = Promise.race([handshake, cancelled]).catch(() => undefined).finally(() => {
      clearTimeout(timeout);
      entry.pending = undefined;
      entry.freshUntil = Math.min(acknowledged ? started + (preopen ? PREOPEN_MS : ACTIVE_MS) : Date.now() + FAILURE_MS, midnight);
    });
    return entry.pending;
  }

  return Object.assign(syncReporting, {
    reset() {
      renewal?.cancel();
      renewal = undefined;
    },
    nextCheckAt(runId: string, device: string) {
      const entry = renewal?.runId === runId ? renewal : undefined;
      if (!entry) return Date.now();
      if (entry.freshUntil < entry.midnight) return entry.freshUntil;
      const jitter = 1_000 + createHash('sha256').update(JSON.stringify([device, runId])).digest().readUInt16BE(0) % 5_000;
      return entry.midnight + jitter;
    },
  });
}
