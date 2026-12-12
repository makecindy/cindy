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
import { createLogger } from '../logger.js';

import type { AppliedModelGroupBinding } from './sessionBindings.js';

const log = createLogger('model-groups:session-start');

export interface ModelGroupSessionStartPorts {
  resolve(request: ModelGroupResolveRequest): Promise<ModelGroupResolveResult>;
  commit(decisionId: string, adopted?: ModelGroupResolveResult): void;
  bind(sessionId: string, selection: ModelGroupSelection, pickedKey: string, options?: AppliedModelGroupBinding['options']): void;
  pinLocalSource?(sessionId: string, route: { providerId: string; accountId?: string }): Promise<void> | void;
  readBoundAccount(sessionId: string, providerId: string): string | undefined;
  sourceNameFor(candidate: { agentKind: ModelGroupAgentKind; providerId: string; model: string; accountId: string }): string | undefined;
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
  adopted?: Extract<ModelGroupResolveResult, { outcome: 'routed' }>;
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
    attach(sessionId: string, token: string, options?: { freshExecution?: boolean }): void {
      const item = prepared.get(token);
      if (!item) return;
      prepared.delete(token);
      prune(attached);
      attached.set(sessionId, item);
      if (item.result.outcome === 'routed') {
        try {
          const route = item.result.route;
          let bound: string | undefined;
          if (route.accountId && !options?.freshExecution) {
            try {
              bound = ports.readBoundAccount(sessionId, route.providerId);
            } catch {
            }
          }
          const accountId = bound ?? route.accountId;
          if (accountId && accountId !== route.accountId) {
            let sourceName: string | undefined;
            try {
              sourceName = ports.sourceNameFor({
                agentKind: route.agentKind, providerId: route.providerId, model: route.model, accountId,
              });
            } catch {
            }
            item.adopted = {
              ...item.result,
              route: { ...route, accountId },
              sourceName: sourceName ?? '',
              quota: null,
              trace: item.result.trace.map((entry) => entry.state === 'picked'
                ? { ...entry, quota: null, limitedUntilMs: null } : entry),
            };
          }
          const routed = item.adopted?.route ?? route;
          const pickedKey = modelGroupCandidateKey(routed);
          if (item.bindingOptions) ports.bind(sessionId, item.selection, pickedKey, item.bindingOptions);
          else ports.bind(sessionId, item.selection, pickedKey);
          if (!route.agentDeviceId && ports.pinLocalSource) {
            void Promise.resolve(ports.pinLocalSource(sessionId, {
              providerId: route.providerId,
              ...(accountId ? { accountId } : {}),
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
        const result = item.adopted ?? item.result;
        if (item.result.decisionId) ports.commit(item.result.decisionId, item.adopted);
        const note = buildModelGroupRouteNote(result, item.keptModelName, ports.t, ports.locale(), ports.locationName);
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
