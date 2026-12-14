import { useEffect } from 'react';
import { Trans, useTranslation } from 'react-i18next';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';

export function ForgeOidcInstallConfirmHost() {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();

  useEffect(() => {
    return window.electronAPI.ghosts.onForgeOidcInstallConfirmRequest((payload) => {
      if (
        !payload ||
        typeof payload.requestId !== 'string' ||
        typeof payload.ghostId !== 'string' ||
        typeof payload.ghostName !== 'string' ||
        !Array.isArray(payload.hosts) ||
        !payload.hosts.every((host) => typeof host === 'string')
      ) {
        return;
      }
      const debug = payload.purpose === 'debug';
      void (async () => {
        let confirmed = false;
        try {
          confirmed = await confirm({
            title: t(debug
              ? 'settings.ghosts.forgeOidcInstallConfirm.debugTitle'
              : 'settings.ghosts.forgeOidcInstallConfirm.title'),
            description: t(debug
              ? 'settings.ghosts.forgeOidcInstallConfirm.debugDescription'
              : 'settings.ghosts.forgeOidcInstallConfirm.description'),
            content: (
              <dl className="space-y-3 text-13 text-[var(--confirm-desc)]">
                <div>
                  <dt className="text-[var(--text-tertiary)]">
                    {t('settings.ghosts.forgeOidcInstallConfirm.pluginNameLabel')}
                  </dt>
                  <dd className="mt-0.5 font-medium text-[var(--confirm-title)]">
                    {payload.ghostName}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--text-tertiary)]">
                    {t('settings.ghosts.forgeOidcInstallConfirm.pluginIdLabel')}
                  </dt>
                  <dd className="mt-0.5 font-mono text-[var(--confirm-title)]">
                    {payload.ghostId}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--text-tertiary)]">
                    {t(debug
                      ? 'settings.ghosts.forgeOidcInstallConfirm.debugHostsLabel'
                      : 'settings.ghosts.forgeOidcInstallConfirm.hostsLabel')}
                  </dt>
                  <dd className="mt-0.5 space-y-0.5 font-mono text-[var(--confirm-title)]">
                    {payload.hosts.map((host) => (
                      <div key={host}>{host}</div>
                    ))}
                  </dd>
                </div>
              </dl>
            ),
            maxWidth: 460,
            contentSelectable: true,
            describeContent: true,
            requireTypedConfirmation: {
              expected: payload.ghostId,
              label: (
                <Trans
                  i18nKey="settings.ghosts.forgeOidcInstallConfirm.typedIdLabel"
                  values={{ id: payload.ghostId }}
                  components={{
                    strong: <strong className="font-semibold text-[var(--confirm-title)]" />,
                  }}
                />
              ),
            },
            confirmText: t(debug
              ? 'settings.ghosts.forgeOidcInstallConfirm.debugConfirm'
              : 'settings.ghosts.forgeOidcInstallConfirm.confirm'),
            cancelText: t(debug
              ? 'settings.ghosts.forgeOidcInstallConfirm.debugCancel'
              : 'settings.ghosts.forgeOidcInstallConfirm.cancel'),
          });
        } finally {
          try {
            await window.electronAPI.ghosts.resolveForgeOidcInstallConfirm(
              payload.requestId,
              confirmed,
            );
          } catch {
          }
        }
      })();
    });
  }, [confirm, t]);

  return null;
}
