export const USER_CONTENT_OBJECT_KEYS = new Set([
  'text',
  'images',
  'files',
  'attachments',
  'ghostAgent',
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

export function isValidJsonString(value: string): boolean {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

export function isGhostAgentMetadata(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value) && typeof value.ghostId === 'string';
}

export function isOrcaCommunicationObject(
  value: unknown,
): value is { orcaSource: 'lead' | 'worker'; content: string } {
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === 2 &&
    (value.orcaSource === 'lead' || value.orcaSource === 'worker') &&
    typeof value.content === 'string'
  );
}

export function isSingleTextBlockObject(value: unknown): value is { type: 'text'; text: string } {
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 2 && value.type === 'text' && typeof value.text === 'string';
}

export function isSingleKeyTextObject(value: unknown): value is { text: string } {
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && typeof value.text === 'string';
}

export function isSerializedUserContentEnvelope(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  if (isOrcaCommunicationObject(value)) return true;
  const keys = Object.keys(value);
  if (keys.length === 0 || !keys.every((key) => USER_CONTENT_OBJECT_KEYS.has(key))) {
    return false;
  }
  if (value.text !== undefined && typeof value.text !== 'string') return false;
  if (value.ghostAgent !== undefined && !isGhostAgentMetadata(value.ghostAgent)) return false;
  return (
    Array.isArray(value.images) ||
    Array.isArray(value.files) ||
    Array.isArray(value.attachments) ||
    (typeof value.text === 'string' && isGhostAgentMetadata(value.ghostAgent))
  );
}

export function isStructuredUserContentObject(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0 || !keys.every((key) => USER_CONTENT_OBJECT_KEYS.has(key))) {
    return false;
  }
  if (value.text !== undefined && typeof value.text !== 'string') return false;
  if (value.ghostAgent !== undefined && !isGhostAgentMetadata(value.ghostAgent)) return false;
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
