import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { isAcpAccountLicenseRequiredError } from '@cindy/maker-shared/error-redaction';
import { Button } from '@/components/ui/button';
import { useInstalledGhostByInstance } from '@/cindy-brain/useInstalledGhosts';
import { findPluginEngine, usePluginEngines } from '@/hooks/usePluginEngines';
import { pluginEngineKeyFromProviderId, pluginEngineSettingsPath } from '../../../shared/pluginEngines';
import { pluginLoginSettingsPath } from '../BoundByokEngineDetails';

export function usePluginManagedSignIn(
  providerId: string | null | undefined,
  message: string,
  reason?: string | null,
) {
  const engines = usePluginEngines(Boolean(pluginEngineKeyFromProviderId(providerId)));
  const engine = findPluginEngine(engines, providerId);
  if (!engine || engine.accounts?.methods.length || isAcpAccountLicenseRequiredError(message, reason)) return null;
  return engine;
}

export function PluginEngineSignInAction(
  { engineKey, pluginInstanceId }: { engineKey: string; pluginInstanceId?: string },
) {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const ghost = useInstalledGhostByInstance(pluginInstanceId);
  const settingsPath = pluginInstanceId
    ? pluginLoginSettingsPath(pluginInstanceId, Boolean(ghost?.manifest.settingsHtml))
    : pluginEngineSettingsPath(engineKey);
  return (
    <Button size="sm" compact type="button" data-split-pane-route-action="" data-testid="plugin-engine-sign-in-action"
      onClick={() => navigate(settingsPath)}>
      {t(pluginInstanceId ? 'chat.errorBanner.openPluginSettings' : 'chat.errorBanner.pluginEngineSignIn')}
    </Button>
  );
}
