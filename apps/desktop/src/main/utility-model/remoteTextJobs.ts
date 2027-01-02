import {
  isScopedPeer, REMOTE_AGENT_READ_WAIT_MS, REMOTE_TEXT_CHUNK_CHARS, REMOTE_TEXT_OUTPUT_CHARS,
  type RemoteAgentRequest, type RemoteTextReply,
} from '@cindy/device-link';
import { usageTokenCount, type AuxiliaryTokens } from '../../shared/auxiliaryUsage.js';
import { PROVIDER_GROUP_LOCAL_MEMBER_KEY } from '../../shared/providerGroup.js';
import type { UtilityTextAttempt } from '../../shared/utilityTextResult.js';
import type { UtilityTextUsageObserver } from './oneShotCandidatesCore.js';
import type { RemoteAgentHostDeps } from '../remote-agent/host/runHost.js';

type Request = Extract<RemoteAgentRequest, { op: 'text' }>;
type Start = Extract<Request, { action: 'start' }>;
export type GenerateRemoteText = (
  prompt: string,
  options: Pick<Start, 'providerId' | 'model' | 'agentKind' | 'systemPrompt' | 'maxTokens' | 'disableReasoning'> & {
    source: string;
    timeoutMs: number;
    reservePercent?: number;
    signal: AbortSignal;
    beforeDispatch: () => Promise<boolean>;
    onText: (text: string) => void;
    onUsage: UtilityTextUsageObserver;
  },
) => Promise<{ ok: true; text: string } | { ok: false; attempts?: readonly Pick<UtilityTextAttempt, 'status' | 'reason'>[] }>;

type Job = {
  controller: string;
  allowed: () => boolean;
  abort: AbortController;
  output: string;
  done: boolean;
  wake?: () => void;
  expiry: ReturnType<typeof setTimeout>;
};

function unavailable(): never {
  throw new Error('[REMOTE_AGENT_UNAVAILABLE] Remote text unavailable');
}

