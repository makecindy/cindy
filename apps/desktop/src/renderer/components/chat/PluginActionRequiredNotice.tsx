import type { ComponentProps, Ref } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  formatAcpActionRequiredMessage,
  type AcpActionRequiredDetails,
} from '@cindy/maker-shared/error-redaction';
import { useInstalledGhostByInstance } from '@/cindy-brain/useInstalledGhosts';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { findPluginEngine, usePluginEngineIdentity, usePluginEngines } from '@/hooks/usePluginEngines';
import { pluginLoginSettingsPath } from '../BoundByokEngineDetails';

interface PluginActionRequiredNoticeProps extends ComponentProps<typeof ErrorNotice> {
  message: string;
  details: string;
  noticeRef?: Ref<HTMLDivElement>;
  providerId?: string | null;
  deviceId?: string;
  actionRequired?: AcpActionRequiredDetails;
  canOpenPluginSettings: boolean;
}

export function PluginActionRequiredNotice({
  message, details, noticeRef, providerId, deviceId, actionRequired, canOpenPluginSettings, actions, ...props
}: PluginActionRequiredNoticeProps) {
  const { t, i18n } = useTranslation();
  const { name } = usePluginEngineIdentity(providerId, deviceId);
  return (
    <ErrorNotice
      {...props}
      ref={noticeRef}
      message={formatAcpActionRequiredMessage(message, actionRequired, i18n.resolvedLanguage ?? i18n.language, name)}
      details={details}
      actions={(
        <>
          {canOpenPluginSettings && actionRequired?.action === 'open-plugin-settings' && (
            <OpenPluginSettings providerId={providerId} name={name} />
          )}
          {actions}
        </>
      )}
    />
  );
}

function OpenPluginSettings({ providerId, name }: { providerId?: string | null; name: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const engines = usePluginEngines(Boolean(providerId));
  const instanceId = findPluginEngine(engines, providerId)?.ghostId;
  const ghost = useInstalledGhostByInstance(instanceId);
  if (!instanceId || !ghost?.manifest.settingsHtml) return null;
  return (
    <Button size="sm" compact type="button" data-split-pane-route-action=""
      onClick={() => navigate(pluginLoginSettingsPath(instanceId, true))}>
      {t('chat.errorBanner.openNamedPluginSettings', { pluginName: name })}
    </Button>
  );
}
