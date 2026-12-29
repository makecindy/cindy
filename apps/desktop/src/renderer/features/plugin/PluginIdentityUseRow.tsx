import { Fingerprint } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/contexts/AuthContext';
import type { GhostManifest } from '../../../shared/ghost';
import { PluginDetailRecordRow } from './PluginDetailRecord';
import { showsPluginIdentityUse } from './lib/pluginIdentityUse';
import type { PluginPresentationOrigin } from './lib/pluginMarketPresentation';

interface PluginIdentityUseRowProps {
  manifest: Pick<GhostManifest, 'network'> | undefined;
  origin: PluginPresentationOrigin | undefined;
}

function PluginIdentityUseContent({ manifest, origin }: PluginIdentityUseRowProps) {
  const { t } = useTranslation();
  const { user } = useAuth();
  if (!showsPluginIdentityUse(manifest, origin, user?.membershipKind)) return null;
  return (
    <PluginDetailRecordRow icon={Fingerprint} title={t('settings.ghosts.perm.identityUseTitle')} defaultOpen>
      <p className="break-words text-13 leading-[1.54] text-[var(--text-secondary)]">
        {t('settings.ghosts.perm.identityUsePersonal')}
      </p>
    </PluginDetailRecordRow>
  );
}

export function PluginIdentityUseRow(props: PluginIdentityUseRowProps) {
  const declares = props.manifest?.network?.secrets?.some((secret) => secret.source === 'oidc-token') === true;
  return declares ? <PluginIdentityUseContent {...props} /> : null;
}
