import type { AuthRegion } from '@cindy/auth-client';

export interface AuthSessionIdentity {
  userId: string | null;
  realm: AuthRegion | null;
}

export function hasAuthSessionIdentityChanged(
  previous: AuthSessionIdentity,
  next: AuthSessionIdentity,
): boolean {
  return (
    (previous.userId !== null && next.userId !== null && previous.userId !== next.userId) ||
    (previous.realm !== null && next.realm !== null && previous.realm !== next.realm)
  );
}
