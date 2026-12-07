import { useEffect, useMemo, useState } from "react";
import { StyleSheet, View } from "react-native";
import { Image as ExpoImage } from "expo-image";
import { Puzzle } from "lucide-react-native";
import { iconSize, radius, useTheme } from "@/theme";
import type { ManagedMarketItem } from "./pluginManagementTypes";
import { pluginMarketIconUri } from "./pluginMarketCatalog";

/**
 * Market icons arrive as short-lived presigned HTTPS URLs, paired with an immutable content
 * `sha256`. Keying `expo-image`'s `memory-disk` cache by `sha256` lets refreshes and restarts
 * reuse the local disk copy without re-downloading when the signed URL rotates.
 */
/** Row icons match the installed list (54pt); the detail hero matches the installed detail (72pt). */
const EDGE = { row: 54, hero: 72 } as const;
const SHA256_RE = /^[0-9a-f]{64}$/;

export function pluginMarketIconCacheKey(
  item: Pick<ManagedMarketItem, "icon">,
  variant: keyof typeof EDGE,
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
  const remoteUri = pluginMarketIconUri(item);
  const cacheKey = pluginMarketIconCacheKey(item, variant);
  const [local, setLocal] = useState<{ key: string; uri: string }>();
  useEffect(() => {
    if (remoteUri || !cacheKey) return;
    let live = true;
    void Promise.resolve(ExpoImage.getCachePathAsync?.(cacheKey)).then((path) => {
      if (path && live) setLocal({ key: cacheKey, uri: path.startsWith("file://") ? path : `file://${path}` });
    }).catch(() => undefined);
    return () => { live = false; };
  }, [cacheKey, remoteUri]);
  const localUri = local && local.key === cacheKey ? local.uri : undefined;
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
      onError={() => setFailed(uri)}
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
