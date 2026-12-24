export type VoiceInputCustomAsrProtocol =
  | 'openai-realtime'
  | 'qwen-realtime'
  | 'openai-http-batch';

export type VoiceInputCustomAsrConfig = {
  protocol: VoiceInputCustomAsrProtocol;
  websocketUrl: string;
  model: string;
  providerId?: string;
};

export const MAX_CUSTOM_ASR_WEBSOCKET_URL_CHARS = 2_048;
export const MAX_CUSTOM_ASR_MODEL_CHARS = 200;
export const MAX_CUSTOM_ASR_API_KEY_CHARS = 8_192;
export const MAX_CUSTOM_ASR_PROVIDER_ID_CHARS = 128;

export function isCustomHttpBatchAsrProtocol(
  protocol: VoiceInputCustomAsrProtocol | undefined,
): boolean {
  return protocol === 'openai-http-batch';
}

const ALLOWED_CUSTOM_ASR_QUERY_KEYS = new Set([
  'model',
  'model_id',
  'api-version',
  'api_version',
  'deployment',
  'intent',
  'tenant',
  'language',
  'language_code',
  'audio_format',
  'commit_strategy',
  'vad_silence_threshold_secs',
]);

export function voiceInputCustomAsrCredentialScope(websocketUrl: string): string | null {
  try {
    return new URL(websocketUrl).origin;
  } catch {
    return null;
  }
}

export function canReuseVoiceInputCustomAsrCredential(
  currentWebsocketUrl: string | undefined,
  nextWebsocketUrl: string,
): boolean {
  if (!currentWebsocketUrl) return false;
  const currentScope = voiceInputCustomAsrCredentialScope(currentWebsocketUrl);
  return currentScope !== null
    && currentScope === voiceInputCustomAsrCredentialScope(nextWebsocketUrl);
}

export function resolveVoiceInputCustomAsrWebsocketUrl(
  config: VoiceInputCustomAsrConfig,
): string {
  if (config.protocol !== 'qwen-realtime') return config.websocketUrl;
  const websocketUrl = new URL(config.websocketUrl);
  websocketUrl.searchParams.set('model', config.model);
  return websocketUrl.toString();
}

export function isLoopbackCustomAsrUrl(value: string): boolean {
  try {
    return isLoopbackHostname(new URL(value).hostname);
  } catch {
    return false;
  }
}

export function resolveVoiceInputCustomAsrTranscriptionUrl(baseOrEndpointUrl: string): string {
  const parsed = new URL(baseOrEndpointUrl.trim());
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  if (normalizedPath.endsWith('/audio/transcriptions')) {
    parsed.pathname = normalizedPath;
  } else if (normalizedPath.endsWith('/v1')) {
    parsed.pathname = `${normalizedPath}/audio/transcriptions`;
  } else {
    parsed.pathname = `${normalizedPath}/v1/audio/transcriptions`;
  }
  parsed.hash = '';
  return parsed.toString();
}

export function validateVoiceInputCustomAsrHttpUrl(value: string): string | null {
  const endpointUrl = value.trim();
  if (!endpointUrl || endpointUrl.length > MAX_CUSTOM_ASR_WEBSOCKET_URL_CHARS) {
    return 'customAsr.websocketUrl is required and must be at most 2048 characters';
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(endpointUrl);
  } catch {
    return 'customAsr.websocketUrl must be a valid URL';
  }
  const loopbackHost = isLoopbackHostname(parsedUrl.hostname);
  if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && loopbackHost)) {
    return 'customAsr.websocketUrl must use https, or http on a loopback host';
  }
  if (parsedUrl.username || parsedUrl.password) {
    return 'customAsr.websocketUrl must not contain credentials';
  }
  const containsDisallowedQuery = [...parsedUrl.searchParams.keys()].some((key) => (
    !ALLOWED_CUSTOM_ASR_QUERY_KEYS.has(key.toLowerCase())
  ));
  if (containsDisallowedQuery) {
    return 'customAsr.websocketUrl contains unsupported query parameters; only documented routing parameters are allowed';
  }
  if (parsedUrl.hash) {
    return 'customAsr.websocketUrl must not contain a fragment';
  }
  return null;
}

