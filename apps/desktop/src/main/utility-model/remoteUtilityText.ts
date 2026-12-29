import { randomUUID } from 'node:crypto';
import {
  REMOTE_AGENT_CHANNEL, REMOTE_UTILITY_TEXT_MAX_INSTRUCTION_CHARS, REMOTE_UTILITY_TEXT_MAX_PROMPT_CHARS,
  REMOTE_UTILITY_TEXT_MAX_TIMEOUT_MS, REMOTE_UTILITY_TEXT_MAX_TOKENS, parseRemoteAgentCaps,
} from '@cindy/device-link';
import { isProviderDisabled, remoteProviderDisableKey } from '@cindy/model-providers';
import type { AuxiliaryModelOption } from '../../shared/auxiliaryModelSettings.js';
import { encodeCatalogModelPin } from '../../shared/catalogModelPin.js';
import { providerShareIdOfAgentDeviceId } from '../../shared/providerShare.js';
import type { RemoteDecisionsAccess } from '../cindy-evaluate/remoteDecisions.js';
import {
  listRemoteHostedUtilityModels, pickHostedUtilityModel, runRemoteHostedUtilityText,
  type RemoteHostedUtilityModel, type RemoteUtilityTextOutput,
} from './remoteUtilityTextClient.js';
import type { RemoteHostedOutcome } from '../cindy-evaluate/remoteDecisionJobs.js';
import type {
  RemoteUtilityRoute, RemoteUtilityRouteDescription, RemoteUtilityRouteStatus, RemoteUtilityTextOptions, RemoteUtilityTextReply,
} from './remoteUtilityTextTypes.js';

const LIST_FRESH_MS = 30_000;
const LIST_TIMEOUT_MS = 5_000;
const CAPS_FRESH_MS = 5 * 60_000;
const AGENT_DEVICE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const AGENT_LABEL = { codex: 'Codex', 'claude-code': 'Claude Code', pi: 'Pi' } as const;
const ATTEMPTED_REASONS: ReadonlySet<string> = new Set(['timeout', 'empty_response', 'http_error', 'request_failed']);

interface Source {
  name: string;
  models: RemoteHostedUtilityModel[] | null;
}

interface Snapshot {
  isCurrent(): boolean;
  sources: Map<string, Source>;
  loadedAt: number;
}

const skipped = (reason: 'unsupported_transport' | 'model_unavailable' | 'agent_unavailable'): RemoteUtilityTextReply =>
  ({ ok: false, status: 'skipped', reason });
const failed = { ok: false, status: 'failed', reason: 'request_failed' } as const satisfies RemoteUtilityTextReply;

function replyFor(outcome: RemoteHostedOutcome<RemoteUtilityTextOutput>): RemoteUtilityTextReply {
  if (!outcome.ok) {
    switch (outcome.errorCode) {
      case 'MODEL_NOT_AUTHORIZED': return skipped('model_unavailable');
      case 'CONNECTION_UNAVAILABLE': return skipped('agent_unavailable');
      case 'UPSTREAM_UNAVAILABLE': return { ...failed, quotaExhausted: true };
      default: return failed;
    }
  }
  const { result } = outcome;
  if (result.ok) return result;
  const quota = result.quotaExhausted ? { quotaExhausted: true as const } : {};
  if (result.reason === 'http_error') {
    return result.httpStatus === undefined
      ? { ...failed, ...quota }
      : { ok: false, status: 'failed', reason: 'http_error', httpStatus: result.httpStatus, ...quota };
  }
  return { ok: false, status: ATTEMPTED_REASONS.has(result.reason) ? 'failed' : 'skipped', reason: result.reason, ...quota };
}

