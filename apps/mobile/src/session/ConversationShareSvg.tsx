import {
  forwardRef,
  createElement,
  type ComponentType,
  useCallback,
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
  type ConversationShareImage,
  type ConversationShareMessage,
  type ConversationShareWebViewColors,
} from "@/session/conversationShareWebViewHtml";
import { createConversationShareAssetGate } from "@/session/conversationShareAssetGate";
import {
  buildConversationShareSvgLayout,
  conversationShareSvgRenderSize,
  type ConversationShareSvgAvatar,
  type ConversationShareSvgBubble,
  type ConversationShareSvgLayout,
} from "@/session/conversationShareSvgLayout";
import { MermaidDiagramWebView } from "./mermaidWebView";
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
  cindy: require("../../assets/bot-presets/cindy.webp"),
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  dash: require("../../assets/bot-presets/dash.webp"),
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  lizi: require("../../assets/bot-presets/lizi.webp"),
};
const SHARE_CHARACTER_SIZE = 22;
const SHARE_LOGO_HEIGHT = 18;
const SHARE_LOCKUP_GAP = 6;
const SHARE_EXPORT_TIMEOUT_MS = 20_000;
const SHARE_DECODE_TIMEOUT_MS = 15_000;
const SHARE_BUBBLE_STROKE_WIDTH = 1;

interface ConversationShareSvgProps {
  allShareableIds: readonly string[];
  colors: ConversationShareWebViewColors;
  messages: readonly ConversationShareMessage[];
  width: number;
}

interface ConversationShareSvgPreviewState {
  imageKeysByUri: ReadonlyMap<string, string[]>;
  avatarPresetKeys: ReadonlyMap<ConversationShareAvatarPreset, string[]>;
  diagramKeys: ReadonlyMap<string, string[]>;
  initialPreview: (ConversationShareSvgProps & { layout: ConversationShareSvgLayout }) | null;
  readyAssets: ReadonlySet<string> | null;
  diagrams: ReadonlyMap<string, ConversationShareImage | null>;
}

export const ConversationShareSvg = forwardRef<
  ConversationShareSvgHandle,
  ConversationShareSvgProps
