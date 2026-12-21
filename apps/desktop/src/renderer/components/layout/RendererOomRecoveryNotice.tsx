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

  const returnToSession = () => {
    if (payload.route?.startsWith('/')) navigate(payload.route);
    const cleanUrl = `${window.location.pathname}${window.location.hash}`;
    window.history.replaceState(window.history.state, '', cleanUrl);
    setPayload(null);
  };

  return (
    <div className="renderer-oom-recovery-notice" role="status" aria-live="polite">
      <div className="renderer-oom-recovery-notice__message">
        {t('rendererOomRecovery.message')}
      </div>
      <button type="button" onClick={returnToSession}>
        {t('rendererOomRecovery.return')}
      </button>
      <button
        type="button"
        className="renderer-oom-recovery-notice__close"
        aria-label={t('rendererOomRecovery.close')}
        onClick={() => setPayload(null)}
      >
        ×
      </button>
    </div>
  );
}
