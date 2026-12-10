import { i18n } from '@/i18n';
import {
  isCollaborationSession,
  type SessionCollaborationLike,
} from '@cindy/maker-shared/session-identity';
import type { RemoteSession } from '@/session/types';

export { isCollaborationSession };

export function sessionCollaborationLabel(
  session: SessionCollaborationLike & Pick<RemoteSession, 'orcaRemoteLead'>,
): string | null {
  if (session.orcaRemoteLead) {
    const device = session.orcaRemoteLead.leadDeviceName?.trim() || i18n.t('session.collab.otherComputer');
    return session.orcaRemoteLead.releasedAt != null
      ? i18n.t('session.collab.remoteLeadEnded', { device })
      : i18n.t('session.collab.remoteLeadFrom', { device });
  }
  if (session.orcaRole === 'lead') return i18n.t('session.presentation.collaboration.labelLead');
  if (session.orcaRole === 'worker') return i18n.t('session.presentation.collaboration.labelWorker');
  return typeof session.orcaRole === 'string' && session.orcaRole.trim()
    ? i18n.t('session.presentation.collaboration.labelRole', { role: session.orcaRole.trim() })
    : null;
}
