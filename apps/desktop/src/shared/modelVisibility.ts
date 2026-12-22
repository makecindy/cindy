import { isDataOwnerPushStamp, type DataOwnerPushStamp } from './dataOwnerPush.js';

export interface ModelVisibilityLegacyOwnerClaim extends DataOwnerPushStamp {
  readonly canWriteOwnerScoped: boolean;
  readonly claimed: boolean;
  readonly claimedByOtherOwner: boolean;
  readonly canInitialize: boolean;
  readonly profileOrigin?: 'new' | 'existing' | 'pending' | 'adopted-local';
}

export function isModelVisibilityLegacyOwnerClaim(
  value: unknown,
): value is ModelVisibilityLegacyOwnerClaim {
  const origin = (value as Partial<ModelVisibilityLegacyOwnerClaim> | null)?.profileOrigin;
  return (
    isDataOwnerPushStamp(value) &&
    typeof (value as Partial<ModelVisibilityLegacyOwnerClaim>).canWriteOwnerScoped === 'boolean' &&
    typeof (value as Partial<ModelVisibilityLegacyOwnerClaim>).claimed === 'boolean' &&
    typeof (value as Partial<ModelVisibilityLegacyOwnerClaim>).claimedByOtherOwner === 'boolean' &&
    typeof (value as Partial<ModelVisibilityLegacyOwnerClaim>).canInitialize === 'boolean' &&
    (origin === undefined || origin === 'new' || origin === 'existing' || origin === 'pending' || origin === 'adopted-local')
  );
}

export interface ModelVisibilityPolicy {
  fallback?: false;
  pending?: true;
  followCatalogKeys: string[];
}
