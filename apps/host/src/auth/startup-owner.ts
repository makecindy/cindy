import type { AuthRegion } from '@cindy/auth-client';
import { reconcileHostSkillProjectionOwner } from '../agent/skill-projection-owner.ts';

export interface StartupResolvedUser {
  readonly id: string;
}

export type StartupOwnerResolution<U extends StartupResolvedUser = StartupResolvedUser> =
  | { readonly mode: 'explicit'; readonly ownerId: string }
  | { readonly mode: 'signed-out'; readonly realm: AuthRegion | null; readonly reason: string }
  | { readonly mode: 'blocked'; readonly realm: AuthRegion | null; readonly desktops: number[]; readonly scanErrorCode?: string }
  | { readonly mode: 'session'; readonly ownerId: string; readonly user: U; readonly realm: AuthRegion | null };

export async function resolveHostStartupOwner<U extends StartupResolvedUser>(deps: {
  readonly explicitOwner?: string | null;
  readonly userDataDir: string;
  readonly readAdoptedSessionState: () => Promise<{ authenticated: boolean; realm: AuthRegion | null }>;
  readonly setAccountRealm: (realm: AuthRegion | null) => void;
  readonly resolveAccountUser: (expectedOwner: string | null) => Promise<U | null>;
  readonly scanDesktops: () => Promise<number[]>;
  readonly configureDirs?: () => void;
  readonly reconcileOwner?: (input: { userDataDir: string; ownerId: string }) => Promise<{ reconciled: boolean }>;
}): Promise<StartupOwnerResolution<U>> {
  const explicit = deps.explicitOwner?.trim();
  if (explicit) {
    return { mode: 'explicit', ownerId: explicit };
  }

  const state = await deps.readAdoptedSessionState();
  deps.setAccountRealm(state.realm);
  if (!state.authenticated) {
    return { mode: 'signed-out', realm: state.realm, reason: 'no signed-in session' };
  }

  let desktops: number[];
  try {
    desktops = await deps.scanDesktops();
  } catch (error) {
    return {
      mode: 'blocked',
      realm: state.realm,
      desktops: [],
      scanErrorCode: (error as NodeJS.ErrnoException)?.code ?? 'unreadable',
    };
  }
  if (desktops.length > 0) {
    return { mode: 'blocked', realm: state.realm, desktops };
  }

  const user = await deps.resolveAccountUser(null);
  if (!user) {
    return { mode: 'signed-out', realm: state.realm, reason: 'owner is unknown' };
  }

  deps.configureDirs?.();
  const reconcile = deps.reconcileOwner ?? reconcileHostSkillProjectionOwner;
  await reconcile({ userDataDir: deps.userDataDir, ownerId: user.id });

  return { mode: 'session', ownerId: user.id, user, realm: state.realm };
}
