import { useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChatInviteDialog } from './ChatInviteDialog';
import { useLegalTermsGateBlocking } from '@/components/auth/legalTermsGateState';
import {
  dismissChatInvite,
  getChatInviteSnapshot,
  MALFORMED_CHAT_INVITE,
  subscribeChatInvite,
} from './chatInviteQueue';

export {
  reportMalformedChatInvite,
  requestChatInvite,
  requestPublicGroup,
} from './chatInviteQueue';

export function ChatInviteHost() {
  const [token] = useSyncExternalStore(subscribeChatInvite, getChatInviteSnapshot);
  const navigate = useNavigate();
  const legalTermsGateBlocking = useLegalTermsGateBlocking();
  if (legalTermsGateBlocking) return null;
  if (token === MALFORMED_CHAT_INVITE) {
    return <ChatInviteDialog key={token} malformedLink onClose={() => dismissChatInvite(token)} />;
  }
  return token ? <ChatInviteDialog key={token} initialLink={token.startsWith('cindy://') ? token : `cindy://chat-invite/${token}`}
    onClose={() => dismissChatInvite(token)}
    onJoined={(id, configureMask) => navigate(`/bots/groups/${encodeURIComponent(id)}${configureMask ? '?groupSettings=1&groupMask=1' : ''}`)} /> : null;
}
