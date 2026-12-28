export const USER_CONTENT_OBJECT_KEYS = new Set([
  'text',
  'images',
  'files',
  'attachments',
  'quotesEncoded',
  'pastedTextRanges',
  'slashCommandRanges',
  'sessionReferences',
  'agentReferences',
  'replyQuote',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isSerializedUserContentEnvelope(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  if (typeof value.text !== 'string' || !Array.isArray(value.images) || !Array.isArray(value.files)) {
    return false;
  }
  const keys = Object.keys(value);
  return keys.every((key) => USER_CONTENT_OBJECT_KEYS.has(key));
}

export function isStructuredUserContentObject(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0 || !keys.every((key) => USER_CONTENT_OBJECT_KEYS.has(key))) {
    return false;
  }
  return (
    typeof value.text === 'string' ||
    Array.isArray(value.images) ||
    Array.isArray(value.files) ||
    Array.isArray(value.attachments)
  );
}

export function isStructuredAssistantContentObject(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  return (
    (value.__cindyMakeCard !== null && typeof value.__cindyMakeCard === 'object') ||
    'mcpApp' in value ||
    'mcpAppHistory' in value
  );
}

export function isStructuredContentBlockArray(value: unknown): value is unknown[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => isPlainRecord(item) && typeof item.type === 'string')
  );
}
