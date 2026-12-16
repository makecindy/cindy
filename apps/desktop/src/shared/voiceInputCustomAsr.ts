export type VoiceInputCustomAsrProtocol = 'openai-realtime' | 'qwen-realtime';

export type VoiceInputCustomAsrConfig = {
  protocol: VoiceInputCustomAsrProtocol;
  websocketUrl: string;
  model: string;
};

export type VoiceInputCustomTranscriptionAgent = 'claude-code' | 'codex' | 'pi';

export type VoiceInputCustomTranscriptionRef = {
  providerId: string;
  agent: VoiceInputCustomTranscriptionAgent;
  modelId: string;
};

export type VoiceInputCustomTranscriptionModelOption = VoiceInputCustomTranscriptionRef & {
  key: string;
  providerName: string;
  modelName: string;
  authMethod: 'apiKey' | 'none';
};

export const CUSTOM_TRANSCRIPTION_OPTION_PREFIX = 'provider-transcription:';
const VALID_CUSTOM_TRANSCRIPTION_AGENTS = new Set<VoiceInputCustomTranscriptionAgent>([
  'claude-code',
  'codex',
  'pi',
]);

export function formatCustomTranscriptionOptionKey(ref: VoiceInputCustomTranscriptionRef): string {
  return `${CUSTOM_TRANSCRIPTION_OPTION_PREFIX}${encodeURIComponent(ref.providerId)}:${ref.agent}:${encodeURIComponent(ref.modelId)}`;
}

export function parseCustomTranscriptionOptionKey(
  value: string,
): VoiceInputCustomTranscriptionRef | null {
  if (!value.startsWith(CUSTOM_TRANSCRIPTION_OPTION_PREFIX)) return null;
  const rest = value.slice(CUSTOM_TRANSCRIPTION_OPTION_PREFIX.length);
  const firstSep = rest.indexOf(':');
  if (firstSep <= 0) return null;
  const secondSep = rest.indexOf(':', firstSep + 1);
  if (secondSep <= firstSep + 1) return null;
  try {
    const providerId = decodeURIComponent(rest.slice(0, firstSep));
    const agent = rest.slice(firstSep + 1, secondSep) as VoiceInputCustomTranscriptionAgent;
    const modelId = decodeURIComponent(rest.slice(secondSep + 1));
    const validated = validateVoiceInputCustomTranscriptionRef({ providerId, agent, modelId });
    return validated.ok ? validated.value : null;
  } catch {
    return null;
  }
}

export function validateVoiceInputCustomTranscriptionRef(
  value: unknown,
): { ok: true; value: VoiceInputCustomTranscriptionRef } | { ok: false; error: string } {
  if (!isPlainObject(value)) {
    return { ok: false, error: 'customTranscription must be an object' };
  }
  const providerId = typeof value.providerId === 'string' ? value.providerId.trim() : '';
  if (!providerId || providerId.length > 256 || providerId === 'xd') {
    return { ok: false, error: 'customTranscription.providerId is required' };
  }
  const agent = typeof value.agent === 'string' ? value.agent.trim() : '';
  if (!VALID_CUSTOM_TRANSCRIPTION_AGENTS.has(agent as VoiceInputCustomTranscriptionAgent)) {
    return { ok: false, error: 'customTranscription.agent must be claude-code, codex, or pi' };
  }
  const modelId = typeof value.modelId === 'string' ? value.modelId.trim() : '';
  const hasControlCharacter = [...modelId].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint <= 0x1f || codePoint === 0x7f;
  });
  if (!modelId || modelId.length > 256 || hasControlCharacter) {
    return { ok: false, error: 'customTranscription.modelId is required and must be at most 256 characters' };
  }
  return {
    ok: true,
    value: {
      providerId,
      agent: agent as VoiceInputCustomTranscriptionAgent,
      modelId,
    },
  };
}

export const MAX_CUSTOM_ASR_WEBSOCKET_URL_CHARS = 2_048;
export const MAX_CUSTOM_ASR_MODEL_CHARS = 200;
export const MAX_CUSTOM_ASR_API_KEY_CHARS = 8_192;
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
  const loopbackHost = parsedUrl.hostname === 'localhost'
    || parsedUrl.hostname === '::1'
    || parsedUrl.hostname === '[::1]'
    || isLoopbackIpv4(parsedUrl.hostname);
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

function isLoopbackIpv4(hostname: string): boolean {
  const octets = hostname.split('.');
  return octets.length === 4
    && octets[0] === '127'
    && octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255);
}

export function validateVoiceInputCustomAsrConfig(
  value: unknown,
): { ok: true; value: VoiceInputCustomAsrConfig } | { ok: false; error: string } {
  if (!isPlainObject(value)) return { ok: false, error: 'customAsr must be an object' };

  const protocol = typeof value.protocol === 'string' ? value.protocol.trim().toLowerCase() : '';
  if (protocol !== 'openai-realtime' && protocol !== 'qwen-realtime') {
    return { ok: false, error: 'customAsr.protocol must be openai-realtime or qwen-realtime' };
  }

  const websocketUrl = typeof value.websocketUrl === 'string' ? value.websocketUrl.trim() : '';
  const websocketUrlError = validateVoiceInputCustomAsrWebsocketUrl(websocketUrl);
  if (websocketUrlError) return { ok: false, error: websocketUrlError };

  const model = typeof value.model === 'string' ? value.model.trim() : '';
  const hasControlCharacter = [...model].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint <= 0x1f || codePoint === 0x7f;
  });
  if (!model || model.length > MAX_CUSTOM_ASR_MODEL_CHARS || hasControlCharacter) {
    return { ok: false, error: 'customAsr.model is required and must be at most 200 characters' };
  }

  return {
    ok: true,
    value: {
      protocol,
      websocketUrl,
      model,
    },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
