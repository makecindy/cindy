import { Platform } from "react-native";

export interface IosSearchBarPlacementOptions {
  placement: "integrated" | "stacked";
  allowToolbarIntegration: boolean;
}

/**
 * Resolves native iOS UISearchController placement for directory screens
 * (Automations, Plugins).
 *
 * On iOS 26+ (Liquid Glass), `placement: 'integrated'` with
 * `allowToolbarIntegration: true` anchors the search bar consistently at the
 * bottom of the screen on iPhone (and integrates into navigation chrome on
 * iPad). Using `'stacked'` on iOS 26+ forces `react-native-screens` to disable
 * toolbar integration (`searchBarPlacementAllowsToolbarIntegration = NO`),
 * racing with UIKit's iOS 26 layout so the search bar jumps between bottom,
 * top, or zero-height disappearance.
 *
 * On iOS < 26, bottom toolbar search integration does not exist and
 * `'integrated'` collapses to an inline icon button; keep `'stacked'` there so
 * the full search field remains visible below the navigation bar.
 */
export function resolveIosSearchBarPlacement(
  osVersion: string | number = Platform.Version,
): IosSearchBarPlacementOptions {
  const major = Number.parseInt(String(osVersion).split(".")[0] ?? "", 10);
  if (Number.isFinite(major) && major > 0 && major < 26) {
    return { placement: "stacked", allowToolbarIntegration: false };
  }
  return { placement: "integrated", allowToolbarIntegration: true };
}