>(function ConversationShareSvg(
  { allShareableIds, colors, messages, width },
  ref,
) {
  const svgRef = useRef<Svg | null>(null);
  const [
    { imageKeysByUri, avatarPresetKeys, diagramKeys, initialPreview, readyAssets, diagrams },
    setPreview,
  ] = useState<ConversationShareSvgPreviewState>(() => {
    const diagramKeys = new Map<string, string[]>();
    let diagramIndex = 0;
    const original = buildConversationShareSvgLayout({
      allShareableIds,
      colors,
      messages,
      width,
      resolveMermaid: (source) => {
        if (Platform.OS !== "android" && Platform.OS !== "ios") return undefined;
        const keys = diagramKeys.get(source) ?? [];
        if (Platform.OS === "ios" || !keys.length) {
          keys.push(`diagram-${diagramIndex++}`);
          diagramKeys.set(source, keys);
        }
        return undefined;
      },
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
    return {
      imageKeysByUri: keys,
      avatarPresetKeys: presetKeys,
      diagramKeys,
      initialPreview: { allShareableIds, colors, messages, width, layout: original },
      readyAssets: null,
      diagrams: new Map(),
    };
  });
  const [assetGate] = useState(() =>
    createConversationShareAssetGate(
      conversationShareAssetKeys({ avatarPresetKeys, diagramKeys, imageKeysByUri }),
    ),
  );
  const reusableLayout = initialPreview
    && initialPreview.allShareableIds === allShareableIds
    && initialPreview.colors === colors
    && initialPreview.messages === messages
    && initialPreview.width === width
    ? initialPreview.layout : undefined;
  useEffect(() => {
    if (!initialPreview || reusableLayout) return;
    setPreview((current) => current.initialPreview === initialPreview
      ? { ...current, initialPreview: null }
      : current);
  }, [initialPreview, reusableLayout]);
  const [renderDiagrams, setRenderDiagrams] = useState(Platform.OS === "android");
  const nextDiagram = Array.from(diagramKeys.keys()).find((source) => !diagrams.has(source));
  const onSnapshot = useCallback((source: string, image: ConversationShareImage | null) => {
    const keys = diagramKeys.get(source);
    if (!keys) return;
    if (!image) keys.forEach(assetGate.markFailed);
    setPreview((current) => current.diagrams.has(source) ? current : {
      ...current,
      initialPreview: null,
      diagrams: new Map(current.diagrams).set(source, image),
    });
  }, [assetGate, diagramKeys]);
  const captureMessages = useMemo(() => {
    if (!readyAssets) return messages;
    const captured = messages.map((message) => {
      const kept = Array.from(message.images ?? []).filter(([, image]) =>
        imageKeysByUri
          .get(image.uri)
          ?.every((key) => readyAssets.has(key)),
      );
      return kept.length === (message.images?.size ?? 0)
        ? message
        : { ...message, images: new Map(kept) };
    });
    return captured.some((message, index) => message !== messages[index])
      ? captured
      : messages;
  }, [imageKeysByUri, messages, readyAssets]);
  const layoutDiagrams = useMemo(() => {
    if (
      !readyAssets
      || Array.from(diagramKeys.values()).every((keys) => keys.every((key) => readyAssets.has(key)))
    ) {
      return diagrams;
    }
    return new Map(
      [...diagrams].filter(([source]) => diagramKeys.get(source)!.every((key) => readyAssets.has(key))),
    );
  }, [diagrams, diagramKeys, readyAssets]);
  const layout = useMemo(
    () =>
      reusableLayout ?? buildConversationShareSvgLayout({
        allShareableIds,
        colors,
        messages: captureMessages,
        width,
        resolveMermaid: (source) => layoutDiagrams.get(source) ?? undefined,
      }),
    [allShareableIds, colors, captureMessages, width, layoutDiagrams, reusableLayout],
  );
  const { keyedImages, keyedAvatars } = useMemo(() => {
    const occurrences = new Map<string, number>();
    const diagramOccurrences = new Map<string, number>();
    const nextImages = layout.images.map((image, index) => {
      if (image.mermaidSource !== undefined) {
        const source = image.mermaidSource;
        const keys = diagramKeys.get(source)!;
        if (Platform.OS === "android") return { ...image, key: `${keys[0]}-${index}` };
        const occurrence = diagramOccurrences.get(source) ?? 0;
        diagramOccurrences.set(source, occurrence + 1);
        return { ...image, key: keys[occurrence]! };
      }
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
  }, [avatarPresetKeys, diagramKeys, imageKeysByUri, layout.avatars, layout.images]);
  const renderSize = useMemo(
    () =>
      conversationShareSvgRenderSize(
        layout,
        Platform.OS === "android" ? PixelRatio.get() : 1,
      ),
    [layout],
  );
  const logoAsset = colors.dark ? shareLogoDarkAsset : shareLogoLightAsset;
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
        if (Platform.OS === "ios" && diagramKeys.size) setRenderDiagrams(true);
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
            setPreview((current) => ({
              ...current,
              initialPreview: conversationShareAssetKeys(current).every((key) => ready.has(key))
                ? current.initialPreview
                : null,
              readyAssets: ready,
            }));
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
    [assetGate, diagramKeys, renderSize.sourceTooLarge],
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
      {renderDiagrams && !readyAssets && !renderSize.sourceTooLarge && nextDiagram !== undefined && (
        <View style={styles.diagramProbe}>
          <MermaidDiagramWebView key={nextDiagram} source={nextDiagram} bare onSnapshot={onSnapshot} />
        </View>
      )}
      {Platform.OS === "android" && !renderSize.sourceTooLarge
        ? [
            { source: shareCharacterAsset, keys: ["character"], bundled: true },
            { source: logoAsset, keys: ["logo"], bundled: true },
            ...Array.from(avatarPresetKeys, ([preset, keys]) => ({
              source: shareAvatarPresetAssets[preset],
              keys,
              bundled: true,
            })),
            ...Array.from(diagrams).flatMap(([source, image]) =>
              image ? [{ source: { uri: image.uri }, keys: diagramKeys.get(source)!, bundled: false }] : [],
            ),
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
                if (bundled) {
                  keys.forEach(assetGate.markReady);
                  return;
                }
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
        <View
          collapsable={false}
          onLayout={() => exportJob.current?.capture(renderSize.sourceTooLarge)}
          style={styles.decodeProbe}
        />
      ) : null}
    </View>
  );
});

function conversationShareAssetKeys({
  avatarPresetKeys,
  diagramKeys,
  imageKeysByUri,
}: Pick<
  ConversationShareSvgPreviewState,
  "avatarPresetKeys" | "diagramKeys" | "imageKeysByUri"
>): string[] {
  return [
    "character",
    "logo",
    ...Array.from(diagramKeys.values()).flat(),
    ...Array.from(imageKeysByUri.values()).flat(),
    ...Array.from(avatarPresetKeys.values()).flat(),
  ];
}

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
              {line ? line.replace(/ /g, "\u00a0") : " "}
            </TSpan>
          ))}
        </SvgText>
      ))}
    </>
  );
}

const styles = StyleSheet.create({
  diagramProbe: { position: "absolute", width: "100%" },
  decodeProbe: { position: "absolute", width: 1, height: 1 },
  hidden: {
    left: 0,
    opacity: 0,
    position: "absolute",
    top: 0,
  },
});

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
