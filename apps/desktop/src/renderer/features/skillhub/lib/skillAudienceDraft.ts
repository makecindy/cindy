import { parseSkillAudience, type SkillAudience } from '../../../../shared/skillhubAudience';
import {
  audienceOf,
  audienceOverLimit,
  draftOf,
  type AudienceDraft,
  type AudienceMember,
} from '@cindy/plugin-protocol/audience-draft';

export function draftOfSkillAudience(audience: SkillAudience, members: readonly AudienceMember[] = []): AudienceDraft {
  return draftOf(audience, members);
}

export function skillAudienceOfDraft(draft: AudienceDraft): SkillAudience | null {
  if (audienceOverLimit(draft)) return null;
  const audience = audienceOf(draft);
  return audience ? parseSkillAudience(audience) : null;
}
