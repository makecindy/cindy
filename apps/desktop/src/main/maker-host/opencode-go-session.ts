import { createHash, randomUUID } from 'node:crypto';

import { CONVERSATION_SESSION_HEADER } from '@cindy/responses-chat-bridge';

export interface OpenCodeGoSessionRoute {
  providerId: string;
  catalogPresetId?: string;
  upstream: string;
  sessionId?: string;
}

export function isOpenCodeGoUpstream(baseUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.hostname !== 'opencode.ai') return false;
  if (url.username || url.password || url.search || url.hash) return false;
  const path = url.pathname.replace(/\/+$/, '');
  return path === '/zen/go' || path === '/zen/go/v1';
}

function splitSessionHeader(headers: Record<string, string> | undefined): {
  rest: Record<string, string>;
  userKey: string | null;
  userValue: string | null;
} {
  const normalized = CONVERSATION_SESSION_HEADER.toLowerCase();
  const rest: Record<string, string> = {};
  let userKey: string | null = null;
  let userValue: string | null = null;
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() !== normalized) {
      rest[key] = value;
      continue;
    }
    if (userKey === null && typeof value === 'string' && value.trim()) {
      userKey = key;
      userValue = value;
    }
  }
  return { rest, userKey, userValue };
}

function stableSessionHeaderValue(route: OpenCodeGoSessionRoute, sessionId: string): string {
  return createHash('sha256')
    .update(`${sessionId}\n${route.providerId}\n${route.upstream.trim().replace(/\/+$/, '')}`)
    .digest('hex')
    .slice(0, 32);
}

export function withOpenCodeGoSessionHeader(
  headers: Record<string, string> | undefined,
  route: OpenCodeGoSessionRoute,
): Record<string, string> | undefined {
  const isOpenCodeGo =
    route.providerId === 'opencode-go' ||
    route.catalogPresetId === 'opencode-go' ||
    isOpenCodeGoUpstream(route.upstream);
  if (!isOpenCodeGo) return headers;
  const { rest, userKey, userValue } = splitSessionHeader(headers);
  if (userKey !== null && userValue !== null) {
    return { ...rest, [userKey]: userValue };
  }
  const sessionId = route.sessionId?.trim();
  const value = sessionId ? stableSessionHeaderValue(route, sessionId) : randomUUID();
  return { ...rest, [CONVERSATION_SESSION_HEADER]: value };
}
