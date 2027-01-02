export { parseGeminiInputRateLimit } from './geminiInputRateLimit.js';

export const UPSTREAM_SERVER_ERROR_REASON = 'upstream-server-error';
export const REQUEST_BUDGET_EXCEEDED_REASON = 'request_budget_exceeded';
export const CLAUDE_SESSION_LOGIN_MISMATCH_REASON = 'claude-session-login-mismatch';
export const REMOTE_COMPACT_ENCRYPTED_CONTENT_REASON = 'remote-compact-encrypted-content';
export const PROVIDER_SAFETY_REFUSAL_REASON = 'provider-safety-refusal';
export const TURN_OUTCOME_UNKNOWN_REASON = 'send-outcome-unknown';
export const TURN_OUTCOME_UNKNOWN_MESSAGE = '[REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE] This message may already have run. Check for changes before sending it again.';
export const CLAUDE_REFUSAL_FALLBACK_UNAVAILABLE_MESSAGE =
  'The safety policy blocked the original response. Claude Code tried a fallback model, but the provider could not serve it (model_not_found).';

const SAFETY_REFUSAL_CODES = new Set([
  'content_policy_violation',
  'safety_violation',
  'moderation_blocked',
  'cyber_policy_violation',
  'cyberpolicy',
  'misalignment_policy_violation',
  'misalignmentpolicyviolation',
  'bio_policy_violation',
  'content_filter',
  'content_filtering',
  'content_filter_error',
  'contentfilter',
  'responsibleaipolicyviolation',
  'prohibited_content',
  'image_prohibited_content',
  'model_armor',
  'jailbreak',
  'guardrail_intervened',
  'datainspectionfailed',
  'data_inspection_failed',
  'sensitivecontentdetected',
  'sensitive_content_detected',
  'input_sensitive',
  'output_sensitive',
  'reasoning_extraction',
]);

const SAFETY_REFUSAL_STOP_REASONS = new Set([
  'content_filter',
  'safety',
  'prohibited_content',
  'blocklist',
  'spii',
  'image_safety',
  'image_prohibited_content',
  'model_armor',
  'jailbreak',
  'guardrail_intervened',
  'sensitive',
  'refusal',
]);

export function isSafetyRefusalStopReason(value: unknown): boolean {
  return typeof value === 'string' && SAFETY_REFUSAL_STOP_REASONS.has(value.trim().toLowerCase());
}

const UPSTREAM_ERROR_WRAPPER_SINGLE_PREFIX_RE =
  /^(?:(?:Azure\s+)?OpenAI\s+API\s+error|(?:Anthropic|cindy)\s+API\s+error|(?:Google|Gemini|Vertex\s+AI|Bedrock|DashScope)\s+API\s+error|\[?(?:GoogleGenerativeAI|VertexAI)\s+Error\]?|API\s+Error|Error(?=\s*:)|SDK\s+API\s+request\s+failed|SDK\s+error|Request\s+rejected|stream\s+disconnected\s+before\s+completion|(?:unexpected\s+status|HTTP(?:\s+status)?)\s*(?::\s*)?\d{3}(?:\s+[A-Za-z][A-Za-z -]{0,32})?|litellm\.\w+Error|\d{3})(?:\s*(?:\(\s*\d{3}\s*\)|\d{3}))?(?:\s*[:·—-])?/i;

const UPSTREAM_STATUS_SUFFIX_BODY_RE =
  /^\((?:HTTP\s+\d{3}(?:,\s*retry\s+\d+\/\d+)?|connection\s+error(?:,\s*retry\s+\d+\/\d+)?)\)$/i;