export function createRemoteTextJobs(deps: RemoteAgentHostDeps) {
  type Stage = 'authorize' | 'resolve' | 'reserve' | 'generate' | 'usage';
  const failures = new Map<Stage, string>();
  function report(stage: Stage, error: unknown) {
    const code = error instanceof Error && 'code' in error && error.code === 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED'
      ? 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED' : 'REMOTE_AGENT_UNAVAILABLE';
    warnOnce(stage, code);
  }
  function warnOnce(stage: Stage, code: string) {
    if (failures.get(stage) === code) return;
    failures.set(stage, code);
    deps.log?.warn('remote text failed', { stage, code });
  }
  function recovered(stage: Stage) {
    if (failures.delete(stage)) deps.log?.info('remote text recovered', { stage });
  }
  const jobs = new Map<string, Job>();
  const trusted = (controller: string) => !isScopedPeer(controller)
    && deps.controllerTrust?.(controller) === 'owner' && deps.isControllerAuthorized(controller);
  const generator = (controller: string) => trusted(controller) && deps.providerAccess
    ? deps.getTextGenerator?.() : undefined;

  function release(key: string, job: Job) {
    if (jobs.get(key) !== job) return;
    jobs.delete(key);
    clearTimeout(job.expiry);
    job.abort.abort();
    job.wake?.();
  }

  function cancel(match: (controller: string) => boolean) {
    for (const [key, job] of jobs) if (match(job.controller)) release(key, job);
  }

  function start(controller: string, key: string, request: Start, generate: GenerateRemoteText) {
    if (jobs.has(key) || jobs.size >= 16) throw new Error('[REMOTE_AGENT_BUSY] Remote text busy');
    const owner = deps.captureOwner();
    const admission = deps.textAdmission;
    const generation = admission?.holdGeneration();
    const { providerId, model, agentKind, prompt, systemPrompt, maxTokens, disableReasoning } = request;
    const allowed = (purpose?: 'text-result') => {
      try {
        if (!purpose) admission?.assertAccepting();
        admission?.assertWritable();
        const permitted = admission?.holdGeneration() === generation && deps.isOwnerCurrent(owner) && trusted(controller)
          && deps.providerAccess?.isAllowed(providerId, controller, model, undefined, purpose) === true;
        if (permitted && !purpose) recovered('authorize');
        return permitted;
      } catch (error) {
        report('authorize', error);
        return false;
      }
    };
    if (!allowed()) unavailable();
    const job: Job = {
      controller, allowed: () => allowed('text-result'), abort: new AbortController(), done: false, output: '',
      expiry: setTimeout(() => release(key, job), 90_000),
    };
    job.expiry.unref?.();
    jobs.set(key, job);
    const current = () => !job.abort.signal.aborted && allowed();
    const update = (value: string, done: boolean) => {
      if (job.abort.signal.aborted || !job.allowed() || value.length > REMOTE_TEXT_OUTPUT_CHARS || !value.startsWith(job.output)) {
        release(key, job);
        return;
      }
      job.output = value;
      job.done = done;
      job.wake?.();
    };
    let countedTurn = false;
    function recordUsage(tokens: AuxiliaryTokens, reportedModel?: string, successful = false) {
      if (!deps.recordOwnerUsage || !deps.isOwnerCurrent(owner)) return;
      const inputTokens = usageTokenCount(tokens.inputTokens) ?? 0;
      const outputTokens = usageTokenCount(tokens.outputTokens) ?? 0;
      const cacheReadTokens = usageTokenCount(tokens.cacheReadTokens) ?? 0;
      const cacheCreateTokens = usageTokenCount(tokens.cacheCreateTokens) ?? 0;
      if (!successful && !inputTokens && !outputTokens && !cacheReadTokens && !cacheCreateTokens) return;
      const turns = countedTurn ? 0 : 1;
      countedTurn = true;
      try {
        deps.recordOwnerUsage(controller, {
          kind: agentKind, providerId, memberKey: PROVIDER_GROUP_LOCAL_MEMBER_KEY,
          samples: [{
            model: reportedModel?.trim() || model, turns, inputTokens, outputTokens,
            cacheReadTokens, cacheCreateTokens, sdkCostUsd: 0,
          }],
        });
        recovered('usage');
      } catch (error) {
        report('usage', error);
      }
    }
    let stage: Stage = 'resolve';
    async function run() {
      const selected = await deps.providerAccess?.resolve(agentKind, model, providerId, controller);
      if (selected !== providerId || !current()) return release(key, job);
      recovered('resolve');
      stage = 'reserve';
      const reservePercent = deps.textReservePercent?.(providerId);
      recovered('reserve');
      stage = 'generate';
      const result = await generate(prompt, {
        providerId, model, agentKind, systemPrompt, maxTokens, disableReasoning,
        ...(reservePercent ? { reservePercent } : {}),
        source: 'remote-text', timeoutMs: 60_000, signal: job.abort.signal,
        beforeDispatch: async () => current(), onText: text => update(text.trim(), false),
        onUsage: (tokens, route) => recordUsage(tokens, route.model),
      });
      if (!result.ok) {
        const attempt = result.attempts?.at(-1);
        if (!job.abort.signal.aborted && attempt?.status === 'skipped') {
          const reason = attempt.reason;
          const known = ['unsupported_transport', 'agent_unavailable', 'model_unavailable', 'not_authenticated',
            'auth_probe_failed', 'api_key_missing', 'endpoint_missing'];
          warnOnce('generate', known.includes(reason) ? reason : 'REMOTE_AGENT_UNAVAILABLE');
        }
        return release(key, job);
      }
      recovered('generate');
      if (!countedTurn) recordUsage({}, model, true);
      update(result.text, true);
    }
    void run().catch(error => {
      if (!job.abort.signal.aborted) report(stage, error);
      release(key, job);
    });
  }

  async function handle(controller: string, request: Request): Promise<RemoteTextReply> {
    if (!trusted(controller)) unavailable();
    const key = JSON.stringify([controller, request.requestId]);
    if (request.action === 'start') {
      const generate = generator(controller);
      if (!generate) unavailable();
      start(controller, key, request, generate);
      return { accepted: true };
    }
    const job = jobs.get(key);
    if (request.action === 'release') {
      if (job) release(key, job);
      return { released: true };
    }
    if (!job || request.offset > job.output.length || job.wake) unavailable();
    if (request.offset === job.output.length && !job.done && job.allowed()) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, REMOTE_AGENT_READ_WAIT_MS);
        job.wake = () => { clearTimeout(timer); resolve(); };
      });
      job.wake = undefined;
    }
    if (jobs.get(key) !== job || !job.allowed()) {
      release(key, job);
      unavailable();
    }
    const text = job.output.slice(request.offset, request.offset + REMOTE_TEXT_CHUNK_CHARS);
    return { text, done: job.done && request.offset + text.length === job.output.length };
  }

  return {
    handle, cancel, available: (controller: string) => Boolean(generator(controller)),
    activeCount: () => [...jobs.values()].filter(job => !job.done).length,
    revalidate() {
      for (const [key, job] of jobs) if (!job.allowed()) release(key, job);
    },
  };
}
