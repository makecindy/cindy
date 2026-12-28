import { resolveProviderCompatibilityProfile, type CompatibilityRoute } from './profiles';
import { routeUsesContentChannelReasoning } from './upstream/server/responses-reasoning-summary-rewrite';
import type { ResponsesItemIdRepairConfig } from './upstream/types/provider';
import { isPlainObject } from './object';
import { createResponsesCustomToolFunctionAdapter, type ResponsesCustomToolFunctionAdapterOptions } from './cindy/custom-tool-function-adapter';
import { chainResponseTransforms } from './cindy/responses-null-array-repair';
import { createResponsesCompatibilityAdapter } from './responses';

export function createCodexResponsesCompatibilityAdapter(options: ResponsesCustomToolFunctionAdapterOptions = {}) {
  const codeMode = createResponsesCustomToolFunctionAdapter(['exec'], options);
  const makeUpstream = (lowerNamespaces: boolean) => createResponsesCompatibilityAdapter({
    customTools: 'preserve-apply-patch',
    convertUndeclaredCustomToolHistory: false,
    namespaceTools: lowerNamespaces ? 'functions' : 'native',
    toolSearch: 'function',
    repairFunctionArguments: true,
  });
  const generic = makeUpstream(false);
  const lowered = makeUpstream(true);
  const selected = new Map<number, { adapter: typeof generic; at: number }>();
  return {
    adaptRequest(
      body: unknown,
      requestId: number,
      route?: CompatibilityRoute,
      lowerNamespaces = false,
      requestOptions?: { customTools?: 'preserve-apply-patch' | 'functions' },
    ): unknown | null {
      codeMode.releaseResponse(requestId);
      selected.get(requestId)?.adapter.releaseResponse(requestId);
      selected.delete(requestId);
      const now = Date.now();
      for (const [id, entry] of selected) {
        if (now - entry.at < 15 * 60_000) continue;
        codeMode.releaseResponse(id);
        entry.adapter.releaseResponse(id);
        selected.delete(id);
      }
      if (!selected.has(requestId) && selected.size >= 256) throw new Error('too many in-flight compatibility requests');
      const upstream = lowerNamespaces ? lowered : generic;
      selected.set(requestId, { adapter: upstream, at: now });
      try {
        const code = codeMode.adaptRequest(body, requestId) ?? body;
        const profile = route ? resolveProviderCompatibilityProfile(route) : null;
        const lowerAllCustomTools = requestOptions?.customTools === 'functions'
          || profile?.supportsResponsesCustomTools === false;
        const convertUndeclaredCustomToolHistory = route
          ? profile?.supportsResponsesCustomTools === false
          : requestOptions?.customTools === 'functions';
        const overrides = {
          ...(lowerAllCustomTools ? { customTools: 'functions' as const, convertUndeclaredCustomToolHistory } : {}),
          ...(profile && isPlainObject(profile.responsesItemIdRepair) ? { itemIdRepair: profile.responsesItemIdRepair as ResponsesItemIdRepairConfig } : {}),
          ...(profile ? {
            contentChannelReasoning: routeUsesContentChannelReasoning({
              statelessResponses: profile.statelessResponses === true,
              preserveReasoningContentModels: Array.isArray(profile.preserveReasoningContentModels) ? profile.preserveReasoningContentModels.filter((value): value is string => typeof value === 'string') : undefined,
            }, route!.model),
          } : {}),
        };
        const tools = upstream.adaptRequest(code, requestId, {
          ...overrides,
          rawFunctionArgumentNames: codeMode.adaptedFunctionNames(requestId),
        }) ?? code;
        return tools === body ? null : tools;
      } catch (error) {
        codeMode.releaseResponse(requestId);
        upstream.releaseResponse(requestId);
        selected.delete(requestId);
        throw error;
      }
    },
    releaseResponse(requestId: number): void {
      codeMode.releaseResponse(requestId);
      generic.releaseResponse(requestId);
      lowered.releaseResponse(requestId);
      selected.delete(requestId);
    },
    createResponseTransform(requestId: number, response: { contentType: string; contentEncoding: string }) {
      const upstream = selected.get(requestId)?.adapter;
      selected.delete(requestId);
      let first: ReturnType<typeof generic.createResponseTransform> = null;
      try {
        first = upstream?.createResponseTransform(requestId, response) ?? null;
        return chainResponseTransforms(first, codeMode.createResponseTransform(requestId, response));
      } catch (error) {
        first?.destroy();
        codeMode.releaseResponse(requestId);
        upstream?.releaseResponse(requestId);
        throw error;
      }
    },
  };
}
