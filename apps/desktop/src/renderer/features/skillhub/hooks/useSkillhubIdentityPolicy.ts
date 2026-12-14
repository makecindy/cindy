import { useMemo } from 'react';

import { deriveSkillhubIdentityPolicy, type SkillhubIdentity, type SkillhubIdentityPolicy } from '../../../../shared/skillhubIdentityPolicy';

export function useSkillhubIdentityPolicy(
  identity: SkillhubIdentity | null | undefined,
): SkillhubIdentityPolicy {
  return useMemo(
    () => deriveSkillhubIdentityPolicy(identity),
    [identity?.membershipKind, identity?.orgSlug],
  );
}
