import { formatRemoteError } from '@cindy/maker-shared/device-link-contract';
import { botGroupErrorVariant } from '@cindy/maker-shared/botGroupPresentation';
import { botGroupErrorCode } from './botGroupRemote';

type Translate = (key: string, options?: Record<string, unknown>) => string;

export function botGroupActionErrorText(t: Translate, error: unknown, fallbackKey: string): string {
  const formatted = formatRemoteError(error);
  if (/\bCONVERSATION_DISSOLVED\b/.test(formatted)) return t('groupChat.lifecycle.dissolved');
  if (/\b(?:PRECONDITION_FAILED|REVISION_CONFLICT)\b/.test(formatted)) return t('groupChat.settings.conflict');
  if (/\bSTOP_OWNERSHIP_UNKNOWN\b/.test(formatted)) return t('groupChat.errors.stopOwnershipUnknown');
  if (/\bNOTHING_TO_STOP\b/.test(formatted)) return t('groupChat.errors.nothingToStop');
  if (/\bBOT_INVITE_FORBIDDEN\b/.test(formatted)) return t('groupChat.errors.botInviteForbidden');
  if (/\bEXTERNAL_INVITE_FORBIDDEN\b/.test(formatted)) return t('groupChat.errors.externalInviteForbidden');
  if (/\bORG_POLICY_LOCKED\b/.test(formatted)) return t('groupChat.errors.orgPolicyLocked');
  if (/\bPUBLIC_ADDRESS_CONFLICT\b/.test(formatted)) return t('groupChat.errors.publicAddressConflict');
  if (/\bJOIN_REQUEST_ALREADY_DECIDED\b/.test(formatted)) return t('groupChat.errors.joinRequestAlreadyDecided');
  if (/\bORG_MEMBERSHIP_REQUIRED\b/.test(formatted)) return t('groupChat.invitation.errors.org_required');
  if (/\b(?:ROLE_REQUIRED|FORBIDDEN)\b/.test(formatted)) return t('groupChat.errors.permissionDenied');
  const timeout = /\bINVOKE_TIMEOUT\b/.test(formatted);
  const variant = botGroupErrorVariant(timeout ? 'REQUEST_TIMEOUT' : botGroupErrorCode(error));
  return t(variant ? `groupChat.errors.${variant}` : fallbackKey);
}
