import type {
  QueryAgentModels,
  QueryRequestPayload,
  QueryResponsePayload,
  QuerySessionEntry,
} from '@cindy/slack-hook-protocol';

export interface AgentModelSource {
  agentKind: string;
  models: Array<{
    id: string;
    displayName: string;
    efforts: readonly string[];
    defaultEffort: string | null;
    group?: string;
    provider?: string;
  }>;
  permissionModes: Array<{ id: string; displayName: string }>;
}

type WorkspaceSnapshot = Pick<QueryResponsePayload, 'replyTarget'> & { workspaces: string[] };

export interface QueryResponderDeps {
  listWorkspaces: () => WorkspaceSnapshot | Promise<WorkspaceSnapshot>;
  listAgentModels: () => AgentModelSource[] | Promise<AgentModelSource[]>;
  listSessions?: () => QuerySessionEntry[] | Promise<QuerySessionEntry[]>;
  createSession?: (
    request: NonNullable<QueryRequestPayload['sessionNew']>,
  ) => Promise<{ sessionId: string }>;
}

export async function buildQueryResponse(
  deps: QueryResponderDeps,
  request: QueryRequestPayload,
): Promise<QueryResponsePayload> {
  try {
    if (request.kind === 'workspaces') {
      return {
        queryId: request.queryId,
        kind: 'workspaces',
        ok: true,
        error: null,
        ...(await deps.listWorkspaces()),
      };
    }
    if (request.kind === 'sessions') {
      const sessions = (await (deps.listSessions?.() ?? [])).slice(0, 20);
      return {
        queryId: request.queryId,
        kind: 'sessions',
        ok: true,
        error: null,
        sessions,
      };
    }
    if (request.kind === 'session-new') {
      if (!request.sessionNew || !deps.createSession) {
        throw new Error('session-new-v1 was not negotiated');
      }
      const created = await deps.createSession(request.sessionNew);
      return {
        queryId: request.queryId,
        kind: 'session-new',
        ok: true,
        error: null,
        sessionId: created.sessionId,
      };
    }
    const agents: QueryAgentModels[] = (await deps.listAgentModels()).map((src) => ({
      agentKind: src.agentKind,
      models: src.models.map((m) => ({
        id: m.id,
        label: m.displayName,
        efforts: [...m.efforts],
        defaultEffort: m.defaultEffort,
        group: m.group ?? null,
        ...(m.provider ? { provider: m.provider } : {}),
      })),
      permissionModes: src.permissionModes.map((pm) => ({ id: pm.id, label: pm.displayName })),
    }));
    return { queryId: request.queryId, kind: 'models', ok: true, error: null, agents };
  } catch (err) {
    return {
      queryId: request.queryId,
      kind: request.kind,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
