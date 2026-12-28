import type { ProviderShareInvitation } from '@cindy/device-link';

export interface ProviderShareInvitationNotifyPorts {
  isAppInForeground(): boolean;
  notify(title: string, body: string): void;
  formatSingle(invitation: ProviderShareInvitation): { title: string; body: string };
  formatMultiple(count: number): { title: string; body: string };
}

export function providerShareInvitationNotifyKey(
  invitation: Pick<ProviderShareInvitation, 'memberId' | 'invitedAt'>,
): string {
  return invitation.invitedAt ? `${invitation.memberId}:${invitation.invitedAt}` : invitation.memberId;
}

export function createProviderShareInvitationNotifier(ports: ProviderShareInvitationNotifyPorts) {
  let activeOwnerKey: string | null = null;
  const seenKeys = new Set<string>();

  return {
    observe(ownerKey: string | null, invitations: readonly ProviderShareInvitation[]): void {
      if (!ownerKey) {
        activeOwnerKey = null;
        seenKeys.clear();
        return;
      }
      if (activeOwnerKey !== ownerKey) {
        activeOwnerKey = ownerKey;
        seenKeys.clear();
      }
      if (invitations.length === 0) return;
      const unseen = invitations.filter((inv) => !seenKeys.has(providerShareInvitationNotifyKey(inv)));
      if (unseen.length === 0) return;
      for (const inv of unseen) {
        seenKeys.add(providerShareInvitationNotifyKey(inv));
      }
      if (ports.isAppInForeground()) return;
      const payload = unseen.length === 1
        ? ports.formatSingle(unseen[0]!)
        : ports.formatMultiple(unseen.length);
      ports.notify(payload.title, payload.body);
    },
    reset(): void {
      activeOwnerKey = null;
      seenKeys.clear();
    },
  };
}
