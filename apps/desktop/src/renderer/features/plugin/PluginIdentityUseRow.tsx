import { Fingerprint } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/contexts/AuthContext';
import type { GhostManifest } from '../../../shared/ghost';
import { PluginDetailRecordRow } from './PluginDetailRecord';
import { pluginIdentityUse } from './lib/pluginIdentityUse';
import type { PluginPresentationOrigin } from './lib/pluginMarketPresentation';

interface PluginIdentityUseRowProps {
  manifest: Pick<GhostManifest, 'network'> | undefined;
  origin: PluginPresentationOrigin | undefined;
}

function PluginIdentityUseContent({ manifest, origin }: PluginIdentityUseRowProps) {
  const { t } = useTranslation();
  const { user } = useAuth();
  const use = pluginIdentityUse(manifest, origin, user?.membershipKind);
  if (!use) return null;
  return (
    <PluginDetailRecordRow icon={Fingerprint} title={t('settings.ghosts.perm.identityUseTitle')} defaultOpen>
      <p className="break-words text-13 leading-[1.54] text-[var(--text-secondary)]">
        {t('settings.ghosts.perm.identityUseHosts', { hosts: use.hosts.join(', ') })}
      </p>
      {use.authorization === 'personal'
        ? <p className="mt-1 break-words text-13 leading-[1.54] text-[var(--text-secondary)]">{t('settings.ghosts.perm.identityUsePersonal')}</p>
        : null}
    </PluginDetailRecordRow>
  );
}

export function PluginIdentityUseRow(props: PluginIdentityUseRowProps) {
  const declares = props.manifest?.network?.secrets?.some((secret) => secret.source === 'oidc-token') === true;
  return declares ? <PluginIdentityUseContent {...props} /> : null;
}
