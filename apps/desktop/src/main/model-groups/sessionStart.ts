import {
  modelGroupCandidateKey,
  type ModelGroupCandidate,
  type ModelGroupResolveRequest,
  type ModelGroupAgentKind,
  type ModelGroupResolveResult,
  type ModelGroupSelection,
} from '../../shared/modelGroups.js';
import {
  buildModelGroupRouteNote,
  type ModelGroupLocationName,
  type ModelGroupRouteNoteBody,
  type ModelGroupTranslate,
} from '../../shared/modelGroupRouteNoteText.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { createLogger } from '../logger.js';

import type { ModelGroupResolveLimits } from './resolver.js';
import type { AppliedModelGroupBinding, ModelGroupSessionTarget } from './sessionBindings.js';

const log = createLogger('model-groups:session-start');

export interface ModelGroupSessionStartPorts {
  resolve(request: ModelGroupResolveRequest, limits?: ModelGroupResolveLimits): Promise<ModelGroupResolveResult>;
  discardDecision?(decisionId: string): void;
  commit(decisionId: string, adopted?: ModelGroupResolveResult): void;
  bind(sessionId: string, selection: ModelGroupSelection, pickedKey: string, options?: AppliedModelGroupBinding['options']): void;
  isBound?(sessionId: string, groupId?: string, route?: ModelGroupSessionTarget): boolean;
  bindingRevision?(sessionId: string): string | undefined;
  recordFailure?(
    target: ModelGroupStartRoute,
    options?: { accountUnavailable?: boolean; connectionUnreachable?: boolean; unavailableDeviceId?: string },
  ): void;
  pinLocalSource?(sessionId: string, route: { providerId: string; accountId?: string }): Promise<void> | void;
  readBoundAccount(sessionId: string, providerId: string): string | undefined;
  sourceNameFor(candidate: { agentKind: ModelGroupAgentKind; providerId: string; model: string; accountId: string }): string | undefined;
  writeNote(sessionId: string, note: ModelGroupRouteNoteBody, options: { clientId: string; anchorClientId: string }): void;
  t: ModelGroupTranslate;
  locale(): string;
  locationName: ModelGroupLocationName;
  harnessName?(route: { agentKind: ModelGroupAgentKind; providerId: string }): string | undefined;
  now(): number;
  createToken(): string;
  innerChoice?(sessionId: string, route: { providerId: string; model: string }): Promise<string | null>;
}

export const MODEL_GROUP_INNER_CHOICE_WAIT_MS = 1_500;

export interface ModelGroupStartRoute {
  agentKind: ModelGroupAgentKind;
  model: string;
  providerId: string;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  agentDeviceId: string | null;
  accountId?: string;
}

export interface ModelGroupStartRetryOptions {
  failedCandidate?: ModelGroupStartRoute;
  accountUnavailable?: boolean;
  connectionUnreachable?: boolean;
  unavailableDeviceId?: string;
  hasImages?: boolean;
}

export interface ModelGroupStartPrepared {
  route?: ModelGroupStartRoute;
  unavailable?: Exclude<ModelGroupResolveResult, { outcome: 'routed' }>;
  token: string;
}

interface Pending {
  token: string;
  sessionId?: string;
  selection: ModelGroupSelection;
  result: ModelGroupResolveResult;
  adopted?: Extract<ModelGroupResolveResult, { outcome: 'routed' }>;
  keptModelName: string;
  boundRevision?: string;
  onlyWhileBound?: true;
  bindingOptions?: AppliedModelGroupBinding['options'];
  requestOptions: {
    context?: ModelGroupResolveRequest['context'];
    scheduled?: boolean;
    localOnly?: boolean;
    sshHostId?: string;
  };
  at: number;
}

function toStartRoute(route: ModelGroupCandidate & { fastMode?: boolean | 'ultrafast' }): ModelGroupStartRoute {
  return {
    agentKind: route.agentKind,
    model: route.model,
    providerId: route.providerId,
    ...(route.effort ? { effort: route.effort } : {}),
    ...(route.fastMode ? { fastMode: route.fastMode } : {}),
    agentDeviceId: route.agentDeviceId ?? null,
    ...(route.accountId ? { accountId: route.accountId } : {}),
  };
}

const MAX_PENDING = 256;
const PENDING_TTL_MS = 60 * 60_000;

