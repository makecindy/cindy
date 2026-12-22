import { app } from 'electron';
import {
  LEGACY_MANAGED_REFINE_REQUEST_LIMIT,
  resolveManagedRefineRequestLimit,
  type RefineRequestBudget,
} from '@cindy/voice-input-core';

import * as authManager from '../authManager.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { ServerApiError, serverApiFetch } from '../serverApiClient.desktop.js';
import { getAppCapabilities, requireAppCapability } from '../appCapabilities.js';
import { createLogger } from '../logger.js';

const log = createLogger('voice-input:cindy-voice-session');

const VOICE_SESSION_REQUEST_TIMEOUT_MS = 10_000;
const VOICE_REFINE_WARMUP_TIMEOUT_MS = 10_000;
export const DEFAULT_CINDY_VOICE_MAX_SESSION_MS = 180_000;

export const CINDY_MANAGED_REFINER_PROVIDER = 'auto';

export type CindyVoiceAsrHandshakeMode = 'ticket' | 'direct-upgrade';

export type CindyVoiceAsrConnection = {
  websocketUrl: string;
  authorizationToken: string;
  headers?: Record<string, string>;
  maxSessionMs?: number;
  handshakeMode?: CindyVoiceAsrHandshakeMode;
  onUpgradeResponse?: (headers: Record<string, string | string[] | undefined>) => void;
};

export type CindyVoiceAsrSession = {
  sessionId: string;
  ticket: string;
  expiresAt: string;
  maxSessionMs?: number;
  asr: {
    provider: string;
    websocketUrl: string;
    protocolProfile:
      | 'volcengine-sauc-duration'
      | 'qwen-asr-server-vad'
      | 'openai-transcription-manual';
    sampleRate: number;
    model?: string;
    resourceId?: string;
  };
  refiner: {
    enabled: boolean;
    provider?: string;
    maxRefineRequests?: number;
    supportedContextFields?: string[];
  };
};

