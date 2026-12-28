import { Network } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { ComputerPermissionList, ComputerPermissionRow } from './ComputerPermissionRow';
import { remoteControlSettings } from './RemoteControlSection.settings-search';
import { useLocalNetworkPermission } from './useLocalNetworkPermission';

export function LocalNetworkPermission() {
  const { t } = useTranslation();
  const permission = useLocalNetworkPermission();
  if (!permission) return null;
  const { granted, pending, actionLabel, hint, failed, act, app } = permission;
  return (
    <div
      data-setting-id={remoteControlSettings.localNetwork.id}
      className="mt-3 flex flex-col gap-2 border-t border-[var(--border-default)] pt-3"
    >
      <ComputerPermissionList>
        <ComputerPermissionRow
          label={t('settings.devices.localNetwork.label')}
          icon={<Network size={14} strokeWidth={2} />}
          granted={granted}
          pending={pending}
          actionLabel={actionLabel}
          onAction={act}
        />
      </ComputerPermissionList>
      {!granted && (
        <p role="status" className="text-12 leading-[1.5] text-[var(--text-secondary)]">
          {hint}
        </p>
      )}
      {app && (
        <Button
          variant="secondary"
          size="sm"
          compact
          tone="quiet"
          type="button"
          className="max-w-full self-start"
          data-settings-search-action="Reveals the running Cindy application in Finder"
          title={app.path}
          onClick={app.reveal}
        >
          <span className="truncate">{t('remoteDesktop.revealCurrentApp', { app: app.name })}</span>
        </Button>
      )}
      {failed && (
        <p role="alert" className="text-12 text-[var(--settings-error-text)]">
          {t('remoteDesktop.permissionActionFailed')}
        </p>
      )}
    </div>
  );
}
