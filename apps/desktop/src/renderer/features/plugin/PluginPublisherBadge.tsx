import { BadgeCheck, Building2, Folder, Monitor, Users } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { PluginMarketItem } from '../../../shared/pluginMarket';
import type { PluginPresentationOrigin } from './lib/pluginMarketPresentation';

type PluginPublisherProps = {
  kind?: PluginMarketItem['publisherKind'];
  origin?: PluginPresentationOrigin;
  organizationAdopted?: boolean;
};

type PublisherIdentity = 'official' | 'community' | 'team' | 'custom' | 'local';

function publisherIdentity({ kind, origin }: PluginPublisherProps): PublisherIdentity | null {
  return origin === 'organization' ? 'team'
    : origin === 'custom' ? 'custom'
      : origin === 'local' ? 'local'
        : kind === 'official' ? 'official'
          : origin === 'public' && kind === 'personal' ? 'community' : null;
}

function IdentityBadge({ identity, labelOverride }: { identity: PublisherIdentity; labelOverride?: string }) {
  const { t } = useTranslation();
  const Icon = { official: BadgeCheck, community: Users, team: Building2, custom: Folder, local: Monitor }[identity];
  const label = labelOverride ?? (identity === 'official' || identity === 'community' ? t(`settings.ghosts.market.publisherKind.${identity}`)
    : t(`settings.ghosts.page.origin.${identity === 'team' ? 'organization' : identity}`));
  const neutral = identity === 'local';
  return (
    <span
      // design: intrinsic-geometry — owner-approved provenance mark, DESIGN §10: 20px high with 5px corners.
      className="inline-flex h-5 max-w-full shrink-0 items-center gap-1 whitespace-nowrap rounded-[5px] px-1.5 text-11 font-medium leading-none"
      style={{ color: neutral ? 'var(--text-secondary)' : `var(--plugin-identity-${identity}-text)`,
        backgroundColor: neutral ? 'var(--surface-chip)' : `var(--plugin-identity-${identity}-bg)` }}
    >
      <Icon className="shrink-0" size={12} strokeWidth={2} aria-hidden="true" />
      <span className="truncate">{label}</span>
    </span>
  );
}

export function PluginPublisherBadge({ sourceLabel, organizationAdopted, byokManaged, ...props }: PluginPublisherProps & { sourceLabel?: string; byokManaged?: boolean }) {
  const { t } = useTranslation();
  if (byokManaged) return <IdentityBadge identity="team" labelOverride={t('newChat.pluginEngines.byokEnterpriseManaged')} />;
  const identity = publisherIdentity(props);
  const adopted = organizationAdopted === true && identity !== 'team' ? <IdentityBadge identity="team" /> : null;
  if (sourceLabel) {
    return (
      <>
        <span className="inline-flex h-5 max-w-full shrink-0 items-center rounded-full bg-[var(--surface-chip)] px-1.5 text-11 font-medium leading-none text-[var(--text-secondary)]">
          <span className="truncate">{sourceLabel}</span>
        </span>
        {adopted}
      </>
    );
  }
  if (!identity) return adopted;
  return <><IdentityBadge identity={identity} />{adopted}</>;
}

export function PluginPublisherDescription({ organizationAdopted, hidePublisher, ...props }: PluginPublisherProps & { hidePublisher?: boolean }) {
  const { t } = useTranslation();
  const identity = publisherIdentity(props);
  const lines = [
    hidePublisher ? null : identity,
    organizationAdopted === true && identity !== 'team' ? 'team' as const : null,
  ].filter((value): value is PublisherIdentity => value !== null);
  return lines.length ? <>{lines.map(line => (
    <p key={line} className="mt-3 text-12 leading-5 text-[var(--text-tertiary)]">
      {t(`settings.ghosts.market.publisherDescription.${line}`)}
    </p>
  ))}</> : null;
}
