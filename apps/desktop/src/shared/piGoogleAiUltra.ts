export const PI_GOOGLE_AI_ULTRA_PROVIDER = 'google-ai-ultra';
export const PI_GOOGLE_AI_ULTRA_NAME = 'Google AI Ultra (Pi)';

export function supportsRemoteProviderInvocation(providerId: string): boolean {
  return providerId !== PI_GOOGLE_AI_ULTRA_PROVIDER;
}
