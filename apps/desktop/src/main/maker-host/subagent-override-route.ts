import {
  isExclusiveXaiModelId,
  isSubscriptionDirectModel,
} from '@cindy/model-providers';

export function shouldKeepSubagentOverrideForParent(input: {
  saved: string;
  providerId: string | null;
  parentOffersSaved: boolean;
  parentCopyDisabled: boolean;
  anyOffering: boolean;
  allOfferingsDisabled: boolean;
}): boolean {
  if (input.parentOffersSaved) return !input.parentCopyDisabled;
  if (isSubscriptionDirectModel(input.saved)) return true;
  if (isExclusiveXaiModelId(input.saved) && input.providerId !== 'xai') return false;
  if (input.providerId && input.anyOffering) return false;
  if (!input.anyOffering) return true;
  return !input.allOfferingsDisabled;
}