export function getVoiceApiWebSocketOriginHint(): string | undefined {
  const baseUrl = getClientEndpoint('voiceApiBaseUrl');
  if (!baseUrl) return undefined;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
    else if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
    else if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function parsePositiveHeaderInteger(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): number | undefined {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return undefined;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function readHeaderString(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed || undefined;
}

export class CindyVoiceRunContext {
  private latestSessionId: string | null = null;
  private connectionGeneration = 0;
  private refinerUnavailableOnServer = false;
  private latestRefineRequestLimit = LEGACY_MANAGED_REFINE_REQUEST_LIMIT;
  private supportedRefinerContextFields = new Set<string>();
  private latestMaxSessionMs = DEFAULT_CINDY_VOICE_MAX_SESSION_MS;

  constructor(
    private readonly sourceLanguage: string | undefined,
    private readonly refinerProvider: string | undefined,
  ) {}

  async createAsrConnection(asrProvider: string): Promise<CindyVoiceAsrConnection> {
    const requestGeneration = ++this.connectionGeneration;
    const allocationStartedAt = performance.now();
    let session: CindyVoiceAsrSession;
    let usedLegacyRefinerFallback = false;
    try {
      session = await createCindyVoiceSession({
        asrProvider,
        refinerProvider: this.refinerUnavailableOnServer ? undefined : this.refinerProvider,
        sourceLanguage: this.sourceLanguage,
      });
    } catch (error) {
      const legacyServerRejection = this.refinerProvider === CINDY_MANAGED_REFINER_PROVIDER
        && !this.refinerUnavailableOnServer
        && error instanceof ServerApiError
        && error.statusCode === 400;
      if (!legacyServerRejection) throw error;
      session = await createCindyVoiceSession({
        asrProvider,
        refinerProvider: undefined,
        sourceLanguage: this.sourceLanguage,
      });
      usedLegacyRefinerFallback = true;
    }
    if (requestGeneration !== this.connectionGeneration) {
      throw new Error('Cindy voice ASR session allocation was superseded by a newer provider attempt.');
    }
    if (usedLegacyRefinerFallback) this.refinerUnavailableOnServer = true;
    this.latestSessionId = session.sessionId;
    this.latestRefineRequestLimit = resolveManagedRefineRequestLimit(session.refiner?.maxRefineRequests);
    this.supportedRefinerContextFields = new Set(
      Array.isArray(session.refiner?.supportedContextFields)
        ? session.refiner.supportedContextFields.filter((field): field is string => typeof field === 'string')
        : [],
    );
    if (typeof session.maxSessionMs === 'number' && Number.isFinite(session.maxSessionMs) && session.maxSessionMs > 0) {
      this.latestMaxSessionMs = Math.round(session.maxSessionMs);
    }
    log.debug('asr session allocated', {
      asrProvider,
      elapsedMs: Math.round(performance.now() - allocationStartedAt),
      legacyRefinerFallback: usedLegacyRefinerFallback,
    });
    return {
      websocketUrl: session.asr.websocketUrl,
      authorizationToken: session.ticket,
      maxSessionMs: this.latestMaxSessionMs,
      handshakeMode: 'ticket',
      onUpgradeResponse: (headers) => {
        if (requestGeneration !== this.connectionGeneration) return;
        const headerSessionId = readHeaderString(headers, 'x-voice-session-id');
        if (headerSessionId) this.latestSessionId = headerSessionId;
        const headerMaxSessionMs = parsePositiveHeaderInteger(headers, 'x-voice-max-session-ms');
        if (headerMaxSessionMs) this.latestMaxSessionMs = headerMaxSessionMs;
        const headerMaxRefineRequests = parsePositiveHeaderInteger(headers, 'x-voice-max-refine-requests');
        if (headerMaxRefineRequests) {
          this.latestRefineRequestLimit = resolveManagedRefineRequestLimit(headerMaxRefineRequests);
        }
      },
    };
  }

  maxSessionMs(): number {
    return this.latestMaxSessionMs;
  }

  refineRequestBudget(): RefineRequestBudget {
    return { sessionKey: this.latestSessionId ?? '', limit: this.latestRefineRequestLimit };
  }

  supportsRefinementContextField(field: string): boolean {
    return this.supportedRefinerContextFields.has(field);
  }

  async createRefinerTarget(
    refinerProvider: string,
    options?: { forceRefresh?: boolean },
  ): Promise<{
    url: string;
    authorization: string;
  }> {
    if (this.refinerUnavailableOnServer) {
      throw new Error('Cindy voice service on this server does not support managed refinement yet.');
    }
    const sessionId = this.latestSessionId;
    if (!sessionId) throw new Error('Voice ASR session is not connected yet.');
    let token = authManager.getAccessToken();
    if (!token || options?.forceRefresh) {
      await authManager.refresh();
      token = authManager.getAccessToken();
    }
    if (!token) throw new Error('Cindy login is required for voice refinement.');
    const baseUrl = getClientEndpoint('voiceApiBaseUrl');
    if (!baseUrl) throw new Error('Cindy voice service is unavailable in this region.');
    return {
      url: `${baseUrl}/api/voice/sessions/${encodeURIComponent(sessionId)}/refine?provider=${encodeURIComponent(refinerProvider)}`,
      authorization: `Bearer ${token}`,
    };
  }

  async warmRefiner(input: {
    system: string;
    user: unknown;
    promptCacheKey: string;
  }): Promise<void> {
    if (this.refinerUnavailableOnServer) {
      throw new Error('Cindy voice service on this server does not support managed refinement yet.');
    }
    const sessionId = this.latestSessionId;
    if (!sessionId) throw new Error('Voice ASR session is not connected yet.');
    const token = authManager.getAccessToken();
    if (!token) throw new Error('Cindy login is required for voice refinement.');
    const baseUrl = getClientEndpoint('voiceApiBaseUrl');
    if (!baseUrl) throw new Error('Cindy voice service is unavailable in this region.');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), VOICE_REFINE_WARMUP_TIMEOUT_MS);
    try {
      const response = await outboundFetch(
        `${baseUrl}/api/voice/sessions/${encodeURIComponent(sessionId)}/refine-warmup`,
        {
          method: 'POST',
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            prompt_cache_key: input.promptCacheKey,
            messages: [
              { role: 'system', content: input.system },
              { role: 'user', content: JSON.stringify(input.user) },
            ],
          }),
        },
      );
      if (!response.ok) throw new Error(`Voice refine warmup failed with status ${response.status}`);
      await response.arrayBuffer().catch(() => undefined);
    } finally {
      clearTimeout(timeout);
    }
  }
}

export function isCindyVoiceServiceReady(): boolean {
  return Boolean(
    getAppCapabilities().canUseCindyAccountServices
    && getClientEndpoint('voiceApiBaseUrl')
    && authManager.getAccessToken(),
  );
}

async function createCindyVoiceSession(input: {
  asrProvider: string;
  refinerProvider?: string;
  sourceLanguage?: string;
}): Promise<CindyVoiceAsrSession> {
  requireAppCapability('canUseCindyAccountServices', 'Cindy voice requires a Cindy account.');
  if (!getClientEndpoint('voiceApiBaseUrl')) {
    throw new Error('Cindy voice service is unavailable in this region.');
  }
  const request = {
    baseUrl: () => getClientEndpoint('voiceApiBaseUrl'),
    method: 'POST',
    body: {
      mode: 'dictation',
      language: input.sourceLanguage,
      client: 'desktop',
      clientVersion: app.getVersion(),
      asrProvider: input.asrProvider,
      refinerProvider: input.refinerProvider,
    },
    timeoutMs: VOICE_SESSION_REQUEST_TIMEOUT_MS,
  } as const;
  let session: CindyVoiceAsrSession;
  try {
    session = await serverApiFetch<CindyVoiceAsrSession>('/api/voice/sessions', request);
  } catch (error) {
    if (!(error instanceof ServerApiError) || error.statusCode !== 401 || error.code !== 'UNAUTHORIZED') {
      throw error;
    }
    if (!await authManager.refresh()) throw error;
    session = await serverApiFetch<CindyVoiceAsrSession>('/api/voice/sessions', request);
  }
  if (
    session.asr.provider !== input.asrProvider
    || !session.ticket
    || !session.sessionId
    || !/^wss?:\/\//.test(session.asr.websocketUrl)
  ) {
    throw new Error('Cindy voice service returned an invalid session.');
  }
  return session;
}
