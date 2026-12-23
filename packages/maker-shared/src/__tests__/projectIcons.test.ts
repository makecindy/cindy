import { expect, it } from "vitest";
import {
  validProjectIcon,
  projectDirectoryName,
  defaultProjectLetters,
  defaultProjectColor,
  PROJECT_EMOJIS,
  isProjectImageDraft,
  parseAutomaticProjectIcon,
  parseProjectIconReadOptions,
  PROJECT_ICON_SOFT_COLORS,
  PROJECT_ICON_GRADIENT_COLORS,
  PROJECT_ICON_GRADIENT_STOP_COUNTS,
  parseProjectLetters,
  parseProjectSymbol,
} from "../projectIcons";
import { projectSymbolDrawing } from "../projectSymbolIcons";
import { hostProjectSymbols, hostProjectIconColors, hostSupportsProjectIcon } from "../projectAliasSync";
it.each([
  ...PROJECT_EMOJIS,
  "👩🏽‍💻",
  "👨‍👩‍👧‍👦",
  "🇳🇿",
  "1️⃣",
  "text:中A",
  "text:42",
  "text:CY:blue",
  "text:中A:white",
  "text:C:default",
  "symbol:Rocket",
  "symbol:Rocket:blue",
  "symbol:Rocket:yellow",
  "symbol:Rocket:gray",
  "symbol:Rocket:coral",
  "symbol:Rocket:indigo",
  "symbol:Rocket:white",
  "symbol:Code:default",
  `cindy-media://blobs/${"a".repeat(64)}.png`,
])("accepts supported icon %s", (icon) => {
  expect(validProjectIcon(icon)).toBe(true);
});
it.each([
  "",
  "hello",
  "a🚀",
  "🚀🚀",
  "🇳",
  "text:ABC",
  "text:<",
  "text:ABC:blue",
  "text:C:#fff",
  "text:C:blue:extra",
  "text:C:",
  "text::blue",
  "symbol:Missing",
  "symbol:Rocket:#fff",
  "symbol:Rocket:blue:extra",
  "symbol:Rocket:",
  "symbol:Missing:blue",
  "file:///private",
  "https://example.com/avatar.png",
  "data:image/png;base64,AAAA",
])("rejects non-icon content %s", (icon) => {
  expect(validProjectIcon(icon)).toBe(false);
});
it("keeps binary drafts transient and bounded", () => {
  expect(isProjectImageDraft("data:image/png;base64,AAAA")).toBe(true);
  expect(isProjectImageDraft("data:image/webp;base64,UklGRg==")).toBe(true);
  expect(isProjectImageDraft("data:image/jpeg;base64,AAAA")).toBe(true);
  expect(isProjectImageDraft("data:image/svg+xml;base64,AAAA")).toBe(false);
  expect(
    isProjectImageDraft(`data:image/png;base64,${"A".repeat(300000)}`),
  ).toBe(false);
  expect(
    parseAutomaticProjectIcon({
      image: "data:image/webp;base64,UklGRg==",
      source: "local",
      kind: "local",
      candidate: false,
    }),
  ).toEqual({
    image: "data:image/webp;base64,UklGRg==",
    source: "local",
    kind: "local",
    candidate: false,
  });
});

it("parses opt-in compact project icon delivery options and clamps sizes", () => {
  expect(parseProjectIconReadOptions({ projectKey: "local:/repo" })).toBeUndefined();
  expect(
    parseProjectIconReadOptions({ projectKey: "local:/repo", format: "webp", maxSize: 96 }),
  ).toEqual({ format: "webp", maxSize: 96 });
  expect(
    parseProjectIconReadOptions({ format: "webp", maxSize: 12 }),
  ).toEqual({ format: "webp", maxSize: 32 });
  expect(
    parseProjectIconReadOptions({ format: "png", maxSize: 512.6 }),
  ).toEqual({ format: "png", maxSize: 256 });
  expect(
    parseProjectIconReadOptions({ format: "avif", maxSize: Number.NaN }),
  ).toBeUndefined();
});

it.each([
  ["Cindy", "C"],
  ["cindy-demo", "CD"],
  ["MyProject", "MP"],
  ["My Really Cool Project", "MP"],
  ["项目设置", "项目"],
  ["🚀 orbit-garden", "OG"],
  ["Étoile", "É"],
  ["ß", "SS"],
  ["123", "1"],
  ["  🎨 —  ", "P"],
])("derives editable initials for %s", (name, expected) => {
  const letters = defaultProjectLetters(name);
  expect(letters).toBe(expected);
  expect(validProjectIcon(`text:${letters}`)).toBe(true);
});

