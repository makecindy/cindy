export type UpdateChannel = 'canary' | 'beta' | 'release';

export function resolveUpdateChannel(isCanary: boolean, isBeta: boolean): UpdateChannel {
  if (isCanary) return 'canary';
  if (isBeta) return 'beta';
  return 'release';
}
