export const PLUGIN_PUBLISH_CONFIRM_CAPABILITY = 'plugin-publish-confirm-v1';

export type PublisherVisibilityAudience = { type: 'all' } | {
  type: 'matchAny';
  departmentIds?: string[];
  membershipIds?: string[];
  emails?: string[];
  roles?: string[];
};

export interface PublisherMember {
  membershipId: string;
  displayName: string | null;
  email: string | null;
  department?: { id: string; name: string } | null;
}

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
      write?: { expectedVisibilityRevision: string; explicit: boolean };
      current: PublisherVisibilityAudience;
      initial: PublisherVisibilityAudience | { type: 'matchAny' };
      members: PublisherMember[];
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

export interface MobilePluginPublishRequest {
  kind: 'plugin_publish_confirm';
  requestId: string;
  facts: PluginPublisherConfirmFacts;
  audience: PublisherAudienceContext;
}
