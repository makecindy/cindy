import { expect, it } from "vitest";
import { APP_ICONS, appIconAlternateName, appIconFromAlternateName, isAppIcon } from "../appIcons";

it("round-trips every choice through its iOS name and reads unknown names as the built-in icon", () => {
  expect(appIconAlternateName(APP_ICONS[0])).toBeNull();
  for (const icon of APP_ICONS) {
    expect(appIconFromAlternateName(appIconAlternateName(icon))).toBe(icon);
  }
  for (const name of [undefined, "", "AppIcon-retired", "AppIcon-default", "cat"]) {
    expect(appIconFromAlternateName(name)).toBe(APP_ICONS[0]);
  }
  expect(isAppIcon("retired")).toBe(false);
});
