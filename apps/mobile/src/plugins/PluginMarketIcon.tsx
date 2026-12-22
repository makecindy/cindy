import { useEffect, useMemo, useState } from "react";
import { StyleSheet, View } from "react-native";
import { Image as ExpoImage } from "expo-image";
import { Puzzle } from "lucide-react-native";
import { iconSize, radius, useTheme } from "@/theme";
import type { ManagedMarketItem } from "./pluginManagementTypes";
import { pluginMarketIconUri } from "./pluginMarketCatalog";

const EDGE = { row: 54, hero: 72 } as const;
const SHA256_RE = /^[0-9a-f]{64}$/;

export function pluginMarketIconCacheKey(
  item: Pick<ManagedMarketItem, "icon">,
  variant: keyof typeof EDGE | "thumb",
): string | undefined {
  const sha256 = item.icon?.sha256;
  return sha256 && SHA256_RE.test(sha256)
    ? `plugin-market-icon:${variant}:${sha256}`
    : undefined;
}

export function PluginMarketIcon({
  item,
  variant,
}: {
  item: Pick<ManagedMarketItem, "icon">;
  variant: keyof typeof EDGE;
}) {
  const { colors } = useTheme();
  const fullUri = pluginMarketIconUri(item);
  const thumbnail = variant === "row" ? pluginMarketIconUri(item, "thumbnailUrl") : undefined;
  const [failedThumbnail, setFailedThumbnail] = useState<string>();
  const activeThumbnail = thumbnail !== failedThumbnail ? thumbnail : undefined;
  const remoteUri = activeThumbnail ?? fullUri;
  const fullKey = pluginMarketIconCacheKey(item, variant);
  const thumbKey = variant === "row" ? pluginMarketIconCacheKey(item, "thumb") : undefined;
  const cacheKey = activeThumbnail ? thumbKey : fullKey;
  const [local, setLocal] = useState<{ key: string; uri: string }>();
  useEffect(() => {
    if (remoteUri || !fullKey) return;
    let live = true;
    async function readCachedIcon() {
      for (const key of [thumbKey, fullKey]) {
        if (!live) return;
        if (!key) continue;
        const path = await ExpoImage.getCachePathAsync?.(key)?.catch(() => null);
        if (path && live) {
          setLocal({ key, uri: path.startsWith("file://") ? path : `file://${path}` });
          return;
        }
      }
    }
    void readCachedIcon();
    return () => { live = false; };
  }, [fullKey, thumbKey, remoteUri]);
  const localUri = local && (local.key === thumbKey || local.key === fullKey) ? local.uri : undefined;
  const uri = remoteUri ?? localUri;
  const [failed, setFailed] = useState<string>();
  const box = { width: EDGE[variant], height: EDGE[variant], borderRadius: radius.container };
  const source = useMemo(
    () => (uri ? (remoteUri && cacheKey ? { uri, cacheKey } : { uri }) : null),
    [cacheKey, remoteUri, uri],
  );
  return source && failed !== uri ? (
    <ExpoImage
      source={source}
      cachePolicy="memory-disk"
      contentFit="cover"
      recyclingKey={cacheKey ?? uri}
      transition={0}
      style={box}
      onError={() => activeThumbnail ? setFailedThumbnail(activeThumbnail) : setFailed(uri)}
      accessibilityIgnoresInvertColors
    />
  ) : (
    <View style={[box, styles.fallback, { backgroundColor: colors.surfaceChip }]}>
      <Puzzle size={variant === "hero" ? iconSize.xxl : iconSize.lg} color={colors.textSecondary} />
    </View>
  );
}
const styles = StyleSheet.create({
  fallback: { alignItems: "center", justifyContent: "center" },
});
