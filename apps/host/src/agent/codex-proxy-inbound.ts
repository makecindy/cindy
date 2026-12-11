import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { InboundAdmissionCtx, InboundRejection } from '@cindy/anthropic-compat-proxy';

export const CODEX_PROXY_TOKEN_HEADER = 'x-cindy-proxy-token';
export const CODEX_PROXY_TOKEN_ENV = 'CINDY_CODEX_PROXY_TOKEN';

const REJECTION: InboundRejection = {
  status: 403,
  code: 'inbound_credentials_required',
  message: 'This local proxy only accepts requests from the Codex processes Cindy started.',
};

const sameToken = (candidate: string, expected: string): boolean => {
  const a = Buffer.from(candidate), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

type SpawnConfig = { extraArgs?: string[]; extraEnv?: Record<string, string> };

const BASE_URL_ARG = /^model_providers\.([A-Za-z0-9_-]+)\.base_url="([^"]*)"$/;

export function createCodexProxyInbound(isCurrent: () => boolean) {
  const token = randomBytes(32).toString('base64url');
  const running = new Set<string>();
  const ours = (url: string) => [...running].some(endpoint => url === endpoint || url.startsWith(endpoint.endsWith('/') ? endpoint : `${endpoint}/`));
  return {
    token: () => token,
    authorizeInbound(ctx: InboundAdmissionCtx): InboundRejection | null {
      try {
        if (!isCurrent()) return REJECTION;
        const value = ctx.headers[CODEX_PROXY_TOKEN_HEADER];
        if (typeof value !== 'string' || !sameToken(value, token)) return REJECTION;
        delete (ctx.headers as Record<string, string>)[CODEX_PROXY_TOKEN_HEADER];
        return null;
      } catch {
        return REJECTION;
      }
    },
    track(url: string, isRunning: boolean): string {
      if (isRunning) running.add(url);
      return url;
    },
    withToken<T extends SpawnConfig>(spawn: T): T {
      const args = spawn.extraArgs ?? [];
      const providers = new Set<string>();
      for (let i = 0; i + 1 < args.length; i++) {
        if (args[i] !== '-c') continue;
        const match = BASE_URL_ARG.exec(args[i + 1]!);
        if (match && ours(match[2]!)) providers.add(match[1]!);
      }
      if (providers.size === 0) return spawn;
      return {
        ...spawn,
        extraArgs: [...args, ...[...providers].flatMap(id =>
          ['-c', `model_providers.${id}.env_http_headers.${CODEX_PROXY_TOKEN_HEADER}="${CODEX_PROXY_TOKEN_ENV}"`])],
        extraEnv: { ...spawn.extraEnv, [CODEX_PROXY_TOKEN_ENV]: token },
      };
    },
  };
}
