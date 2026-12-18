import { parseChatInvitationShareId, parseChatInvitationToken, parseGroupPublicAddress } from '@cindy/device-link';

export function isChatInviteLink(link: unknown): boolean {
  return typeof link === 'string' && !!(parseGroupPublicAddress(link) || parseChatInvitationShareId(link) || parseChatInvitationToken(link));
}
