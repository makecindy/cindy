import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { AppState } from 'react-native';
import native from '../../modules/cindy-html-preview/src/CindyHtmlPreviewModule';
import type { WebViewNavigation } from 'react-native-webview/lib/WebViewTypes';
import type { HtmlPreviewProgress, MobileHtmlPreview, PrepareMobileHtmlPreview } from './mobileHtmlPreview';
import { htmlSnapshotLocation } from './htmlDirectorySnapshot';
import { errorText } from '@/debug/fileDiagnostics';
import { mobileDebugLog } from '@/debug/mobileDebugLog';

export function useHtmlSnapshot(absPath: string, enabled: boolean, prepare: PrepareMobileHtmlPreview) {
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  const [epoch, setEpoch] = useState(0);
  const navigation = useRef<{ preview: MobileHtmlPreview; url: string } | null>(null);
  const [result, setResult] = useState<{
    preview?: MobileHtmlPreview; error?: unknown; path?: string; prepare?: PrepareMobileHtmlPreview; epoch?: number;
    progress?: HtmlPreviewProgress;
  }>({});
  const painted = useRef<MobileHtmlPreview | undefined>(undefined);
  const canResume = useEffectEvent(() => !!result.preview && painted.current === result.preview);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'inactive') return;
      if (state === 'background' && native?.retainsPreviewOnBackground && canResume()) return;
      setForeground(state === 'active');
    });
    return () => subscription.remove();
  }, []);
  useEffect(() => {
    setResult({});
    if (!enabled || !foreground) {
      setEpoch(0);
      return;
    }
    if (AppState.currentState === 'background') {
      setForeground(false);
      return;
    }
    const controller = new AbortController();
    const startedAt = Date.now();
    let preview: MobileHtmlPreview | undefined;
    void prepare(absPath, controller.signal, (progress) => {
      if (!controller.signal.aborted) setResult((previous) => ({ ...previous, progress, path: absPath, prepare, epoch }));
    }, epoch === 0).then(async (value) => {
      preview = value;
      mobileDebugLog('debug', 'files', 'html preview prepared', {
        ms: Date.now() - startedAt, onDemand: value.onDemand === true, aborted: controller.signal.aborted,
      });
      if (controller.signal.aborted) { void value.close().catch(() => {}); return; }
      navigation.current = { preview: value, url: value.url };
      setResult((previous) => ({ ...previous, preview: value, path: absPath, prepare, epoch }));
      const fresh = await value.updated;
      if (fresh) {
        if (controller.signal.aborted) void fresh.close().catch(() => {});
        else {
          const target = new URL(navigation.current?.url ?? value.url);
          const bootstrap = new URL(value.url);
          const atEntry = target.origin === bootstrap.origin && (target.pathname === bootstrap.pathname
            || decodeURIComponent(target.pathname) === '/' + htmlSnapshotLocation(absPath).entry);
          if (atEntry) setResult({ preview: fresh, path: absPath, prepare, epoch });
        }
      }
    }).catch((error: unknown) => {
      mobileDebugLog(controller.signal.aborted ? 'debug' : 'warn', 'files', 'html preview prepare failed', {
        ms: Date.now() - startedAt, aborted: controller.signal.aborted, error: errorText(error),
      });
      if (!controller.signal.aborted) setResult((previous) => previous.preview ? previous : { error, path: absPath, prepare, epoch });
    });
    return () => {
      controller.abort();
      painted.current = undefined;
      if (navigation.current?.preview === preview) navigation.current = null;
      void preview?.close().catch(() => {});
    };
  }, [absPath, enabled, foreground, prepare, epoch]);
  const current = enabled && foreground && result.path === absPath && result.prepare === prepare && result.epoch === epoch;
  const token = current ? result.preview?.serverToken : undefined;
  useEffect(() => {
    if (!token || !native?.retainsPreviewOnBackground) return;
    const subscription = native.addListener('previewLost', event => {
      if (event.token === token) setEpoch(value => value + 1);
    });
    return () => subscription.remove();
  }, [token]);
  return {
    preview: current ? result.preview : undefined,
    onReady: () => { painted.current = result.preview; },
    error: current ? result.error : undefined,
    progress: current ? result.progress : undefined,
    onNavigationStateChange: (preview: MobileHtmlPreview, state: Pick<WebViewNavigation, 'url'>) => {
      if (navigation.current?.preview === preview) navigation.current.url = state.url;
    },
    foreground, retry: () => setEpoch((value) => value + 1),
  };
}