async function withinListTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('REMOTE_MODELS_TIMEOUT')), LIST_TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function createRemoteUtilityText(readAccess: () => RemoteDecisionsAccess | undefined, now: () => number = Date.now) {
  let snapshot: Snapshot | undefined;
  let loading: { isCurrent(): boolean; done: Promise<boolean> } | undefined;
  const supportedAt = new Map<string, number>();

  const currentSnapshot = () => {
    if (snapshot && !snapshot.isCurrent()) snapshot = undefined;
    return snapshot;
  };

  const receivedShare = (access: RemoteDecisionsAccess, agentDeviceId: string) => {
    const shareId = providerShareIdOfAgentDeviceId(agentDeviceId);
    return shareId ? { share: access.findReceivedShare(shareId) } : null;
  };

  const isTurnedOff = (access: RemoteDecisionsAccess, agentDeviceId: string, providerId: string) =>
    isProviderDisabled(access.readDisableOverrides(), remoteProviderDisableKey(agentDeviceId, providerId));

  function sourceStatus(access: RemoteDecisionsAccess, agentDeviceId: string, providerId: string): RemoteUtilityRouteStatus {
    const received = receivedShare(access, agentDeviceId);
    if (received) {
      if (received.share?.status !== 'active') return 'missing';
      return received.share.hostOnline ? 'ready' : 'offline';
    }
    return isTurnedOff(access, agentDeviceId, providerId) ? 'provider_disabled' : 'ready';
  }

  async function invoke(access: RemoteDecisionsAccess, agentDeviceId: string, command: unknown, preSend?: () => void) {
    const reply = await access.invoke(agentDeviceId, REMOTE_AGENT_CHANNEL, [command], preSend ? { preSend } : undefined);
    if (!reply.ok) throw new Error(reply.error?.message || reply.error?.code || 'REMOTE_AGENT_FAILED');
    return reply.result;
  }

  async function isSupported(access: RemoteDecisionsAccess, agentDeviceId: string, preSend?: () => void): Promise<boolean> {
    if (now() - (supportedAt.get(agentDeviceId) ?? -Infinity) < CAPS_FRESH_MS) return true;
    const supported = parseRemoteAgentCaps(await invoke(access, agentDeviceId, { op: 'caps' }, preSend)).utilityText === true;
    if (supported) supportedAt.set(agentDeviceId, now());
    else supportedAt.delete(agentDeviceId);
    return supported;
  }

  async function load(access: RemoteDecisionsAccess, isCurrent: () => boolean): Promise<boolean> {
    const before = JSON.stringify(options());
    const previous = currentSnapshot();
    const locations = await access.listLocations().catch(() => null);
    if (!locations || !isCurrent()) return false;
    const sources = new Map<string, Source>();
    await Promise.all(locations.map(async ({ agentDeviceId, name }) => {
      if (!AGENT_DEVICE_ID_RE.test(agentDeviceId) || agentDeviceId === 'local') return;
      const source: Source = { name, models: previous?.sources.get(agentDeviceId)?.models ?? null };
      sources.set(agentDeviceId, source);
      const received = receivedShare(access, agentDeviceId);
      if (received && (received.share?.status !== 'active' || !received.share.hostOnline)) return;
      try {
        source.models = await withinListTimeout((async () => await isSupported(access, agentDeviceId)
          ? listRemoteHostedUtilityModels(command => invoke(access, agentDeviceId, command))
          : [])());
      } catch {
        supportedAt.delete(agentDeviceId);
      }
    }));
    if (!isCurrent()) return false;
    snapshot = { isCurrent, sources, loadedAt: now() };
    return JSON.stringify(options()) !== before;
  }

  function refresh(force = false): Promise<boolean> {
    const access = readAccess();
    if (!access) return Promise.resolve(false);
    if (loading?.isCurrent()) return loading.done;
    const loaded = currentSnapshot();
    if (!force && loaded && now() - loaded.loadedAt < LIST_FRESH_MS) return Promise.resolve(false);
    const isCurrent = access.captureOwner();
    if (!isCurrent()) return Promise.resolve(false);
    const work = { isCurrent, done: load(access, isCurrent).finally(() => { if (loading === work) loading = undefined; }) };
    loading = work;
    return work.done;
  }

  function options(): AuxiliaryModelOption[] {
    const access = readAccess();
    const loaded = access && currentSnapshot();
    if (!access || !loaded) return [];
    return [...loaded.sources].flatMap(([agentDeviceId, source]) => (source.models ?? [])
      .filter(model => sourceStatus(access, agentDeviceId, model.providerId) === 'ready')
      .map((model): AuxiliaryModelOption => {
        const agentSuffix = AGENT_LABEL[model.agentKind];
        const group = groupName(agentDeviceId, source, model);
        return {
          id: encodeCatalogModelPin({ agentDeviceId, providerId: model.providerId, agentKind: model.agentKind, model: model.id }),
          label: `${agentSuffix} · ${model.modelName} · ${group}`,
          group,
          providerId: model.providerId,
          agentKind: model.agentKind,
          modelId: model.id,
          modelName: model.modelName,
          ...(model.icon ? { icon: model.icon } : {}),
          budget: model.budget,
          subscription: model.subscription,
          agentSuffix,
          available: true,
        };
      }));
  }

  function groupName(agentDeviceId: string, source: Source, model: { providerId: string; providerName?: string }): string {
    return providerShareIdOfAgentDeviceId(agentDeviceId)
      ? source.name : `${model.providerName ?? model.providerId} · ${source.name}`;
  }

  function describe(route: RemoteUtilityRoute): RemoteUtilityRouteDescription {
    const access = readAccess();
    const fallback = { modelName: route.model, sourceName: route.providerId };
    if (!access) return { status: 'missing', ...fallback };
    const loaded = currentSnapshot();
    const source = loaded?.sources.get(route.agentDeviceId);
    const model = source?.models && pickHostedUtilityModel(
      source.models.filter(item => item.providerId === route.providerId), route,
    );
    const share = receivedShare(access, route.agentDeviceId)?.share;
    const sourceName = share ? `${share.providerLabel} · ${share.owner.displayName}`
      : source ? groupName(route.agentDeviceId, source, model ?? route) : route.providerId;
    const status = sourceStatus(access, route.agentDeviceId, route.providerId);
    return {
      status: status !== 'ready' ? status
        : !loaded ? 'unknown'
          : !source ? 'offline'
            : !source.models ? 'unknown' : model ? 'ready' : 'missing',
      modelName: model?.modelName ?? route.model,
      sourceName,
    };
  }

  function captureRoute(route: RemoteUtilityRoute): () => boolean {
    const access = readAccess();
    if (!access) return () => !readAccess();
    const isCurrent = access.captureOwner();
    const identity = () => {
      const received = receivedShare(access, route.agentDeviceId);
      return JSON.stringify(received
        ? [received.share?.status, received.share?.providerId, received.share?.memberId, received.share?.hostDeviceId]
        : [isTurnedOff(access, route.agentDeviceId, route.providerId)]);
    };
    const captured = identity();
    return () => isCurrent() && identity() === captured;
  }

  async function request(route: RemoteUtilityRoute, prompt: string, opts: RemoteUtilityTextOptions): Promise<RemoteUtilityTextReply> {
    const access = readAccess();
    if (!access) return skipped('unsupported_transport');
    const { agentDeviceId, providerId, agentKind, model } = route;
    const isCurrent = access.captureOwner();
    const status = isCurrent() ? sourceStatus(access, agentDeviceId, providerId) : 'missing';
    if (status !== 'ready') return skipped(status === 'offline' ? 'agent_unavailable' : 'model_unavailable');
    if (prompt.length > REMOTE_UTILITY_TEXT_MAX_PROMPT_CHARS
      || [opts.systemPrompt, opts.responseInstructions].some(text => (text?.length ?? 0) > REMOTE_UTILITY_TEXT_MAX_INSTRUCTION_CHARS)) {
      return failed;
    }
    const routeCurrent = captureRoute(route);
    const assertRoute = () => {
      opts.signal.throwIfAborted();
      if (!routeCurrent()) throw new Error('REMOTE_MODEL_ROUTE_CHANGED');
    };
    try {
      if (!await isSupported(access, agentDeviceId, assertRoute)) return skipped('unsupported_transport');
    } catch {
      return skipped(routeCurrent() ? 'agent_unavailable' : 'model_unavailable');
    }
    if (opts.signal.aborted || !await opts.beforeDispatch()) return failed;
    if (!routeCurrent()) return skipped('model_unavailable');
    const outcome = await runRemoteHostedUtilityText(
      command => invoke(access, agentDeviceId, command, command.action === 'start' ? assertRoute : undefined),
      {
        op: 'utility-text', action: 'start', requestId: randomUUID(), providerId, agentKind, model, prompt,
        timeoutMs: Math.min(opts.timeoutMs, REMOTE_UTILITY_TEXT_MAX_TIMEOUT_MS),
        ...(opts.systemPrompt !== undefined ? { systemPrompt: opts.systemPrompt } : {}),
        ...(opts.responseInstructions !== undefined ? { responseInstructions: opts.responseInstructions } : {}),
        ...(opts.maxTokens !== undefined ? { maxTokens: Math.min(opts.maxTokens, REMOTE_UTILITY_TEXT_MAX_TOKENS) } : {}),
        ...(opts.reasoningEffort !== undefined ? { reasoningEffort: opts.reasoningEffort } : {}),
        ...(opts.disableReasoning !== undefined ? { disableReasoning: opts.disableReasoning } : {}),
      },
      opts.signal,
    );
    if (!routeCurrent()) return skipped('model_unavailable');
    if (!outcome.ok) supportedAt.delete(agentDeviceId);
    return replyFor(outcome);
  }

  return { options, refresh, describe, captureRoute, request };
}

export type RemoteUtilityText = ReturnType<typeof createRemoteUtilityText>;

let desktopAccess: RemoteDecisionsAccess | undefined;

export function configureRemoteUtilityTextAccess(next: RemoteDecisionsAccess | undefined): void {
  desktopAccess = next;
}

export const remoteUtilityText = createRemoteUtilityText(() => desktopAccess);
