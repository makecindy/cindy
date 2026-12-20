import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useChatInvite, type ChatInviteSheetProps } from './useChatInvite';
import { ChatInviteView } from './ChatInviteView';

export function ChatInviteSheet(props: ChatInviteSheetProps) {
  const invite = useChatInvite(props);
  const presentedManual = useRef(invite.manual);
  if (props.visible) presentedManual.current = invite.manual;
  const { t, i18n } = useTranslation();
  const preview = invite.preview;
  const alreadyMember = invite.phase === 'preview' && preview?.joined === true;
  const pendingRequest = !alreadyMember ? preview?.pendingRequest ?? null : null;
  const requiresApproval = !alreadyMember && preview?.requiresApproval === true;
  const expiredAt = alreadyMember ? undefined : preview?.expiresAt;
  const validity = typeof expiredAt === 'string' ? t('groupChat.invitation.until', {
    date: new Date(expiredAt).toLocaleString(i18n.language),
  }) : undefined;
  const busy = invite.phase === 'reading' || invite.phase === 'joining';
  const input = presentedManual.current && (invite.phase === 'input' || invite.error === 'format');
  const canRetry = !!invite.error && ['network', 'uncertain', 'forbidden', 'auth'].includes(invite.error);
  const label = input ? t('groupChat.invitation.previewInvite')
    : invite.phase === 'joining' ? t(pendingRequest ? 'groupChat.invitation.withdrawing' : requiresApproval ? 'groupChat.invitation.submitting' : 'groupChat.invitation.joining')
    : canRetry ? t(invite.error === 'uncertain' ? 'groupChat.invitation.retryAccept' : 'groupChat.invitation.retryInvite')
    : invite.error ? t('groupChat.invitation.close')
    : pendingRequest ? t('groupChat.invitation.withdrawRequest')
    : t(alreadyMember ? 'groupChat.invitation.openGroup' : requiresApproval ? 'groupChat.invitation.requestJoin' : 'groupChat.invitation.accept');
  const statusMessage = invite.error
    ? t(invite.error === 'format' && !input ? 'groupChat.invitation.externalFormatError' : `groupChat.invitation.errors.${invite.error}`)
    : input ? t('groupChat.invitation.joinDescription')
    : alreadyMember ? t('groupChat.invitation.alreadyMember')
    : pendingRequest ? t('groupChat.invitation.pendingHint')
    : requiresApproval ? t('groupChat.invitation.approvalRequiredHint')
    : undefined;
  return <ChatInviteView visible={props.visible} model={{ ...invite, manual: presentedManual.current }} input={input} validity={validity}
    otherInvitationMessage={props.hasOtherInvitation ? t('groupChat.invitation.otherInvitation') : undefined}
    title={input ? t('groupChat.invitation.join') : invite.phase === 'reading' ? t('groupChat.invitation.loadingInvite')
      : invite.error ? t(`groupChat.invitation.titles.${invite.error}`) : ''}
    message={statusMessage}
    primary={invite.phase !== 'reading' ? {
      label, busy, disabled: input && !invite.input.trim(),
      onPress: input ? invite.read : canRetry ? invite.retry : invite.error ? invite.close : pendingRequest ? invite.withdraw : invite.accept,
    } : undefined} />;
}
export type ChatInviteModel = ReturnType<typeof useChatInvite>;
