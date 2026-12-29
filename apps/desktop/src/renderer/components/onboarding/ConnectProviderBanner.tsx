import { Unplug, X } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { CSSProperties } from 'react';

import { cn } from '@/lib/utils';
import { useOwnsWindowSurface } from '@/features/cc-agent/embeddedSessionNavigation';
import { usePluginEngines, usePluginEnginesSettled } from '@/hooks/usePluginEngines';
import { useProviderOnboarding } from '@/hooks/useProviderOnboarding';
import { useSignInToCindy } from '@/hooks/useSignInToCindy';
import { isPluginEngineSelectable, isPureHostRoutedPluginEngine } from '../../../shared/pluginEngines';

interface ConnectProviderBannerProps {
  className?: string;
  style?: CSSProperties;
  remote?: boolean;
}

export function ConnectProviderBanner(props: ConnectProviderBannerProps) {
  const ownsSurface = useOwnsWindowSurface();
  if (!ownsSurface) return null;
  return <ConnectProviderBannerContent {...props} />;
}

function ConnectProviderBannerContent({
  className,
  style,
  remote,
}: ConnectProviderBannerProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const signInToCindy = useSignInToCindy();
  const onboarding = useProviderOnboarding({ remote });
  const pluginEngines = usePluginEngines(onboarding.visible);
  const pluginEnginesSettled = usePluginEnginesSettled(onboarding.visible);

  if (!onboarding.visible || !pluginEnginesSettled) return null;
  if (pluginEngines.some((engine) =>
    isPluginEngineSelectable(engine) && !isPureHostRoutedPluginEngine(engine)
      && (engine.models.length > 0 || engine.defaultModelAllowed !== false),
  )) return null;

  const cloudMode = onboarding.authMode === 'cloud';

  return (
    <div
      data-testid="connect-provider-banner"
      className={cn(
        'mx-auto flex select-none items-center gap-2 rounded-xl px-3 py-2',
        'border border-[var(--border-default)] bg-[var(--surface-elevated)]',
        className,
      )}
      style={style}
    >
      <Unplug size={14} className="shrink-0 text-[var(--text-secondary)]" />
      <span className="flex-1 text-xs text-[var(--text-secondary)]">
        {t('onboarding.connectProvider.banner.text')}
      </span>
      <button
        type="button"
        onClick={() => (cloudMode ? navigate('/settings?tab=providers') : void signInToCindy())}
        className="shrink-0 text-xs font-medium text-[var(--text-primary)] transition-opacity hover:opacity-70"
      >
        {cloudMode
          ? t('onboarding.connectProvider.banner.connectCta')
          : t('onboarding.connectProvider.banner.loginCta')}
      </button>
      <button
        type="button"
        onClick={onboarding.dismiss}
        aria-label={t('onboarding.connectProvider.banner.dismissAria')}
        className="shrink-0 text-[var(--text-tertiary)] transition-opacity hover:opacity-70"
      >
        <X size={12} />
      </button>
    </div>
  );
}
