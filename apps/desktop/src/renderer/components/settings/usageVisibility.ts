export interface UsageSettingsIdentity {
  mode: 'signed-out' | 'local' | 'cloud';
}

export function canAccessUsageSettings(identity: UsageSettingsIdentity): boolean {
  return identity.mode !== 'signed-out';
}
