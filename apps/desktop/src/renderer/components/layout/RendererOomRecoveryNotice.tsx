import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import './renderer-oom-recovery-notice.css';

interface OomRecoveryPayload {
  reason: 'oom';
  route?: string;
}

export function RendererOomRecoveryNotice() {
  const [initialPayload] = useState<OomRecoveryPayload | null>(() => {
    const search = new URLSearchParams(window.location.search);
    if (search.get('oomRecovery') !== '1') return null;
    const route = search.get('oomRoute');
    return { reason: 'oom', ...(route ? { route } : {}) };
  });
  const [payload, setPayload] = useState(initialPayload);
  const navigate = useNavigate();
  const { t } = useTranslation();

  useEffect(() => {
    // Each OOM loads a new document. Use IPC only when the URL didn't supply the notice.
    if (!initialPayload) return window.electronAPI.onMainRendererOomRecovery?.(setPayload);

    // Consume the parameters before hash navigation copies them into more history entries.
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete('oomRecovery');
    cleanUrl.searchParams.delete('oomRoute');
    window.history.replaceState(
      window.history.state,
      '',
      `${cleanUrl.pathname}${cleanUrl.search}${cleanUrl.hash}`,
    );
  }, [initialPayload]);
  if (!payload) return null;

  const returnToSession = () => {
    if (payload.route?.startsWith('/')) navigate(payload.route);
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
          onClick={() => setPayload(null)}
        >
          ×
        </button>
      </div>
    </div>
  );
}
