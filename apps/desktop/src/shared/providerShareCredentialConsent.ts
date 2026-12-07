export const PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL = {
  type: 'providerShareCredentialSessionApproval',
  destination: 'session',
} as const;

export function isProviderShareCredentialSessionApproval(updates: unknown): boolean {
  if (!Array.isArray(updates) || updates.length !== 1) return false;
  const update = updates[0];
  return !!update && typeof update === 'object' && !Array.isArray(update)
    && Object.keys(update).length === 2
    && update.type === PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL.type
    && update.destination === 'session';
}
