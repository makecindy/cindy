/**
 * MobileProviderMark —— provider-aware 模型下拉里每行前缀 / trigger 药丸的「来源徽标」。
 *
 * 对齐桌面 ProviderMark:目录供应商用**品牌 mark**，品牌路径与 provider id/upstream
 * 识别由 @cindy/model-providers/branding 双端共享；未知自定义供应商回退首字母 monogram，使用与桌面一致的 4px 方盒。XD mark 非正方形(158:282),渲染时在 size×size 盒内
 * 垂直居中,保证与正方形 mark 同行对齐。
 */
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
/** 官方 mark 的字形边长:比 monogram 容器缩一档(桌面同比:行内 mark ≈ 12.3 vs 容器 18),避免视觉过重。 */
const GLYPH_SIZE = 13;
/** 没有品牌标的智能路由画星光时的笔画(Desktop ProviderMark 同值)。 */
const ROUTE_FALLBACK_STROKE = 2.2;
/** XD mark 横长,宽给一点补偿才与正方形 mark 视觉等重。 */
const XD_WIDTH = GLYPH_SIZE + 2;

/** 各形态字形右上角相对盒右上角的内缩:远程波纹贴着字形(字形在盒内居中)。 */
const GLYPH_INSET = { x: (MARK_SIZE - GLYPH_SIZE) / 2, y: (MARK_SIZE - GLYPH_SIZE) / 2 };
const XD_INSET = { x: (MARK_SIZE - XD_WIDTH) / 2, y: (MARK_SIZE - XD_WIDTH * XD_ASPECT) / 2 };
const MONOGRAM_INSET = { x: 0, y: 0 };

/** routed → 叠智能路由角标；remote → 叠远程标记(右上角波纹 + 点)；两者互斥，图形本身大小与位置不变。 */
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
      // CJK / 拉丁字母在小圆点里视觉重心略偏下,nudge -0.5 居中。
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
  /** 供应商 id(目录 id → 官方 mark；未知 / 缺省 → monogram)。 */
  providerId?: string;
  /** 用户重命名 provider 后用持久化 upstream 继续识别品牌。 */
  routing?: ProviderLogoRouting;
  /** 被控端剥离 routing 前解析出的非敏感品牌;device-link 场景优先使用。 */
  logoKind?: string;
  customIcon?: string;
  /** 供应商展示名(monogram 取首字母;官方 mark 分支不消费)。 */
  name: string;
  /** mark 单色;缺省 textSecondary(列表行口径,trigger 场景可传 textPrimary)。 */
  color?: string;
  /** true → 另一台电脑上的供应商:右上角叠远程标记(波纹 + 点),图形不缩放不移位。 */
  remote?: boolean;
  /** true → 合并后的智能路由条目或当前由智能路由持续托管:右上角叠路由角标。 */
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

/** 缓存主题化 SVG 的 data URI source 对象，消除每次渲染重复 resolve + UTF-8/base64 编码与大数组展开。 */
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

/** 渲染单个供应商的来源徽标(官方 mark 或 monogram)。 */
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

  // 智能路由(合并了整个供应商)没有品牌标时画路由的星光，不画名字的第一个字(与 Desktop ProviderMark 同一条规则、同一个笔画)。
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
  /** 模型条目的展示图标 id(CatalogModel.icon,AI Gateway / 目录设定);undefined = 未设定。 */
  icon?: string;
  /** 回落用的来源供应商 id / 展示名(与 MobileProviderMark 同语义)。 */
  providerId?: string;
  routing?: ProviderLogoRouting;
  logoKind?: string;
  customIcon?: string;
  name: string;
  color?: string;
  /** 同 MobileProviderMark.remote。 */
  remote?: boolean;
  /** 同 MobileProviderMark.routed。 */
  routed?: boolean;
}

/**
 * 模型行 / composer 药丸的图标 —— 统一规则(与桌面 ModelIconMark 同源,共享
 * resolveModelIconKind 口径):已选的连接图标优先，否则使用模型厂牌 `icon`，缺省时回落来源供应商标。
 * 禁止在客户端按 model id 猜厂牌。
 */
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

/** Adds spectrum color to the OpenAI blossom only for XD's byok-openai-codex
 * provider. Temporary stand-in: remove when administrators can upload provider
 * icons in the backend. Never reuse for other brands or as a general UI gradient. */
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
