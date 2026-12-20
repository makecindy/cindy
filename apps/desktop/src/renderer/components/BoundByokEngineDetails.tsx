import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { ProviderView } from '@cindy/model-providers';
import { Button } from '@/components/ui/button';
import { useInstalledGhostByInstance } from '@/cindy-brain/useInstalledGhosts';
import type { PluginEngineChoice } from '@/lib/pluginEngineSelection';
import { parsePluginInstanceId } from '../../shared/pluginIdentity';

export function findUnavailableBoundByokEngine(
  engines: readonly PluginEngineChoice[], provider: ProviderView, modelId: string,
): PluginEngineChoice | undefined {
  if (provider.byokPluginInstallState !== 'installed' || provider.source !== 'organization'
    || provider.byokPluginBindingInvalid) return undefined;
  return engines.find(engine =>
    !engine.deviceId && !engine.accountProviderOf && !engine.key.includes('~') &&
    !engine.hidden && !engine.suspended && engine.availability.state === 'unavailable' &&
    engine.boundByokModels?.[provider.id]?.includes(modelId) &&
    parsePluginInstanceId(engine.ghostId)?.ghostId === provider.byokPluginEngine?.ghostId,
  );
}

export function boundByokUnavailableKey(provider: ProviderView): string {
  if (provider.byokPluginBindingInvalid) return 'newChat.pluginEngines.unavailable';
  switch (provider.byokPluginInstallState) {
    case 'installing': return 'newChat.pluginEngines.byokInstalling';
    case 'permissions-blocked': return 'newChat.pluginEngines.byokPermissionsBlocked';
    case 'unsupported': return 'newChat.pluginEngines.byokUnsupported';
    case 'confirmation-required': return 'newChat.pluginEngines.byokConfirmationRequired';
    case 'failed': return 'newChat.pluginEngines.byokInstallFailed';
    default: return 'newChat.pluginEngines.unavailable';
  }
}

export function boundByokEngineMessage(engine: PluginEngineChoice): string | undefined {
  return engine.availability.message?.trim().slice(0, 200);
}

export function pluginLoginSettingsPath(instanceId: string, hasSettingsPage: boolean): string {
  const detailPath = `/plugins?ghost=${encodeURIComponent(instanceId)}`;
  return hasSettingsPage ? `${detailPath}&section=settings&device=local` : detailPath;
}

function OpenBoundByokSettingsButton({ instanceId }: { instanceId: string }) {
  const navigate = useNavigate();
  const { t } = useTranslation();
  return (
    <Button size="lg" compact variant="secondary" className="ml-auto"
      onClick={() => navigate(pluginLoginSettingsPath(instanceId, true))}>
      {t('pluginUi.settings')}
    </Button>
  );
}

export function BoundByokPluginSettingsButton({ instanceId }: { instanceId: string }) {
  const ghost = useInstalledGhostByInstance(instanceId);
  return ghost?.manifest.settingsHtml ? <OpenBoundByokSettingsButton instanceId={instanceId} /> : null;
}
