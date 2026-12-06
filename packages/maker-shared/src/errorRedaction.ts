export { parseGeminiInputRateLimit } from './geminiInputRateLimit.js';

export const REMOTE_COMPACT_ENCRYPTED_CONTENT_REASON = 'remote-compact-encrypted-content';
export const PROVIDER_SAFETY_REFUSAL_REASON = 'provider-safety-refusal';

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
  /^(?:(?:Azure\s+)?OpenAI\s+API\s+error|Anthropic\s+API\s+error|(?:Google|Gemini|Vertex\s+AI|Bedrock|DashScope)\s+API\s+error|\[?(?:GoogleGenerativeAI|VertexAI)\s+Error\]?|API\s+Error|Error(?=\s*:)|SDK\s+API\s+request\s+failed|SDK\s+error|Request\s+rejected|stream\s+disconnected\s+before\s+completion|(?:unexpected\s+status|HTTP(?:\s+status)?)\s*(?::\s*)?\d{3}(?:\s+[A-Za-z][A-Za-z -]{0,32})?|litellm\.\w+Error|\d{3})(?:\s*(?:\(\s*\d{3}\s*\)|\d{3}))?(?:\s*[:·—-])?/i;

const UPSTREAM_STATUS_SUFFIX_BODY_RE =
  /^\((?:HTTP\s+\d{3}(?:,\s*retry\s+\d+\/\d+)?|connection\s+error(?:,\s*retry\s+\d+\/\d+)?)\)$/i;

