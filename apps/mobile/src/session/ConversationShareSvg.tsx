import {
  forwardRef,
  createElement,
  type ComponentType,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Image as NativeImage,
  PixelRatio,
  Platform,
  StyleSheet,
  View,
} from "react-native";
import Svg, {
  G,
  Path,
  Circle,
  Ellipse,
  Line,
  Polygon,
  Polyline,
  ClipPath,
  Defs,
  Image as SvgImage,
  Rect,
  Text as SvgText,
  TSpan,
} from "react-native-svg";

import type { ShareVector } from "./conversationShareRichAnswer";
import {
  CONVERSATION_SHARE_HAIRLINE,
  type ConversationShareAvatarPreset,
  type ConversationShareMessage,
  type ConversationShareWebViewColors,
} from "@/session/conversationShareWebViewHtml";
import { createConversationShareAssetGate } from "@/session/conversationShareAssetGate";
import {
  buildConversationShareSvgLayout,
  conversationShareSvgRenderSize,
  type ConversationShareSvgAvatar,
  type ConversationShareSvgBubble,
} from "@/session/conversationShareSvgLayout";
import { iconStroke } from "@/theme/tokens";
import { monoFont, typeScale } from "@/theme";

export interface ConversationShareSvgHandle {
  exportPng(): Promise<string>;
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const shareCharacterAsset = require("../../assets/share/cindy-share-character.jpg");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const shareLogoLightAsset = require("../../assets/login/login-wordmark.png");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const shareLogoDarkAsset = require("../../assets/login/login-wordmark-dark.png");
const shareAvatarPresetAssets: Readonly<Record<ConversationShareAvatarPreset, number>> = {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  cindy: require("../../assets/bot-presets/cindy.png"),
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  dash: require("../../assets/bot-presets/dash.png"),
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  lizi: require("../../assets/bot-presets/lizi.png"),
};
const SHARE_CHARACTER_SIZE = 22;
const SHARE_LOGO_HEIGHT = 18;
const SHARE_LOCKUP_GAP = 6;
const SHARE_EXPORT_TIMEOUT_MS = 20_000;
// Leave time within the existing export deadline for fallback layout + capture.
const SHARE_DECODE_TIMEOUT_MS = 15_000;
// Export-card geometry: a 1px code/table border in the SVG coordinate system,
// not a Lucide icon stroke (whose thinnest token is intentionally 1.75). Message
// bubbles use the chat's hairline instead.
const SHARE_BUBBLE_STROKE_WIDTH = 1;

export const ConversationShareSvg = forwardRef<
  ConversationShareSvgHandle,
  {
    allShareableIds: readonly string[];
    colors: ConversationShareWebViewColors;
    messages: readonly ConversationShareMessage[];
    width: number;
  }
>(function ConversationShareSvg(
  { allShareableIds, colors, messages, width },
  ref,
) {
  const svgRef = useRef<Svg | null>(null);
  const [{ imageKeysByUri, avatarPresetKeys }] = useState(() => {
    const original = buildConversationShareSvgLayout({
      allShareableIds,
      colors,
      messages,
      width,
    });
    const keys = new Map<string, string[]>();
    original.images.forEach((image, index) => {
      const occurrences = keys.get(image.uri) ?? [];
      occurrences.push(`image-${index}`);
      keys.set(image.uri, occurrences);
    });
    const presetKeys = new Map<ConversationShareAvatarPreset, string[]>();
    original.avatars.forEach((avatar, index) => {
      if (avatar.imageUri) {
        const occurrences = keys.get(avatar.imageUri) ?? [];
        occurrences.push(`avatar-${index}`);
        keys.set(avatar.imageUri, occurrences);
      } else if (avatar.preset) {
        const occurrences = presetKeys.get(avatar.preset) ?? [];
        occurrences.push(`avatar-preset-${index}`);
        presetKeys.set(avatar.preset, occurrences);
      }
    });
    return { imageKeysByUri: keys, avatarPresetKeys: presetKeys };
  });
  const [assetGate] = useState(() =>
    createConversationShareAssetGate([
      "character",
      "logo",
      ...Array.from(imageKeysByUri.values()).flat(),
      ...Array.from(avatarPresetKeys.values()).flat(),
    ]),
  );
  const [readyAssets, setReadyAssets] = useState<ReadonlySet<string> | null>(
    null,
  );
  const captureMessages = useMemo(
    () =>
      readyAssets
        ? messages.map((message) => ({
            ...message,
            images: new Map(
              Array.from(message.images ?? []).filter(([, image]) =>
                imageKeysByUri
                  .get(image.uri)
                  ?.every((key) => readyAssets.has(key)),
              ),
            ),
          }))
        : messages,
    [imageKeysByUri, messages, readyAssets],
  );
  const layout = useMemo(
    () =>
      buildConversationShareSvgLayout({
        allShareableIds,
        colors,
        messages: captureMessages,
        width,
      }),
    [allShareableIds, colors, captureMessages, width],
  );
  // Removing a failed URI must not remount already decoded SVG occurrences.
  const { keyedImages, keyedAvatars } = useMemo(() => {
    const occurrences = new Map<string, number>();
    const nextImages = layout.images.map((image) => {
      const occurrence = occurrences.get(image.uri) ?? 0;
      occurrences.set(image.uri, occurrence + 1);
      return { ...image, key: imageKeysByUri.get(image.uri)![occurrence]! };
    });
    const presetOccurrences = new Map<ConversationShareAvatarPreset, number>();
    const nextAvatars = layout.avatars.map((avatar, index) => {
      if (avatar.imageUri) {
        const occurrence = occurrences.get(avatar.imageUri) ?? 0;
        occurrences.set(avatar.imageUri, occurrence + 1);
        return {
          ...avatar,
          key: imageKeysByUri.get(avatar.imageUri)![occurrence]!,
          assetKey: imageKeysByUri.get(avatar.imageUri)![occurrence]!,
        };
      }
      if (avatar.preset) {
        const occurrence = presetOccurrences.get(avatar.preset) ?? 0;
        presetOccurrences.set(avatar.preset, occurrence + 1);
        const presetKey = avatarPresetKeys.get(avatar.preset)?.[occurrence];
        return {
          ...avatar,
          key: presetKey ?? `avatar-fallback-${index}`,
          assetKey: presetKey,
        };
      }
      return { ...avatar, key: `avatar-fallback-${index}`, assetKey: undefined };
    });
    return { keyedImages: nextImages, keyedAvatars: nextAvatars };
  }, [avatarPresetKeys, imageKeysByUri, layout.avatars, layout.images]);
  const renderSize = useMemo(
    () =>
      conversationShareSvgRenderSize(
        layout,
        Platform.OS === "android" ? PixelRatio.get() : 1,
      ),
    [layout],
  );
  const logoAsset = colors.dark ? shareLogoDarkAsset : shareLogoLightAsset;
  // The screen keys this component by prepared snapshot + theme.
  const exportJob = useRef<{
    promise: Promise<string>;
    cancel(): void;
    capture(sourceTooLarge: boolean): void;
  } | null>(null);
  useEffect(() => () => exportJob.current?.cancel(), []);
  const logoSource = NativeImage.resolveAssetSource(logoAsset);
  const logoWidth = (SHARE_LOGO_HEIGHT * (logoSource?.width ?? 1)) / (logoSource?.height || 1);
  const lockupWidth = SHARE_CHARACTER_SIZE + SHARE_LOCKUP_GAP + logoWidth;
  const lockupX = (layout.width - lockupWidth) / 2;

  useImperativeHandle(
    ref,
    () => ({
      exportPng() {
        if (exportJob.current) return exportJob.current.promise;
        if (renderSize.sourceTooLarge) {
          return Promise.reject(
            new Error("conversation share content is too large"),
          );
        }
        let capture = (_sourceTooLarge: boolean) => {};
        let cancel = () => {};
        const promise = new Promise<string>((resolve, reject) => {
          let phase: "decoding" | "layout" | "capturing" | "settled" =
            "decoding";
          const finish = (error?: Error, base64?: string) => {
            if (phase === "settled") return;
            phase = "settled";
            clearTimeout(timer);
            clearTimeout(decodeTimer);
            assetGate.finish();
            if (error) reject(error);
            else resolve(base64!);
          };
          const timer = setTimeout(() => {
            finish(new Error("conversation share svg export timed out"));
          }, SHARE_EXPORT_TIMEOUT_MS);
          const prepareCapture = () => {
            if (phase !== "decoding") return;
            phase = "layout";
            clearTimeout(decodeTimer);
            const ready = assetGate.finish();
            if (!ready.has("character") || !ready.has("logo")) {
              finish(new Error("conversation share footer is unavailable"));
              return;
            }
            setReadyAssets(ready);
          };
          const decodeTimer = setTimeout(
            prepareCapture,
            SHARE_DECODE_TIMEOUT_MS,
          );
          void assetGate.waitUntilSettled().then(prepareCapture);
          cancel = () =>
            finish(new Error("conversation share svg export cancelled"));
          capture = (sourceTooLarge) => {
            if (phase !== "layout") return;
            phase = "capturing";
            if (sourceTooLarge) {
              finish(new Error("conversation share content is too large"));
              return;
            }
            const svg = svgRef.current;
            if (!svg) {
              finish(
                new Error("conversation share svg renderer is unavailable"),
              );
              return;
            }
            try {
              svg.toDataURL((base64) => {
                if (phase === "settled") return;
                if (!base64) {
                  finish(new Error("conversation share svg export was empty"));
                  return;
                }
                finish(undefined, base64);
              });
            } catch (error) {
              finish(error instanceof Error ? error : new Error(String(error)));
            }
          };
        });
        exportJob.current = { promise, cancel, capture };
        return promise;
      },
    }),
    [assetGate, renderSize.sourceTooLarge],
  );

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={[
        styles.hidden,
        { height: renderSize.height, width: renderSize.width },
      ]}
    >
      {Platform.OS === "android" && !renderSize.sourceTooLarge
        ? [
            { source: shareCharacterAsset, keys: ["character"], bundled: true },
            { source: logoAsset, keys: ["logo"], bundled: true },
            ...Array.from(avatarPresetKeys, ([preset, keys]) => ({
              source: shareAvatarPresetAssets[preset],
              keys,
              bundled: true,
            })),
            ...Array.from(imageKeysByUri, ([uri, keys]) => ({
              source: { uri },
              keys,
              bundled: false,
            })),
          ].map(({ source, keys, bundled }) => (
            <NativeImage
              key={keys[0]}
              source={source}
              resizeMethod="none"
              fadeDuration={0}
              style={styles.decodeProbe}
              onLoad={() => {
                // Bundled bitmaps are held by this mounted view.
                // Release Android may resolve them to resource names, which the
                // URI-only queryCache API cannot look up as native res:/ IDs.
                if (bundled) {
                  keys.forEach(assetGate.markReady);
                  return;
                }
                // Android SVG cache hits do not emit onLoad. This mounted Image
                // holds the same unresized Fresco bitmap; encoded/disk cache alone
                // is insufficient, including when Fresco refuses a large bitmap.
                const uri = NativeImage.resolveAssetSource(source)?.uri;
                const cached = uri ? NativeImage.queryCache?.([uri]) : undefined;
                if (!uri || !cached) {
                  keys.forEach(assetGate.markFailed);
                  return;
                }
                void cached.then(
                  (cache) => {
                    const mark = cache[uri]?.includes("memory")
                      ? assetGate.markReady
                      : assetGate.markFailed;
                    keys.forEach(mark);
                  },
                  () => keys.forEach(assetGate.markFailed),
                );
              }}
              onError={() => keys.forEach(assetGate.markFailed)}
            />
          ))
        : null}
      <Svg
        height={renderSize.height}
        ref={svgRef}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        width={renderSize.width}
      >
        <Rect
          fill={colors.background}
          height={layout.height}
          width={layout.width}
        />
        {!renderSize.sourceTooLarge ? (
          <>
            {keyedAvatars.map((avatar, avatarIndex) => (
              <SvgAvatarView
                avatar={avatar}
                clipId={`share-avatar-${avatarIndex}`}
                key={avatar.key}
                onLoad={() => {
                  if (Platform.OS !== "android" && avatar.assetKey) {
                    assetGate.markReady(avatar.assetKey);
                  }
                }}
              />
            ))}
            {layout.bubbles.map((bubble, bubbleIndex) => (
              <SvgBubbleView
                bubble={bubble}
                key={`bubble-${bubbleIndex}`}
                clipIdPrefix={`share-bubble-${bubbleIndex}`}
              />
            ))}
            {keyedImages.map((image) => (
              <SvgImage
                key={image.key}
                href={{ uri: image.uri }}
                x={image.x}
                y={image.y}
                width={image.width}
                height={image.height}
                preserveAspectRatio="xMidYMid meet"
                onLoad={() => {
                  if (Platform.OS !== "android") assetGate.markReady(image.key);
                }}
              />
            ))}
            {layout.bubbles.flatMap((bubble, bubbleIndex) =>
              (bubble.vectors ?? [])
                .filter((vector) => vector.overlay)
                .map((vector, index) => (
                  <ShareVectorView
                    key={`overlay-${bubbleIndex}-${index}`}
                    item={vector}
                    clipId={`share-overlay-${bubbleIndex}-${index}`}
                  />
                )),
            )}
            {layout.gaps.map((gap, gapIndex) => (
              <SvgText
                fill={gap.color}
                fontFamily="Arial"
                fontSize={typeScale.body}
                key={`gap-${gapIndex}`}
                letterSpacing={4}
                textAnchor="middle"
                x={layout.width / 2}
                y={gap.y}
              >
                ⋯
              </SvgText>
            ))}
            <Defs>
              <ClipPath id="conversation-share-character-clip">
                <Rect
                  height={SHARE_CHARACTER_SIZE}
                  rx={6}
                  width={SHARE_CHARACTER_SIZE}
                  x={lockupX}
                  y={layout.footerY}
                />
              </ClipPath>
            </Defs>
            <SvgImage
              clipPath="url(#conversation-share-character-clip)"
              height={SHARE_CHARACTER_SIZE}
              href={shareCharacterAsset}
              key={`conversation-share-character-${colors.dark ? "dark" : "light"}`}
              onLoad={() => {
                if (Platform.OS !== "android") assetGate.markReady("character");
              }}
              preserveAspectRatio="xMidYMid slice"
              width={SHARE_CHARACTER_SIZE}
              x={lockupX}
              y={layout.footerY}
            />
            <SvgImage
              height={SHARE_LOGO_HEIGHT}
              href={logoAsset}
              key={`conversation-share-logo-${colors.dark ? "dark" : "light"}`}
              onLoad={() => {
                if (Platform.OS !== "android") assetGate.markReady("logo");
              }}
              preserveAspectRatio="xMinYMid meet"
              width={logoWidth}
              x={lockupX + SHARE_CHARACTER_SIZE + SHARE_LOCKUP_GAP}
              y={
                layout.footerY + (SHARE_CHARACTER_SIZE - SHARE_LOGO_HEIGHT) / 2
              }
            />
          </>
        ) : null}
      </Svg>
      {readyAssets ? (
        // A newly mounted native layout event is the commit barrier: capture
        // must see the fallback SVG, even when its outer size did not change.
        <View
          collapsable={false}
          onLayout={() => exportJob.current?.capture(renderSize.sourceTooLarge)}
          style={styles.decodeProbe}
        />
      ) : null}
    </View>
  );
});

