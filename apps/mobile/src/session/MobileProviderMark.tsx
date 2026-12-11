import { memo, useId, useState, type ReactNode } from 'react';
import { Image } from 'expo-image';
import { utf8Bytes } from '@cindy/device-link';
import { StyleSheet, View } from 'react-native';
import { Text } from '@/components/AppText';
import Svg, { Defs, G, LinearGradient, Path, Stop } from 'react-native-svg';
import { Sparkles } from 'lucide-react-native';

import {
  ANTHROPIC_PROVIDER_PATH,
  OPENAI_PROVIDER_PATH,
  XD_ASPECT,
  XD_SYMBOL_PATHS,
  XD_VIEW_BOX,
} from '@/components/vendorIconPaths';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight as fontWeightToken, lineHeight, radius, typeScale } from '@/theme/tokens';
import {
  MODEL_SPECTRUM_COLORS,
  PROVIDER_LOGO_PATHS,
  CINDY_MARK_TRANSFORM, CINDY_MARK_PATH, CINDY_MARK_EARRING_PATH, CINDY_MARK_EARRING_COLOR,
  CONNECTION_BRANDS, isConnectionBrand, isProviderConnectionImage,
  isProviderLogoKind,
  resolveProviderLogoKind,
  type ProviderLogoRouting,
} from '@cindy/model-providers/branding';
import { resolveModelIconKind } from '@cindy/model-providers/sections';

import { providerMonogram } from './providerModelSections';
import { RemoteSourceMark, RoutedCornerMark } from './RemoteSourceMark';
import { isMobileSourceRouteProviderId } from './sourceRouteProviders';
import { resolveProviderSvgColorScheme } from './resolveProviderSvgColorScheme';
export { RoutedCornerMark };

const MARK_SIZE = 18;
const GLYPH_SIZE = 13;
const ROUTE_FALLBACK_STROKE = 2.2;
const XD_WIDTH = GLYPH_SIZE + 2;

const GLYPH_INSET = { x: (MARK_SIZE - GLYPH_SIZE) / 2, y: (MARK_SIZE - GLYPH_SIZE) / 2 };
const XD_INSET = { x: (MARK_SIZE - XD_WIDTH) / 2, y: (MARK_SIZE - XD_WIDTH * XD_ASPECT) / 2 };
const MONOGRAM_INSET = { x: 0, y: 0 };

function withRemote(
  node: ReactNode,
  remote: boolean | undefined,
  inset: { x: number; y: number },
  color: string,
  routed?: boolean,
) {
  if (routed) {
    return (
      <RoutedCornerMark color={color} inset={inset} size={MARK_SIZE}>
        {node}
      </RoutedCornerMark>
    );
  }
  if (!remote) return node;
  return (
    <RemoteSourceMark color={color} inset={inset} size={MARK_SIZE}>
      {node}
    </RemoteSourceMark>
  );
}

const makeStyles = (c: ThemeColors) =>
  StyleSheet.create({
    monogram: {
      alignItems: 'center',
      borderColor: c.borderStrong,
      borderRadius: radius.micro,
      borderWidth: 1,
      height: MARK_SIZE,
      justifyContent: 'center',
      width: MARK_SIZE,
    },
    monogramText: {
      color: c.textSecondary,
      fontSize: typeScale.micro,
      lineHeight: lineHeight.micro,
      fontWeight: fontWeightToken.semibold,
      includeFontPadding: false,
      textAlign: 'center',
    },
    markBox: {
      alignItems: 'center',
      height: MARK_SIZE,
      justifyContent: 'center',
      width: MARK_SIZE,
    },
  });

export interface MobileProviderMarkProps {
  providerId?: string;
  routing?: ProviderLogoRouting;
  logoKind?: string;
  customIcon?: string;
  name: string;
  color?: string;
  remote?: boolean;
  routed?: boolean;
}

const MAX_THEMED_SVG_SOURCE_CACHE = 256;
const themedSvgSourceCache = new Map<string, { uri: string }>();

function bytesToBinaryString(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x4000;
  let result = '';
  for (let offset = 0; offset < bytes.length; offset += CHUNK_SIZE) {
    const end = Math.min(offset + CHUNK_SIZE, bytes.length);
    const codes: number[] = new Array(end - offset);
    for (let i = offset; i < end; i++) codes[i - offset] = bytes[i]!;
    result += String.fromCharCode(...codes);
  }
  return result;
}