export function validateVoiceInputCustomAsrWebsocketUrl(value: string): string | null {
  const websocketUrl = value.trim();
  if (!websocketUrl || websocketUrl.length > MAX_CUSTOM_ASR_WEBSOCKET_URL_CHARS) {
    return 'customAsr.websocketUrl is required and must be at most 2048 characters';
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(websocketUrl);
  } catch {
    return 'customAsr.websocketUrl must be a valid URL';
  }
  const loopbackHost = isLoopbackHostname(parsedUrl.hostname);
  if (parsedUrl.protocol !== 'wss:' && !(parsedUrl.protocol === 'ws:' && loopbackHost)) {
    return 'customAsr.websocketUrl must use wss, or ws on a loopback host';
  }
  if (parsedUrl.username || parsedUrl.password) {
    return 'customAsr.websocketUrl must not contain credentials';
  }
  const containsDisallowedQuery = [...parsedUrl.searchParams.keys()].some((key) => (
    !ALLOWED_CUSTOM_ASR_QUERY_KEYS.has(key.toLowerCase())
  ));
  if (containsDisallowedQuery) {
    return 'customAsr.websocketUrl contains unsupported query parameters; only documented routing parameters are allowed';
  }
  if (parsedUrl.hash) {
    return 'customAsr.websocketUrl must not contain a fragment';
  }
  return null;
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost'
    || hostname === '::1'
    || hostname === '[::1]'
    || isLoopbackIpv4(hostname);
}

function isLoopbackIpv4(hostname: string): boolean {
  const octets = hostname.split('.');
  return octets.length === 4
    && octets[0] === '127'
    && octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255);
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint <= 0x1f || codePoint === 0x7f;
  });
}

export function validateVoiceInputCustomAsrConfig(
  value: unknown,
): { ok: true; value: VoiceInputCustomAsrConfig } | { ok: false; error: string } {
  if (!isPlainObject(value)) return { ok: false, error: 'customAsr must be an object' };

  const protocol = typeof value.protocol === 'string' ? value.protocol.trim().toLowerCase() : '';
  if (
    protocol !== 'openai-realtime'
    && protocol !== 'qwen-realtime'
    && protocol !== 'openai-http-batch'
  ) {
    return {
      ok: false,
      error: 'customAsr.protocol must be openai-realtime, qwen-realtime, or openai-http-batch',
    };
  }

  const rawProviderId = value.providerId;
  let providerId: string | undefined;
  if (rawProviderId !== undefined && rawProviderId !== null) {
    if (typeof rawProviderId !== 'string') {
      return { ok: false, error: 'customAsr.providerId must be a string' };
    }
    const trimmed = rawProviderId.trim();
    if (trimmed) {
      if (protocol !== 'openai-http-batch') {
        return { ok: false, error: 'customAsr.providerId is only supported for openai-http-batch' };
      }
      if (trimmed.length > MAX_CUSTOM_ASR_PROVIDER_ID_CHARS || hasControlCharacter(trimmed)) {
        return { ok: false, error: 'customAsr.providerId is invalid' };
      }
      providerId = trimmed;
    }
  }

  const websocketUrl = typeof value.websocketUrl === 'string' ? value.websocketUrl.trim() : '';
  if (protocol === 'openai-http-batch') {
    if (!providerId) {
      const httpUrlError = validateVoiceInputCustomAsrHttpUrl(websocketUrl);
      if (httpUrlError) return { ok: false, error: httpUrlError };
    } else if (websocketUrl) {
      const httpUrlError = validateVoiceInputCustomAsrHttpUrl(websocketUrl);
      if (httpUrlError) return { ok: false, error: httpUrlError };
    }
  } else {
    const websocketUrlError = validateVoiceInputCustomAsrWebsocketUrl(websocketUrl);
    if (websocketUrlError) return { ok: false, error: websocketUrlError };
  }

  const model = typeof value.model === 'string' ? value.model.trim() : '';
  if (!model || model.length > MAX_CUSTOM_ASR_MODEL_CHARS || hasControlCharacter(model)) {
    return { ok: false, error: 'customAsr.model is required and must be at most 200 characters' };
  }

  return {
    ok: true,
    value: {
      protocol,
      websocketUrl,
      model,
      ...(providerId ? { providerId } : {}),
    },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
