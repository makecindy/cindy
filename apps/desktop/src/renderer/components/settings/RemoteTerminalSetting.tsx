import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Switch } from '@/components/ui/switch';
import { remoteControlSettings } from './RemoteControlSection.settings-search';

/**
 * Explicit local opt-in for interactive Remote Terminal (CLI) over Device Link.
 *
 * Defaults to false. Same-account only (shared-task & provider-share guests are
 * always refused at dispatch); turning off immediately terminates active remote
 * terminal sessions on this computer.
 */
export function RemoteTerminalSetting() {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const revision = useRef(0);

  useEffect(() => {
    const api = window.electronAPI?.deviceLink;
    if (!api?.getState || !api.setRemoteTerminalEnabled) return;
    let cancelled = false;
    const current = revision.current;
    void api
      .getState()
      .then((state) => {
        if (!cancelled && current === revision.current) {
          setEnabled(state.remoteTerminalEnabled === true);
        }
      })
      .catch(() => {
        if (!cancelled && current === revision.current) setError(true);
      });
    const off = api.onRemoteTerminalEnabledChanged?.((payload) => {
      if (!cancelled) {
        revision.current += 1;
        setEnabled(payload.remoteTerminalEnabled === true);
      }
    });
    return () => {
      cancelled = true;
      off?.();
    };
  }, []);

  if (!window.electronAPI?.deviceLink?.setRemoteTerminalEnabled) return null;

  return (
    <section
      id={remoteControlSettings.remoteTerminal.targetId}
      aria-label={t('remoteTerminal.allow')}
      className="flex flex-col gap-2 rounded-lg bg-[var(--settings-input-bg)] p-3"
    >
      <div className="flex items-center justify-between gap-4">
        <div className="flex flex-col gap-1">
          <p className="text-13 font-medium text-[var(--text-primary)]">
            {t('remoteTerminal.allow')}
          </p>
          <p className="text-12 text-[var(--text-tertiary)]">{t('remoteTerminal.allowHint')}</p>
          {error && (
            <p role="alert" className="text-12 text-[var(--text-primary)]">
              {t('remoteTerminal.saveError')}
            </p>
          )}
        </div>
        <Switch
          data-setting-id={remoteControlSettings.remoteTerminal.id}
          aria-label={t('remoteTerminal.allow')}
          disabled={busy}
          checked={enabled}
          onCheckedChange={(next) => {
            const setRemoteTerminalEnabled = window.electronAPI?.deviceLink?.setRemoteTerminalEnabled;
            if (!setRemoteTerminalEnabled) return;
            const current = ++revision.current;
            setBusy(true);
            setError(false);
            void setRemoteTerminalEnabled(next)
              .then((res) => {
                if (revision.current !== current) return;
                setEnabled(res.remoteTerminalEnabled);
              })
              .catch(() => {
                if (revision.current !== current) return;
                setError(true);
              })
              .finally(() => {
                if (revision.current === current) setBusy(false);
              });
          }}
        />
      </div>
    </section>
  );
}
