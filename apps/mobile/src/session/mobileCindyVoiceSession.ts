import Constants from 'expo-constants';

import { ApiError, type ApiFetchOptions } from '@/api/client';
import {
  AUTH_REGION,
  VOICE_API_BASE_URL,
  type CindyAuthRegion,
} from '@/config/env';
import { i18n } from '@/i18n';
import {
  LEGACY_MANAGED_REFINE_REQUEST_LIMIT,
  resolveManagedRefineRequestLimit,
  type RefineRequestBudget,
} from '@cindy/voice-input-core';
import type {
  MobileVoiceCredentialSyncAsr,
  MobileVoiceCredentialSyncRefiner,
} from '@cindy/maker-shared/device-link-contract';
import {
  assertMobileVoiceCredentialShape,
  type StoredMobileVoiceCredential,
} from '@/session/mobileVoiceCredentialStore';
import { resolveMobileVoiceAsrLanguage } from '@/session/mobileVoiceLanguage';
import { resolveMobileVoiceInteractionSound } from '@/session/mobileVoiceInteractionSoundStore';

const VOICE_SESSION_REQUEST_TIMEOUT_MS = 10_000;
const VOICE_REFINE_WARMUP_TIMEOUT_MS = 10_000;
export const DEFAULT_MOBILE_VOICE_MAX_SESSION_MS = 180_000;

export type MobileCindyVoiceAsrHandshakeMode = 'ticket' | 'direct-upgrade';

export type MobileCindyVoiceAsrConnection = {
  websocketUrl: string;
  authorizationToken: string;
  headers?: Record<string, string>;
  maxSessionMs?: number;
  handshakeMode?: MobileCindyVoiceAsrHandshakeMode;
};

export const CINDY_MANAGED_REFINER_PROVIDER = 'auto';

type AccessTokenProvider = () => Promise<string | null>;
type AuthenticatedApiFetch = <T>(
  path: string,
  options: Omit<ApiFetchOptions, 'token'>,
) => Promise<T>;

type VoiceSessionResponse = {
  sessionId: string;
  ticket: string;
  expiresAt: string;
  maxSessionMs?: number;
  asr: {
    provider: string;
    websocketUrl: string;
    protocolProfile: string;
    sampleRate: number;
  };
  refiner?: { enabled: boolean; provider?: string; maxRefineRequests?: number };
};

export class MobileCindyVoiceRunContext {
  private latestSessionId: string | null = null;
  private readonly sourceLanguage: string | undefined;
  private refinerUnavailableOnServer = false;
  private latestRefineRequestLimit = LEGACY_MANAGED_REFINE_REQUEST_LIMIT;
  private latestMaxSessionMs = DEFAULT_MOBILE_VOICE_MAX_SESSION_MS;

  constructor(
    private readonly getAccessToken: AccessTokenProvider,
    private readonly refreshAccessToken: AccessTokenProvider,
    private readonly apiFetch: AuthenticatedApiFetch,
    sourceLanguage: string | undefined,
    private readonly refinerProvider: string | undefined,
  ) {
    this.sourceLanguage = resolveMobileVoiceAsrLanguage(sourceLanguage);
  }

  async createAsrConnection(asrProvider: string, signal?: AbortSignal): Promise<MobileCindyVoiceAsrConnection> {
    let session: VoiceSessionResponse;
    try {
      session = await this.createVoiceSession(
        asrProvider,
        this.refinerUnavailableOnServer ? undefined : this.refinerProvider,
        signal,
      );
    } catch (error) {
      const legacyServerRejection = this.refinerProvider === CINDY_MANAGED_REFINER_PROVIDER
        && !this.refinerUnavailableOnServer
        && error instanceof ApiError
        && error.status === 400
        && error.code === 'INVALID_PARAMS';
      if (signal?.aborted || !legacyServerRejection) throw error;
      session = await this.createVoiceSession(asrProvider, undefined, signal);
      this.refinerUnavailableOnServer = true;
    }
    if (signal?.aborted) throw new Error('Voice session stopped.');
    this.latestSessionId = session.sessionId;
    this.latestRefineRequestLimit = resolveManagedRefineRequestLimit(session.refiner?.maxRefineRequests);
    if (typeof session.maxSessionMs === 'number' && Number.isFinite(session.maxSessionMs) && session.maxSessionMs > 0) {
      this.latestMaxSessionMs = Math.round(session.maxSessionMs);
    }
    return { websocketUrl: session.asr.websocketUrl, authorizationToken: session.ticket };
  }

  maxSessionMs(): number {
    return this.latestMaxSessionMs;
  }

  private async createVoiceSession(
    asrProvider: string,
    refinerProvider: string | undefined,
    signal?: AbortSignal,
  ): Promise<VoiceSessionResponse> {
    const session = await this.apiFetch<VoiceSessionResponse>('/api/voice/sessions', {
      baseUrl: requireVoiceBaseUrl(),
      method: 'POST',
      body: {
        mode: 'dictation',
        language: this.sourceLanguage,
        client: 'mobile',
        clientVersion: Constants.nativeAppVersion ?? Constants.expoConfig?.version,
        asrProvider,
        refinerProvider,
      },
      timeoutMs: VOICE_SESSION_REQUEST_TIMEOUT_MS,
      signal,
    });
    if (signal?.aborted) throw new Error('Voice session stopped.');
    if (
      !session.sessionId
      || !session.ticket
      || session.asr?.provider !== asrProvider
      || !/^wss?:\/\//.test(session.asr.websocketUrl)
    ) {
      throw new Error(i18n.t('composer.voice.invalidSession'));
    }
    return session;
  }

  refineRequestBudget(): RefineRequestBudget {
    return { sessionKey: this.latestSessionId ?? '', limit: this.latestRefineRequestLimit };
  }

