import type { AuthorMemberReference, AuthorVisibilityAudience } from './pluginAuthor';

export interface PublisherAudienceUnresolved {
  kind: 'department' | 'member' | 'email';
  text: string;
  reason: 'not_found' | 'ambiguous';
}

export type PublisherDeniedReason = 'forbidden' | 'archived' | 'commonManaged' | 'repositoryManaged';

export type PublisherAudienceContext =
  | { kind: 'locked'; reason?: 'legacyRoles' }
  | { kind: 'blocked'; reason: 'locked' | 'legacyRoles' }
  | { kind: 'denied'; reason: PublisherDeniedReason }
  | {
      kind: 'editable';
      isNew: boolean;
      current: AuthorVisibilityAudience;
      initial: AuthorVisibilityAudience | { type: 'matchAny' };
      members: AuthorMemberReference[];
      unresolved: PublisherAudienceUnresolved[];
    };

export interface PluginPublisherConfirmFacts {
  orgSlug: string;
  orgName: string | null;
  ghostId: string;
  name: string;
  version: string;
  sizeBytes: number;
}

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
  departments?: string[];
  members?: string[];
  emails?: string[];
}

export const PUBLISHER_AUDIENCE_HINT_MAX_ITEMS = 20;
