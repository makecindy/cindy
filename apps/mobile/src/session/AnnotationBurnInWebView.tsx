import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { StyleSheet, View } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import {
  createAnnotationBurnInQueue,
  type AnnotationBurnInInput,
  type AnnotationBurnInResult,
} from '@/session/annotationBurnInQueue';
import { buildAnnotationBurnInHtml } from '@/session/imageAnnotationModel';

export type { AnnotationBurnInInput, AnnotationBurnInResult } from '@/session/annotationBurnInQueue';

export interface UseAnnotationBurnInResult {
  burnIn: (input: AnnotationBurnInInput) => Promise<AnnotationBurnInResult>;
  acquireWarm: () => () => void;
  host: ReactElement | null;
}

export function useAnnotationBurnIn(): UseAnnotationBurnInResult {
  const [hostKey, setHostKey] = useState<number | null>(null);
  const webViewRef = useRef<WebView | null>(null);
  const mountedKeyRef = useRef<number | null>(null);

  const queue = useMemo(() => createAnnotationBurnInQueue({
    mount: (key) => {
      mountedKeyRef.current = key;
      setHostKey(key);
    },
    unmount: () => {
      mountedKeyRef.current = null;
      setHostKey(null);
    },
    inject: (key, script) => {
      const webView = webViewRef.current;
      if (mountedKeyRef.current !== key || !webView) return false;
      webView.injectJavaScript(script);
      return true;
    },
  }), []);

  useEffect(() => () => queue.dispose(), [queue]);

  const burnIn = useCallback((input: AnnotationBurnInInput) => queue.burnIn(input), [queue]);
  const acquireWarm = useCallback(() => queue.acquireWarm(), [queue]);

  const host = useMemo<ReactElement | null>(() => {
    if (hostKey === null) return null;
    const key = hostKey;
    const onMessage = (event: WebViewMessageEvent) => queue.handleMessage(key, event.nativeEvent.data);
    return (
      <View pointerEvents="none" style={styles.hidden}>
        <WebView
          javaScriptEnabled
          key={key}
          onContentProcessDidTerminate={() => queue.handleProcessGone(key, 'content process terminated')}
          onError={() => queue.handleProcessGone(key, 'load error')}
          onMessage={onMessage}
          onRenderProcessGone={() => queue.handleProcessGone(key, 'render process gone')}
          originWhitelist={['*']}
          ref={webViewRef}
          scrollEnabled={false}
          setSupportMultipleWindows={false}
          source={{ html: buildAnnotationBurnInHtml(), baseUrl: 'https://xdt-maker-mobile.local' }}
          style={styles.webView}
        />
      </View>
    );
  }, [hostKey, queue]);

  return { burnIn, acquireWarm, host };
}

const styles = StyleSheet.create({
  hidden: {
    height: 1,
    left: 0,
    opacity: 0,
    position: 'absolute',
    top: 0,
    width: 1,
  },
  webView: { height: 1, width: 1 },
});
