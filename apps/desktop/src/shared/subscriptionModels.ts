export const CHATGPT_MODEL_PREFIX = 'chatgpt/';
export const XAI_MODEL_PREFIX = 'xai/';

export const SUBSCRIPTION_DIRECT_MODEL_PREFIXES = [CHATGPT_MODEL_PREFIX, XAI_MODEL_PREFIX] as const;

export function isSubscriptionDirectModel(model: string | null | undefined): boolean {
  if (!model) return false;
  return SUBSCRIPTION_DIRECT_MODEL_PREFIXES.some((prefix) => model.startsWith(prefix));
}

export {
  exclusiveXaiCatalogModelId,
  isExclusiveXaiModelId,
  isSubscriptionDirectRoute,
} from '@cindy/model-providers';
