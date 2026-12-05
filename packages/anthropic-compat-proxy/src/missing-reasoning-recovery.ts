import type { RecoveryRule } from './types.js';

const missingReasoningItem = /item with id '(rs_[a-z0-9_-]+)' not found\.\s+items are not persisted when `store` is set to false\./i;
const unverifiableReasoningItem = /encrypted content for item (rs_[a-z0-9_-]+) could not be verified\.\s+reason: encrypted content could not be decrypted or parsed\./i;
const reasoningItemId = /^rs_[a-z0-9_-]+$/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

type StatelessReplay = Record<string, unknown> & { input: unknown[] };

function isFullReplay(request: StatelessReplay): boolean {
  return request.previous_response_id == null && request.conversation == null;
}

function readStatelessReplay(body: Buffer): StatelessReplay | null {
  let request: unknown;
  try {
    request = JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
  if (!isRecord(request) || request.store !== false || !Array.isArray(request.input)) return null;
  return { ...request, input: request.input };
}

function withoutItems(
  request: StatelessReplay,
  shouldRemove: (item: Record<string, unknown>) => boolean,
): Buffer | null {
  const input = request.input.filter((item) => !isRecord(item) || !shouldRemove(item));
  return input.length === request.input.length
    ? null
    : Buffer.from(JSON.stringify({ ...request, input }));
}

function unverifiableReasoningId(text?: string): string | undefined {
  if (!text) return undefined;
  try {
    const response: unknown = JSON.parse(text);
    if (!isRecord(response) || !isRecord(response.error)) return undefined;
    const { code, message } = response.error;
    if (code !== 'invalid_encrypted_content' || typeof message !== 'string') return undefined;
    return unverifiableReasoningItem.exec(message)?.[1];
  } catch {
    return undefined;
  }
}

const hasCiphertext = (item: Record<string, unknown>): boolean =>
  typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0;

function withoutMissingReasoning(body: Buffer, id: string | undefined): Buffer | null {
  if (!id) return null;
  const request = readStatelessReplay(body);
  if (!request) return null;
  const isUnsealedReasoning = (item: Record<string, unknown>) =>
    (item.type === 'reasoning' || item.type === 'item_reference') && !hasCiphertext(item);
  if (!request.input.some((item) => isRecord(item) && item.id === id && isUnsealedReasoning(item))) return null;

  const ids = new Set([id]);
  // A full stateless replay can carry several reasoning items with upstream IDs
  // and no ciphertext. Drop them together to stay within the existing retry budget.
  // Requests linked to upstream state retain the original, named-item-only recovery.
  if (isFullReplay(request)) {
    for (const item of request.input) {
      if (isRecord(item) && item.type === 'reasoning' && typeof item.id === 'string' &&
        reasoningItemId.test(item.id) && isUnsealedReasoning(item)) {
        ids.add(item.id);
      }
    }
  }
  return withoutItems(request, (item) =>
    typeof item.id === 'string' && ids.has(item.id) && isUnsealedReasoning(item),
  );
}

function withoutUnverifiableReasoning(body: Buffer, id: string | undefined): Buffer | null {
  if (!id) return null;
  const request = readStatelessReplay(body);
  if (!request) return null;
  const isSealedReasoning = (item: Record<string, unknown>) =>
    item.type === 'reasoning' && hasCiphertext(item);
  if (!request.input.some((item) => isRecord(item) && item.id === id && isSealedReasoning(item))) return null;

  // The provider can reject sealed items one at a time. A full replay has no
  // server-side history link, so remove the remaining candidates in the last retry.
  const fullReplay = isFullReplay(request);
  return withoutItems(request, (item) => isSealedReasoning(item) &&
    (item.id === id || (fullReplay && typeof item.id === 'string' && reasoningItemId.test(item.id))));
}

export function createMissingReasoningItemRecoveryRule(isEncryptedRetryEnabled: () => boolean): RecoveryRule {
  return {
    id: 'missing_reasoning_item',
    statusCodes: [404],
    enabled: () => true,
    matches: (text) => missingReasoningItem.test(text),
    allowExtraRules: false,
    applyOnUnmatchedRetry: false,
    strip: (body, errorText) => withoutMissingReasoning(body, errorText?.match(missingReasoningItem)?.[1]),
    // Real DeepSeek history can contain both an unsaved item and foreign ciphertext.
    // The second upstream response must point to a sealed reasoning item in the request.
    followUpRule: {
      id: 'unverifiable_reasoning_after_missing',
      statusCodes: [400],
      boundedErrorBody: true,
      enabled: isEncryptedRetryEnabled,
      matches: (text) => unverifiableReasoningId(text) !== undefined,
      allowExtraRules: false,
      applyOnUnmatchedRetry: false,
      strip: (body, errorText) => withoutUnverifiableReasoning(body, unverifiableReasoningId(errorText)),
    },
  };
}