export function resolveThemedProviderSvgSource(svg: string, mode: 'light' | 'dark'): { uri: string } {
  if (isProviderConnectionImage(svg)) {
    const existing = themedSvgSourceCache.get(svg);
    if (existing) return existing;
    const source = { uri: svg };
    if (themedSvgSourceCache.size >= MAX_THEMED_SVG_SOURCE_CACHE) {
      const oldest = themedSvgSourceCache.keys().next().value;
      if (oldest !== undefined) themedSvgSourceCache.delete(oldest);
    }
    themedSvgSourceCache.set(svg, source);
    return source;
  }
  const cacheKey = `${mode}\0${svg}`;
  const existing = themedSvgSourceCache.get(cacheKey);
  if (existing) return existing;
  const themedSvg = resolveProviderSvgColorScheme(svg, mode);
  const uri = `data:image/svg+xml;base64,${btoa(bytesToBinaryString(utf8Bytes(themedSvg)))}`;
  const source = { uri };
  if (themedSvgSourceCache.size >= MAX_THEMED_SVG_SOURCE_CACHE) {
    const oldest = themedSvgSourceCache.keys().next().value;
    if (oldest !== undefined) themedSvgSourceCache.delete(oldest);
  }
  themedSvgSourceCache.set(cacheKey, source);
  return source;
}

export function MobileProviderMark(props: MobileProviderMarkProps) {
  const { mode } = useTheme();
  return <MobileProviderMarkInner {...props} mode={mode} />;
}

const MobileProviderMarkInner = memo(function MobileProviderMarkInner({
  mode,
  ...props
}: MobileProviderMarkProps & { mode: 'light' | 'dark' }) {
  const fallback = <DefaultProviderMark {...props} />;
  if (typeof props.customIcon !== 'string' || !props.customIcon) return fallback;
  return (
    <MobileCustomProviderIcon
      key={props.customIcon}
      svg={props.customIcon}
      mode={mode}
      color={props.color}
      remote={props.remote}
      routed={props.routed}
    >
      {fallback}
    </MobileCustomProviderIcon>
  );
});

const MobileCustomProviderIcon = memo(function MobileCustomProviderIcon({ svg, mode, children, color, remote, routed }: {
  svg: string;
  mode: 'light' | 'dark';
  children: ReactNode;
  color?: string;
  remote?: boolean;
  routed?: boolean;
}) {
  const source = resolveThemedProviderSvgSource(svg, mode);
  return (
    <MobileProviderImage
      key={source.uri}
      source={source}
      fallback={children}
      color={color}
      remote={remote}
      routed={routed}
    />
  );
});

const MobileProviderImage = memo(function MobileProviderImage({ source, fallback, color, remote, routed }: {
  source: { uri: string };
  fallback: ReactNode;
  color?: string;
  remote?: boolean;
  routed?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  if (failed) return fallback;
  return withRemote(
    <View accessible={false} style={styles.markBox}>
      <Image source={source} contentFit="contain" style={{ width: GLYPH_SIZE, height: GLYPH_SIZE }}
        onError={() => setFailed(true)} />
    </View>,
    remote,
    GLYPH_INSET,
    color ?? colors.textSecondary,
    routed,
  );
});

const DefaultProviderMark = memo(function DefaultProviderMark({
  providerId,
  routing,
  logoKind,
  name,
  color,
  remote,
  routed,
}: MobileProviderMarkProps) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const fill = color ?? colors.textSecondary;

  const selected = isProviderLogoKind(logoKind)
    ? logoKind
    : resolveProviderLogoKind(providerId ?? '', routing);
  const kind = isConnectionBrand(selected) ? CONNECTION_BRANDS[selected] : selected;

  switch (kind) {
    case 'anthropic':
      return withRemote(
        <View accessible={false} style={styles.markBox}>
          <Svg width={GLYPH_SIZE} height={GLYPH_SIZE} viewBox="0 0 24 24">
            <Path d={ANTHROPIC_PROVIDER_PATH} fill={fill} />
          </Svg>
        </View>,
        remote,
        GLYPH_INSET,
        fill,
        routed,
      );
    case 'openai-spectrum':
      return withRemote(<View accessible={false} style={styles.markBox}><OpenAISpectrumArtwork fill={fill} /></View>, remote, GLYPH_INSET, fill, routed);
    case 'openai':
      return withRemote(
        <View accessible={false} style={styles.markBox}>
          <Svg width={GLYPH_SIZE} height={GLYPH_SIZE} viewBox="0 0 24 24">
            <Path d={OPENAI_PROVIDER_PATH} fill={fill} />
          </Svg>
        </View>,
        remote,
        GLYPH_INSET,
        fill,
        routed,
      );
    case 'cindy':
      return withRemote(<View accessible={false} style={styles.markBox}><CindyArtwork fill={fill} /></View>, remote, GLYPH_INSET, fill, routed);
    case 'xd':
      return withRemote(
        <View accessible={false} style={styles.markBox}>
          <Svg width={XD_WIDTH} height={XD_WIDTH * XD_ASPECT} viewBox={XD_VIEW_BOX}>
            {XD_SYMBOL_PATHS.map((p) => (
              <Path key={p} d={p} fill={fill} />
            ))}
          </Svg>
        </View>,
        remote,
        XD_INSET,
        fill,
        routed,
      );
  }

  if (kind) {
    return withRemote(
      <View accessible={false} style={styles.markBox}>
        <Svg width={GLYPH_SIZE} height={GLYPH_SIZE} viewBox="0 0 24 24">
          <Path d={PROVIDER_LOGO_PATHS[kind]} fill={fill} />
        </Svg>
      </View>,
      remote,
      GLYPH_INSET,
      fill,
      routed,
    );
  }

  if (isMobileSourceRouteProviderId(providerId)) {
    return withRemote(
      <View accessible={false} style={styles.markBox}>
        <Sparkles color={fill} size={GLYPH_SIZE} strokeWidth={ROUTE_FALLBACK_STROKE} />
      </View>,
      remote,
      GLYPH_INSET,
      fill,
      routed,
    );
  }

  return withRemote(
    <View style={[styles.monogram, { borderColor: fill }]}>
      <Text style={[styles.monogramText, color ? { color } : null]}>
        {providerMonogram(name)}
      </Text>
    </View>,
    remote,
    MONOGRAM_INSET,
    fill,
    routed,
  );
});