function SvgAvatarView({
  avatar,
  clipId,
  onLoad,
}: {
  avatar: ConversationShareSvgAvatar;
  clipId: string;
  onLoad: () => void;
}) {
  const radius = avatar.size / 2;
  const cx = avatar.x + radius;
  const cy = avatar.y + radius;
  const href = avatar.imageUri
    ? { uri: avatar.imageUri }
    : avatar.preset
      ? shareAvatarPresetAssets[avatar.preset]
      : null;
  const fontSize = Math.round(avatar.size * 0.46);
  return (
    <>
      <Circle cx={cx} cy={cy} fill={avatar.background} r={radius} />
      {href ? (
        <>
          <Defs>
            <ClipPath id={clipId}>
              <Circle cx={cx} cy={cy} r={radius} />
            </ClipPath>
          </Defs>
          <SvgImage
            clipPath={`url(#${clipId})`}
            height={avatar.size}
            href={href}
            onLoad={onLoad}
            preserveAspectRatio="xMidYMid slice"
            width={avatar.size}
            x={avatar.x}
            y={avatar.y}
          />
        </>
      ) : (
        <SvgText
          fill={avatar.textColor}
          fontFamily="Arial"
          fontSize={fontSize}
          fontWeight="bold"
          textAnchor="middle"
          x={cx}
          y={cy + fontSize * 0.36}
        >
          {avatar.text}
        </SvgText>
      )}
    </>
  );
}

