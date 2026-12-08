import { Platform } from "react-native";

export interface IosSearchBarPlacementOptions {
  placement: "integrated" | "stacked";
  allowToolbarIntegration: boolean;
}

export function resolveIosSearchBarPlacement(
  osVersion: string | number = Platform.Version,
): IosSearchBarPlacementOptions {
  const major = Number.parseInt(String(osVersion).split(".")[0] ?? "", 10);
  if (Number.isFinite(major) && major > 0 && major < 26) {
    return { placement: "stacked", allowToolbarIntegration: false };
  }
  return { placement: "integrated", allowToolbarIntegration: true };
}
