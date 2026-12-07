import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { GithubSetupDialog } from './GithubSetupDialog';

/** Local GitHub connection entry shared by feature pages. */
export function GithubConnectButton({
  onConnected,
  visible = true,
  initialAction = 'login',
  organization,
  label,
}: {
  onConnected?(): void;
  visible?: boolean;
  initialAction?: 'install' | 'login' | 'refresh';
  organization?: string;
  label?: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const defaultTitleKey =
    initialAction === 'refresh'
      ? 'ccAgent.gitContext.pr.setup.stages.refresh.title'
      : 'ccAgent.gitContext.pr.setup.stages.login.title';
  return (
    <>
      {visible && (
        <Button variant="secondary" onClick={() => setOpen(true)}>
          {label ?? t(defaultTitleKey)}
        </Button>
      )}
      {open && (
        <GithubSetupDialog
          initialAction={initialAction}
          organization={organization}
          onClose={() => setOpen(false)}
          onConnected={onConnected}
        />
      )}
    </>
  );
}