export interface MobileModelIconMarkProps {
  icon?: string;
  providerId?: string;
  routing?: ProviderLogoRouting;
  logoKind?: string;
  customIcon?: string;
  name: string;
  color?: string;
  remote?: boolean;
  routed?: boolean;
}

export const MobileModelIconMark = memo(function MobileModelIconMark({
  icon,
  customIcon,
  providerId,
  routing,
  logoKind,
  name,
  color,
  remote,
  routed,
}: MobileModelIconMarkProps) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const kind = resolveModelIconKind(icon, logoKind, customIcon);
  if (kind) {
    const fill = color ?? colors.textSecondary;
    if (kind === 'cindy') {
      return withRemote(<View accessible={false} style={styles.markBox}><CindyArtwork fill={fill} /></View>, remote, GLYPH_INSET, fill, routed);
    }

    return withRemote(
      <View accessible={false} style={styles.markBox}>
        <Svg width={GLYPH_SIZE} height={GLYPH_SIZE} viewBox="0 0 24 24">
          <Path
            d={kind === 'claude' ? ANTHROPIC_PROVIDER_PATH : OPENAI_PROVIDER_PATH}
            fill={fill}
          />
        </Svg>
      </View>,
      remote,
      GLYPH_INSET,
      fill,
      routed,
    );
  }
  return (
    <MobileProviderMark
      color={color}
      name={name}
      providerId={providerId}
      routing={routing}
      logoKind={logoKind}
      customIcon={customIcon}
      remote={remote}
      routed={routed}
    />
  );
});

function CindyArtwork({ fill }: { fill: string }) {
  return <Svg width={GLYPH_SIZE} height={GLYPH_SIZE} viewBox="0 0 24 24">
    <G transform={CINDY_MARK_TRANSFORM}>
      <Path d={CINDY_MARK_PATH} fill={fill} />
      <Path d={CINDY_MARK_EARRING_PATH} fill={CINDY_MARK_EARRING_COLOR} />
    </G>
  </Svg>;
}

function OpenAISpectrumArtwork({ fill }: { fill: string }) {
  const { mode } = useTheme();
  const gradientId = `openai-spectrum-${useId().replace(/:/g, '')}`;
  const colors = MODEL_SPECTRUM_COLORS[mode];
  return <Svg width={GLYPH_SIZE} height={GLYPH_SIZE} viewBox="0 0 24 24">
    <Defs>
      <LinearGradient id={gradientId} gradientUnits="userSpaceOnUse" x1={2} y1={2} x2={22} y2={22}>
        {colors.map((color, index) => <Stop key={index} offset={index / (colors.length - 1)} stopColor={color} />)}
      </LinearGradient>
    </Defs>
    <Path d={OPENAI_PROVIDER_PATH} fill={fill} opacity={mode === 'dark' ? 0.30 : 0.35} />
    <Path d={OPENAI_PROVIDER_PATH} fill={`url(#${gradientId})`} opacity={mode === 'dark' ? 0.78 : 0.72} />
  </Svg>;
}
