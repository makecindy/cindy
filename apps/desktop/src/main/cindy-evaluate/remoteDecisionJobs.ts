import { remoteAgentErrorCode, type RemoteAgentKind } from '@cindy/device-link';
import { isMemberBudgetPaused } from '../../shared/providerShareBudget.js';
import type { NativeDecisionUsage } from '../../shared/decisionModels.js';
import type { GuestUsageSample } from '../remote-agent/host/guestUsage.js';

export interface RemoteDecisionUsage {
  kind: RemoteAgentKind;
  samples: GuestUsageSample[];
}

export interface RemoteDecisionOutput {
  model: string;
  providerId: string;
  answers: Record<string, unknown>;
  usage?: RemoteDecisionUsage;
  nativeUsage?: NativeDecisionUsage;
}

export interface RemoteDecisionFailure {
  errorCode: string;
  message: string;
  retryable: boolean;
  outcomeKnown: boolean;
  usage?: RemoteDecisionUsage;
}

export type RemoteHostedOutcome<Output extends object> =
  | ({ ok: true; usage?: RemoteDecisionUsage } & Output)
  | ({ ok: false } & RemoteDecisionFailure);

export type RemoteHostedReadResult<Output extends object> =
  | { state: 'pending' }
  | ({ state: 'complete'; usage?: RemoteDecisionUsage } & Output)
  | ({ state: 'failed' } & RemoteDecisionFailure);

export type RemoteDecisionOutcome = RemoteHostedOutcome<RemoteDecisionOutput>;

const EXECUTION_TIMEOUT_MS = 65_000;
const RESULT_LIFETIME_MS = 120_000;
const MAX_ACTIVE_JOBS = 8;
const MAX_ACTIVE_PER_CONTROLLER = 2;
const MAX_USAGE_SAMPLES = 64;

function assertAfterAdmit(assertAllowed: () => void): void {
  try {
    assertAllowed();
  } catch (error) {
    if (!isMemberBudgetPaused(error)) throw error;
  }
}

interface UsageAccumulator {
  kind: RemoteAgentKind;
  samples: Map<string, GuestUsageSample>;
}

function addSampleToMap(samples: Map<string, GuestUsageSample>, sample: GuestUsageSample): void {
  const existing = samples.get(sample.model);
  if (existing) {
    existing.turns += sample.turns;
    existing.inputTokens += sample.inputTokens;
    existing.outputTokens += sample.outputTokens;
    existing.cacheReadTokens += sample.cacheReadTokens;
    existing.cacheCreateTokens += sample.cacheCreateTokens;
    existing.sdkCostUsd += sample.sdkCostUsd;
    return;
  }
  if (samples.size < MAX_USAGE_SAMPLES) {
    samples.set(sample.model, { ...sample });
    return;
  }
  const last = [...samples.values()][samples.size - 1];
  if (!last) return;
  last.turns += sample.turns;
  last.inputTokens += sample.inputTokens;
  last.outputTokens += sample.outputTokens;
  last.cacheReadTokens += sample.cacheReadTokens;
  last.cacheCreateTokens += sample.cacheCreateTokens;
  last.sdkCostUsd += sample.sdkCostUsd;
}

function mergeUsage(current: UsageAccumulator | undefined, incoming: RemoteDecisionUsage): UsageAccumulator {
  const target: UsageAccumulator = current ?? { kind: incoming.kind, samples: new Map() };
  if (!target.kind && incoming.kind) target.kind = incoming.kind;
  for (const sample of incoming.samples) {
    if (!sample.model) continue;
    addSampleToMap(target.samples, sample);
  }
  return target;
}

function snapshotUsage(accumulator: UsageAccumulator | undefined): RemoteDecisionUsage | undefined {
  if (!accumulator || !accumulator.kind || accumulator.samples.size === 0) return undefined;
  return {
    kind: accumulator.kind,
    samples: [...accumulator.samples.values()].map(sample => ({ ...sample })),
  };
}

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

export type RemoteHostedJobs<Output extends object> = ReturnType<typeof createRemoteHostedJobs<Output>>;

export const createRemoteDecisionJobs = () => createRemoteHostedJobs<RemoteDecisionOutput>();

export function createRemoteHostedJobs<Output extends object>(limits: { perController?: number } = {}) {
  const maxPerController = limits.perController ?? MAX_ACTIVE_PER_CONTROLLER;
  const jobs = new Map<string, {
    controller: string;
    relay?: string;
    assertAllowed(): void;
    cancellation: AbortController;
    timer: ReturnType<typeof setTimeout>;
    usage?: UsageAccumulator;
    state:
      | { status: 'pending' }
      | { status: 'released' }
      | { status: 'complete'; result: Output }
      | { status: 'failed'; failure: RemoteDecisionFailure };
  }>();
  const keyFor = (controller: string, requestId: string, relay?: string) =>
    JSON.stringify([controller, relay ?? '', requestId]);

  return {
    start(
      controller: string,
      requestId: string,
      assertAllowed: () => void,
      run: (signal: AbortSignal, reportUsage: (usage: RemoteDecisionUsage) => void) => Promise<RemoteHostedOutcome<Output>>,
      relay?: string,
    ): void {
      assertAllowed();
      const key = keyFor(controller, requestId, relay);
      if (jobs.has(key)) return;
      const active = [...jobs.values()].filter(job => job.state.status === 'pending');
      if (active.length >= MAX_ACTIVE_JOBS
        || active.filter(job => job.controller === controller && job.relay === relay).length >= maxPerController) {
        throw new Error('[REMOTE_AGENT_BUSY] Too many concurrent model requests');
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
      let reported = false;
      const reportUsage = (incoming: RemoteDecisionUsage) => {
        reported = true;
        job.usage = mergeUsage(job.usage, incoming);
      };
      void Promise.resolve().then(() => {
        signal.throwIfAborted();
        assertAllowed();
        return run(signal, reportUsage);
      }).then(outcome => {
        if (!reported && outcome.usage) {
          job.usage = mergeUsage(job.usage, outcome.usage);
        }
        if (job.state.status === 'released') return;
        signal.throwIfAborted();
        assertAfterAdmit(assertAllowed);
        if (outcome.ok) {
          const { ok: _ok, usage: _usage, ...result } = outcome;
          job.state = { status: 'complete', result: result as unknown as Output };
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

    read(controller: string, requestId: string, relay?: string): RemoteHostedReadResult<Output> {
      const job = jobs.get(keyFor(controller, requestId, relay));
      if (!job || job.state.status === 'released') {
        throw new Error('[REMOTE_AGENT_NOT_FOUND] Model request not found');
      }
      assertAfterAdmit(job.assertAllowed);
      const state = job.state;
      if (state.status === 'pending') return { state: 'pending' };
      const usage = job.relay ? snapshotUsage(job.usage) : undefined;
      if (state.status === 'failed') return { state: 'failed', ...state.failure, ...(usage ? { usage } : {}) };
      return { state: 'complete', ...state.result, ...(usage ? { usage } : {}) };
    },

    release(controller: string, requestId: string, relay?: string): RemoteDecisionUsage | undefined {
      const job = jobs.get(keyFor(controller, requestId, relay));
      if (!job || job.state.status === 'released') return undefined;
      const usage = job.relay ? snapshotUsage(job.usage) : undefined;
      job.state = { status: 'released' };
      job.cancellation.abort();
      return usage;
    },

    activeCount(): number {
      let count = 0;
      for (const job of jobs.values()) {
        if (job.state.status === 'pending') count += 1;
      }
      return count;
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
