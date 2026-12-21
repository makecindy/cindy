import type { DataOwnerPushStamp } from './dataOwnerPush';
import type { AuthorMemberReference } from './pluginAuthor';
import type { PublisherAudienceUnresolved } from './pluginPublisher';
import { parseSkillAudience, type SkillAudience } from './skillhubAudience';

export const SKILLHUB_PUBLISH_CONFIRM_CHANNEL = 'skillhub:publish-confirm';

export type SkillPublishVisibilityChoice = 'public' | 'shared' | 'private';

export interface SkillPublishConfirmRequest {
  requestId: string;
  ownerStamp: DataOwnerPushStamp;
  facts: {
    name: string;
    displayName: string | null;
    orgName: string | null;
  };
  initialAudience: SkillAudience;
  members: AuthorMemberReference[];
  unresolved: PublisherAudienceUnresolved[];
}

export interface SkillPublishConfirmDecision {
  confirmed: boolean;
  audience?: SkillAudience;
}

export function acceptedSkillPublishDecision(raw: { confirmed: unknown; audience?: unknown }): SkillPublishConfirmDecision {
  if (raw.confirmed !== true) return { confirmed: false };
  const audience = parseSkillAudience(raw.audience);
  return audience ? { confirmed: true, audience } : { confirmed: false };
}
