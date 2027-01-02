export const PI_IMAGE_INPUT_UNSUPPORTED_CODE = 'PI_IMAGE_INPUT_UNSUPPORTED';
export const PI_IMAGE_INPUT_UNSUPPORTED_MARKER = `[${PI_IMAGE_INPUT_UNSUPPORTED_CODE}]`;
export const PI_IMAGE_CAPABILITY_REFRESH_FAILED_CODE = 'PI_IMAGE_CAPABILITY_REFRESH_FAILED';
export const PI_IMAGE_CAPABILITY_REFRESH_FAILED_MARKER = `[${PI_IMAGE_CAPABILITY_REFRESH_FAILED_CODE}]`;
export const MODEL_IMAGE_INPUT_UNSUPPORTED_CODE = 'MODEL_IMAGE_INPUT_UNSUPPORTED';
export const MODEL_IMAGE_INPUT_UNSUPPORTED_MARKER = `[${MODEL_IMAGE_INPUT_UNSUPPORTED_CODE}]`;

function readErrorCode(value: unknown): unknown {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as { code?: unknown }).code
    : null;
}

export function isPiImageInputUnsupportedError(value: unknown): boolean {
  const message = value instanceof Error ? value.message : String(value ?? '');
  const code = readErrorCode(value);
  return (
    code === PI_IMAGE_INPUT_UNSUPPORTED_CODE || message.includes(PI_IMAGE_INPUT_UNSUPPORTED_MARKER)
  );
}

export function isPiImageCapabilityRefreshFailedError(value: unknown): boolean {
  const message = value instanceof Error ? value.message : String(value ?? '');
  const code = readErrorCode(value);
  return (
    code === PI_IMAGE_CAPABILITY_REFRESH_FAILED_CODE ||
    message.includes(PI_IMAGE_CAPABILITY_REFRESH_FAILED_MARKER)
  );
}

export function isModelImageInputUnsupportedError(value: unknown): boolean {
  const message = value instanceof Error ? value.message : String(value ?? '');
  const code = readErrorCode(value);
  return (
    code === MODEL_IMAGE_INPUT_UNSUPPORTED_CODE || message.includes(MODEL_IMAGE_INPUT_UNSUPPORTED_MARKER)
  );
}

export function isImageInputUnsupportedError(value: unknown): boolean {
  return isPiImageInputUnsupportedError(value) || isModelImageInputUnsupportedError(value);
}

const INVALID_ENCRYPTED_CONTENT_RE =
  /invalid_encrypted_content|invalid-argument[\s\S]{0,160}encrypted_content|could not decrypt(?: the provided)? encrypted_content|encrypted content(?: for item [^\r\n]{1,128})? could not be (?:decrypted|verified|parsed)/i;

export function isInvalidEncryptedContentError(value: unknown): boolean {
  const message = value instanceof Error ? value.message : String(value ?? '');
  return readErrorCode(value) === 'invalid_encrypted_content' || INVALID_ENCRYPTED_CONTENT_RE.test(message);
}

export function createModelImageInputUnsupportedError(): Error & { code: typeof MODEL_IMAGE_INPUT_UNSUPPORTED_CODE } {
  return Object.assign(
    new Error(
      `${MODEL_IMAGE_INPUT_UNSUPPORTED_MARKER} Image input is not enabled for the current model. ` +
        'Switch to an image-capable model, or enable image input for this model in settings and retry.',
    ),
    { code: MODEL_IMAGE_INPUT_UNSUPPORTED_CODE as typeof MODEL_IMAGE_INPUT_UNSUPPORTED_CODE },
  );
}

export const ACP_TOOL_FREE_TURN_UNSUPPORTED_MESSAGE = 'The ACP engine cannot enforce a tool-free turn.';

export function isAcpToolFreeTurnUnsupportedError(value: unknown): boolean {
  const record = value && typeof value === 'object' ? value as { message?: unknown; sdkError?: unknown } : null;
  const message = value instanceof Error ? value.message : String(value ?? '');
  return message.includes(ACP_TOOL_FREE_TURN_UNSUPPORTED_MESSAGE)
    || (typeof record?.message === 'string' && record.message.includes(ACP_TOOL_FREE_TURN_UNSUPPORTED_MESSAGE))
    || (typeof record?.sdkError === 'string' && record.sdkError.includes(ACP_TOOL_FREE_TURN_UNSUPPORTED_MESSAGE));
}

export function isAcpInlineMediaLimit(message: unknown, reason?: unknown): boolean {
  if (reason && reason !== 'acp-request-failed') return false;
  return typeof message === 'string'
    && /^ACP session\/prompt failed \(-32603\):.*\brequest inline media budget exceeded\b/is.test(message);
}

export function isPiPromptRpcTimeoutError(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const rec = data as { message?: unknown; sdkError?: unknown };
  return [rec.message, rec.sdkError].some(
    value => typeof value === 'string' && /pi rpc timeout after \d+ms: prompt\b/i.test(value),
  );
}

export function isClaudeInvalidImageError(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const rec = data as { message?: unknown; sdkError?: unknown; errorStatus?: unknown };
  return [rec.message, rec.sdkError].some(value =>
    typeof value === 'string' &&
    (rec.errorStatus === 400 || /^API Error: 400\b/.test(value)) &&
    /\bThe image data you provided does not represent a valid image\b/i.test(value),
  );
}
