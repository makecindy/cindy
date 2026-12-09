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
  organizationAdopted: boolean;
}

function PluginIdentityUseContent({ manifest, origin, organizationAdopted }: PluginIdentityUseRowProps) {
  const { t } = useTranslation();
  const { user } = useAuth();
  const use = pluginIdentityUse(manifest, origin, organizationAdopted, user?.membershipKind);
  if (!use) return null;
  const organizationName = user?.orgName?.trim() || user?.orgSlug?.trim() || t('settings.userProfile.organization.fallbackName');
  const authorization = use.authorization === 'personal' ? t('settings.ghosts.perm.identityUsePersonal')
    : use.authorization === 'organization-adopted' ? t('settings.ghosts.perm.identityUseOrganizationAdopted', { name: organizationName })
      : use.authorization === 'organization-not-adopted' ? t('settings.ghosts.perm.identityUseOrganizationNotAdopted')
        : null;
  return (
    <PluginDetailRecordRow icon={Fingerprint} title={t('settings.ghosts.perm.identityUseTitle')} defaultOpen>
      <p className="break-words text-13 leading-[1.54] text-[var(--text-secondary)]">
        {t('settings.ghosts.perm.identityUseHosts', { hosts: use.hosts.join(', ') })}
      </p>
      {authorization ? <p className="mt-1 break-words text-13 leading-[1.54] text-[var(--text-secondary)]">{authorization}</p> : null}
    </PluginDetailRecordRow>
  );
}

export function PluginIdentityUseRow(props: PluginIdentityUseRowProps) {
  const declares = props.manifest?.network?.secrets?.some((secret) => secret.source === 'oidc-token') === true;
  return declares ? <PluginIdentityUseContent {...props} /> : null;
}
