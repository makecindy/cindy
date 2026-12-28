export const UPSTREAM_STREAM_INTERRUPTED_REASON = 'upstream-stream-interrupted';

const STREAM_INTERRUPTED_RE =
  /Response API in-stream error|^\s*(?:stream disconnected before completion:\s*stream closed before response\.completed|The request failed during streaming\.?)\s*$/i;

const CLAUDE_STREAM_INTERRUPTED_RE =
  /^\s*API Error: (?:Server error|Connection closed) mid-response\.(?: The response above may be incomplete\.)?\s*$/i;

export function isStreamInterruptedErrorMessage(message: string, reason?: string | null): boolean {
  if (reason === UPSTREAM_STREAM_INTERRUPTED_REASON) return true;
  return STREAM_INTERRUPTED_RE.test(message) || CLAUDE_STREAM_INTERRUPTED_RE.test(message);
}

const OPENAI_API_ERROR_PREFIX = /^(?:Azure )?OpenAI API error \(\d+\):\s*/i;
const LITELLM_ERROR_PREFIX = /^litellm\.\w+Error:\s*/;
const VENDOR_JSON_EXCEPTION_RE = /^([A-Za-z][\w.]*)\s*-\s*(\{[\s\S]*\})$/;
const MAX_UNWRAP_DEPTH = 12;

function isLiteLlmEnvelope(text: string): boolean {
  return LITELLM_ERROR_PREFIX.test(text) || /^litellm\./i.test(text);
}

function unwrapLiteLlmInner(text: string): string {
  const stripped = text.replace(LITELLM_ERROR_PREFIX, '').trim();
  return stripped.length > 0 ? stripped : text;
}

const STRUCTURED_ENVELOPE_PREFIX_RE = /(?:[:·-]|\b[45]\d{2}[)\]]?)$/;

function isStructuredEnvelopePrefix(prefix: string): boolean {
  return !prefix || STRUCTURED_ENVELOPE_PREFIX_RE.test(prefix);
}

function embeddedErrorObject(text: string): unknown {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  const prefix = text.slice(0, start).trimEnd();
  if (!isStructuredEnvelopePrefix(prefix)) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

function extractErrorMessage(value: unknown, depth = 0): string | null {
  if (depth > MAX_UNWRAP_DEPTH || value == null) return null;
  if (typeof value === 'string') {
    const text = value.trim();
    const nested = embeddedErrorObject(text);
    if (nested) {
      const explanation = extractErrorMessage(nested, depth + 1);
      if (explanation) return explanation;
    }
    return text || null;
  }
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj.user_message === 'string' && obj.user_message.trim())
    return obj.user_message.trim();
  const nestedError =
    typeof obj.error === 'object' ? extractErrorMessage(obj.error, depth + 1) : null;
  return (
    nestedError ??
    extractErrorMessage(obj.message, depth + 1) ??
    extractErrorMessage(obj.detail, depth + 1) ??
    (typeof obj.error === 'string' ? extractErrorMessage(obj.error, depth + 1) : null)
  );
}

function embeddedErrorArray(text: string): unknown[] | null {
  const objectStart = text.indexOf('{');
  if (objectStart < 0) return null;
  const prefix = text.slice(0, objectStart).trimEnd();
  if (!prefix.endsWith('[')) return null;
  const start = prefix.length - 1;
  if (!isStructuredEnvelopePrefix(prefix.slice(0, start).trimEnd())) return null;
  const end = text.lastIndexOf(']');
  if (end <= objectStart) return null;
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function structuredProviderErrorMessage(raw: string): string | null {
  return raw.length > 64_000 ? null : extractErrorMessage(embeddedErrorObject(raw));
}

function hasEmbeddedErrorArrayDetails(raw: string): boolean {
  if (raw.length > 64_000) return false;
  const items = embeddedErrorArray(raw);
  return (
    items !== null &&
    items.some(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        !Array.isArray(item) &&
        extractErrorMessage(item) !== null,
    )
  );
}

export function hasProviderErrorDetails(raw: string): boolean {
  return structuredProviderErrorMessage(raw) !== null || hasEmbeddedErrorArrayDetails(raw);
}

function hasMisleadingSafetyPluginOutputBlockWording(raw: string): boolean {
  if (raw.length > 64_000 || !raw.includes('"safety_violation"')) return false;
  const parsed = embeddedErrorObject(raw) as {
    error?: { code?: unknown; message?: unknown };
  } | null;
  const error = parsed?.error;
  return (
    error?.code === 'safety_violation' &&
    typeof error.message === 'string' &&
    /\bplugin\b[\s\S]*\bblocked the output stream\b/i.test(error.message)
  );
}

export function providerErrorExplanation(raw: string): string | null {
  if (hasMisleadingSafetyPluginOutputBlockWording(raw)) return null;
  const message = structuredProviderErrorMessage(raw);
  if (!message || message.length > 1500 || /(?:^\s*[\[{]|\n\s*at\s)/.test(message)) return null;
  return message;
}

function peelVendorJsonPayload(text: string): string {
  const match = text.match(VENDOR_JSON_EXCEPTION_RE);
  if (!match) return text;
  try {
    const inner = extractErrorMessage(JSON.parse(match[2]));
    return inner && inner.length > 0 ? inner : text;
  } catch {
    return text;
  }
}

export function unwrapProviderErrorDisplay(message: string): string {
  const text = message.trim();
  const prefixMatch = text.match(OPENAI_API_ERROR_PREFIX);
  if (!prefixMatch) {
    return peelVendorJsonPayload(text.length > 0 ? text : message);
  }

  const rest = text.slice(prefixMatch[0].length).trim();
  if (rest.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(rest);
      if (
        parsed &&
        typeof parsed === 'object' &&
        'message' in parsed &&
        typeof (parsed as { message: unknown }).message === 'string'
      ) {
        const inner = (parsed as { message: string }).message.trim();
        if (inner.length > 0 && isLiteLlmEnvelope(inner)) {
          return peelVendorJsonPayload(unwrapLiteLlmInner(inner));
        }
      }
    } catch {
    }
  }

  if (isLiteLlmEnvelope(rest)) return peelVendorJsonPayload(unwrapLiteLlmInner(rest));
  return message;
}
