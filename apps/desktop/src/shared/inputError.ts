export const PI_IMAGE_INPUT_UNSUPPORTED_CODE = 'PI_IMAGE_INPUT_UNSUPPORTED';
export const PI_IMAGE_INPUT_UNSUPPORTED_MARKER = `[${PI_IMAGE_INPUT_UNSUPPORTED_CODE}]`;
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

export function createModelImageInputUnsupportedError(): Error & { code: typeof MODEL_IMAGE_INPUT_UNSUPPORTED_CODE } {
  return Object.assign(
    new Error(
      `${MODEL_IMAGE_INPUT_UNSUPPORTED_MARKER} Image input is not enabled for the current model. ` +
        'Switch to an image-capable model, or enable image input for this model in settings and retry.',
    ),
    { code: MODEL_IMAGE_INPUT_UNSUPPORTED_CODE as typeof MODEL_IMAGE_INPUT_UNSUPPORTED_CODE },
  );
}

export function isPiPromptRpcTimeoutError(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const rec = data as { message?: unknown; sdkError?: unknown };
  return [rec.message, rec.sdkError].some(
    value => typeof value === 'string' && /pi rpc timeout after \d+ms: prompt\b/i.test(value),
  );
}

export function isAcpCorruptMediaError(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const { reason, message } = data as { reason?: unknown; message?: unknown };
  return (reason == null || reason === 'acp-request-failed') && typeof message === 'string' &&
    message.trim() === 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Unable to process input: the file or media data is empty, corrupted, or malformed.';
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
