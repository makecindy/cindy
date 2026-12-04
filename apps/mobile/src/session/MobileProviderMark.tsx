/**
 * MobileProviderMark —— provider-aware 模型下拉里每行前缀 / trigger 药丸的「来源徽标」。
 *
 * 对齐桌面 ProviderMark:目录供应商用**品牌 mark**，品牌路径与 provider id/upstream
 * 识别由 @cindy/model-providers/branding 双端共享；未知自定义供应商回退首字母 monogram，使用与桌面一致的 4px 方盒。XD mark 非正方形(158:282),渲染时在 size×size 盒内
 * 垂直居中,保证与正方形 mark 同行对齐。
 */
import { useId, useState, type ReactNode } from 'react';
import { Image } from 'expo-image';
import { utf8Bytes } from '@cindy/device-link';
import { StyleSheet, View } from 'react-native';
import { Text } from '@/components/AppText';
import Svg, { Defs, G, LinearGradient, Path, Stop } from 'react-native-svg';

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
import { RemoteSourceMark } from './RemoteSourceMark';
import { resolveProviderSvgColorScheme } from './resolveProviderSvgColorScheme';

const MARK_SIZE = 18;
/** 官方 mark 的字形边长:比 monogram 容器缩一档(桌面同比:行内 mark ≈ 12.3 vs 容器 18),避免视觉过重。 */
const GLYPH_SIZE = 13;
/** XD mark 横长,宽给一点补偿才与正方形 mark 视觉等重。 */
const XD_WIDTH = GLYPH_SIZE + 2;

/** 各形态字形右上角相对盒右上角的内缩:远程波纹贴着字形(字形在盒内居中)。 */
const GLYPH_INSET = { x: (MARK_SIZE - GLYPH_SIZE) / 2, y: (MARK_SIZE - GLYPH_SIZE) / 2 };
const XD_INSET = { x: (MARK_SIZE - XD_WIDTH) / 2, y: (MARK_SIZE - XD_WIDTH * XD_ASPECT) / 2 };
const MONOGRAM_INSET = { x: 0, y: 0 };

/**
 * 智能路由角标：细线空心四角星(Lucide Sparkle 的主星)，右侧带两颗细小星。几何移植自桌面
 * RouteSourceMark 在 13px 图标上的角标，两端同值。不画实心星：Google Gemini 的品牌图形本身是
 * 一颗实心四角星，实心角标叠在旁边像第二个 Gemini。
 */
const ROUTED_BADGE_SIZE = 9;
/** 24 单位画布里 1pt 的长度：线宽与小星位置按屏幕 pt 定，再换算进画布。 */
const ROUTED_BADGE_UNIT = 24 / ROUTED_BADGE_SIZE;
const ROUTED_BADGE_PATH =
  'M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962'
  + 'L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0'
  + 'L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964'
  + 'L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z';
/** 右上、右下各一颗「+」小星，都落在角标自己的方框里：中心到角标右缘、到上(下)缘的距离与臂长，pt。 */
const ROUTED_BADGE_SPARKS = [
  { inset: 1.25, edge: 1.75, arm: 1.25, fromBottom: false },
  { inset: 1.25, edge: 2.25, arm: 0.75, fromBottom: true },
];
const ROUTED_BADGE_SPARKS_PATH = ROUTED_BADGE_SPARKS.map(({ inset, edge, arm, fromBottom }) => {
  const at = (value: number) => Math.round(value * 1000) / 1000;
  const cx = 24 - inset * ROUTED_BADGE_UNIT;
  const cy = fromBottom ? 24 - edge * ROUTED_BADGE_UNIT : edge * ROUTED_BADGE_UNIT;
  const reach = arm * ROUTED_BADGE_UNIT;
  return `M${at(cx)} ${at(cy - reach)}V${at(cy + reach)}M${at(cx - reach)} ${at(cy)}H${at(cx + reach)}`;
}).join('');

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
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        pointerEvents="none"
        style={{ height: MARK_SIZE, width: MARK_SIZE }}
      >
        {node}
        <View
          style={{
            position: 'absolute',
            right: Math.max(-4, inset.x - 5),
            top: Math.max(-4, inset.y - 5),
          }}
        >
          <Svg height={ROUTED_BADGE_SIZE} viewBox="0 0 24 24" width={ROUTED_BADGE_SIZE}>
            {/* 线宽是角标自己的图形几何(主星 0.6pt、小星 0.5pt，与桌面同值)，不是阶梯图标描边。 */}
            <Path
              d={ROUTED_BADGE_PATH}
              fill="none"
              stroke={color}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={0.6 * ROUTED_BADGE_UNIT}
            />
            <Path
              d={ROUTED_BADGE_SPARKS_PATH}
              fill="none"
              stroke={color}
              strokeWidth={0.5 * ROUTED_BADGE_UNIT}
            />
          </Svg>
        </View>
      </View>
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

/** 渲染单个供应商的来源徽标(官方 mark 或 monogram)。 */
export function MobileProviderMark(props: MobileProviderMarkProps) {
  const fallback = <DefaultProviderMark {...props} />;
  if (typeof props.customIcon !== 'string' || !props.customIcon) return fallback;
  return (
    <MobileCustomProviderIcon
      key={props.customIcon}
      svg={props.customIcon}
      color={props.color}
      remote={props.remote}
      routed={props.routed}
    >
      {fallback}
    </MobileCustomProviderIcon>
  );
}

function MobileCustomProviderIcon({ svg, children, color, remote, routed }: {
  svg: string;
  children: ReactNode;
  color?: string;
  remote?: boolean;
  routed?: boolean;
}) {
  const { mode } = useTheme();
  const themedSvg = isProviderConnectionImage(svg) ? svg : resolveProviderSvgColorScheme(svg, mode);
  return (
    <MobileProviderImage
      key={themedSvg}
      svg={themedSvg}
      fallback={children}
      color={color}
      remote={remote}
      routed={routed}
    />
  );
}

function MobileProviderImage({ svg, fallback, color, remote, routed }: {
  svg: string;
  fallback: ReactNode;
  color?: string;
  remote?: boolean;
  routed?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  if (failed) return fallback;
  // expo-image's native data URL loaders support base64 on both platforms.
  const uri = isProviderConnectionImage(svg) ? svg : `data:image/svg+xml;base64,${btoa(String.fromCharCode(...utf8Bytes(svg)))}`;
  return withRemote(
    <View accessible={false} style={styles.markBox}>
      <Image source={{ uri }} contentFit="contain" style={{ width: GLYPH_SIZE, height: GLYPH_SIZE }}
        onError={() => setFailed(true)} />
    </View>,
    remote,
    GLYPH_INSET,
    color ?? colors.textSecondary,
    routed,
  );
}

function DefaultProviderMark({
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
}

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
export function MobileModelIconMark({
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
}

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
