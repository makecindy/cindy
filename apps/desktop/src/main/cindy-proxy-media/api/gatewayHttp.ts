import type { LiziMcpLogger } from '@cindy/mcps';
import type { CindyProxyMediaMaybePromise } from '../types.js';

export class GatewayHttpError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = 'GatewayHttpError';
  }
}

export interface GatewayHttpAuth {
  getApiKey(): CindyProxyMediaMaybePromise<string | null>;
}

export async function requireApiKey(auth: GatewayHttpAuth): Promise<string> {
  const key = await Promise.resolve(auth.getApiKey());
  if (!key) {
    throw new GatewayHttpError(
      'XD Gateway api key not found - please log in via Feishu first',
      401,
    );
  }
  return key;
}

export function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    throw new Error('art: proxy.baseUrl is required');
  }
  return trimmed.replace(/\/+$/, '');
}

export function joinProxyUrl(baseUrl: string, endpointPath: string): string {
  const trimmed = endpointPath.trim();
  if (!trimmed) {
    throw new Error('art: proxy endpoint path is required');
  }
  return `${normalizeBaseUrl(baseUrl)}/${trimmed.replace(/^\/+/, '')}`;
}

export async function parseJsonResponse<T>(
  res: Response,
  logger?: LiziMcpLogger,
): Promise<T> {
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    logger?.warn?.(
      `[xd-gateway] non-JSON response (HTTP ${res.status}): ${text.slice(0, 200)}`,
    );
    throw new GatewayHttpError(
      `XD Gateway returned non-JSON (HTTP ${res.status}): ${text.slice(0, 200)}`,
      res.status,
      text,
    );
  }
  if (!res.ok) {
    const errMsg =
      (parsed as { error?: { message?: string } })?.error?.message ??
      (parsed as { detail?: string })?.detail ??
      `XD Gateway HTTP ${res.status}`;
    throw new GatewayHttpError(errMsg, res.status, parsed);
  }
  return parsed as T;
}
