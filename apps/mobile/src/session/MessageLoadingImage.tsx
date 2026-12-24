import { useState } from "react";
import {
  ActivityIndicator,
  Platform,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { Image as ExpoImage, type ImageProps } from "expo-image";
import Animated from "react-native-reanimated";
import { ImageOff, LoaderCircle } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  registerChatServerNativeImageCacheClearer,
  registerChatServerPurgedRoomStore,
} from "@/chat/chatServerMediaCache";
import { useReduceMotionEnabled } from "@/hooks/useReduceMotion";
import { ChatMediaTint } from "./ChatMediaTint";
import {
  iconSize,
  motionDuration,
  radius,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";

registerChatServerNativeImageCacheClearer(() => {
  void ExpoImage.clearMemoryCache?.()?.catch?.(() => undefined);
  void ExpoImage.clearDiskCache?.()?.catch?.(() => undefined);
  void import("@/chat/chatServerFileCache")
    .then(({ clearChatServerFiles }) => clearChatServerFiles())
    .catch(() => undefined);
});
const PURGED_ROOMS_KEY = "cindy.chat-media.purged-rooms.v1";
registerChatServerPurgedRoomStore({
  load: async () => {
    const parsed: unknown = JSON.parse((await AsyncStorage.getItem(PURGED_ROOMS_KEY)) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  },
  save: (roomIds) => {
    void AsyncStorage.setItem(PURGED_ROOMS_KEY, JSON.stringify(roomIds)).catch(() => undefined);
  },
});

export function MessageImagePlaceholder({
  style,
}: {
  style?: StyleProp<ViewStyle>;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const animate = useReduceMotionEnabled() === false;
  return (
    <View
      style={[styles.placeholder, style]}
      accessible
      accessibilityLabel={t("message.renderer.loading")}
      accessibilityRole="progressbar"
      testID="message.mediaThumbLoading"
    >
      {animate ? (
        <ActivityIndicator size="small" color={colors.textTertiary} />
      ) : (
        <LoaderCircle size={iconSize.md} color={colors.textTertiary} />
      )}
    </View>
  );
}

type MessageLoadingImageProps = ImageProps & { squareCorners?: boolean };

export function MessageLoadingImage(props: MessageLoadingImageProps) {
  return <ImageLoad key={props.recyclingKey} {...props} />;
}

function ImageLoad({ style, squareCorners, onLoad, onDisplay, onError, ...props }: MessageLoadingImageProps) {
  const [status, setStatus] = useState<"loading" | "displayed" | "error">(
    "loading",
  );
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const animate = useReduceMotionEnabled() === false;
  const [memoryHit, setMemoryHit] = useState(false);
  const androidFade = Platform.OS === "android" && animate;
  const loading = status === "loading" && <MessageImagePlaceholder style={StyleSheet.absoluteFill} />;
  return (
    <View style={[styles.frame, !squareCorners && styles.roundedFrame, style]}>
      {!androidFade && loading}
      {status === "error" ? (
        <View
          style={[styles.placeholder, StyleSheet.absoluteFill]}
          accessible
          accessibilityLabel={t("message.lightbox.loadFailed")}
        >
          <ImageOff size={iconSize.xxl} color={colors.textTertiary} />
        </View>
      ) : (
        <ExpoImage
          {...props}
          style={StyleSheet.absoluteFill}
          transition={animate && !androidFade ? motionDuration.fast : 0}
          onLoad={(event) => {
            if (androidFade && event.cacheType === "memory") setMemoryHit(true);
            onLoad?.(event);
          }}
          onDisplay={() => {
            setStatus("displayed");
            onDisplay?.();
          }}
          onError={(event) => {
            setStatus("error");
            onError?.(event);
          }}
        />
      )}
      {status === "displayed" && <ChatMediaTint />}
      {androidFade && status !== "error" && (status === "loading" || !memoryHit) && (
        <Animated.View
          testID="message.mediaThumbCover"
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, {
            backgroundColor: colors.surfaceChip,
            opacity: status === "loading" ? 1 : 0,
            transitionProperty: "opacity",
            transitionDuration: motionDuration.fast,
          }]}
        >
          {loading}
        </Animated.View>
      )}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    frame: { overflow: "hidden" },
    roundedFrame: { borderRadius: radius.container },
    placeholder: {
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.container,
      alignItems: "center",
      justifyContent: "center",
    },
  });