function SvgBubbleView({
  bubble,
  clipIdPrefix,
}: {
  bubble: ConversationShareSvgBubble;
  clipIdPrefix: string;
}) {
  return (
    <>
      {bubble.buddyIcon && (
        <G transform={`translate(${bubble.buddyIcon.x} ${bubble.buddyIcon.y}) scale(${14 / 24})`}
          fill="none" stroke={bubble.buddyIcon.color} strokeWidth={iconStroke.regular} strokeLinecap="round" strokeLinejoin="round">
          <Rect x={4} y={8} width={16} height={12} rx={2} />
          <Path d="M12 8V4H8 M2 14h2 M20 14h2 M15 13v2 M9 13v2" />
        </G>
      )}
      {bubble.fill || bubble.stroke ? (
        <Rect
          fill={bubble.fill ?? "none"}
          height={bubble.height}
          rx={12}
          stroke={bubble.stroke}
          strokeWidth={bubble.stroke ? CONVERSATION_SHARE_HAIRLINE : undefined}
          width={bubble.width}
          x={bubble.x}
          y={bubble.y}
        />
      ) : null}
      {bubble.rectangles?.map((rect, index) => (
        <Rect
          key={`rect-${index}`}
          {...rect}
          strokeWidth={SHARE_BUBBLE_STROKE_WIDTH}
        />
      ))}
      {bubble.vectors
        ?.filter((vector) => !vector.overlay)
        .map((vector, index) => (
          <ShareVectorView
            key={`vector-${index}`}
            item={vector}
            clipId={`${clipIdPrefix}-vector-${index}`}
          />
        ))}
      {bubble.textBlocks.map((block, blockIndex) => (
        <SvgText
          fill={block.color}
          fontFamily={block.monospace ? monoFont : "Arial"}
          fontSize={block.fontSize}
          fontWeight={block.bold ? "bold" : "normal"}
          fontStyle={block.italic ? "italic" : "normal"}
          textAnchor={block.textAnchor}
          textDecoration={block.decoration}
          key={`text-${blockIndex}`}
          x={block.x}
          y={block.y}
        >
          {block.lines.map((line, lineIndex) => (
            <TSpan
              dy={lineIndex === 0 ? 0 : block.lineHeight}
              key={`line-${lineIndex}`}
              x={block.x}
            >
              {/* Lines are already laid out: preserve code indentation and the
                  spaces at styled-run boundaries in native SVG text. */}
              {line ? line.replace(/ /g, "\u00a0") : " "}
            </TSpan>
          ))}
        </SvgText>
      ))}
    </>
  );
}

