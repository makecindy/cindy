import { useContext } from "react";
import { I18nManager, Platform, useWindowDimensions } from "react-native";
import { GeometryContext } from "@/platform/geometryContext";
import { windowDivision } from "@/platform/windowGeometry";

export function usePluginPanes() {
  const { width, height } = useWindowDimensions();
  const geometry = useContext(GeometryContext);
  const split = Platform.OS === "android" && geometry
    && Math.abs(geometry.width - width) < 1 && Math.abs(geometry.height - height) < 1
    ? windowDivision(geometry) : null;
  if (split?.axis !== "vertical") return { wide: width >= 768 };

  const { first, second } = split;
  const start = I18nManager.isRTL ? second : first;
  const end = I18nManager.isRTL ? first : second;
  if (start.width >= 240 && end.width >= 320) {
    return { wide: true, sidebar: { width: start.width, marginEnd: second.x - first.x - first.width } };
  }
  return {
    wide: false,
    layout: {
      width: Math.max(start.width, end.width),
      alignSelf: start.width >= end.width ? "flex-start" as const : "flex-end" as const,
    },
  };
}
