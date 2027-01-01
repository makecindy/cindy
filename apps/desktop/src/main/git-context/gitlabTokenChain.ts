import { isPrHost } from '@cindy/maker-shared';
import type { GlabTokenResult } from './glabCliTokenSource';

interface GlabSource {
  readTokenDetailed(host: string): Promise<GlabTokenResult>;
  rejectToken(host: string): void;
  invalidateNegativeCache(): void;
}

export function createGitlabTokenChain(deps: {
  glab: GlabSource;
  pluginToken: (host: string) => string | null;
  ownerScope?: () => string;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  const readScope = deps.ownerScope;
  const lastSource = new Map<string, 'glab' | 'plugin'>();
  const pluginRejectedUntil = new Map<string, number>();
  const remember = (host: string, source: 'glab' | 'plugin') => {
    if (lastSource.size >= 200 && !lastSource.has(host)) lastSource.delete(lastSource.keys().next().value!);
    lastSource.set(host, source);
  };
  return {
    async readTokenDetailed(rawHost: string, pluginToken = deps.pluginToken): Promise<GlabTokenResult> {
      const host = rawHost.toLowerCase();
      if (!isPrHost(host)) return deps.glab.readTokenDetailed(host);
      const scope = readScope?.();
      const pluginRejected = (pluginRejectedUntil.get(host) ?? 0) > now();
      if (!pluginRejected) {
        pluginRejectedUntil.delete(host);
        let token: string | null = null;
        try {
          token = pluginToken(host)?.trim() || null;
        } catch {
          token = null;
        }
        if (readScope && scope !== readScope()) return { ok: false, reason: 'no-token' };
        if (token) {
          remember(host, 'plugin');
          return { ok: true, token, authHeader: 'PRIVATE-TOKEN' };
        }
      }
      const glab = await deps.glab.readTokenDetailed(host);
      if (readScope && scope !== readScope()) return { ok: false, reason: 'no-token' };
      if (glab.ok) {
        remember(host, 'glab');
        return glab;
      }
      if (pluginRejected && !glab.authExpired) {
        return { ...glab, authExpired: true };
      }
      return glab;
    },
    rejectToken(rawHost: string): void {
      const host = rawHost.toLowerCase();
      if (lastSource.get(host) === 'plugin') {
        if (pluginRejectedUntil.size >= 200) pluginRejectedUntil.delete(pluginRejectedUntil.keys().next().value!);
        pluginRejectedUntil.set(host, now() + 30_000);
      } else {
        deps.glab.rejectToken(host);
      }
    },
    invalidateNegativeCache(): void {
      pluginRejectedUntil.clear();
      deps.glab.invalidateNegativeCache();
    },
  };
}

let pluginTokenResolver: ((host: string) => string | null) | null = null;

export function setGitlabPluginTokenResolver(next: ((host: string) => string | null) | null): void {
  pluginTokenResolver = next;
}

export function gitlabPluginToken(host: string): string | null {
  return pluginTokenResolver?.(host) ?? null;
}
