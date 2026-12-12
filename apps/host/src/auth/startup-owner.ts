import type { AuthRegion } from '@cindy/auth-client';
import { reconcileHostSkillProjectionOwner } from '../agent/skill-projection-owner.ts';

import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { LOCAL_PROFILE_DATA_OWNER_ID, readHostStartupMode } from './local-mode.ts';

export interface StartupResolvedUser {
  readonly id: string;
}

export type StartupOwnerResolution<U extends StartupResolvedUser = StartupResolvedUser> =
  | { readonly mode: 'local'; readonly ownerId: typeof LOCAL_PROFILE_DATA_OWNER_ID }
  | { readonly mode: 'explicit'; readonly ownerId: string }
  | { readonly mode: 'signed-out'; readonly realm: AuthRegion | null; readonly reason: string }
  | { readonly mode: 'blocked'; readonly realm: AuthRegion | null; readonly desktops: number[]; readonly scanErrorCode?: string }
  | { readonly mode: 'session'; readonly ownerId: string; readonly user: U; readonly realm: AuthRegion | null };

export async function resolveHostStartupOwner<U extends StartupResolvedUser>(deps: {
  readonly localAdmission?: Pick<AdmissionLease, 'profile' | 'assertCurrent'>;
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
  if (deps.localAdmission) {
    const mode = readHostStartupMode(deps.userDataDir, deps.localAdmission);
    if (mode === 'local') {
      if (explicit && explicit !== LOCAL_PROFILE_DATA_OWNER_ID) throw new Error('Conflicting local profile owner');
      return { mode, ownerId: LOCAL_PROFILE_DATA_OWNER_ID };
    }
    if (mode === 'signed-out') return { mode, realm: null, reason: 'no signed-in session' };
  }
  if (explicit === LOCAL_PROFILE_DATA_OWNER_ID) throw new Error('Reserved local profile owner');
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
  if (!user?.id || user.id === LOCAL_PROFILE_DATA_OWNER_ID) {
    return { mode: 'signed-out', realm: state.realm, reason: 'owner is unknown' };
  }

  deps.configureDirs?.();
  const reconcile = deps.reconcileOwner ?? reconcileHostSkillProjectionOwner;
  await reconcile({ userDataDir: deps.userDataDir, ownerId: user.id });

  return { mode: 'session', ownerId: user.id, user, realm: state.realm };
}
