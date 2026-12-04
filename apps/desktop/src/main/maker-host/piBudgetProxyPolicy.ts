import type { LocalRequestHandler, RoutingDecision } from '@cindy/anthropic-compat-proxy';

type BudgetBinding = { handle?: LocalRequestHandler; inner?: number };

export function createPiBudgetProxyPolicy(
  lookup?: (sessionId: string) => BudgetBinding | undefined,
) {
  const scope = (sessionId: string | null) => sessionId ? lookup?.(sessionId) : undefined;
  return {
    // The budgeted sender calls the proxy a second time for the same session.
    // That nested call carries the normal route; only the outer one is budgeted.
    requiresHttp: (sessionId: string | null) => {
      const current = scope(sessionId);
      return current !== undefined && (current.inner ?? 0) === 0;
    },
    // The HTTP caller must authenticate the Pi runtime before asking for a route.
    httpRoute(sessionId: string | null): RoutingDecision | null {
      const budget = scope(sessionId);
      if (!budget || (budget.inner ?? 0) > 0) return null;
      return {
        localHandler: async (args) => {
          const current = scope(sessionId);
          if (current === budget && current.handle) return current.handle(args);
          args.res.writeHead(503, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          });
          args.res.end(JSON.stringify({
            error: { code: 'pi_worker_budget_sender_unavailable', message: 'Budget enforcement is unavailable.' },
          }));
        },
      };
    },
  };
}
