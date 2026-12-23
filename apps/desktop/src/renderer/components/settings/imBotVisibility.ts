import type { CindyRegion } from '@cindy/maker-shared/brand-identity';
import type { ProviderHookView } from '../../../shared/hookControlIpc';

export interface ImBotIdentity {
  region: CindyRegion;
  mode: 'signed-out' | 'local' | 'cloud';
  membershipKind: 'personal' | 'org' | null;
}

export function showCindyGroup(identity: Pick<ImBotIdentity, 'mode'>): boolean {
  return identity.mode !== 'local';
}

export function isProviderCardVisible(view: ProviderHookView | undefined): boolean {
  return !!view && (view.url.length > 0 || view.capabilityPending || view.available || view.enabled);
}