const ANCHORED_UPSTREAM_SAFETY_TEXT_RE =
  /^(?:(?:(?:claude|opus|sonnet|haiku)\b[^'\r\n]{0,40}|our|the\s+model(?:'s)?)\s*(?:'s|’s)?\s+safeguards?\s+(?:flagged|blocked|stopped)\s+this\s+(?:message|request|response)(?:\b|$)|this request was blocked as it seems to violate anthropic(?:'s|’s)? terms of service(?:\b|$)|the model provider blocked this response under its safety policy\.?$|this request was flagged for (?:possible|potential) (?:cybersecurity|cbrn|biological|biosecurity|safety) risk(?:\b|$)|output blocked by content filtering policy(?:\b|$)|(?:invalid prompt:\s*)?(?:your prompt|your request|this request|the response|the output) (?:was )?(?:rejected as a result of our safety system|blocked by our safety system|flagged as potentially violating our usage polic(?:y|ies)|violates our usage polic(?:y|ies)|filtered due to the prompt triggering azure openai(?:'s|’s)? content management policy)(?:\b|$)|invalid prompt:\s*we(?:'ve|’ve| have) limited access to this content for safety reasons(?:\b|$)|openai(?:'s|’s)? safety system (?:has )?blocked the output stream\b[^\r\n]*\bsafety_violation\b|\[?(?:content_policy_violation|moderation_blocked|cyber_policy_violation|misalignment_policy_violation|responsibleaipolicyviolation|datainspectionfailed|sensitivecontentdetected|reasoning_extraction)\]?(?:\s*[:—.-]|$)|(?:the )?(?:response|candidate|prompt|request|output) was blocked (?:due to|by) (?:FinishReason\.)?(?:safety|prohibited[_ ]content|blocklist|spii|image[_ ]safety|image[_ ]prohibited[_ ]content|model[_ ]armor|jailbreak|safety filters?|safety settings?|content filtering|a guardrail)(?:\b|$)|(?:your )?(?:input|output|request|response) was blocked by a guardrail(?:\b|$)|FinishReason\.(?:SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|IMAGE_SAFETY|IMAGE_PROHIBITED_CONTENT|MODEL_ARMOR)(?:\b|$)|content exists risk(?:\b|$)|(?:input|output) data may contain inappropriate content(?:\b|$)|the request was rejected because it was considered high risk(?:\b|$)|the (?:request failed|response was blocked) because the (?:input|output) text may contain sensitive information(?:\b|$)|系统检测到输入或生成内容可能包含不安全或敏感内容)/i;

export const TLS_CERTIFICATE_ERROR_REASON = 'tls-certificate-error';

/** Node TLS certificate validation codes (https://nodejs.org/api/tls.html).
 * Exclude protocol/cipher errors and OUT_OF_MEM, which is a resource failure. */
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

function normalizeRefusalCategory(raw: unknown): string | undefined {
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

/**
 * Extracts a bounded, non-secret refusal category identifier (such as `reasoning_extraction`,
 * `cyber`, `prohibited_content`, or `content_policy_violation`) from a provider safety refusal
 * payload or message when present.
 */
export function extractProviderSafetyRefusalCategory(message: string): string | undefined {
  if (!message) return undefined;
  const sample = message.length > 64_000 ? message.slice(0, 64_000) : message;
  return extractSafetyRefusalCategoryFromValue(sample, 0);
}

/**
 * A plugin engine's Google account must be verified before it can run (Antigravity's
 * "⚠ Verification Required"). Persisted and remote rows carry only this reason and message,
 * so clients show verification guidance instead of the generic "sign in again" copy.
 */
export const ACP_ACCOUNT_VERIFICATION_REQUIRED_MESSAGE = 'Google account verification is required.';

export function isAcpAccountVerificationRequiredError(message: string, reason?: unknown): boolean {
  return reason === 'acp-auth-required' && /^Google account verification is (?:still )?required\.$/.test(message.trim());
}

/**
 * A plugin engine's Google account has no license for the product (Antigravity's
 * "⚠ You do not have a valid license of this product. … (#3501)" reply). Persisted and remote rows
 * carry only this reason and message, so clients explain the license instead of a bare sign-in prompt.
 */
export const ACP_ACCOUNT_LICENSE_REQUIRED_MESSAGE = 'The Google account has no valid license for this product.';

export function isAcpAccountLicenseRequiredError(message: string, reason?: unknown): boolean {
  return reason === 'acp-auth-required' && message.trim() === ACP_ACCOUNT_LICENSE_REQUIRED_MESSAGE;
}

/** A local enterprise relay lost authority. Never classify it as a retryable ACP crash. */
export const ACP_BYOK_MODEL_RELAY_REVOKED_REASON = 'acp-byok-model-relay-revoked';
export const ACP_BYOK_MODEL_RELAY_REVOKED_MESSAGE =
  'Authorization to use enterprise BYOK models is no longer valid. Check that you still have access before starting a new task.';

/** Fixed Host-produced message; keep the existing continuation reason across clients and stored rows. */
export const ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE =
  'The engine plugin was stopped for an update. Continue in this task after the plugin restarts.';

export function isAcpPluginUpdateInterruption(message: string, reason?: unknown): boolean {
  if (reason === 'acp-agent-exited') return message === ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE;
  // Startup failures retain the host's pre-dispatch classification and queue recovery.
  // Its live projection may omit reason, but always includes this exact host envelope.
  const startup = /^(LAZY_CREATE_FAILED|REHYDRATE_FAILED): (.*)$/.exec(message);
  if (startup) {
    return (reason == null || reason === startup[1]) && startup[2] === ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE;
  }
  return (reason === 'LAZY_CREATE_FAILED' || reason === 'REHYDRATE_FAILED')
    && message === ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE;
}

/**
 * A plugin engine refused to open or resume a session until its account signs in (ACP auth-required
 * on `session/new` / `session/load`). The startup path carries only this message (wrapped in
 * `LAZY_CREATE_FAILED:` and similar), no reason, so clients match the fixed text.
 */
export const ACP_SIGN_IN_REQUIRED_MESSAGE = 'The agent needs you to sign in before it can start a session';

export function isAcpSignInRequiredStartupError(message: string): boolean {
  return message.trimEnd().endsWith(ACP_SIGN_IN_REQUIRED_MESSAGE);
}

/**
 * High-precision detection for upstream model provider safety / policy blocks.
 * Requires either the stable translator reason, a structured provider JSON error
 * envelope, or an anchored upstream refusal message (after known API/SDK wrappers),
 * so ordinary chat quotes and local plugin/tool/hook errors referencing keywords
 * like `safety_violation` or `"This request was flagged..."` are never misclassified.
 */
export function isProviderSafetyRefusalError(message: string, reason?: unknown): boolean {
  if (reason === PROVIDER_SAFETY_REFUSAL_REASON) return true;
  if (!message) return false;
  const sample = message.length > 64_000 ? message.slice(0, 64_000) : message;
  return isParsedSafetyEnvelope(sample, 0);
}

/**
 * Raw failures require explicit ciphertext evidence. For persisted UI errors,
 * the old overflow reason plus the exact bare wrapper recovers details that an
 * older translator discarded. Concrete error details must keep their meaning.
 */
export function isRemoteCompactEncryptedContentError(message: string, reason?: unknown): boolean {
  if (reason === REMOTE_COMPACT_ENCRYPTED_CONTENT_REASON || /\bCINDY_ENCRYPTED_COMPACTION_INCOMPATIBLE\b/.test(message)) return true;
  return (/remote compact/i.test(message) && /invalid_encrypted_content/i.test(message))
    || (reason === 'context-overflow' && /^Error running remote compact task$/i.test(message.trim()));
}

/**
 * Remove credentials and credential-like values from user-visible or persisted
 * error text while keeping the surrounding diagnostic context.
 */
export function redactSensitiveText(input: string): string {
  if (!input) return input;

  // Authorization values may use non-Bearer schemes (for example
  // `Basic <base64>`). Scan these fields directly so an attacker cannot make
  // a regex retry an unbounded value match at many `authorization(` offsets.
  let output = redactCredentialHeaderFields(input);

  // `token` is intentionally conservative here: error payloads frequently
  // carry credentials under this generic name. This may redact non-secret
  // cursors, but avoids leaking an unknown token-shaped credential. `key` is
  // included for opaque custom-provider keys and OAuth client secrets that do
  // not use a known prefix.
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
  // Gateway principals (`aigw:...`) are stable per-user identifiers; quota and
  // routing errors embed them verbatim. Strip the whole value so persisted or
  // displayed errors cannot leak an internal user id. The negative lookahead
  // keeps this idempotent: without it a second pass matches `aigw:[REDACTED`
  // (`]` is in the excluded set) and grows the placeholder to `[REDACTED]]`.
  output = output.replace(/\baigw:(?!\[REDACTED\])[^\s"'`,;)\]}]+/gi, 'aigw:[REDACTED]');
  return output;
}

/**
 * Recursively apply `redactSensitiveText` to every string leaf of an unknown
 * structure, preserving keys and shape.
 *
 * Why this exists: error rows are persisted as `{ message, reason?, sdkError?,
 * toolLoop?, providerId? }` but only `message` / `sdkError` pass through
 * `redactSensitiveText` on the write path — `reason` is stored verbatim. Any
 * exit that hands error rows to another process or device must therefore
 * redact on the way out, otherwise raw operator-visible strings can leave the
 * controlled device.
 *
 * Non-string leaves (number / boolean / null / undefined) are returned as-is;
 * the intent is masking, not coercion. Input is expected to come from
 * JSON.parse, so reference cycles are not handled.
 */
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
  errorStatus?: 400 | 401 | 402 | 403 | 404 | 429 | 529;
  usageLimit: boolean;
}

const BILLING_CODES = [
  'credit_balance_exhausted',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
  'insufficient_quota',
] as const;
export type ProviderBillingCode = typeof BILLING_CODES[number] | 'payment_required';
const billingCodes: ReadonlySet<string> = new Set(BILLING_CODES);
type ProviderAccountLimitCode = ProviderBillingCode | 'rate_limit_exceeded';

/** Only return an allowlisted code. Native harnesses can prefix a JSON error with
 * status/text, so the wrapped form accepts explicit code/type fields too. */
export function readProviderAccountLimitCode(status: number | undefined, body: string): ProviderAccountLimitCode | undefined {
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
    code = /(?:^|[\s,{])"code"\s*:\s*"([a-z_]+)"/.exec(body)?.[1];
    type = /(?:^|[\s,{])"type"\s*:\s*"([a-z_]+)"/.exec(body)?.[1];
  }
  if (typeof code === 'string' && billingCodes.has(code)) return code as ProviderBillingCode;
  // The upstream code wins over an inconsistent legacy type.
  if (code === 'rate_limit_exceeded') return code;
  return type === 'insufficient_quota' ? 'insufficient_quota' : undefined;
}

export function readProviderBillingCode(status: number | undefined, body: string): ProviderBillingCode | undefined {
  const code = readProviderAccountLimitCode(status, body);
  return code === 'rate_limit_exceeded' ? undefined : code;
}

const DETERMINISTIC_USAGE_EXHAUSTION_PATTERNS = [
  // #8705: LiteLLM may retain only the structured error type in the message.
  /\binsufficient_balance_error\b/i,
  /\binsufficient[-_ ]?quota\b/i,
  /\binsufficient.{0,12}\b(?:balance|credit|funds)\b/i,
  /\bquota\b.{0,24}\b(?:exhausted|exceeded|reached)\b/i,
  /\b(?:exhausted|exceeded|reached)\b.{0,24}\bquota\b/i,
  /\busage\s+limit\b/i,
  /\b(?:exceeded[-_]?budget|budget[-_]?exceeded)\b/i,
  /\b(?:account|session|usage)\s+budget\b.{0,16}\b(?:exhausted|exceeded)\b/i,
  /\b(?:exhausted|exceeded)\b.{0,16}\b(?:account|session|usage)\s+budget\b/i,
  // ChatGPT workspace member spend cap (Codex): "You hit your spend cap set by the
  // owner of your workspace". The owner must raise it; waiting does not help.
  /\bspend(?:ing)?[-_ ]?cap\b/i,
  /余额不足|欠费/i,
];

/**
 * Match only explicit account/quota/budget exhaustion text whose recovery
 * requires more capacity or a reset. Unlike `usageLimit` below, this strict
 * signal deliberately excludes transient rate limiting (`429`, `Too Many
 * Requests`, `rate limit`) and retry-budget exhaustion.
 */
export function matchesDeterministicUsageExhaustionText(input: string): boolean {
  return DETERMINISTIC_USAGE_EXHAUSTION_PATTERNS.some((pattern) => pattern.test(input));
}

const ACCOUNT_USAGE_LIMIT_REACHED_PATTERNS = [
  // Claude: "You've hit your session limit · resets 1:20am (TZ)"; ChatGPT: "You've hit
  // your usage limit"; Pi: "You have hit your ChatGPT usage limit (plus plan)".
  /\byou(?:(?:'|’)ve|\s+have)\s+hit\s+your\s+(?:(?:(?:claude\s+)?session|(?:chatgpt\s+)?usage|daily|weekly|monthly|\d+-hour)\s+)?limit\b/i,
  // "Usage limit reached. Try again in 1h." / `usage_limit_reached` / `usageLimitExceeded`
  // / ACP fallback: "The plugin engine account has reached its usage limit."
  /\busage[\s_-]?limit[\s_-]?(?:reached|exceeded)\b/i,
  /\bhas\s+reached\s+its\s+usage\s+limit\b/i,
  // Antigravity & plugin engines: "Individual quota reached. ... Resets in 2h13m2s.",
  // "Third-party quota reached. ... Resets in 4h7m52s.",
  // "You have exhausted your quota", "subscription/model/daily/weekly/third-party quota reached/exhausted/exceeded".
  /\b(?:individual|third[- ]?party|subscription|model|daily|weekly|monthly)\s+quota\s+(?:reached|exhausted|exceeded)\b/i,
  /\byou\s+have\s+exhausted\s+your\s+quota\b/i,
];

/** Explicit HTTP 402 / Payment Required wording (requiring status context so plain numbers like "line 402" never match). */
const EXPLICIT_PAYMENT_REQUIRED_PATTERN =
  /\bpayment\s+required\b|(?:\b(?:http|status|code|error)\b[^0-9a-z]{0,10}402\b|\(\s*402\s*\)|\b402\s+payment\s+required\b|(?:^|[\r\n])\s*402\s*:)/i;

export function hasExplicitPaymentRequiredText(input: string): boolean {
  return Boolean(input) && EXPLICIT_PAYMENT_REQUIRED_PATTERN.test(input);
}

/** Balance, budget, payment (HTTP 402) and spend caps need a top-up or an owner, not a reset. */
const USAGE_LIMIT_NOT_PERIODIC_PATTERN =
  /\binsufficient|budget|\bspend(?:ing)?[-_ ]?cap\b|\bbilling|\bcredit(?:s| balance)?\s+(?:depleted|exhausted|too low)\b|余额不足|欠费/i;

/**
 * UI-only: the upstream text plainly says the account used up its periodic
 * allowance. Desktop and Mobile use it to replace the generic "reply failed"
 * summary with a readable one. It never decides waiting or auto-continue, and
 * excludes transient rate limiting (`429`, `rate limit`) and balance/payment depletion.
 */
export function isAccountUsageLimitReachedText(input: string): boolean {
  if (!input || USAGE_LIMIT_NOT_PERIODIC_PATTERN.test(input) || EXPLICIT_PAYMENT_REQUIRED_PATTERN.test(input)) {
    return false;
  }
  if (readProviderBillingCode(undefined, input)) return false;
  return ACCOUNT_USAGE_LIMIT_REACHED_PATTERNS.some((pattern) => pattern.test(input));
}

/**
 * Preserve explicit, non-secret routing signals before the surrounding error
 * text is redacted. Requiring a field/phrase boundary avoids interpreting
 * status-like fragments inside opaque credentials such as `tok-401-x`.
 */
export function extractNonSecretErrorSignals(input: string): NonSecretErrorSignals {
  const statusMatch =
    // Claude may report a terminal 400 only in this prefix. Keep it so
    // timeout or capacity wording in the body cannot authorize a replay.
    /^\s*API Error:\s*(400)(?=$|[\s:{])/i.exec(input)
    // Pi's OpenAI SDK puts the authentication status before the error body.
    ?? /^OpenAI API error \((401)\):/.exec(input)
    ?? /(?:^|[\s,{;(])["']?(?:status(?:[-_ ]?code)?|http(?:[-_ ]?status)?|code)["']?\s*(?:[:=]\s*)?["']?(401|402|403|404|429|529)["']?(?=$|[\s,;:}\])])/i.exec(
      input,
    ) ?? /\brequest\s+rejected\s*\(\s*(401|402|403|404|429|529)\s*\)/i.exec(input);
  const usageLimit =
    !isProviderSafetyRefusalError(input) &&
    /(?:^|[\s,{;])(?:rate\s+limit(?:ed|s|ing)?|usage\s+limit(?:ed|s|ing)?|too\s+many\s+requests|quota(?:["']?\s*[:=]\s*["']?|\s+)(?:exhausted|exceeded|reached)|(?:["']?(?:code|type|error|message)["']?\s*[:=]\s*["']?)?(?:rate_limit_exceeded|insufficient_quota|exceeded[-_ ]?budget|budget[-_ ]?exceeded))\b/i.test(
      input,
    );

  // Do not promote an unstructured permission denial into the newly supported
  // provider 403 signal. Callers still preserve an explicit SDK errorStatus.
  const errorStatus = statusMatch
    && !(statusMatch[1] === '403' && /permission denied/i.test(input))
    ? Number(statusMatch[1]) as NonSecretErrorSignals['errorStatus']
    : undefined;
  return {
    ...(errorStatus !== undefined ? { errorStatus } : {}),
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

/**
 * LiteLLM 虚拟 Key 401：请求带的网关 token 不在 VerificationTokenTable。
 * 与 Claude.ai / Codex 订阅 401 不是同一类，不能当成「去重新登录第三方」。
 */
export const GATEWAY_PROXY_TOKEN_INVALID_REASON = 'gateway-proxy-token-invalid';

/** Cindy 内置网关：显式 `xd`，或旧会话未写 provider 的隐式默认来源。 */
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

/** The Lite transport rejects an omitted parallel-tool flag; this is a client request error, not auth. */
export function isResponsesLiteParallelToolCallsError(message: string): boolean {
  return /X-OpenAI-Internal-Codex-Responses-Lite requires `?parallel_tool_calls`? to be false\./i.test(message);
}

/** UI-only recovery offer. A premature close does not establish an encryption failure. */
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
  'PLUGIN_ENGINE_RESUME_UNAVAILABLE',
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

// Presentation aliases for #7356's fixed Host reasons. Match the entire notice,
// never a substring in arbitrary reviewer/provider text. Only the alias enters
// translated copy; the original message remains available in diagnostic details.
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

/** Parse the runtime envelope, including Electron and device-link IPC wrappers.
 * A parsed code is only a translation candidate: unknown REMOTE codes must not
 * promote their upstream fallback text into localized user-facing guidance.
 */
export function parseAgentErrorCode(message: string): { code: string; fallback: string } | null {
  // Host send failures wrap the original startup error in a stable
  // `LAZY_CREATE_FAILED:` envelope. Keep accepting that wrapper here so the
  // renderer can still select the actionable remote-provider guidance instead
  // of collapsing the whole failure to the generic "reply failed" card.
  const match = /(?:^|: Error: )(?:\[IPC_ERROR\]\s*)?(?:(?:LAZY_CREATE_FAILED|REHYDRATE_FAILED):\s*)?\[([A-Z0-9_]+)\]\s*([\s\S]*)$/.exec(message);
  if (!match || (!/^REMOTE_[A-Z_]+$/.test(match[1]) && !AGENT_CHAT_ERROR_CODES.has(match[1]))) {
    return null;
  }
  // Released guest hosts and Pi use INVALID for a specific native-history
  // rejection. Refine only its presentation; keep the wire error and ownership
  // check intact. Other INVALID errors must not suggest a history recovery.
  let code = match[1] === 'REMOTE_AGENT_INVALID'
    && /^this conversation cannot be resumed on this computer\.?$/i.test(match[2].trim())
    ? 'REMOTE_AGENT_RESUME_UNAVAILABLE' : match[1];
  if (code === 'MCP_APPROVAL_AUTO_BLOCKED' && match[2].startsWith(MCP_AUTO_BLOCK_PREFIX)) {
    const reason = MCP_AUTO_BLOCK_REASONS.get(match[2].slice(MCP_AUTO_BLOCK_PREFIX.length).trim());
    if (reason) code = `${code}_${reason}`;
  }
  return { code, fallback: match[2] || message };
}

/**
 * Presentation-only recognition of runHost's guest ownership refusal (#10187).
 * Keep the exact message: other INVALID errors, including Pi's differently
 * capitalized/punctuated refusal, have not established this recovery condition.
 * This never authorizes clearing native ids, moving a task or consuming input.
 */
export function isRemoteAgentResumeRejectedError(message: string): boolean {
  const parsed = parseAgentErrorCode(message);
  return parsed?.code === 'REMOTE_AGENT_RESUME_UNAVAILABLE'
    && parsed.fallback.trim() === 'this conversation cannot be resumed on this computer';
}

/** Resending unchanged content cannot fix these explicit configuration/startup failures. */
export function requiresAgentErrorConfigurationChange(message: string): boolean {
  const code = parseAgentErrorCode(message)?.code;
  return isRemoteAgentResumeRejectedError(message)
    || code === 'REMOTE_LOCAL_ATTACHMENT_UNSUPPORTED'
    || code === 'REMOTE_COMPAT_MODE_UNSUPPORTED'
    || code === 'REMOTE_LOCAL_ONLY_PROVIDER'
    || code === 'REMOTE_CODEX_SOURCE_UNSUPPORTED'
    || code === 'DEVICE_LINK_CONTROL_DISABLED'
    || code === 'REMOTE_AGENT_RESUME_UNAVAILABLE';
}

const UNAVAILABLE_MODEL_GROUP_PREFIX = 'Route unavailable: ';
const MODEL_GROUP_SKIP_REASONS = new Set(['off', 'unavailable', 'limited', 'tight', 'noVision']);

export function formatUnavailableModelGroup(name: string, reasons: string[]): string {
  return UNAVAILABLE_MODEL_GROUP_PREFIX + JSON.stringify({ name, reasons });
}

/** Keep the existing error code for older clients. Only translate reasons the resolver supplied. */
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

/** Extract a validated future Unix-ms reset timestamp from a subscription limit diagnostic. */
export function parseSubscriptionResetAtMs(text?: string, now = Date.now()): number | undefined {
  if (!text) return undefined;
  const reset = Number(/(?:^|\n)resetAtMs=(\d{1,16})(?:\n|$)/.exec(text)?.[1]);
  if (!Number.isSafeInteger(reset) || reset <= now || reset > 8.64e15) return undefined;
  return reset;
}

/** Format a subscription reset timestamp using the user's locale (classical editions fall back to script). */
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

/** Presentation only: startup failures must not be mistaken for a new retry policy.
 * Account identities are intentionally absent from the wire error. Old hosts have
 * only an ambiguous message; never infer a login or limit cause from that text.
 */
export function localizeSubscriptionAccountError(
  message: string,
  translate: (key: string, options?: { resetAt: string }) => string,
  locale?: string,
): string | null {
  const parsed = parseAgentErrorCode(message);
  switch (parsed?.code) {
    case 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED': return translate('chat.subscriptionAccountError.loginRequired');
    case 'SUBSCRIPTION_ACCOUNT_SIGNING_IN': return translate('chat.subscriptionAccountError.signingIn');
    case 'CODEX_ACCOUNT_SERVICE_UNREACHABLE': return translate('chat.subscriptionAccountError.unreachable');
    case 'CODEX_ACCOUNT_READ_RETRY': {
      const at = Number(/^retryAtMs=(\d{1,16})$/.exec(parsed.fallback)?.[1]);
      if (!Number.isFinite(at) || at > 8.64e15) return translate('chat.subscriptionAccountError.unreachable');
      const resetAt = new Intl.DateTimeFormat(locale?.replace(/-x-lzh$/, ''), { timeStyle: 'medium' }).format(at);
      return translate('chat.subscriptionAccountError.rechecking', { resetAt });
    }
    case 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE': return translate('chat.subscriptionAccountError.unavailable');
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
