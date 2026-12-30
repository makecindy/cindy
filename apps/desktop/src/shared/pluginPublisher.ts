import type { AuthorVisibilityAudience } from './pluginAuthor';
import type { PluginPublisherConfirmFacts, PublisherAudienceContext } from '@cindy/device-link';
export type { PluginPublisherConfirmFacts, PublisherAudienceContext, PublisherAudienceUnresolved, PublisherDeniedReason } from '@cindy/device-link';

export interface PluginPublisherConfirmPayload {
  requestId: string;
  ownerStamp: { dataOwnerId: string; ownerGeneration: number };
  facts: PluginPublisherConfirmFacts;
  audience: PublisherAudienceContext;
}

export interface PluginPublisherConfirmDecision {
  confirmed: boolean;
  visibilityAudience?: AuthorVisibilityAudience;
}

export interface PublisherAudienceHint {
  mode?: 'all' | 'edit';
  departments?: string[];
  members?: string[];
  emails?: string[];
}

export const PUBLISHER_AUDIENCE_HINT_MAX_ITEMS = 20;
