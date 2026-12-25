import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { RichContentContext, useDeferredRichContent } from './richContentContext';
import { StyleSheet, View } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import { useWebViewLifetime } from './useWebViewLifetime';
import { Text } from '@/components/AppText';
import { buildMathWebViewHtml } from '@/session/mathWebViewHtml';
import { registerMobileMessageWebView } from '@/session/mobileMessageWebViewMetrics';
import { monoFont, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { useReadingMultiplier } from '@/theme/ReadingScaleContext';
import { lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { isWallpaperActive, useWallpaper } from '@/theme/wallpaper';

const MATH_WEBVIEW_MIN_HEIGHT = 44;
const MATH_WEBVIEW_MAX_HEIGHT = 320;
const MATH_WEBVIEW_DEFAULT_HEIGHT = MATH_WEBVIEW_MIN_HEIGHT + 16;

const MATH_WEBVIEW_HEIGHT_EPSILON = 3;

const measuredHeightCache = new Map<string, number>();
const MEASURED_HEIGHT_CACHE_CAP = 200;

function rememberMeasuredHeight(key: string, height: number): void {
  if (measuredHeightCache.size >= MEASURED_HEIGHT_CACHE_CAP && !measuredHeightCache.has(key)) {
    const oldest = measuredHeightCache.keys().next().value;
    if (oldest !== undefined) measuredHeightCache.delete(oldest);
  }
  measuredHeightCache.set(key, height);
}

export function MathFormulaWebView({
  active = true,
  source,
  testID,
}: {
  active?: boolean;
  source: string;
  testID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { selected: wallpaper, appearance: paperAppearance } = useWallpaper();
  const wallpaperActive = isWallpaperActive(wallpaper, paperAppearance);
  const mathBackground = wallpaperActive ? 'transparent' : colors.surface;
  const readingMultiplier = useReadingMultiplier();
  const runtime = useContext(RichContentContext);
  const [width, setWidth] = useState(0);
  const [recoveryCount, setRecoveryCount] = useState(0);
  const heightCacheKey = JSON.stringify([source, width, readingMultiplier]);
  const cacheKey = JSON.stringify(['math', heightCacheKey, mathBackground, colors.textPrimary, colors.textSecondary]);
  useEffect(() => {
    setRecoveryCount(0);
  }, [cacheKey, active]);
  const cachedMarkup = useMemo(() => active ? runtime?.get(cacheKey) : undefined, [runtime, cacheKey, active]);
  const mountWebView = useDeferredRichContent(active && (!runtime || width > 0), cacheKey) && recoveryCount < 2;
  const renderIdentityRef = useRef({ active, cacheKey });
  const renderGenerationRef = useRef(0);
  if (
    renderIdentityRef.current.active !== active
    || renderIdentityRef.current.cacheKey !== cacheKey
  ) {
    renderIdentityRef.current = { active, cacheKey };
    renderGenerationRef.current += 1;
  }
  const renderGeneration = renderGenerationRef.current;
  const renderer = useWebViewLifetime(renderGeneration, recoveryCount);
  const recoverRenderer = () => {
    if (renderer.finish()) setRecoveryCount(recoveryCount + 1);
  };
  const [height, setHeight] = useState(
    () => measuredHeightCache.get(heightCacheKey) ?? MATH_WEBVIEW_DEFAULT_HEIGHT,
  );
  const heightRef = useRef(height);
  const katexHeightAppliedRef = useRef(false);
  useEffect(() => {
    const cachedHeight = measuredHeightCache.get(heightCacheKey);
    const nextHeight = cachedHeight ?? MATH_WEBVIEW_DEFAULT_HEIGHT;
    katexHeightAppliedRef.current = cachedHeight !== undefined;
    heightRef.current = nextHeight;
    setHeight((current) => current === nextHeight ? current : nextHeight);
  }, [heightCacheKey]);
  useEffect(() => {
    if (!mountWebView) return undefined;
    return registerMobileMessageWebView('math');
  }, [mountWebView]);
  const html = useMemo(
    () =>
      mountWebView
        ? buildMathWebViewHtml(source, {
            background: mathBackground,
            textPrimary: colors.textPrimary,
            textSecondary: colors.textSecondary,
          }, cachedMarkup, !!runtime, readingMultiplier)
        : '',
    [mountWebView, cachedMarkup, mathBackground, colors.textPrimary, colors.textSecondary, source, runtime, readingMultiplier],
  );
  const onMessage = useCallback((event: WebViewMessageEvent) => {
    if (!renderer.isCurrent() || !active || renderGenerationRef.current !== renderGeneration) return;
    try {
      const payload = JSON.parse(event.nativeEvent.data) as {
        kind?: string;
        stage?: string;
        height?: number;
        markup?: unknown;
      };
      if (payload.kind === 'math-rendered') {
        if (typeof payload.markup === 'string' && payload.markup.length <= 200_000) {
          runtime?.set(cacheKey, payload.markup);
        }
        return;
      }
      if (payload.kind !== 'math-height' || typeof payload.height !== 'number') return;
      if (!Number.isFinite(payload.height) || payload.height <= 0) return;
      const isFinalStage = payload.stage === 'katex';
      if (!isFinalStage && (measuredHeightCache.has(heightCacheKey) || katexHeightAppliedRef.current)) {
        return;
      }
      const next = Math.min(
        Math.max(Math.ceil(payload.height), MATH_WEBVIEW_MIN_HEIGHT),
        MATH_WEBVIEW_MAX_HEIGHT,
      );
      if (isFinalStage) {
        katexHeightAppliedRef.current = true;
        rememberMeasuredHeight(heightCacheKey, next);
      }
      if (Math.abs(next - heightRef.current) < MATH_WEBVIEW_HEIGHT_EPSILON) return;
      heightRef.current = next;
      setHeight(next);
    } catch {
    }
  }, [active, renderGeneration, heightCacheKey, cacheKey, runtime, renderer]);
  const showSource = active && recoveryCount >= 2;
  return (
    <View style={[styles.container, wallpaperActive && styles.containerTransparent, !showSource && { height }]} testID={testID}
      onLayout={runtime ? (event) => setWidth(Math.round(event.nativeEvent.layout.width)) : undefined}>
      {mountWebView ? <WebView
        key={`${cacheKey}:${recoveryCount}`}
        automaticallyAdjustContentInsets={false}
        javaScriptEnabled
        nestedScrollEnabled
        onMessage={onMessage}
        onContentProcessDidTerminate={recoverRenderer}
        onRenderProcessGone={recoverRenderer}
        originWhitelist={['*']}
        scrollEnabled
        setSupportMultipleWindows={false}
        source={{
          html,
          baseUrl: 'https://xdt-maker-mobile.local',
        }}
        style={[styles.webView, { height }]}
      /> : showSource ? (
        <Text selectable style={[styles.source, { fontSize: typeScale.footnote * readingMultiplier, lineHeight: lineHeight.caption * readingMultiplier }]}>
          {source.trim()}
        </Text>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  container: {
    alignSelf: 'stretch',
    backgroundColor: colors.surface,
    borderRadius: radius.container,
    overflow: 'hidden',
    width: '100%',
  },
  containerTransparent: {
    backgroundColor: 'transparent',
  },
  webView: {
    backgroundColor: 'transparent',
    width: '100%',
  },
  source: {
    padding: spacing.sm,
    fontFamily: monoFont,
    color: colors.textSecondary,
  },
});
