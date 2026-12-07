import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { browserWebviewPool } from '../../lib/browserWebviewPool';
import { retainBrowserTab, subscribeTabResourceEvent } from '../../lib/rsbBrowserBridge';

/** Retention is explicit, runtime-only and independent from any page-write approval. */
export function BrowserRetentionControl({ sessionId, tabId }: { sessionId: string; tabId: string }) {
  const { t } = useTranslation();
  const retained = useSyncExternalStore(browserWebviewPool.onRetentionChange, () => browserWebviewPool.isRetained(tabId));
  const pendingConfirmation = useSyncExternalStore(browserWebviewPool.onRetentionChange, () => browserWebviewPool.isRetentionUnknown(tabId));
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const unknown = pendingConfirmation || failed;
  const [pressure, setPressure] = useState(false);
  useEffect(() => subscribeTabResourceEvent(tabId, (event) => {
    if (event.kind !== 'retention-pressure') return;
    try {
      if (browserWebviewPool.peek(tabId)?.webview.getWebContentsId() === event.webContentsId) setPressure(true);
    } catch { /* Guest disappeared; the existing crash banner owns feedback. */ }
  }), [tabId]);
  const change = async () => {
    setBusy(true);
    try {
      await retainBrowserTab(sessionId, tabId, unknown ? undefined : !retained);
      setFailed(false);
      setPressure(false);
    } catch { setFailed(true); }
    finally { setBusy(false); }
  };
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-border px-2 py-1 text-xs text-[var(--text-secondary)]">
      <Button variant="secondary" size="sm" compact disabled={busy} aria-pressed={retained && !unknown} onClick={() => void change()}>
        {t(unknown ? 'rightSidebar.browser.retention.check' : retained ? 'rightSidebar.browser.retention.release' : 'rightSidebar.browser.retention.keep')}
      </Button>
      <span role={unknown || pressure ? 'status' : undefined}>
        {t(unknown ? 'rightSidebar.browser.retention.unknown' : pressure ? 'rightSidebar.browser.retention.pressure' : retained ? 'rightSidebar.browser.retention.kept' : 'rightSidebar.browser.retention.hint')}
      </span>
    </div>
  );
}
