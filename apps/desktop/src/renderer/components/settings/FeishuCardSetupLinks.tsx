import {
  FEISHU_GROUP_HISTORY_SCOPE, FEISHU_PERSONAL_IMPORT_SCOPES, feishuCardSetupLinks, feishuPersonalPermissionsJson,
} from '@cindy/maker-shared/feishu-card-setup';
import { ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { toast } from '@/lib/toast';

export function FeishuCardSetupLinks({ service, appId, manual = false }: {
  service: 'feishu' | 'lark' | undefined;
  appId?: string | null;
  manual?: boolean;
}) {
  const { t } = useTranslation();
  const urls = feishuCardSetupLinks(service, appId, []);
  if (!urls) return null;
  const history = feishuCardSetupLinks(service, appId, [FEISHU_GROUP_HISTORY_SCOPE])?.app?.permission;
  const showGuide = manual || !!urls.app;
  const copyPermissions = async () => {
    try {
      await navigator.clipboard.writeText(feishuPersonalPermissionsJson());
      toast.success(t('settings.feishuBot.cardSetup.copied'));
    } catch {
      toast.error(t('settings.feishuBot.cardSetup.copyFailed'));
    }
  };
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
          <li>{t('bots.channels.add.feishu.stepCreate')}</li>
          <li>{t('bots.channels.add.feishu.stepCredentials')}</li>
          <li>{t('bots.channels.add.feishu.stepConnect', { service: serviceName })}</li>
        </ol>
      ) : (
        <p className="text-12 leading-relaxed text-[var(--settings-section-desc)]">
          {t('settings.feishuBot.qr.cardActionHint')}
          {urls.app && <> {t('settings.feishuBot.cardSetup.releaseHint')}</>}
        </p>
      )}
      {showGuide && (
        <details className="rounded-xl border border-[var(--border-default)] px-3 py-2 text-12 text-[var(--text-secondary)]">
          <summary className="cursor-pointer font-medium text-[var(--text-primary)]">
            {t('settings.feishuBot.cardSetup.guide')}
          </summary>
          <div className="mt-2 flex flex-col gap-2 leading-relaxed">
            <p>{t('settings.feishuBot.cardSetup.importHint')}</p>
            <div>
              <Button type="button" variant="secondary" size="sm"
                data-settings-search-action="Copy the recommended Feishu permission JSON"
                onClick={() => void copyPermissions()}>
                {t('settings.feishuBot.cardSetup.copyJson')}
              </Button>
            </div>
            <ul className="space-y-1">
              {FEISHU_PERSONAL_IMPORT_SCOPES.map((scope, index) => (
                <li key={scope} className="flex flex-wrap items-baseline gap-x-2">
                  <span>{t(`settings.feishuBot.cardSetup.scope${index}`)}</span>
                  <code className="break-all font-mono">{scope}</code>
                </li>
              ))}
            </ul>
            <div className="rounded-lg border border-[var(--border-default)] p-2">
              <p>{t('settings.feishuBot.cardSetup.historyHint')} <code className="break-all font-mono">{FEISHU_GROUP_HISTORY_SCOPE}</code></p>
              {history && (
                <Button type="button" variant="secondary" tone="quiet" size="sm"
                  data-settings-search-action="Open the optional group message history permission"
                  onClick={() => void window.electronAPI.openExternal(history)}>
                  {t('settings.feishuBot.cardSetup.historyLink')} <ExternalLink size={12} aria-hidden />
                </Button>
              )}
            </div>
            <p>{t('settings.feishuBot.cardSetup.callbackHint')} <code className="inline-block max-w-full break-all font-mono">(card.action.trigger)</code></p>
          </div>
        </details>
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