  async createRefinerTarget(refinerProvider: string, options?: { refreshAccessToken?: boolean }): Promise<{
    url: string;
    authorization: string;
  }> {
    if (this.refinerUnavailableOnServer) {
      throw new Error(i18n.t('composer.voice.managedRefineUnsupported'));
    }
    const sessionId = this.latestSessionId;
    if (!sessionId) throw new Error(i18n.t('composer.voice.sessionNotConnected'));
    const token = await this.requireAccessToken(options?.refreshAccessToken);
    return {
      url: `${requireVoiceBaseUrl()}/api/voice/sessions/${encodeURIComponent(sessionId)}/refine?provider=${encodeURIComponent(refinerProvider)}`,
      authorization: `Bearer ${token}`,
    };
  }

  async warmRefiner(input: {
    system: string;
    user: unknown;
    promptCacheKey: string;
  }): Promise<void> {
    if (this.refinerUnavailableOnServer) {
      throw new Error(i18n.t('composer.voice.managedRefineUnsupported'));
    }
    const sessionId = this.latestSessionId;
    if (!sessionId) throw new Error(i18n.t('composer.voice.sessionNotConnected'));
    await this.apiFetch(
      `/api/voice/sessions/${encodeURIComponent(sessionId)}/refine-warmup`,
      {
        baseUrl: requireVoiceBaseUrl(),
        method: 'POST',
        body: {
          prompt_cache_key: input.promptCacheKey,
          messages: [
            { role: 'system', content: input.system },
            { role: 'user', content: JSON.stringify(input.user) },
          ],
        },
        timeoutMs: VOICE_REFINE_WARMUP_TIMEOUT_MS,
      },
    );
  }

  private async requireAccessToken(refreshAccessToken = false): Promise<string> {
    const token = await (refreshAccessToken ? this.refreshAccessToken : this.getAccessToken)();
    if (!token) throw new Error(i18n.t('composer.voice.loginRequired'));
    return token;
  }
}

const MANAGED_CREDENTIAL_STORAGE_VERSION = 1;
const MANAGED_CREDENTIAL_PLACEHOLDER_KEY = 'cindy-voice-session-ticket';

const CINDY_MANAGED_ASR_CHAIN = [
  {
    provider: 'litellm-volcengine-sauc-asr',
    model: 'volcengine-sauc-asr',
    auth: 'api-key',
    mode: 'provider-native-websocket',
    endpointPath: '/volcengine/api/v3/sauc/bigmodel_async',
    pcmSampleRate: 16_000,
    protocolProfile: 'volcengine-sauc-duration',
    resourceId: 'volc.seedasr.sauc.duration',
  },
  {
    provider: 'litellm-qwen3-asr-flash-realtime',
    model: 'qwen3-asr-flash-realtime',
    auth: 'api-key',
    mode: 'realtime-websocket',
    endpointPath: '/dashscope/api-ws/v1/realtime?model=qwen3-asr-flash-realtime',
    pcmSampleRate: 16_000,
    protocolProfile: 'qwen-asr-server-vad',
  },
  {
    provider: 'litellm-gpt-realtime-whisper',
    model: 'gpt-realtime-whisper',
    auth: 'api-key',
    mode: 'realtime-websocket',
    endpointPath: '/openai/passthrough/v1/realtime?intent=transcription',
    litellmHeaderModel: 'gpt-realtime-whisper',
    pcmSampleRate: 16_000,
    protocolProfile: 'openai-transcription-manual',
  },
] as const satisfies readonly MobileVoiceCredentialSyncAsr[];

const CINDY_MANAGED_REFINER_CHAIN = [
  {
    provider: CINDY_MANAGED_REFINER_PROVIDER,
    model: CINDY_MANAGED_REFINER_PROVIDER,
    auth: 'api-key',
    transport: 'litellm-chat-completions',
    endpointPath: '/v1/chat/completions',
  },
] as const satisfies readonly MobileVoiceCredentialSyncRefiner[];

export function createMobileCindyVoiceCredential(
  hostDeviceId: string,
  region: CindyAuthRegion = AUTH_REGION,
): StoredMobileVoiceCredential {
  const normalizedHostDeviceId = hostDeviceId.trim();
  if (!normalizedHostDeviceId) throw new Error('host device id is required');
  const baseUrl = requireVoiceBaseUrl();
  const issuedAt = new Date().toISOString();
  const credential: StoredMobileVoiceCredential = {
    temporary: true,
    credentialVersion: 1,
    issuedAt,
    proxyBaseUrl: baseUrl,
    proxyApiKey: MANAGED_CREDENTIAL_PLACEHOLDER_KEY,
    asr: { ...CINDY_MANAGED_ASR_CHAIN[0] },
    asrProviderChain: CINDY_MANAGED_ASR_CHAIN.map((item) => ({ ...item })),
    refiner: { ...CINDY_MANAGED_REFINER_CHAIN[0] },
    refinerProviderChain: CINDY_MANAGED_REFINER_CHAIN.map((item) => ({ ...item })),
    settings: {
      language: region === 'cn' ? 'zh-CN' : 'auto',
      refinementEnabled: true,
      playInteractionSound: resolveMobileVoiceInteractionSound(normalizedHostDeviceId),
    },
    hostDeviceId: normalizedHostDeviceId,
    storageVersion: MANAGED_CREDENTIAL_STORAGE_VERSION,
    syncedAt: issuedAt,
  };
  assertMobileVoiceCredentialShape(credential);
  return credential;
}

function requireVoiceBaseUrl(): string {
  if (!VOICE_API_BASE_URL) throw new Error(i18n.t('composer.voice.serviceUnavailable'));
  return VOICE_API_BASE_URL.replace(/\/+$/, '');
}
