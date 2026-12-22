import type { CatalogModelPinRoute as CindyTestModel } from '../../shared/catalogModelPin.js';
import { getAuthState } from '../authManager.js';
import { requestExplicitUtilityText } from '../utility-model/oneShotCandidates.js';

function encodeScreenshot(image: Buffer) {
  if (!Buffer.isBuffer(image) || image.length > 8 * 1024 * 1024) throw new Error('INVALID_SCREENSHOT');
  const mediaType = image.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    ? 'image/png' as const
    : image.subarray(0, 3).toString('hex') === 'ffd8ff' ? 'image/jpeg' as const : null;
  if (!mediaType) throw new Error('INVALID_SCREENSHOT');
  return { mediaType, data: image.toString('base64') };
}

export async function invokeModel(
  selection: CindyTestModel,
  prompt: string,
  image: Buffer | undefined,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const { providerId, model, agentKind, agentDeviceId } = selection;
  if ((agentDeviceId !== undefined && agentDeviceId !== 'local')
    || typeof providerId !== 'string' || !providerId.trim() || providerId.trim() !== providerId
    || typeof model !== 'string' || !model.trim() || model.trim() !== model
    || !['codex', 'claude-code', 'pi'].includes(agentKind)) throw new Error('INVALID_MODEL_ROUTE');
  const owner = getAuthState().ownerGeneration;
  const current = () => !signal.aborted && getAuthState().ownerGeneration === owner;
  const result = await requestExplicitUtilityText(prompt, {
    source: 'cindy-test',
    providerId, model, agentKind, signal,
    maxTokens: 1024,
    timeoutMs: 30_000,
    disableReasoning: true,
    ...(image !== undefined ? { inlineImage: encodeScreenshot(image) } : {}),
    beforeDispatch: async route => current() && route.providerId === providerId
      && route.agentKind === agentKind && route.model === model,
  });
  signal.throwIfAborted();
  if (!current()) throw new Error('ACCOUNT_CHANGED');
  if (!result.ok || result.providerId !== providerId || result.model !== model || !result.text.trim()) {
    throw new Error('MODEL_CALL_FAILED');
  }
  return result.text;
}
