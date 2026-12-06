import { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import type { GithubSetupOpenRequest } from '../../../shared/githubSetup';
import { GithubAccountCard } from './GithubAccountCard';
import { GithubSetupDialog } from './GithubSetupDialog';

/**
 * Opens Cindy's GitHub sign-in dialog when main asks this window to (a task requested to connect a
 * plugin that signs in through this computer's GitHub login, or to refresh SAML SSO / scopes).
 * Main sends the request to one window only, so whichever window receives it shows the dialog.
 */
export function GithubSetupRequestHost() {
  const { t } = useTranslation();
  const [request, setRequest] = useState<GithubSetupOpenRequest | null>(null);
  useEffect(
    () => window.electronAPI.gitContext?.onGithubSetupOpen?.((next) => setRequest(next ?? {})),
    [],
  );
  if (!request) return null;
  if (request.mode === 'refresh') {
    return (
      <GithubSetupDialog
        initialAction="refresh"
        organization={request.organization}
        onClose={() => setRequest(null)}
      />
    );
  }
  return <Dialog.Root open onOpenChange={(open) => { if (!open) setRequest(null); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
      <Dialog.Content aria-describedby={undefined} onPointerDownOutside={(e) => e.preventDefault()}
        className="modal-panel fixed left-1/2 top-1/2 z-modal-raised flex max-h-[85vh] w-[min(440px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 overflow-y-auto p-4 outline-none">
        <Dialog.Title className="text-16 font-medium text-[var(--confirm-title)]">GitHub</Dialog.Title>
        <GithubAccountCard includeEvents organization={request.organization} onConnected={() => {}} />
        <Dialog.Close asChild><Button variant="secondary">{t('ccAgent.gitContext.pr.setup.connection.close')}</Button></Dialog.Close>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
