import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import './renderer-oom-recovery-notice.css';

interface OomRecoveryPayload {
  reason: 'oom';
  route?: string;
}

export function RendererOomRecoveryNotice() {
  const [payload, setPayload] = useState<OomRecoveryPayload | null>(() => {
    const search = new URLSearchParams(window.location.search);
    if (search.get('oomRecovery') !== '1') return null;
    const route = search.get('oomRoute');
    return { reason: 'oom', ...(route ? { route } : {}) };
  });
  const navigate = useNavigate();
  const { t } = useTranslation();

  useEffect(() => window.electronAPI.onMainRendererOomRecovery?.(setPayload) ?? (() => {}), []);
  if (!payload) return null;

  const clearRecoveryUrl = () => {
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete('oomRecovery');
    cleanUrl.searchParams.delete('oomRoute');
    window.history.replaceState(
      window.history.state,
      '',
      `${cleanUrl.pathname}${cleanUrl.search}${cleanUrl.hash}`,
    );
  };

  const returnToSession = () => {
    if (payload.route?.startsWith('/')) navigate(payload.route);
    clearRecoveryUrl();
    setPayload(null);
  };

  return (
    <div className="renderer-oom-recovery-notice" role="status" aria-live="polite">
      <div className="renderer-oom-recovery-notice__message">
        {t('rendererOomRecovery.message')}
      </div>
      <div className="renderer-oom-recovery-notice__actions">
        <button type="button" onClick={returnToSession}>
          {t('rendererOomRecovery.return')}
        </button>
        <button
          type="button"
          className="renderer-oom-recovery-notice__close"
          aria-label={t('rendererOomRecovery.close')}
          onClick={() => {
            clearRecoveryUrl();
            setPayload(null);
          }}
        >
          ×
        </button>
      </div>
    </div>
  );
}