const ANCHORED_UPSTREAM_SAFETY_TEXT_RE =
  /^(?:(?:(?:claude|opus|sonnet|haiku)\b[^'\r\n]{0,40}|our|the\s+model(?:'s)?)\s*(?:'s|’s)?\s+safeguards?\s+(?:flagged|blocked|stopped)\s+this\s+(?:message|request|response)(?:\b|$)|this request was blocked as it seems to violate anthropic(?:'s|’s)? terms of service(?:\b|$)|the model provider blocked this response under its safety policy\.?$|this (?:request|content) was flagged for (?:possible|potential) (?:cybersecurity|cbrn|biological|biosecurity|safety) risk(?:\b|$)|output blocked by content filtering policy(?:\b|$)|(?:invalid prompt:\s*)?(?:your prompt|your request|this request|the response|the output) (?:was )?(?:rejected as a result of our safety system|blocked by our safety system|flagged as potentially violating our usage polic(?:y|ies)|violates our usage polic(?:y|ies)|filtered due to the prompt triggering azure openai(?:'s|’s)? content management policy)(?:\b|$)|invalid prompt:\s*we(?:'ve|’ve| have) limited access to this content for safety reasons(?:\b|$)|openai(?:'s|’s)? safety system (?:has )?blocked the output stream\b[^\r\n]*\bsafety_violation\b|\[?(?:content_policy_violation|moderation_blocked|cyber_policy_violation|misalignment_policy_violation|responsibleaipolicyviolation|datainspectionfailed|sensitivecontentdetected|reasoning_extraction)\]?(?:\s*[:—.-]|$)|(?:the )?(?:response|candidate|prompt|request|output) was blocked (?:due to|by) (?:FinishReason\.)?(?:safety|prohibited[_ ]content|blocklist|spii|image[_ ]safety|image[_ ]prohibited[_ ]content|model[_ ]armor|jailbreak|safety filters?|safety settings?|content filtering|a guardrail)(?:\b|$)|(?:your )?(?:input|output|request|response) was blocked by a guardrail(?:\b|$)|FinishReason\.(?:SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|IMAGE_SAFETY|IMAGE_PROHIBITED_CONTENT|MODEL_ARMOR)(?:\b|$)|content exists risk(?:\b|$)|(?:input|output) data may contain inappropriate content(?:\b|$)|the request was rejected because it was considered high risk(?:\b|$)|the (?:request failed|response was blocked) because the (?:input|output) text may contain sensitive information(?:\b|$)|系统检测到输入或生成内容可能包含不安全或敏感内容)/i;

export const TLS_CERTIFICATE_ERROR_REASON = 'tls-certificate-error';

const CERTIFICATE_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REJECTED',
  'CERT_REVOKED',
  'CERT_CHAIN_TOO_LONG',
  'CERT_SIGNATURE_FAILURE',
  'CRL_HAS_EXPIRED',
  'CRL_NOT_YET_VALID',
  'CRL_SIGNATURE_FAILURE',
  'ERROR_IN_CERT_NOT_AFTER_FIELD',
  'ERROR_IN_CERT_NOT_BEFORE_FIELD',
  'ERROR_IN_CRL_LAST_UPDATE_FIELD',
  'ERROR_IN_CRL_NEXT_UPDATE_FIELD',
  'HOSTNAME_MISMATCH',
  'INVALID_CA',
  'INVALID_PURPOSE',
  'PATH_LENGTH_EXCEEDED',
  'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY',
  'UNABLE_TO_DECRYPT_CERT_SIGNATURE',
  'UNABLE_TO_DECRYPT_CRL_SIGNATURE',
  'UNABLE_TO_GET_CRL',
  'CERT_UNTRUSTED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

export function isTlsCertificateErrorCode(code: string): boolean {
  return CERTIFICATE_CODES.has(code);
}

const CERTIFICATE_ERROR_MESSAGE = new RegExp(
  `\\b(?:${[...CERTIFICATE_CODES].join('|')}|unable to get local issuer certificate)\\b`,
  'i',
);

export function isTlsCertificateError(message: string, reason?: unknown): boolean {
  return reason === TLS_CERTIFICATE_ERROR_REASON || CERTIFICATE_ERROR_MESSAGE.test(message);
}

function stripUpstreamStatusSuffix(trimmed: string): string {
  if (!trimmed.endsWith(')')) return trimmed;
  const open = trimmed.lastIndexOf('(');
  if (open < 0 || !UPSTREAM_STATUS_SUFFIX_BODY_RE.test(trimmed.slice(open))) return trimmed;
  return trimmed.slice(0, open).trimEnd();
}

export function unwrapUpstreamErrorBody(sample: string): string {
  let current = stripUpstreamStatusSuffix(sample.trim()).trim();
  for (;;) {
    const match = UPSTREAM_ERROR_WRAPPER_SINGLE_PREFIX_RE.exec(current);
    if (!match || match[0].length === 0) return current;
    current = current.slice(match[0].length).trimStart();
  }
}

const CLAUDE_SESSION_OWNER_REFUSED_TEXT_RE =
  /^Nothing was sent: this session can(?:'|’)t continue on your current sign-in\b/i;

export function isClaudeSessionOwnerRefusedError(message: string, reason?: unknown): boolean {
  return reason === CLAUDE_SESSION_LOGIN_MISMATCH_REASON
    || CLAUDE_SESSION_OWNER_REFUSED_TEXT_RE.test(unwrapUpstreamErrorBody(message));
}

function hasFilteredAzureContentResult(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  for (const entry of Object.values(value as Record<string, unknown>)) {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      if ((entry as { filtered?: unknown }).filtered === true) return true;
    }
  }
  return false;
}

function isSafetyRefusalStopDetails(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const details = value as Record<string, unknown>;
  return typeof details.type === 'string' && details.type.trim().toLowerCase() === 'refusal';
}

function isParsedSafetyEnvelope(value: unknown, depth = 0): boolean {
  if (depth > 10 || value == null) return false;
  if (typeof value === 'string') {
    const body = unwrapUpstreamErrorBody(value);
    if (!body) return false;
    if (ANCHORED_UPSTREAM_SAFETY_TEXT_RE.test(body)) return true;
    if (body.startsWith('{') && body.endsWith('}')) {
      try {
        return isParsedSafetyEnvelope(JSON.parse(body), depth + 1);
      } catch {
        return false;
      }
    }
    return false;
  }
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (obj.subtype === 'model_refusal_no_fallback') return true;
  if (
    (typeof obj.api_refusal_category === 'string' && obj.api_refusal_category.trim().length > 0) ||
    (typeof obj.apiRefusalCategory === 'string' && obj.apiRefusalCategory.trim().length > 0)
  ) {
    return true;
  }
  if (isSafetyRefusalStopDetails(obj.stop_details) || isSafetyRefusalStopDetails(obj.stopDetails)) {
    return true;
  }
  if (hasFilteredAzureContentResult(obj.content_filter_results) || hasFilteredAzureContentResult(obj.content_filter_result)) {
    return true;
  }
  for (const key of ['code', 'type', 'decline_code'] as const) {
    const raw = obj[key];
    if (typeof raw === 'string' && SAFETY_REFUSAL_CODES.has(raw.trim().toLowerCase())) {
      return true;
    }
  }
  for (const key of [
    'finish_reason',
    'finishReason',
    'stop_reason',
    'stopReason',
    'blockReason',
    'block_reason',
  ] as const) {
    const raw = obj[key];
    if (isSafetyRefusalStopReason(raw)) {
      return true;
    }
  }
  if (isParsedSafetyEnvelope(obj.error, depth + 1)) return true;
  if (isParsedSafetyEnvelope(obj.innererror, depth + 1)) return true;
  if (isParsedSafetyEnvelope(obj.promptFeedback, depth + 1)) return true;
  if (isParsedSafetyEnvelope(obj.prompt_feedback, depth + 1)) return true;
  if (isParsedSafetyEnvelope(obj.data, depth + 1)) return true;
  if (typeof obj.message === 'string' && isParsedSafetyEnvelope(obj.message, depth + 1)) return true;
  if (typeof obj.detail === 'string' && isParsedSafetyEnvelope(obj.detail, depth + 1)) return true;
  if (Array.isArray(obj.candidates) && obj.candidates.some((candidate) => isParsedSafetyEnvelope(candidate, depth + 1))) {
    return true;
  }
  if (Array.isArray(obj.choices) && obj.choices.some((choice) => isParsedSafetyEnvelope(choice, depth + 1))) {
    return true;
  }
  return false;
}

const SAFE_REFUSAL_CATEGORY_RE = /^[a-z0-9_.-]{1,64}$/i;
const DETAILS_BRACKET_CATEGORY_RE = /\bDetails:\s*`?\[([a-z0-9_.-]{1,64})\]`?/i;

export function normalizeRefusalCategory(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase();
  return SAFE_REFUSAL_CATEGORY_RE.test(trimmed) ? trimmed : undefined;
}

function extractSafetyRefusalCategoryFromValue(value: unknown, depth = 0): string | undefined {
  if (depth > 10 || value == null) return undefined;
  if (typeof value === 'string') {
    const bracketed = DETAILS_BRACKET_CATEGORY_RE.exec(value);
    if (bracketed) return normalizeRefusalCategory(bracketed[1]);
    const body = unwrapUpstreamErrorBody(value);
    if (body.startsWith('{') && body.endsWith('}')) {
      try {
        return extractSafetyRefusalCategoryFromValue(JSON.parse(body), depth + 1);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  for (const key of ['api_refusal_category', 'apiRefusalCategory'] as const) {
    const cat = normalizeRefusalCategory(obj[key]);
    if (cat) return cat;
  }
  for (const detailsKey of ['stop_details', 'stopDetails'] as const) {
    const details = obj[detailsKey];
    if (isSafetyRefusalStopDetails(details)) {
      const cat = normalizeRefusalCategory((details as Record<string, unknown>).category);
      if (cat) return cat;
    }
  }
  for (const key of ['code', 'type', 'decline_code'] as const) {
    const raw = obj[key];
    if (typeof raw === 'string' && SAFETY_REFUSAL_CODES.has(raw.trim().toLowerCase())) {
      return raw.trim().toLowerCase();
    }
  }
  for (const key of ['blockReason', 'block_reason', 'finishReason', 'finish_reason', 'stopReason', 'stop_reason'] as const) {
    const raw = obj[key];
    if (isSafetyRefusalStopReason(raw)) return (raw as string).trim().toLowerCase();
  }
  for (const nested of [obj.error, obj.innererror, obj.promptFeedback, obj.prompt_feedback, obj.data, obj.message, obj.detail]) {
    const found = extractSafetyRefusalCategoryFromValue(nested, depth + 1);
    if (found) return found;
  }
  if (Array.isArray(obj.candidates)) {
    for (const candidate of obj.candidates) {
      const found = extractSafetyRefusalCategoryFromValue(candidate, depth + 1);
      if (found) return found;
    }
  }
  if (Array.isArray(obj.choices)) {
    for (const choice of obj.choices) {
      const found = extractSafetyRefusalCategoryFromValue(choice, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

export function extractProviderSafetyRefusalCategory(message: string): string | undefined {
  if (!message) return undefined;
  const sample = message.length > 64_000 ? message.slice(0, 64_000) : message;
  return extractSafetyRefusalCategoryFromValue(sample, 0);
}

export const ACP_ACCOUNT_VERIFICATION_REQUIRED_MESSAGE = 'Google account verification is required.';

export function isAcpAccountVerificationRequiredError(message: string, reason?: unknown): boolean {
  return reason === 'acp-auth-required' && /^Google account verification is (?:still )?required\.$/.test(message.trim());
}

export const ACP_ACCOUNT_LICENSE_REQUIRED_MESSAGE = 'The Google account has no valid license for this product.';

export function isAcpAccountLicenseRequiredError(message: string, reason?: unknown): boolean {
  return reason === 'acp-auth-required' && message.trim() === ACP_ACCOUNT_LICENSE_REQUIRED_MESSAGE;
}

export const ACP_SOURCE_UNAVAILABLE_MESSAGE = 'The current model source is unavailable.';

export const ACP_MCP_SETUP_FAILED_CODE = 'ACP_MCP_SETUP_FAILED';

export function isAcpMcpSetupErrorMessage(message: string): boolean {
  return /(?:^|: Error: )(?:(?:Error|AcpRpcError):\s*)?(?:\[IPC_ERROR\]\s*)?(?:(?:LAZY_CREATE_FAILED|REHYDRATE_FAILED|agent-start-failed):\s*)?(?:AcpRpcError:\s*)?ACP session\/new failed \(-32603\): \[ACP_MCP_SETUP_FAILED\] MCP server "/.test(message);
}

export function isAcpSourceUnavailableError(message: string, reason?: unknown): boolean {
  return reason === 'provider_auth_or_access' && message.trim() === ACP_SOURCE_UNAVAILABLE_MESSAGE;
}

export const ACP_BYOK_MODEL_RELAY_REVOKED_REASON = 'acp-byok-model-relay-revoked';
export const ACP_BYOK_MODEL_RELAY_REVOKED_MESSAGE =
  'Authorization to use enterprise BYOK models is no longer valid. Check that you still have access before starting a new task.';

export const ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON = 'acp-byok-plugin-binding-removed';
export const ACP_BYOK_PLUGIN_BINDING_REMOVED_MESSAGE =
  'Your administrator disabled this plugin engine for the model. Choose another model to continue.';

export function byokModelRelayErrorReason(bindingRemoved?: boolean) {
  return bindingRemoved ? ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON : ACP_BYOK_MODEL_RELAY_REVOKED_REASON;
}

export function byokModelRelayErrorMessage(bindingRemoved?: boolean): string {
  return bindingRemoved ? ACP_BYOK_PLUGIN_BINDING_REMOVED_MESSAGE : ACP_BYOK_MODEL_RELAY_REVOKED_MESSAGE;
}

export const ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE =
  'The engine plugin was stopped for an update. Continue in this task after the plugin restarts.';

export function isAcpPluginUpdateInterruption(message: string, reason?: unknown): boolean {
  if (reason === 'acp-agent-exited') return message === ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE;
  const startup = /^(LAZY_CREATE_FAILED|REHYDRATE_FAILED): (.*)$/.exec(message);
  if (startup) {
    return (reason == null || reason === startup[1]) && startup[2] === ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE;
  }
  return (reason === 'LAZY_CREATE_FAILED' || reason === 'REHYDRATE_FAILED')
    && message === ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE;
}

const ACP_TRANSIENT_EXECUTOR_STEP_ERROR_RE =
  /\bagent executor error:\s*expected tool step at index \d+,\s*got CORTEX_STEP_TYPE_UNSPECIFIED\b/;

const ACP_UNREADABLE_MEDIA_REJECTION_RE =
  /^(?:agent executor error: )?(?:generating and executing: )?INVALID_ARGUMENT \(code 400\): Unable to process input: the file or media data is empty, corrupted, or malformed\.?$/i;

export function isAcpUnreadableMediaRejectionMessage(message: string): boolean {
  return ACP_UNREADABLE_MEDIA_REJECTION_RE.test(message);
}

export function isAcpTransientExecutorStepErrorMessage(message: string, reason?: unknown): boolean {
  if (typeof reason === 'string' && reason.length > 0 && reason !== 'acp-request-failed') {
    return false;
  }
  return ACP_TRANSIENT_EXECUTOR_STEP_ERROR_RE.test(message);
}

export const ACP_SIGN_IN_REQUIRED_MESSAGE = 'The agent needs you to sign in before it can start a session';

export const ACP_MODEL_NOT_OFFERED_MESSAGE = '[ACP_MODEL_NOT_OFFERED] The agent does not offer the selected model for this session.';

export function isAcpModelNotOfferedStartupError(message: string): boolean {
  const detail = /^(?:LAZY_CREATE_FAILED|REHYDRATE_FAILED): (.+)$/.exec(message)?.[1];
  return detail === ACP_MODEL_NOT_OFFERED_MESSAGE || /^The agent does not offer model "[^"\r\n]+"$/.test(detail ?? '');
}

export const ACP_SPEED_UNAVAILABLE_CODE = '[ACP_SPEED_UNAVAILABLE]';

export const ACP_SPEED_NOT_OFFERED_MESSAGE = `${ACP_SPEED_UNAVAILABLE_CODE} The plugin engine does not offer`;

export function isAcpSpeedNotOfferedError(message: string): boolean {
  return message.includes(ACP_SPEED_NOT_OFFERED_MESSAGE);
}

export function isAcpSpeedUnavailableError(message: string): boolean {
  return message.includes(ACP_SPEED_UNAVAILABLE_CODE);
}

export function isAcpSignInRequiredStartupError(message: string): boolean {
  return message.trimEnd().endsWith(ACP_SIGN_IN_REQUIRED_MESSAGE);
}

export function isProviderSafetyRefusalError(message: string, reason?: unknown): boolean {
  if (reason === ACP_ACTION_REQUIRED_REASON || reason === ACP_POLICY_REFUSAL_REASON) return false;
  if (reason === PROVIDER_SAFETY_REFUSAL_REASON || message === CLAUDE_REFUSAL_FALLBACK_UNAVAILABLE_MESSAGE) return true;
  if (!message) return false;
  const sample = message.length > 64_000 ? message.slice(0, 64_000) : message;
  return isParsedSafetyEnvelope(sample, 0);
}

export function isRemoteCompactEncryptedContentError(message: string, reason?: unknown): boolean {
  if (reason === REMOTE_COMPACT_ENCRYPTED_CONTENT_REASON || /\bCINDY_ENCRYPTED_COMPACTION_INCOMPATIBLE\b/.test(message)) return true;
  return (/remote compact/i.test(message) && /invalid_encrypted_content/i.test(message))
    || (reason === 'context-overflow' && /^Error running remote compact task$/i.test(message.trim()));
}

export function redactSensitiveText(input: string): string {
  if (!input) return input;

  let output = redactCredentialHeaderFields(input);

  output = output.replace(
    /((?:["']?)key(?:["']?)\s*(?:\([^)\r\n]{0,256}\)\s*)?(?:=|:)\s*)(?:sk|pk|rk)-[A-Za-z0-9][A-Za-z0-9._-]{6,}\b/gi,
    '$1[REDACTED_KEY]',
  );
  output = output.replace(
    /((?:["']?)(?:x-api-key|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|id[-_ ]?token|proxy[-_ ]?token|client[-_ ]?secret|received\s+api\s+key|key\s+hash|key|secret|password|passwd|token)(?:["']?)\s*(?:\([^)\r\n]{0,256}\)\s*)?(?:=|:)\s*)(?!\[REDACTED(?:_KEY)?\])(?:"[^"]*"|'[^']*'|<[^>]*>|Bearer\s+[A-Za-z0-9._~+/=-]+|[^\s,;}\]]+)/gi,
    '$1[REDACTED]',
  );
  output = output.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  output = output.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9][A-Za-z0-9._-]{6,}\b/g, '[REDACTED_KEY]');
  output = output.replace(
    /([?&](?:api[-_]?key|access[-_]?token|refresh[-_]?token|token)=)[^&#\s]+/gi,
    '$1[REDACTED]',
  );
  output = output.replace(/\baigw:(?!\[REDACTED\])[^\s"'`,;)\]}]+/gi, 'aigw:[REDACTED]');
  return output;
}

export const ACP_ACTION_REQUIRED_REASON = 'acp-action-required';
export const ACP_POLICY_REFUSAL_REASON = 'acp-policy-refusal';

export interface AcpActionRequiredDetails {
  userMessages?: Record<string, string>;
  action?: 'open-plugin-settings';
}

export function sanitizeAcpActionRequiredText(value: unknown): string {
  if (typeof value !== 'string') return '';
  const plainText = value
    .replace(/\p{Bidi_Control}/gu, '')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim();
  return Array.from(redactSensitiveText(plainText)).slice(0, 300).join('').trimEnd();
}

function canonicalAcpLanguageTag(value: string): string | undefined {
  if (!/^[a-z]{2,8}(?:-[a-z0-9]{1,8}){0,4}$/i.test(value)) return undefined;
  try {
    return Intl.getCanonicalLocales(value)[0];
  } catch {
    return undefined;
  }
}

export function readAcpActionRequiredDetails(value: unknown): AcpActionRequiredDetails {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const { action, userMessages } = value as { action?: unknown; userMessages?: unknown };
  const messages = new Map<string, string>();
  if (userMessages && typeof userMessages === 'object' && !Array.isArray(userMessages)) {
    for (const [tag, rawText] of Object.entries(userMessages)) {
      const language = canonicalAcpLanguageTag(tag);
      if (!language || messages.has(language)) continue;
      const text = sanitizeAcpActionRequiredText(rawText);
      if (text) messages.set(language, text);
      if (messages.size === 16) break;
    }
  }
  return {
    ...(messages.size ? { userMessages: Object.fromEntries(messages) } : {}),
    ...(action === 'open-plugin-settings' ? { action } : {}),
  };
}

export function formatAcpActionRequiredMessage(
  message: string,
  details: AcpActionRequiredDetails | undefined,
  locale: string,
  engineName?: string | null,
): string {
  const language = canonicalAcpLanguageTag(locale);
  const localized = language && (details?.userMessages?.[language] ?? details?.userMessages?.[language.split('-')[0]]);
  const text = redactSensitiveText(localized || message);
  if (!engineName) return text;
  const separator = /^(?:zh|ja)(?:-|$)/i.test(locale) ? '：' : ': ';
  return `${engineName}${separator}${text}`;
}

export function redactSensitiveTextDeep(input: unknown): unknown {
  if (typeof input === 'string') return redactSensitiveText(input);
  if (Array.isArray(input)) return input.map((item) => redactSensitiveTextDeep(item));
  if (input && typeof input === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      output[key] = redactSensitiveTextDeep(value);
    }
    return output;
  }
  return input;
}

export interface NonSecretErrorSignals {
  errorStatus?: number;
  reason?: 'item_not_found' | 'route_not_found' | 'model_unavailable' | 'upstream-http-error';
  usageLimit: boolean;
}

export function matchesProviderAuthenticationText(text: string): boolean {
  return /\b(?:invalid[_ -]?authentication[_ ]?(?:failed|error)|authentication[_ ](?:failed|error)|invalid[_ -]?(?:x-)?api[_ -]?key|api[_ -]?key\s+(?:appears?\s+to\s+be|is|was)\s+invalid|unauthorized|not (?:logged in|authenticated)|login (?:has )?expired|oauth token (?:has )?expired|token (?:has been )?revoked)\b/i.test(text);
}

export function matchesProviderOverloadText(text: string): boolean {
  return /\bat capacity\b|\boverloaded_error\b|\bcurrently overloaded\b/i.test(text);
}

export function matchesProviderUsageLimitText(text: string): boolean {
  return /rate.?limit|usage.?limit|quota|too\s*many\s*requests/i.test(text);
}

const BILLING_CODES = [
  'credit_balance_exhausted',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
  'insufficient_quota',
  'budget_exceeded',
  'insufficient_balance_error',
] as const;
export type ProviderBillingCode = typeof BILLING_CODES[number] | 'payment_required';
const billingCodes: ReadonlySet<string> = new Set(BILLING_CODES);
type ProviderAccountLimitCode = ProviderBillingCode | 'rate_limit_exceeded';

export function readProviderAccountLimitCode(status: number | undefined, body: string): ProviderAccountLimitCode | undefined {
  return parseProviderAccountLimitCode(status, body, true);
}

function parseProviderAccountLimitCode(
  status: number | undefined,
  body: string,
  allowPartial: boolean,
): ProviderAccountLimitCode | undefined {
  if (status === 402) return 'payment_required';
  if (status !== undefined && status !== 429) return undefined;
  let code: unknown;
  let type: unknown;
  try {
    type ErrorFields = { code?: unknown; type?: unknown };
    const parsed = JSON.parse(body) as (ErrorFields & { error?: ErrorFields }) | null;
    const error = parsed?.error ?? parsed;
    code = error?.code;
    type = error?.type;
  } catch {
    if (!allowPartial) return undefined;
    code = /(?:^|[\s,{])"code"\s*:\s*"([a-z_]+)"/.exec(body)?.[1];
    type = /(?:^|[\s,{])"type"\s*:\s*"([a-z_]+)"/.exec(body)?.[1];
  }
  if (code === 'rate_limit_exceeded') return code;
  if (type === 'budget_exceeded' || type === 'insufficient_balance_error') return type;
  if (typeof code === 'string' && billingCodes.has(code)) return code as ProviderBillingCode;
  return type === 'insufficient_quota' ? type : undefined;
}

export function matchesBotCandidateAccountText(text: string): boolean {
  return /invalid api key|missing bearer token|no available oauth accounts|credit balance too low|rate.limit exceeded/i.test(text);
}

export function matchesConnectionUnreachableText(text: string): boolean {
  return /\[CODEX_ACCOUNT_SERVICE_UNREACHABLE\]|\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ConnectTimeoutError)\b|connect ETIMEDOUT|TLS handshake timeout|account\/rateLimits\/read timed out/i.test(text);
}

export function matchesProviderCallerPermissionText(text: string): boolean {
  return /\bthe caller does not have permission\b/i.test(text);
}

export function matchesModelUnavailableText(text: string): boolean {
  return /model.{0,80}(?:not found|does not exist|unavailable)|(?:failed to (?:start|spawn)|could not start) (?:the )?(?:agent|pi|codex|claude)/i.test(text);
}

export function matchesSubscriptionAccountUnavailableText(text: string): boolean {
  return /\[(?:SUBSCRIPTION_(?:ACCOUNT_(?:LIMITED|UNAVAILABLE|LOGIN_REQUIRED|SIGNING_IN)|POOL_MODEL_LIMITED|ACCOUNTS_FULL)|CODEX_ACCOUNT_SERVICE_UNREACHABLE)\]|\bno subscription account is available\b/i.test(text);
}

export function matchesProviderRecoveryText(text: string): boolean {
  return billingCodes.has(text) || matchesBillingDepletionText(text) || matchesProviderAuthenticationText(text)
    || matchesProviderCallerPermissionText(text) || matchesConnectionUnreachableText(text)
    || matchesProviderOverloadText(text) || matchesProviderUsageLimitText(text)
    || matchesDeterministicUsageExhaustionText(text) || matchesBotCandidateAccountText(text)
    || matchesModelUnavailableText(text) || matchesSubscriptionAccountUnavailableText(text);
}

export function readProviderBillingCode(status: number | undefined, body: string): ProviderBillingCode | undefined {
  const code = readProviderAccountLimitCode(status, body);
  return code === 'rate_limit_exceeded' ? undefined : code;
}

const DETERMINISTIC_USAGE_EXHAUSTION_PATTERNS = [
  /\binsufficient_balance_error\b/i,
  /\binsufficient[-_ ]?quota\b/i,
  /\binsufficient.{0,12}\b(?:balance|credit|funds)\b/i,
  /\bquota\b.{0,24}\b(?:exhausted|exceeded|reached)\b/i,
  /\b(?:exhausted|exceeded|reached)\b.{0,24}\bquota\b/i,
  /\busage\s+limit\b/i,
  /\b(?:exceeded[-_]?budget|budget[-_]?exceeded)\b/i,
  /\b(?:account|session|usage)\s+budget\b.{0,16}\b(?:exhausted|exceeded)\b/i,
  /\b(?:exhausted|exceeded)\b.{0,16}\b(?:account|session|usage)\s+budget\b/i,
  /\bspend(?:ing)?[-_ ]?cap\b/i,
  /余额不足|欠费/i,
];

export function matchesDeterministicUsageExhaustionText(input: string): boolean {
  return DETERMINISTIC_USAGE_EXHAUSTION_PATTERNS.some((pattern) => pattern.test(input));
}

const PROVIDER_STATUS_RE =
  /(?:^\s*|\bHTTP(?:\/\d(?:\.\d)?)?\s+|\b(?:API error|status(?: code)?)\s*(?:[:(]\s*)?)([45]\d{2})\b/i;

export function classifyProviderLimitMessage(
  message: string,
  paymentRequired: boolean,
): 'RATE_LIMITED' | 'QUOTA_EXCEEDED' | undefined {
  if (paymentRequired) return 'QUOTA_EXCEEDED';
  if (message.includes('rate_limit_exceeded')) {
    const start = message.indexOf('{');
    const end = message.lastIndexOf('}');
    if (start >= 0 && end > start) {
      const prefix = message.slice(0, start);
      const reported = PROVIDER_STATUS_RE.exec(prefix)?.[1] ?? PROVIDER_STATUS_RE.exec(message.slice(end + 1))?.[1];
      const status = reported ? Number(reported) : undefined;
      if ((status !== undefined || !prefix.trim())
        && parseProviderAccountLimitCode(status, message.slice(start, end + 1), false) === 'rate_limit_exceeded') {
        return 'RATE_LIMITED';
      }
    }
  }
  return matchesDeterministicUsageExhaustionText(message) ? 'QUOTA_EXCEEDED' : undefined;
}

const ACCOUNT_USAGE_LIMIT_REACHED_PATTERNS = [
  /\byou(?:(?:'|’)ve|\s+have)\s+hit\s+your\s+(?:(?:(?:claude\s+)?session|(?:chatgpt\s+)?usage|daily|weekly|monthly|\d+-hour)\s+)?limit\b/i,
  /\busage[\s_-]?limit[\s_-]?(?:reached|exceeded)\b/i,
  /\bhas\s+reached\s+its\s+usage\s+limit\b/i,
  /\b(?:individual|third[- ]?party|subscription|model|daily|weekly|monthly)\s+quota\s+(?:reached|exhausted|exceeded)\b/i,
  /\byou\s+have\s+exhausted\s+your\s+quota\b/i,
];

const EXPLICIT_PAYMENT_REQUIRED_PATTERN =
  /\bpayment\s+required\b|(?:\b(?:http|status|code|error)\b[^0-9a-z]{0,10}402\b|\(\s*402\s*\)|\b402\s+payment\s+required\b|(?:^|[\r\n])\s*402\s*:)/i;

export function hasExplicitPaymentRequiredText(input: string): boolean {
  return Boolean(input) && EXPLICIT_PAYMENT_REQUIRED_PATTERN.test(input);
}

export function matchesGrokBillingDepletionText(text: string): boolean {
  return /\byou have run out of credits or need a Grok subscription\b/i.test(text);
}

export function matchesBillingDepletionText(text: string, status?: number): boolean {
  if (hasExplicitPaymentRequiredText(text)) return true;
  if ((status === undefined || status === 403 || status === 429) && matchesGrokBillingDepletionText(text)) return true;
  if (status !== undefined && status !== 429) return false;
  return /\b(?:insufficient_quota|billing_error|credit(?:s| balance)?\s+(?:depleted|exhausted|too low))\b/i.test(text);
}

const USAGE_LIMIT_NOT_PERIODIC_PATTERN =
  /\binsufficient|budget|\bspend(?:ing)?[-_ ]?cap\b|\bbilling|\bcredit(?:s| balance)?\s+(?:depleted|exhausted|too low)\b|余额不足|欠费/i;

export function isAccountUsageLimitReachedText(input: string): boolean {
  if (!input || USAGE_LIMIT_NOT_PERIODIC_PATTERN.test(input) || EXPLICIT_PAYMENT_REQUIRED_PATTERN.test(input)) {
    return false;
  }
  if (readProviderBillingCode(undefined, input)) return false;
  return ACCOUNT_USAGE_LIMIT_REACHED_PATTERNS.some((pattern) => pattern.test(input));
}

function cindyApiErrorReason(status: number, body: string): NonSecretErrorSignals['reason'] {
  if (status === 400 || status === 404) {
    try {
      const payload = body.startsWith(`${status} `) ? body.slice(4) : body;
      const error = JSON.parse(payload);
      const code = error?.error?.code ?? error?.code ?? (error?.error ?? error)?.type;
      if (code === 'model_not_found') return 'model_unavailable';
      if (status === 404 && (code === 'item_not_found' || code === 'route_not_found')) return code;
    } catch {
      return 'upstream-http-error';
    }
  }
  return 'upstream-http-error';
}

export function extractNonSecretErrorSignals(input: string): NonSecretErrorSignals {
  const cindyApiStatus = /^cindy API error \(([45]\d{2})\):\s*/.exec(input);
  const statusMatch =
    cindyApiStatus
    ?? /^\s*API Error:\s*(400)(?=$|[\s:{])/i.exec(input)
    ?? /^OpenAI API error \((401)\):/.exec(input)
    ?? /(?:^|[\s,{;(])["']?(?:status(?:[-_ ]?code)?|http(?:[-_ ]?status)?|code)["']?\s*(?:[:=]\s*)?["']?(401|402|403|404|429|529)["']?(?=$|[\s,;:}\])])/i.exec(
      input,
    ) ?? /\brequest\s+rejected\s*\(\s*(401|402|403|404|429|529)\s*\)/i.exec(input);
  const usageLimit =
    !isProviderSafetyRefusalError(input) &&
    /(?:^|[\s,{;])(?:rate\s+limit(?:ed|s|ing)?|usage\s+limit(?:ed|s|ing)?|too\s+many\s+requests|quota(?:["']?\s*[:=]\s*["']?|\s+)(?:exhausted|exceeded|reached)|(?:["']?(?:code|type|error|message)["']?\s*[:=]\s*["']?)?(?:rate_limit_exceeded|insufficient_quota|exceeded[-_ ]?budget|budget[-_ ]?exceeded))\b/i.test(
      input.replace(/\brequest inline media budget exceeded\b/gi, ' '),
    );

  const errorStatus = statusMatch
    && (cindyApiStatus || !(statusMatch[1] === '403' && /permission denied/i.test(input)))
    ? Number(statusMatch[1])
    : undefined;
  return {
    ...(errorStatus !== undefined ? { errorStatus } : {}),
    ...(cindyApiStatus && errorStatus !== undefined
      ? { reason: cindyApiErrorReason(errorStatus, input.slice(cindyApiStatus[0].length)) } : {}),
    usageLimit,
  };
}

function redactCredentialHeaderFields(input: string): string {
  return redactHeaderFields(
    redactHeaderFields(input, ['www-authenticate', 'authorization', 'proxy-authorization'], true),
    ['set-cookie', 'cookie'],
    false,
  );
}

function redactHeaderFields(
  input: string,
  names: readonly string[],
  stopAtSemicolon: boolean,
): string {
  let output = '';
  let copyFrom = 0;
  let cursor = 0;

  while (cursor < input.length) {
    const valueStart = matchHeaderField(input, cursor, names);
    if (valueStart === null) {
      cursor += 1;
      continue;
    }

    let boundary = valueStart;
    while (
      boundary < input.length &&
      (!stopAtSemicolon || input[boundary] !== ';') &&
      input[boundary] !== '\r' &&
      input[boundary] !== '\n'
    ) {
      boundary += 1;
    }
    output += input.slice(copyFrom, valueStart);
    output += '[REDACTED]';
    copyFrom = boundary;
    cursor = boundary;
  }

  return copyFrom === 0 ? input : output + input.slice(copyFrom);
}

function matchHeaderField(
  input: string,
  start: number,
  names: readonly string[],
): number | null {
  const quote = input[start];
  const quoted = quote === '"' || quote === "'";
  const nameStart = quoted ? start + 1 : start;
  const maxNameLength = names.reduce((max, candidate) => Math.max(max, candidate.length), 0);
  const lower = input.slice(nameStart, nameStart + maxNameLength).toLowerCase();
  const name = names.find((candidate) => lower.startsWith(candidate)) ?? null;
  if (!name) return null;

  let cursor = nameStart + name.length;
  if (quoted) {
    if (input[cursor] !== quote) return null;
    cursor += 1;
  }
  while (/\s/.test(input[cursor] ?? '')) cursor += 1;

  if (input[cursor] === '(') {
    let closing = -1;
    for (let offset = 1; offset <= 256 && cursor + offset < input.length; offset += 1) {
      if (input[cursor + offset] === ')') {
        closing = cursor + offset;
        break;
      }
    }
    if (closing < 0) return null;
    cursor = closing + 1;
    while (/\s/.test(input[cursor] ?? '')) cursor += 1;
  }

  if (input[cursor] !== '=' && input[cursor] !== ':') return null;
  cursor += 1;
  while (/\s/.test(input[cursor] ?? '')) cursor += 1;
  return cursor;
}

export const GATEWAY_PROXY_TOKEN_INVALID_REASON = 'gateway-proxy-token-invalid';

export function isCindyGatewayProviderId(providerId: string | null | undefined): boolean {
  return providerId == null || providerId === 'xd';
}

export function isGatewayProxyTokenInvalidError(message: string): boolean {
  if (!message) return false;
  return /invalid[\s_-]*proxy[\s_-]*server[\s_-]*token|LiteLLM_VerificationTokenTable/i.test(
    message,
  );
}

export function isCindyGatewayProxyTokenInvalidError(input: {
  reason?: string | null;
  message?: string | null;
  providerId?: string | null;
}): boolean {
  if (input.reason === GATEWAY_PROXY_TOKEN_INVALID_REASON) return true;
  return (
    isCindyGatewayProviderId(input.providerId) &&
    isGatewayProxyTokenInvalidError(input.message ?? '')
  );
}

export function isResponsesLiteParallelToolCallsError(message: string): boolean {
  return /X-OpenAI-Internal-Codex-Responses-Lite requires `?parallel_tool_calls`? to be false\./i.test(message);
}

export function canOfferCodexHistoryRecovery(input: {
  message: string;
  agentKind?: string | null;
  remoteHostId?: string | null;
  agentDeviceId?: string | null;
  running?: boolean;
}): boolean {
  return input.agentKind === 'codex' && !input.remoteHostId && !input.agentDeviceId &&
    !input.running && /stream disconnected before completion:\s*stream closed before response\.completed\b/i.test(input.message);
}

const AGENT_CHAT_ERROR_CODES: ReadonlySet<string> = new Set([
  'PLUGIN_ENGINE_POOL_UNAVAILABLE',
  'PLUGIN_ENGINE_RESUME_UNAVAILABLE',
  'PLUGIN_ENGINE_RESUME_TIMEOUT',
  'PLUGIN_ENGINE_REMOTE_TOOLS_UNSUPPORTED',
  'SUBSCRIPTION_ACCOUNT_LIMITED',
  'SUBSCRIPTION_POOL_MODEL_LIMITED',
  'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED',
  'SUBSCRIPTION_ACCOUNT_SIGNING_IN',
  'CODEX_ACCOUNT_READ_RETRY',
  'CODEX_ACCOUNT_SERVICE_UNREACHABLE',
  'SUBSCRIPTION_ACCOUNT_UNAVAILABLE',
  'SSH_HARNESS_SWITCH_UNSUPPORTED',
  'MODEL_SELECTION_UNAVAILABLE',
  'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN',
  'CONTEXT_COMPACTION_MODEL_UNAVAILABLE',
  'MODEL_CATALOG_UNCONFIRMED',
  'SNAPSHOT_DISPATCH_INTENT_TIMEOUT',
  'SUBSCRIPTION_ACCOUNTS_FULL',
  'HARNESS_SWITCH_NOT_READY',
  'DEVICE_LINK_BUSY',
  'DEVICE_LINK_CONTROL_DISABLED',
  'DEVICE_LINK_MEDIA_TRANSFER_FAILED',
  'DEVICE_LINK_MEDIA_ACCESS_DENIED',
  'AUTO_REVIEW_UNAVAILABLE',
  'AUTO_REVIEW_UNAVAILABLE_QUOTA',
  'AUTO_REVIEW_NO_AVAILABLE_MODEL',
  'AUTO_REVIEW_CONFIRM_UNDELIVERED',
  'MCP_APPROVAL_AUTO_BLOCKED',
  'MCP_APPROVAL_CONFIRMATION_TIMEOUT',
  'MCP_APPROVAL_CONFIRMATION_UNAVAILABLE',
]);

const MCP_AUTO_BLOCK_PREFIX = 'Automatic approval review blocked this tool call. No user rejection was received. ';
const MCP_AUTO_BLOCK_REASONS = new Map<string, string>([
  ...[
    'File-write review needs a concrete destination path.',
    'Command review needs concrete command text.',
    'Network review needs a concrete destination or query.',
    'Unknown actions cannot be reviewed without concrete action details.',
    'File-change review needs concrete paths.',
  ].map(reason => [reason, 'MISSING_EVIDENCE'] as const),
  ['User instructions changed; retry against the current request.', 'INSTRUCTIONS_CHANGED'],
  ['User instructions changed; retry against the latest authorization.', 'INSTRUCTIONS_CHANGED'],
  ['Current user instructions are not synchronized with task history; automatic authorization is blocked.', 'INSTRUCTIONS_CHANGED'],
  ['Directory permissions changed; retry with the current scope.', 'PERMISSIONS_CHANGED'],
  ['Delegated authorization changed; retry against the current scope.', 'AUTHORIZATION_CHANGED'],
  ['Plugin or task Auto authorization is no longer active.', 'AUTHORIZATION_INACTIVE'],
  ['No user request authorizes this action; only reads may run without one.', 'NO_USER_AUTHORIZATION'],
  ['Team plan exceeds the supported size; automatic authorization is blocked.', 'PLAN_TOO_LARGE'],
  ['Coordinator does not match its registered route.', 'PLAN_MISMATCH'],
  ['Worker does not match the active registered plan.', 'PLAN_MISMATCH'],
  ['Task working directory changed.', 'WORKING_DIRECTORY_CHANGED'],
  ['Host-registered delegated task scope is missing or invalid.', 'DELEGATION_MISSING'],
]);

export function parseAgentErrorCode(message: string): { code: string; fallback: string } | null {
  const match = /(?:^|: Error: )(?:\[IPC_ERROR\]\s*)?(?:(?:LAZY_CREATE_FAILED|REHYDRATE_FAILED):\s*)?\[([A-Z0-9_]+)\]\s*([\s\S]*)$/.exec(message);
  if (!match || (!/^REMOTE_[A-Z_]+$/.test(match[1]) && !AGENT_CHAT_ERROR_CODES.has(match[1]))) {
    return null;
  }
  let code = match[1] === 'REMOTE_AGENT_INVALID'
    && /^this conversation cannot be resumed on this computer\.?$/i.test(match[2].trim())
    ? 'REMOTE_AGENT_RESUME_UNAVAILABLE' : match[1];
  if (code === 'MCP_APPROVAL_AUTO_BLOCKED' && match[2].startsWith(MCP_AUTO_BLOCK_PREFIX)) {
    const reason = MCP_AUTO_BLOCK_REASONS.get(match[2].slice(MCP_AUTO_BLOCK_PREFIX.length).trim());
    if (reason) code = `${code}_${reason}`;
  }
  return { code, fallback: match[2] || message };
}

export function isRemoteAgentResumeRejectedError(message: string): boolean {
  const parsed = parseAgentErrorCode(message);
  return parsed?.code === 'REMOTE_AGENT_RESUME_UNAVAILABLE'
    && parsed.fallback.trim() === 'this conversation cannot be resumed on this computer';
}

export function requiresAgentErrorConfigurationChange(message: string): boolean {
  const code = parseAgentErrorCode(message)?.code;
  return isRemoteAgentResumeRejectedError(message)
    || code === 'REMOTE_LOCAL_ATTACHMENT_UNSUPPORTED'
    || code === 'REMOTE_COMPAT_MODE_UNSUPPORTED'
    || code === 'REMOTE_LOCAL_ONLY_PROVIDER'
    || code === 'REMOTE_CODEX_SOURCE_UNSUPPORTED'
    || code === 'DEVICE_LINK_CONTROL_DISABLED'
    || code === 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED'
    || code === 'REMOTE_AGENT_RESUME_UNAVAILABLE';
}

const UNAVAILABLE_MODEL_GROUP_PREFIX = 'Route unavailable: ';
const MODEL_GROUP_SKIP_REASONS = new Set(['off', 'unavailable', 'limited', 'belowReserve', 'quotaUnreadable', 'tight', 'noVision']);

export function formatUnavailableModelGroup(name: string, reasons: string[]): string {
  return UNAVAILABLE_MODEL_GROUP_PREFIX + JSON.stringify({ name, reasons });
}

export function localizeUnavailableModelGroup(
  message: string,
  translate: (key: string, options?: { name: string }) => string,
): string | null {
  const parsed = parseAgentErrorCode(message);
  if (parsed?.code !== 'MODEL_SELECTION_UNAVAILABLE' || !parsed.fallback.startsWith(UNAVAILABLE_MODEL_GROUP_PREFIX)) return null;
  try {
    const { name, reasons } = JSON.parse(parsed.fallback.slice(UNAVAILABLE_MODEL_GROUP_PREFIX.length));
    if (typeof name !== 'string' || !Array.isArray(reasons)) return null;
    const summary = name.trim()
      ? translate('modelGroups.picker.switchUnavailable', { name })
      : translate('modelGroups.picker.selectedRouteUnavailable');
    const explanations = reasons.filter(reason => MODEL_GROUP_SKIP_REASONS.has(reason))
      .map(reason => translate(`modelGroups.why.${reason}`));
    return [summary, ...explanations].join(' ');
  } catch {
    return null;
  }
}

export function parseSubscriptionResetAtMs(text?: string, now = Date.now()): number | undefined {
  if (!text) return undefined;
  const reset = Number(/(?:^|\n)resetAtMs=(\d{1,16})(?:\n|$)/.exec(text)?.[1]);
  if (!Number.isSafeInteger(reset) || reset <= now || reset > 8.64e15) return undefined;
  return reset;
}

export function formatSubscriptionResetTime(resetAtMs: number, locale?: string): string {
  return new Intl.DateTimeFormat(locale?.replace(/-x-lzh$/, ''), {
    dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date(resetAtMs));
}

function subscriptionRetryTime(fallback: string, locale?: string): string | undefined {
  const reset = parseSubscriptionResetAtMs(fallback);
  if (reset === undefined) return undefined;
  return formatSubscriptionResetTime(reset, locale);
}

export function isAmbiguousLegacySubscriptionError(message: string): boolean {
  return /(?:^|: Error: )(?:\[IPC_ERROR\]\s*)?(?:LAZY_CREATE_FAILED:\s*)?The task subscription account requires login or quota reset$/.test(message);
}

export type PluginPoolRejection = 'login' | 'verification' | 'quota' | 'cooling';

export function pluginPoolUnavailableMessage(reason: PluginPoolRejection, resetAtMs?: number): string {
  return `[PLUGIN_ENGINE_POOL_UNAVAILABLE] ${reason}`
    + (resetAtMs !== undefined ? `\nresetAtMs=${resetAtMs}` : '')
    + '\nCause: Error: No subscription account is available';
}

export function providerGroupCoolingModel(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 512 || /[\p{C}\p{Zl}\p{Zp}{}]/u.test(value)) return undefined;
  const model = value.trim();
  return model && redactSensitiveText(model) === model ? model : undefined;
}

const CLAUDE_AUTH_FAILURE_LEAD_RE = /^Failed to authenticate\.\s+(?=API Error\b)/;

export function localizeSubscriptionAccountError(
  message: string,
  translate: (key: string, options?: { resetAt: string; model?: string }) => string,
  locale?: string,
): string | null {
  const parsed = parseAgentErrorCode(message)
    ?? parseAgentErrorCode(unwrapUpstreamErrorBody(message.trim().replace(CLAUDE_AUTH_FAILURE_LEAD_RE, '')));
  switch (parsed?.code) {
    case 'REMOTE_AGENT_GROUP_COOLING': {
      const model = providerGroupCoolingModel(/(?:^|\n)model=([^\r\n]{1,512})(?:\n|$)/.exec(parsed.fallback)?.[1]);
      const resetAt = subscriptionRetryTime(parsed.fallback, locale);
      if (model && resetAt) {
        return translate('chat.subscriptionAccountError.providerGroupModelCoolingUntil', { resetAt, model })
          .replaceAll('{{model}}', () => model);
      }
      if (model) {
        return translate(
          'chat.subscriptionAccountError.providerGroupModelCooling',
          { resetAt: '', model },
        ).replaceAll('{{model}}', () => model);
      }
      if (resetAt) {
        return translate('chat.subscriptionAccountError.providerGroupCoolingUntil', { resetAt });
      }
      return translate('chat.subscriptionAccountError.providerGroupCooling');
    }
    case 'PLUGIN_ENGINE_POOL_UNAVAILABLE': {
      const reason = parsed.fallback.split('\n', 1)[0];
      if (reason === 'login') return translate('chat.subscriptionAccountError.loginRequired');
      if (reason === 'verification') return translate('chat.subscriptionAccountError.poolVerification');
      if (reason === 'quota' || reason === 'cooling') {
        const guidance = translate(reason === 'quota' ? 'chat.subscriptionAccountError.poolModelLimited' : 'chat.subscriptionAccountError.poolCooling');
        const resetAt = subscriptionRetryTime(parsed.fallback, locale);
        return resetAt ? guidance + ' ' + translate('chat.subscriptionAccountError.poolRetryUntil', { resetAt }) : guidance;
      }
      return translate('chat.subscriptionAccountError.poolUnavailable');
    }
    case 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED': return translate('chat.subscriptionAccountError.loginRequired');
    case 'SUBSCRIPTION_ACCOUNT_SIGNING_IN': return translate('chat.subscriptionAccountError.signingIn');
    case 'CODEX_ACCOUNT_SERVICE_UNREACHABLE': return translate('chat.subscriptionAccountError.unreachable');
    case 'CODEX_ACCOUNT_READ_RETRY': {
      const at = Number(/^retryAtMs=(\d{1,16})$/.exec(parsed.fallback)?.[1]);
      if (!Number.isFinite(at) || at > 8.64e15) return translate('chat.subscriptionAccountError.unreachable');
      const resetAt = new Intl.DateTimeFormat(locale?.replace(/-x-lzh$/, ''), { timeStyle: 'medium' }).format(at);
      return translate('chat.subscriptionAccountError.rechecking', { resetAt });
    }
    case 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE': {
      const detail = parsed.fallback.trim();
      if (/^the assigned provider group member is paused and no replacement is available$/i.test(detail)) {
        return translate('chat.subscriptionAccountError.providerGroupMemberPaused');
      }
      if (/^the assigned provider group member was removed from the group and no replacement is available$/i.test(detail)) {
        return translate('chat.subscriptionAccountError.providerGroupMemberRemoved');
      }
      if (/^the assigned provider group member is paused or no longer available$/i.test(detail)) {
        return translate('chat.subscriptionAccountError.providerGroupMemberUnavailable');
      }
      return translate('chat.subscriptionAccountError.unavailable');
    }
    case 'SUBSCRIPTION_ACCOUNT_LIMITED': {
      const resetAt = subscriptionRetryTime(parsed.fallback, locale);
      return resetAt ? translate('chat.subscriptionAccountError.limitedUntil', { resetAt })
        : translate('chat.subscriptionAccountError.limited');
    }
    case 'SUBSCRIPTION_POOL_MODEL_LIMITED': {
      const guidance = [translate('chat.subscriptionAccountError.poolModelLimited')];
      const resetAt = subscriptionRetryTime(parsed.fallback, locale);
      if (resetAt) guidance.push(translate('chat.subscriptionAccountError.poolRetryUntil', { resetAt }));
      if (parsed.fallback.split('\n').includes('otherAccountSignedOut=true'))
        guidance.push(translate('chat.subscriptionAccountError.poolOtherSignedOut'));
      return guidance.join(' ');
    }
  }
  if (/(?:^|: Error: )(?:\[IPC_ERROR\]\s*)?(?:(?:LAZY_CREATE_FAILED|REHYDRATE_FAILED):\s*)?No subscription account is available$/.test(message))
    return translate('chat.subscriptionAccountError.poolUnavailable');
  if (isAmbiguousLegacySubscriptionError(message))
    return translate('chat.subscriptionAccountError.legacy');
  if (isAcpSignInRequiredStartupError(message)) return translate('chat.subscriptionAccountError.loginRequired');
  return null;
}

const CODEX_TRAILER_PREFIXES = [
  ', url: ',
  ', cf-ray: ',
  ', request id: ',
  ', auth error: ',
  ', auth error code: ',
];

export function stripCodexHttpDiagnosticTrailer(body: string): string {
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '"') {
      let j = i + 1;
      let closed = false;
      while (j < body.length) {
        const c = body[j];
        if (c === '\\') {
          if (j + 1 >= body.length || body[j + 1] === '\n' || body[j + 1] === '\r') break;
          j += 2;
          continue;
        }
        if (c === '"') {
          i = j;
          closed = true;
          break;
        }
        j += 1;
      }
      if (!closed) return body;
    } else if (ch === ',' && CODEX_TRAILER_PREFIXES.some((prefix) => body.startsWith(prefix, i))) {
      return body.slice(0, i);
    }
  }
  return body;
}
