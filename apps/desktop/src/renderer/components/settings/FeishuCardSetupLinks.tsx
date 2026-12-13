import { feishuCardSetupLinks } from '@cindy/maker-shared/feishu-card-setup';
import { ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';

export function FeishuCardSetupLinks({ service, appId, manual = false }: {
  service: 'feishu' | 'lark' | undefined;
  appId?: string | null;
  manual?: boolean;
}) {
  const { t } = useTranslation();
  const urls = feishuCardSetupLinks(service, appId);
  if (!urls) return null;
  const serviceName = t(`settings.feishuBot.services.${service}`);
  const actions = urls.app ? [
    { label: t('settings.feishuBot.cardSetup.permission'), url: urls.app.permission },
    { label: t('settings.feishuBot.cardSetup.callback'), url: urls.app.callback },
    { label: t('settings.feishuBot.cardSetup.version'), url: urls.app.version },
  ] : [
    { label: t('settings.feishuBot.qr.cardActionHintAction', { service: serviceName }), url: urls.platform },
  ];
  return (
    <div className="flex flex-col gap-2 py-1" data-feishu-card-setup="">
      {manual ? (
        <ol className="list-decimal space-y-1 pl-4 text-12 leading-relaxed text-[var(--settings-section-desc)]">
          <li>{t('bots.channels.add.feishu.stepCreate')} {t('settings.feishuBot.cardSetup.permissionStep')}</li>
          <li>{t('bots.channels.add.feishu.stepCredentials')}</li>
          <li>{t('bots.channels.add.feishu.stepConnect', { service: serviceName })}</li>
        </ol>
      ) : (
        <p className="text-12 leading-relaxed text-[var(--settings-section-desc)]">
          {t('settings.feishuBot.qr.cardActionHint')}
          {urls.app && <> {t('settings.feishuBot.cardSetup.releaseHint')}</>}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {actions.map(({ label, url }) => (
          <Button key={url} type="button" variant="secondary" tone="quiet" size="sm"
            data-settings-search-action="Open the app configuration in the developer console"
            onClick={() => void window.electronAPI.openExternal(url)}>
            {label} <ExternalLink size={12} aria-hidden />
          </Button>
        ))}
      </div>
    </div>
  );
}
