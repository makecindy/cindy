import {
  ManagedChromeOwnershipError,
  assertWindowsChromeHandoff,
  onWindowsChromeHandoffRevoked,
  type WindowsChromeProxyGuard,
} from "./managed-chrome-ownership.js";
import type { BrowserServerState } from '../_generated/extension/src/browser/server-context.types.js';

let getBrowserControlState: () => BrowserServerState | null = () => null;
let refreshState: (state: BrowserServerState) => void = () => {};

export function configureWindowsChromeHandoff(reader: typeof getBrowserControlState, refresh: typeof refreshState) {
  getBrowserControlState = reader;
  refreshState = refresh;
}

function resolveWindowsChromeHandoff(profileName?: string) {
  const state = getBrowserControlState();
  const profile = profileName ?? state?.resolved.defaultProfile;
  const handoff = profile === undefined ? undefined : state?.profiles.get(profile)?.running?.windowsHandoff;
  if (!profile || !handoff) return undefined;
  const isCurrent = () => {
    const current = getBrowserControlState()?.profiles.get(profile);
    return current?.running?.windowsHandoff === handoff && !current.reconcile;
  };
  return { profile, handoff, isCurrent };
}

async function assertWindowsChromeBindingOwnership(
  binding: NonNullable<ReturnType<typeof resolveWindowsChromeHandoff>>,
): Promise<void> {
  const current = getBrowserControlState();
  if (current && binding.isCurrent()) {
    refreshState(current);
  }
  await assertWindowsChromeHandoff(binding.handoff, binding.profile, binding.isCurrent);
}

export async function assertManagedChromeProfileOwnership(profileName?: string): Promise<void> {
  const binding = resolveWindowsChromeHandoff(profileName);
  if (binding) await assertWindowsChromeBindingOwnership(binding);
}

export function createWindowsChromeProxyGuard(profileName?: string): WindowsChromeProxyGuard | undefined {
  const binding = resolveWindowsChromeHandoff(profileName);
  if (!binding) return undefined;
  const { handoff, isCurrent } = binding;
  const isRevoked = () => handoff.revoked === true || !isCurrent();
  return {
    assertOwnership: () => assertWindowsChromeBindingOwnership(binding),
    onRevoked: (listener) => onWindowsChromeHandoffRevoked(handoff, listener),
    isRevoked,
    close: async () => !isRevoked() && await handoff.close(),
  };
}

export function captureRecipeOwnership(profileName?: string) {
  const guard = createWindowsChromeProxyGuard(profileName);
  return () => {
    const newlyBound = !guard && resolveWindowsChromeHandoff(profileName);
    if (newlyBound) throw new ManagedChromeOwnershipError(newlyBound.profile);
    return guard;
  };
}