export function createModelGroupSessionStart(ports: ModelGroupSessionStartPorts) {
  const prepared = new Map<string, Pending>();
  const attached = new Map<string, Pending>();
  const byToken = new Map<string, Pending>();

  const prune = (map: Map<string, Pending>) => {
    const now = ports.now();
    for (const [key, item] of map) {
      if (now - item.at > PENDING_TTL_MS) {
        map.delete(key);
        if (byToken.get(item.token) === item) byToken.delete(item.token);
      }
    }
    while (map.size >= MAX_PENDING) {
      const oldestKey = map.keys().next().value!;
      const oldest = map.get(oldestKey);
      map.delete(oldestKey);
      if (oldest && byToken.get(oldest.token) === oldest) byToken.delete(oldest.token);
    }
  };

  const readBoundAccount = (sessionId: string, providerId: string): string | undefined => {
    try {
      return ports.readBoundAccount(sessionId, providerId);
    } catch {
      return undefined;
    }
  };

  const applyBinding = (
    sessionId: string,
    item: Pending,
    route: ModelGroupStartRoute,
    options?: { freshExecution?: boolean },
  ) => {
    try {
      const bound = route.accountId && !options?.freshExecution && item.result.outcome === 'routed'
        ? readBoundAccount(sessionId, route.providerId)
        : undefined;
      const accountId = bound ?? route.accountId;
      if (bound && item.result.outcome === 'routed') {
        let sourceName: string | undefined;
        try {
          sourceName = ports.sourceNameFor({
            agentKind: route.agentKind, providerId: route.providerId, model: route.model, accountId: bound,
          });
        } catch {
        }
        item.adopted = {
          ...item.result,
          route: { ...item.result.route, accountId: bound },
          sourceName: sourceName ?? '',
          quota: null,
          trace: item.result.trace.map((entry) => entry.state === 'picked'
            ? { ...entry, quota: null, limitedUntilMs: null } : entry),
        };
      }
      const pickedKey = modelGroupCandidateKey({
        agentKind: route.agentKind,
        model: route.model,
        providerId: route.providerId,
        agentDeviceId: route.agentDeviceId ?? undefined,
        accountId,
      });
      if (item.bindingOptions) ports.bind(sessionId, item.selection, pickedKey, item.bindingOptions);
      else ports.bind(sessionId, item.selection, pickedKey);
      if (!route.agentDeviceId && ports.pinLocalSource) {
        void Promise.resolve(ports.pinLocalSource(sessionId, {
          providerId: route.providerId,
          ...(accountId ? { accountId } : {}),
        })).catch(() => undefined);
      }
      item.boundRevision = ports.bindingRevision?.(sessionId);
    } catch {
    }
  };

  return {
    async prepare(groupId: string, options: { keptModelName: string; context?: ModelGroupResolveRequest['context']; scheduled?: boolean; localOnly?: boolean; sshHostId?: string; throwOnResolveError?: boolean }): Promise<ModelGroupStartPrepared | null> {
      const selection: ModelGroupSelection = { type: 'route', id: groupId };
      let result: ModelGroupResolveResult;
      try {
        result = await ports.resolve({
          selection,
          ...(options.context || options.scheduled ? { context: { ...options.context, ...(options.scheduled ? { scheduled: true } : {}) } } : {}),
          ...(options.localOnly ? { location: { agentDeviceId: null } } : {}),
          ...(options.sshHostId ? { sshHostId: options.sshHostId } : {}),
        });
      } catch (error) {
        if (options.throwOnResolveError) throw error;
        log.warn('model group prepare failed; creating the task on its saved model', { error: error instanceof Error ? error.message : String(error) });
        return null;
      }
      if (result.outcome === 'missing') return null;
      prune(prepared);
      const token = ports.createToken();
      const bindingOptions = options.context?.taskEffort && options.context.effort !== undefined
        ? { taskEffort: true, taskEffortLevel: options.context.effort }
        : undefined;
      const item: Pending = {
        token,
        selection,
        result,
        keptModelName: options.keptModelName,
        bindingOptions,
        requestOptions: {
          ...(options.context ? { context: options.context } : {}),
          ...(options.scheduled ? { scheduled: true } : {}),
          ...(options.localOnly ? { localOnly: true } : {}),
          ...(options.sshHostId ? { sshHostId: options.sshHostId } : {}),
        },
        at: ports.now(),
      };
      prepared.set(token, item);
      byToken.set(token, item);
      if (result.outcome !== 'routed') return { token, unavailable: result };
      return {
        route: toStartRoute(result.route),
        token,
      };
    },
    discard(token: string): void {
      const item = prepared.get(token);
      if (!item) return;
      prepared.delete(token);
      if (byToken.get(token) === item) byToken.delete(token);
      if (item.result.decisionId) ports.discardDecision?.(item.result.decisionId);
    },
    async retrySharedAcp(token: string, attempted: ReadonlySet<string>, hasImages: boolean) {
      const item = prepared.get(token);
      if (!item || item.result.outcome !== 'routed') return null;
      const { route } = item.result;
      if (route.agentKind !== 'acp' || !route.agentDeviceId || !attempted.has(route.agentDeviceId)) return null;
      const eligible = (candidate: typeof route) => candidate.agentKind === 'acp' && candidate.model === route.model
        && !!candidate.agentDeviceId && isProviderShareAgentDeviceId(candidate.agentDeviceId)
        && !attempted.has(candidate.agentDeviceId);
      const result = await ports.resolve({ selection: item.selection, context: { hasImages } }, {
        autoSwitchCandidate: eligible,
      });
      if (prepared.get(token) !== item || result.outcome !== 'routed' || !eligible(result.route)) {
        if (result.decisionId) ports.discardDecision?.(result.decisionId);
        return null;
      }
      if (item.result.decisionId) ports.discardDecision?.(item.result.decisionId);
      const updated: Pending = { ...item, result, at: ports.now() };
      prepared.set(token, updated);
      byToken.set(token, updated);
      return { route: result.route };
    },
    async retryNext(
      token: string,
      attempted: ReadonlySet<string>,
      options: ModelGroupStartRetryOptions = {},
    ): Promise<{ route: ModelGroupStartRoute; token: string } | null> {
      const item = prepared.get(token) ?? byToken.get(token);
      if (!item) return null;
      const failed = options.failedCandidate
        ?? (item.result.outcome === 'routed' ? toStartRoute(item.result.route) : undefined);
      if (failed) {
        ports.recordFailure?.(failed, {
          accountUnavailable: options.accountUnavailable,
          connectionUnreachable: options.connectionUnreachable,
          unavailableDeviceId: options.unavailableDeviceId,
        });
      }
      const failedKey = failed
        ? modelGroupCandidateKey({
            agentKind: failed.agentKind,
            model: failed.model,
            providerId: failed.providerId,
            agentDeviceId: failed.agentDeviceId ?? undefined,
            accountId: failed.accountId,
          })
        : null;
      const failedLoc = failed?.agentDeviceId ?? undefined;
      const eligible = (candidate: ModelGroupCandidate): boolean => {
        const key = modelGroupCandidateKey(candidate);
        if (attempted.has(key)) return false;
        if (failedKey && key === failedKey) return false;
        if (options.unavailableDeviceId && candidate.agentDeviceId === options.unavailableDeviceId) return false;
        if (failed) {
          const candLoc = candidate.agentDeviceId ?? undefined;
          if (options.connectionUnreachable && candLoc === failedLoc && candidate.providerId === failed.providerId) {
            return false;
          }
          if (
            options.accountUnavailable
            && candLoc === failedLoc
            && candidate.providerId === failed.providerId
            && (!failed.accountId || !candidate.accountId || candidate.accountId === failed.accountId)
          ) {
            return false;
          }
        }
        return true;
      };
      const context = item.requestOptions.context || item.requestOptions.scheduled || options.hasImages !== undefined
        ? {
            ...item.requestOptions.context,
            ...(item.requestOptions.scheduled ? { scheduled: true } : {}),
            ...(options.hasImages !== undefined ? { hasImages: options.hasImages } : {}),
          }
        : undefined;
      const result = await ports.resolve({
        selection: item.selection,
        ...(context ? { context } : {}),
        ...(item.requestOptions.localOnly ? { location: { agentDeviceId: null } } : {}),
        ...(item.requestOptions.sshHostId ? { sshHostId: item.requestOptions.sshHostId } : {}),
      }, { autoSwitchCandidate: eligible });
      const stillCurrent = prepared.get(token) === item || byToken.get(token) === item;
      if (!stillCurrent || result.outcome !== 'routed' || !eligible(result.route)) {
        if (result.decisionId) ports.discardDecision?.(result.decisionId);
        return null;
      }
      if (item.result.decisionId) ports.discardDecision?.(item.result.decisionId);
      const updated: Pending = { ...item, result, at: ports.now() };
      if (prepared.get(token) === item) prepared.set(token, updated);
      byToken.set(token, updated);
      const nextRoute = toStartRoute(result.route);
      if (item.sessionId && attached.get(item.sessionId) === item) {
        attached.set(item.sessionId, updated);
        applyBinding(item.sessionId, updated, nextRoute);
      }
      return { route: nextRoute, token };
    },
    isBound(sessionId: string, groupId?: string, route?: ModelGroupSessionTarget): boolean {
      return ports.isBound?.(sessionId, groupId, route) ?? false;
    },
    async canRoute(groupId: string, options: { localOnly?: boolean; sshHostId?: string } = {}): Promise<boolean> {
      const result = await ports.resolve({
        selection: { type: 'route', id: groupId },
        dryRun: true,
        ...(options.localOnly ? { location: { agentDeviceId: null } } : {}),
        ...(options.sshHostId ? { sshHostId: options.sshHostId } : {}),
      });
      return result.outcome === 'routed';
    },
    async exists(groupId: string): Promise<boolean> {
      const result = await ports.resolve({ selection: { type: 'route', id: groupId }, dryRun: true });
      return result.outcome !== 'missing';
    },
    attach(sessionId: string, token: string, fallbackRoute?: ModelGroupStartRoute, options?: { freshExecution?: boolean }): void {
      const item = prepared.get(token);
      if (!item) return;
      prepared.delete(token);
      prune(attached);
      const attachedItem: Pending = { ...item, sessionId };
      attached.set(sessionId, attachedItem);
      byToken.set(token, attachedItem);
      if (attachedItem.result.outcome === 'routed') {
        applyBinding(sessionId, attachedItem, toStartRoute(attachedItem.result.route), options);
      } else if (fallbackRoute) {
        applyBinding(sessionId, attachedItem, fallbackRoute);
      }
    },
    settleOnlyWhileBound(sessionId: string, token: string): void {
      const item = attached.get(sessionId);
      if (item?.token === token) item.onlyWhileBound = true;
    },
    dispatched(sessionId: string, clientId: string): void {
      const item = attached.get(sessionId);
      if (!item) return;
      attached.delete(sessionId);
      if (byToken.get(item.token) === item) byToken.delete(item.token);
      try {
        if (item.onlyWhileBound && ports.bindingRevision) {
          const revision = ports.bindingRevision(sessionId);
          if (revision !== item.boundRevision || (item.result.outcome === 'routed' && !revision)) {
            if (item.result.decisionId) ports.discardDecision?.(item.result.decisionId);
            return;
          }
        }
        const result = item.adopted ?? item.result;
        if (item.result.decisionId) {
          if (item.adopted) ports.commit(item.result.decisionId, item.adopted);
          else ports.commit(item.result.decisionId);
        }
        const note = buildModelGroupRouteNote(
          result,
          item.keptModelName,
          ports.t,
          ports.locale(),
          ports.locationName,
          ports.harnessName,
        );
        if (note) {
          const write = (body: ModelGroupRouteNoteBody) => ports.writeNote(sessionId, body, {
            clientId: `model-group-route:${sessionId}:${item.result.decisionId ?? item.at}`,
            anchorClientId: clientId,
          });
          const route = result.outcome === 'routed' ? result.route : null;
          if (!route || route.agentDeviceId || route.accountId || !ports.innerChoice) write(note);
          else {
            let timer: ReturnType<typeof setTimeout> | undefined;
            void Promise.race([
              ports.innerChoice(sessionId, { providerId: route.providerId, model: route.model }).catch(() => null),
              new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), MODEL_GROUP_INNER_CHOICE_WAIT_MS); }),
            ]).then((label) => {
              clearTimeout(timer);
              write(label ? { ...note, modelName: `${note.modelName} · ${label}` } : note);
            });
          }
        }
      } catch {
      }
    },
  };
}

export type ModelGroupSessionStart = ReturnType<typeof createModelGroupSessionStart>;
