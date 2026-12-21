import {
  modelGroupCandidateKey,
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
import type { AppliedModelGroupBinding } from './sessionBindings.js';

const log = createLogger('model-groups:session-start');

export interface ModelGroupSessionStartPorts {
  resolve(request: ModelGroupResolveRequest, limits?: ModelGroupResolveLimits): Promise<ModelGroupResolveResult>;
  discardDecision?(decisionId: string): void;
  commit(decisionId: string): void;
  bind(sessionId: string, selection: ModelGroupSelection, pickedKey: string, options?: AppliedModelGroupBinding['options']): void;
  pinLocalSource?(sessionId: string, route: { providerId: string; accountId?: string }): Promise<void> | void;
  writeNote(sessionId: string, note: ModelGroupRouteNoteBody, options: { clientId: string; anchorClientId: string }): void;
  t: ModelGroupTranslate;
  locale(): string;
  locationName: ModelGroupLocationName;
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

export interface ModelGroupStartPrepared {
  route?: ModelGroupStartRoute;
  unavailable?: Exclude<ModelGroupResolveResult, { outcome: 'routed' }>;
  token: string;
}

interface Pending {
  selection: ModelGroupSelection;
  result: ModelGroupResolveResult;
  keptModelName: string;
  bindingOptions?: AppliedModelGroupBinding['options'];
  at: number;
}

const MAX_PENDING = 256;
const PENDING_TTL_MS = 60 * 60_000;

export function createModelGroupSessionStart(ports: ModelGroupSessionStartPorts) {
  const prepared = new Map<string, Pending>();
  const attached = new Map<string, Pending>();

  const prune = (map: Map<string, Pending>) => {
    const now = ports.now();
    for (const [key, item] of map) if (now - item.at > PENDING_TTL_MS) map.delete(key);
    while (map.size >= MAX_PENDING) map.delete(map.keys().next().value!);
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
      prepared.set(token, { selection, result, keptModelName: options.keptModelName, bindingOptions, at: ports.now() });
      if (result.outcome !== 'routed') return { token, unavailable: result };
      const { route } = result;
      return {
        route: {
          agentKind: route.agentKind,
          model: route.model,
          providerId: route.providerId,
          ...(route.effort ? { effort: route.effort } : {}),
          ...(route.fastMode ? { fastMode: route.fastMode } : {}),
          agentDeviceId: route.agentDeviceId ?? null,
          ...(route.accountId ? { accountId: route.accountId } : {}),
        },
        token,
      };
    },
    discard(token: string): void {
      const item = prepared.get(token);
      prepared.delete(token);
      if (item?.result.decisionId) ports.discardDecision?.(item.result.decisionId);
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
      prepared.set(token, { ...item, result, at: ports.now() });
      return { route: result.route };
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
    attach(sessionId: string, token: string): void {
      const item = prepared.get(token);
      if (!item) return;
      prepared.delete(token);
      prune(attached);
      attached.set(sessionId, item);
      if (item.result.outcome === 'routed') {
        try {
          const pickedKey = modelGroupCandidateKey(item.result.route);
          if (item.bindingOptions) ports.bind(sessionId, item.selection, pickedKey, item.bindingOptions);
          else ports.bind(sessionId, item.selection, pickedKey);
          if (!item.result.route.agentDeviceId && ports.pinLocalSource) {
            void Promise.resolve(ports.pinLocalSource(sessionId, {
              providerId: item.result.route.providerId,
              ...(item.result.route.accountId ? { accountId: item.result.route.accountId } : {}),
            })).catch(() => undefined);
          }
        } catch {
        }
      }
    },
    dispatched(sessionId: string, clientId: string): void {
      const item = attached.get(sessionId);
      if (!item) return;
      attached.delete(sessionId);
      try {
        if (item.result.decisionId) ports.commit(item.result.decisionId);
        const note = buildModelGroupRouteNote(item.result, item.keptModelName, ports.t, ports.locale(), ports.locationName);
        if (note) {
          const write = (body: ModelGroupRouteNoteBody) => ports.writeNote(sessionId, body, {
            clientId: `model-group-route:${sessionId}:${item.result.decisionId ?? item.at}`,
            anchorClientId: clientId,
          });
          const route = item.result.outcome === 'routed' ? item.result.route : null;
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
