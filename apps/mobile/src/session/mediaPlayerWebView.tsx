import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ComponentRef, type Ref } from 'react';
import { AppState, Platform, View, type StyleProp, type ViewStyle } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import { useWebViewLifetime } from './useWebViewLifetime';
import {
  buildMediaPlayerWebViewCommand,
  buildMediaPlayerWebViewHtml,
  parseMediaPlayerWebViewMessage,
  resolveMediaPlayerBaseUrl,
  type MobileMediaPlayerKind,
  type MobileMediaPlayerStatus,
} from '@/session/mediaPlayerWebViewHtml';
import { createMediaPlayerWebViewLifecycle } from '@/session/mediaPlayerWebViewLifecycle';
import { registerMobileMessageWebView } from '@/session/mobileMessageWebViewMetrics';
import { resolvedUrlKind, sanitizeDiagnosticText } from '@/debug/fileDiagnostics';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { useTheme } from '@/theme';

export interface AudioPlaybackControls {
  play(): void;
  pause(): void;
  seek(seconds: number): void;
  skip(seconds: number): void;
  mute(muted: boolean): void;
  rate(rate: number): void;
}

export function RemoteMediaPlayerWebView({
  kind,
  mimeType,
  onStatusChange,
  audioControlsRef,
  audioRouteLabel,
  style,
  testID,
  title,
  url,
  visible = true,
}: {
  kind: MobileMediaPlayerKind;
  mimeType?: string;
  onStatusChange?: (status: MobileMediaPlayerStatus) => void;
  audioControlsRef?: Ref<AudioPlaybackControls>;
  audioRouteLabel?: string;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  title?: string;
  url: string;
  visible?: boolean;
}) {
  const { colors } = useTheme();
  const webViewRef = useRef<ComponentRef<typeof WebView>>(null);
  const externalAudioControls = kind === 'audio' && audioControlsRef != null;
  const surface = externalAudioControls ? undefined : colors.surface;
  const chip = externalAudioControls ? undefined : colors.surfaceChip;
  const source = useMemo(() => ({
    html: buildMediaPlayerWebViewHtml({ kind, mimeType, title, url, surface, chip, externalAudioControls, audioRouteLabel }),
    baseUrl: resolveMediaPlayerBaseUrl(url),
  }), [kind, mimeType, title, url, surface, chip, externalAudioControls, audioRouteLabel]);
  const lifecycleRef = useRef(createMediaPlayerWebViewLifecycle());
  const mountedRef = useRef(true);
  const [reloadGeneration, setReloadGeneration] = useState(0);
  const renderer = useWebViewLifetime(source, reloadGeneration);
  const [terminated, setTerminated] = useState(false);
  const renderProcessRetried = useRef(false);
  useLayoutEffect(() => {
    renderProcessRetried.current = false;
    setTerminated(false);
  }, [kind, url]);
  useEffect(() => terminated ? undefined : registerMobileMessageWebView('media'), [terminated]);
  const lastLoggedStateRef = useRef<string | null>(null);
  const loggedAudioProgress = useRef(false);
  const loadStartedAtRef = useRef(Date.now());
  useEffect(() => {
    lastLoggedStateRef.current = null;
    loggedAudioProgress.current = false;
    loadStartedAtRef.current = Date.now();
    mobileDebugLog('debug', 'files', 'media player mounted', {
      kind, mimeType: mimeType ?? null, source: resolvedUrlKind(url), reloadGeneration,
    });
  }, [kind, mimeType, reloadGeneration, url]);
  const logPlayerFailure = useCallback((event: string, detail: Record<string, unknown>) => {
    mobileDebugLog('warn', 'files', event, { kind, ms: Date.now() - loadStartedAtRef.current, ...detail });
  }, [kind]);
  const pausePlayback = useCallback(() => {
    webViewRef.current?.postMessage(buildMediaPlayerWebViewCommand('pause'));
  }, []);
  useImperativeHandle(audioControlsRef, () => ({
    play: () => webViewRef.current?.postMessage(buildMediaPlayerWebViewCommand('play')),
    pause: pausePlayback,
    seek: (seconds) => webViewRef.current?.postMessage(buildMediaPlayerWebViewCommand('seek', seconds)),
    skip: (seconds) => webViewRef.current?.postMessage(buildMediaPlayerWebViewCommand('skip', seconds)),
    mute: (muted) => webViewRef.current?.postMessage(buildMediaPlayerWebViewCommand('mute', muted)),
    rate: (rate) => webViewRef.current?.postMessage(buildMediaPlayerWebViewCommand('rate', rate)),
  }), [pausePlayback]);
  const stopPlaybackAndLoading = useCallback(() => {
    pausePlayback();
    webViewRef.current?.stopLoading();
  }, [pausePlayback]);

  useEffect(() => {
    if (lifecycleRef.current.onVisibilityChange(visible)) pausePlayback();
  }, [pausePlayback, visible]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'background') {
        lifecycleRef.current.onBackground();
        stopPlaybackAndLoading();
        return;
      }
      if (state === 'active' && lifecycleRef.current.consumeReloadOnActive()) {
        setReloadGeneration(generation => generation + 1);
      }
    });
    return () => {
      subscription.remove();
      stopPlaybackAndLoading();
    };
  }, [stopPlaybackAndLoading]);

  useEffect(() => {
    return stopPlaybackAndLoading;
  }, [kind, stopPlaybackAndLoading, url]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopPlaybackAndLoading();
    };
  }, [stopPlaybackAndLoading]);

  const handleMessage = useCallback((event: WebViewMessageEvent) => {
    if (!mountedRef.current) return;
    const status = parseMediaPlayerWebViewMessage(event.nativeEvent.data);
    if (status && status.state !== lastLoggedStateRef.current) {
      lastLoggedStateRef.current = status.state;
      mobileDebugLog(status.state === 'error' ? 'warn' : 'debug', 'files', 'media player state', {
        kind,
        state: status.state,
        ms: Date.now() - loadStartedAtRef.current,
        duration: status.duration ?? null,
        mediaError: status.error ? sanitizeDiagnosticText(status.error) : null,
      });
    }
    const advanced = externalAudioControls ? status?.advanced === true
      : (status?.state === 'playing' || status?.state === 'ended') && (status.currentTime ?? 0) > 0;
    if (kind === 'audio' && advanced && !loggedAudioProgress.current) {
      loggedAudioProgress.current = true;
      mobileDebugLog('debug', 'files', 'audio playback advanced', { currentTime: status?.currentTime });
    }
    if (status) onStatusChange?.(status);
  }, [externalAudioControls, kind, onStatusChange]);

  return (
    <View style={style} testID={testID}>
      {!terminated && <WebView
        key={reloadGeneration}
        ref={webViewRef}
        allowsInlineMediaPlayback
        allowsFullscreenVideo={Platform.OS === 'android' && kind === 'video' ? true : undefined}
        allowsAirPlayForMediaPlayback={externalAudioControls && audioRouteLabel ? true : undefined}
        javaScriptEnabled
        mediaPlaybackRequiresUserAction={false}
        onLoadEnd={() => {
          if (!renderer.isCurrent()) return;
          lifecycleRef.current.onLoadEnd();
          if (externalAudioControls) webViewRef.current?.postMessage(buildMediaPlayerWebViewCommand('status'));
        }}
        onLoadStart={() => {
          if (!renderer.isCurrent()) return;
          lifecycleRef.current.onLoadStart();
          if (externalAudioControls) onStatusChange?.({ type: 'xdt-media-player/status', state: 'waiting', paused: true });
        }}
        onError={(event) => {
          if (!renderer.isCurrent()) return;
          logPlayerFailure('media player load error', {
            code: event.nativeEvent.code, domain: event.nativeEvent.domain,
            description: sanitizeDiagnosticText(String(event.nativeEvent.description ?? '')),
          });
          onStatusChange?.({ type: 'xdt-media-player/status', state: 'error' });
        }}
        onContentProcessDidTerminate={() => {
          logPlayerFailure('media player process terminated', {});
          if (externalAudioControls || kind === 'video') {
            onStatusChange?.({ type: 'xdt-media-player/status', state: 'error' });
          }
        }}
        onRenderProcessGone={() => {
          if (!renderer.finish()) return;
          logPlayerFailure('media player process terminated', {});
          if (kind === 'video' && !renderProcessRetried.current) {
            renderProcessRetried.current = true;
            setReloadGeneration(generation => generation + 1);
            return;
          }
          setTerminated(true);
          onStatusChange?.({ type: 'xdt-media-player/status', state: 'error' });
        }}
        onMessage={event => { if (renderer.isCurrent()) handleMessage(event); }}
        originWhitelist={['*']}
        scrollEnabled={false}
        source={source}
        style={{ backgroundColor: 'transparent', flex: 1 }}
      />}
    </View>
  );
}