it("keeps automatic project colors stable across normalized names", () => {
  expect(defaultProjectColor("  ＣＩＮＤＹ  ")).toBe(
    defaultProjectColor("cindy"),
  );
  expect(defaultProjectColor("Cindy")).not.toBe("default");
  expect(defaultProjectColor("Cindy")).not.toBe("white");
  expect(defaultProjectColor("a")).not.toBe(defaultProjectColor("b"));
});

it("keeps CindyMark's red earring for the default color only", () => {
  expect(validProjectIcon("symbol:CindyMark")).toBe(true);
  expect(validProjectIcon("symbol:BrandArrow:blue")).toBe(true);
  const plain = projectSymbolDrawing("CindyMark", "red");
  const accented = projectSymbolDrawing("CindyMark", "default");
  expect(plain.filled).toBe(true);
  expect(plain.node.some(([, attrs]) => attrs.fill === "#F70121")).toBe(false);
  expect(accented.node.some(([, attrs]) => attrs.fill === "#F70121")).toBe(true);
  expect(accented.id).not.toBe(plain.id);
  expect(projectSymbolDrawing("BrandArrow", "default")).toMatchObject({ id: "BrandArrow", filled: true });
  expect(projectSymbolDrawing("Folder", "default")).toMatchObject({ id: "Folder", filled: false });
});

it("offers the brand symbols only to hosts that can save them", () => {
  const names = (version?: number) => hostProjectSymbols(version).map((item) => item.name);
  expect(names(9)).not.toContain("CindyMark");
  expect(names(9)).not.toContain("BrandArrow");
  expect(names(undefined)).toContain("Folder");
  expect(names(10).slice(0, 2)).toEqual(["CindyMark", "BrandArrow"]);
  expect(hostSupportsProjectIcon("symbol:CindyMark", 9)).toBe(false);
  expect(hostSupportsProjectIcon("symbol:BrandArrow:blue", undefined)).toBe(false);
  expect(hostSupportsProjectIcon("symbol:BrandArrow:blue", 10)).toBe(true);
  expect(hostSupportsProjectIcon("symbol:Folder:blue", 9)).toBe(true);
  expect(hostSupportsProjectIcon(undefined, 2)).toBe(true);
});

it("keeps legacy vivid colors and gates new project colors at settings version 11", () => {
  expect(PROJECT_ICON_SOFT_COLORS).toHaveLength(12);
  expect(PROJECT_ICON_GRADIENT_COLORS).toHaveLength(10);
  expect(PROJECT_ICON_GRADIENT_STOP_COUNTS).toEqual([2, 3, 2, 2, 2, 2, 4, 4, 4, 3]);
  expect(hostProjectIconColors(10)).toContain('blue');
  expect(hostProjectIconColors(10)).not.toContain('peach');
  expect(hostProjectIconColors(10)).not.toContain('gradient-holo');
  expect(hostProjectIconColors(11, true)).toContain('peach');
  expect(hostProjectIconColors(11, true)).not.toContain('gradient-holo');
  expect(parseProjectSymbol('symbol:CindyMark:gradient-holo')?.color).toBe('gradient-holo');
  expect(parseProjectLetters('text:CY:peach')?.color).toBe('peach');
  expect(parseProjectLetters('text:CY:gradient-holo')).toBeNull();
  expect(hostSupportsProjectIcon('symbol:Folder:peach', 10)).toBe(false);
  expect(hostSupportsProjectIcon('symbol:Folder:gradient-holo', 10)).toBe(false);
  expect(hostSupportsProjectIcon('symbol:Folder:gradient-holo', 11)).toBe(true);
  expect(projectSymbolDrawing('CindyMark', 'gradient-holo').node.some(([, attrs]) => attrs.fill === '#F70121')).toBe(false);
});

it.each([
  ["/repo/project///", "project"],
  ["C:\\repo\\project\\", "project"],
  ["//server/share/project/", "project"],
  ["project", "project"],
  ["/", "/"],
  ["", ""],
  [`project${"/".repeat(4096)}`, "project"],
])(
  "extracts a directory label without suffix-regexp backtracking: %s",
  (directory, expected) => {
    expect(projectDirectoryName(directory)).toBe(expected);
  },
);
