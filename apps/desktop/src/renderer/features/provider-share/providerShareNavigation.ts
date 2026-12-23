export const PROVIDER_SHARE_MANAGE_PARAM = 'shareProvider';

export const PROVIDER_SHARE_RECEIVED_PARAM = 'receivedShare';

export function providerShareManagePath(providerId: string): string {
  const params = new URLSearchParams({ tab: 'providers', [PROVIDER_SHARE_MANAGE_PARAM]: providerId });
  return `/settings?${params.toString()}`;
}

export function providersSettingsPath(target?: { shareId: string }): string {
  const params = new URLSearchParams({ tab: 'providers' });
  if (target) params.set(PROVIDER_SHARE_RECEIVED_PARAM, target.shareId);
  return `/settings?${params.toString()}`;
}
