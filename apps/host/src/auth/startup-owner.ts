/**
 * Session-authoritative Host startup owner discovery and projection-boundary
 * reconciliation (docs/host/client-mode-account-switch.md §§3.3, 8.3).
 *
 * Unlike the earlier DB-file count heuristic, startup always resolves the active
 * owner from the committed persisted auth session:
 * - 2+ `cindy-*.db` files on disk → opens the session's owner without ambiguity.
 * - 1 `cindy-<A>.db` on disk while session is B (e.g. crash point (ii) before B's DB
 *   existed) → opens/creates B without misattributing A's DB.
 * - Boundary is `stable(other)` or `pending` / `quarantined` (crash point (i) or
 *   Tier 2(b) rollback crash) → reconciles the boundary to the session's owner via
 *   the §3.1 lexically scoped commit capability before opening the database.
 * - Never touches shared Skill projections if an embedded desktop holds the profile.
 */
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

  // Check shared-profile desktop coexistence BEFORE calling resolveAccountUser(null):
  // production resolveAccountUser() refreshes and writes back the shared session token, so
  // running it before the desktop scan would mutate credentials owned by a live embedded Desktop.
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