const styles = StyleSheet.create({
  decodeProbe: { position: "absolute", width: 1, height: 1 },
  hidden: {
    left: 0,
    opacity: 0,
    position: "absolute",
    top: 0,
  },
});

// A nested Svg creates a native root/viewport and can clip the rest of a long export.
// Keep every shape in the single capture root; map the component viewBox with groups.
function ShareVectorView({
  item,
  clipId,
}: {
  item: ShareVector;
  clipId: string;
}) {
  const [vx, vy, vw, vh] = item.vector.viewBox.split(" ").map(Number);
  const scale = Math.min(item.width / vw!, item.height / vh!);
  const dx = item.x + (item.width - vw! * scale) / 2 - vx! * scale;
  const dy = item.y + (item.height - vh! * scale) / 2 - vy! * scale;
  const types = {
    path: Path,
    rect: Rect,
    circle: Circle,
    ellipse: Ellipse,
    line: Line,
    polyline: Polyline,
    polygon: Polygon,
    text: SvgText,
  };
  return (
    <>
      <Defs>
        <ClipPath id={clipId}>
          <Rect x={item.x} y={item.y} width={item.width} height={item.height} />
        </ClipPath>
      </Defs>
      <G clipPath={`url(#${clipId})`}>
        <G
          transform={`translate(${dx},${dy}) scale(${scale})`}
          fill={item.color}
        >
          {item.vector.shapes.map((shape, index) =>
            createElement(
              types[shape.type] as ComponentType<any>,
              { ...shape.props, key: index },
              shape.text,
            ),
          )}
        </G>
      </G>
    </>
  );
}
