import { remoteAgentErrorCode } from '@cindy/device-link';
import { isMemberBudgetPaused } from '../../shared/providerShareBudget.js';

export interface RemoteDecisionOutput {
  model: string;
  providerId: string;
  answers: Record<string, unknown>;
}

export interface RemoteDecisionFailure {
  errorCode: string;
  message: string;
  retryable: boolean;
  outcomeKnown: boolean;
}

export type RemoteDecisionOutcome =
  | ({ ok: true } & RemoteDecisionOutput)
  | ({ ok: false } & RemoteDecisionFailure);

export type RemoteDecisionReadResult =
  | { state: 'pending' }
  | ({ state: 'complete' } & RemoteDecisionOutput)
  | ({ state: 'failed' } & RemoteDecisionFailure);

const EXECUTION_TIMEOUT_MS = 65_000;
const RESULT_LIFETIME_MS = 120_000;
const MAX_ACTIVE_JOBS = 8;
const MAX_ACTIVE_PER_CONTROLLER = 2;

function failureFromError(error: unknown): RemoteDecisionFailure {
  if (isMemberBudgetPaused(error)) {
    return { errorCode: 'UPSTREAM_UNAVAILABLE', message: '该共享供应商的模型额度已达上限', retryable: false, outcomeKnown: true };
  }
  const message = error instanceof Error ? error.message : String(error);
  const code = remoteAgentErrorCode(message);
  if (code === 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED' || code === 'REMOTE_AGENT_RESHARE_NOT_ALLOWED') {
    return { errorCode: 'MODEL_NOT_AUTHORIZED', message: '模型不可用或已停用', retryable: false, outcomeKnown: true };
  }
  if (code === 'REMOTE_AGENT_UNAVAILABLE' || code === 'REMOTE_AGENT_UNSUPPORTED' || code === 'REMOTE_AGENT_PEER_TOO_OLD') {
    return { errorCode: 'CONNECTION_UNAVAILABLE', message: '远程供应商当前不可用', retryable: false, outcomeKnown: true };
  }
  if (code === 'REMOTE_AGENT_BUSY') {
    return { errorCode: 'BUSY', message: '远程供应商同时处理的判断过多，请稍后再试', retryable: true, outcomeKnown: true };
  }
  return { errorCode: 'SUBMISSION_OUTCOME_UNKNOWN', message: '远程模型的调用结果无法确认，请勿自动重提', retryable: false, outcomeKnown: false };
}

export function createRemoteDecisionJobs() {
  const jobs = new Map<string, {
    controller: string;
    relay?: string;
    assertAllowed(): void;
    cancellation: AbortController;
    timer: ReturnType<typeof setTimeout>;
    state:
      | { status: 'pending' }
      | { status: 'released' }
      | { status: 'complete'; result: RemoteDecisionOutput }
      | { status: 'failed'; failure: RemoteDecisionFailure };
  }>();
  const keyFor = (controller: string, requestId: string) => JSON.stringify([controller, requestId]);

  return {
    start(
      controller: string,
      requestId: string,
      assertAllowed: () => void,
      run: (signal: AbortSignal) => Promise<RemoteDecisionOutcome>,
      relay?: string,
    ): void {
      assertAllowed();
      const key = keyFor(controller, requestId);
      if (jobs.has(key)) return;
      const active = [...jobs.values()].filter(job => job.state.status === 'pending');
      if (active.length >= MAX_ACTIVE_JOBS
        || active.filter(job => job.controller === controller && job.relay === relay).length >= MAX_ACTIVE_PER_CONTROLLER) {
        throw new Error('[REMOTE_AGENT_BUSY] Too many concurrent decision requests');
      }
      if (jobs.size >= 64) {
        const finished = [...jobs].find(([, job]) => job.state.status !== 'pending');
        if (finished) {
          clearTimeout(finished[1].timer);
          jobs.delete(finished[0]);
        }
      }
      const cancellation = new AbortController();
      const timer = setTimeout(() => {
        cancellation.abort();
        jobs.delete(key);
      }, RESULT_LIFETIME_MS);
      timer.unref?.();
      const job: NonNullable<ReturnType<typeof jobs.get>> = {
        controller, relay, cancellation, timer, assertAllowed, state: { status: 'pending' },
      };
      jobs.set(key, job);
      const signal = AbortSignal.any([cancellation.signal, AbortSignal.timeout(EXECUTION_TIMEOUT_MS)]);
      void Promise.resolve().then(() => {
        signal.throwIfAborted();
        assertAllowed();
        return run(signal);
      }).then(outcome => {
        if (job.state.status === 'released') return;
        signal.throwIfAborted();
        assertAllowed();
        if (outcome.ok) {
          job.state = {
            status: 'complete',
            result: { model: outcome.model, providerId: outcome.providerId, answers: outcome.answers },
          };
          return;
        }
        job.state = {
          status: 'failed',
          failure: {
            errorCode: outcome.errorCode,
            message: outcome.message,
            retryable: outcome.retryable,
            outcomeKnown: outcome.outcomeKnown,
          },
        };
      }).catch(error => {
        if (job.state.status === 'released') return;
        job.state = { status: 'failed', failure: failureFromError(error) };
      });
    },

    read(controller: string, requestId: string): RemoteDecisionReadResult {
      const job = jobs.get(keyFor(controller, requestId));
      if (!job || job.state.status === 'released') {
        throw new Error('[REMOTE_AGENT_NOT_FOUND] Decision request not found');
      }
      job.assertAllowed();
      const state = job.state;
      if (state.status === 'pending') return { state: 'pending' };
      if (state.status === 'failed') return { state: 'failed', ...state.failure };
      return { state: 'complete', ...state.result };
    },

    release(controller: string, requestId: string): void {
      const job = jobs.get(keyFor(controller, requestId));
      if (!job) return;
      job.state = { status: 'released' };
      job.cancellation.abort();
    },

    dispose(): void {
      for (const job of jobs.values()) {
        clearTimeout(job.timer);
        job.cancellation.abort();
      }
      jobs.clear();
    },
  };
}
