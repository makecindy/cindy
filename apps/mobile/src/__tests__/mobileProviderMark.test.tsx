// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup as render } from "react-dom/server";
import { expect, it, vi } from "vitest";
import {
  MobileProviderMark,
  MobileModelIconMark,
} from "@/session/MobileProviderMark";

const themeState = vi.hoisted(() => ({ mode: "light" as "light" | "dark" }));

// User request 2026-10-29. Unit: no existing test renders the real mobile provider
// mark. The regression is source-host identity combined with theme color.
vi.mock("expo-image", () => ({
  Image: ({ source, onError }: { source: { uri: string }; onError: () => void }) =>
    createElement("img", { src: source.uri, alt: "", onError }),
}));
vi.mock("react-native", () => ({
  View: ({ children }: any) => createElement("div", null, children),
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock("@/components/AppText", () => ({
  Text: ({ children }: any) => createElement("span", null, children),
}));
vi.mock("react-native-svg", () => ({
  default: ({ children, ...props }: any) =>
    createElement("svg", props, children),
  G: ({ children, ...props }: any) => createElement("g", props, children),
  Defs: ({ children }: any) => createElement("defs", null, children),
  LinearGradient: ({ children, ...props }: any) => createElement("linearGradient", props, children),
  Stop: (props: any) => createElement("stop", props),
  Path: (props: any) => createElement("path", props),
}));
vi.mock("@/theme", () => ({
  useTheme: () => ({ mode: themeState.mode, colors: { textSecondary: "currentColor" } }),
  useThemedStyles: (factory: any) => factory({ textSecondary: "currentColor" }),
}));
vi.mock("lucide-react-native", () => ({
  Sparkles: ({ color, strokeWidth }: any) =>
    createElement("i", { "data-lucide": "Sparkles", "data-color": color, "data-stroke": strokeWidth }),
}));
vi.mock("@/session/RemoteSourceMark", () => ({
  RemoteSourceMark: ({ children }: any) =>
    createElement("div", { "data-remote": true }, children),
}));

// Static artwork assertions use React’s server renderer.
const firstPath = (markup: string) => markup.match(/<path d="([^"]+)"/)?.[1];

// Unit: expo-image ignores color-scheme queries in uploaded SVGs. The existing
// artwork tests cover built-in palettes only. Even one dark query used to reach
// the decoder unchanged, so inspect the SVG passed by the real provider mark.
it("resolves exact color-scheme blocks in place when the App theme changes", () => {
  const base = ".mark{fill:red}";
  const dark = '.mark{fill:cyan}/* } */.other{font-family:"}"}';
  const light = ".mark{fill:orangered}";
  const compound = "@media screen and (prefers-color-scheme: dark){.other{fill:green}}";
  const width = "@media (min-width:24px){.other{fill:purple}}";
  const tail = ".last{opacity:.5}";
  const wrap = (css: string) =>
    `<svg><style>${css}</style><rect class="mark"/></svg>`;
  const icon = wrap(
    `${base}@MEDIA(PREFERS-COLOR-SCHEME:DARK){${dark}}${compound}` +
    `@media ( prefers-color-scheme : light ) {${light}}${width}${tail}`,
  );
  const container = document.createElement("div");
  const root = createRoot(container);
  const mark = () => <MobileProviderMark name="Enterprise" customIcon={icon} />;
  const decodedSvg = () => {
    const uri = container.querySelector("img")?.getAttribute("src") ?? "";
    expect(uri).toMatch(/^data:image\/svg\+xml;base64,/);
    return Buffer.from(uri.split(",")[1], "base64").toString("utf8");
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    themeState.mode = "light";
    act(() => root.render(mark()));
    expect(decodedSvg()).toBe(wrap(base + compound + light + width + tail));
    themeState.mode = "dark";
    act(() => root.render(mark()));
    expect(decodedSvg()).toBe(wrap(base + dark + compound + width + tail));
  } finally {
    act(() => root.unmount());
    themeState.mode = "light";
    vi.unstubAllGlobals();
  }
});

// Unit: provider ID alone cannot distinguish personal and XD organization.
it("uses the original XD paths with the supplied theme color and keeps the remote badge", () => {
  const xd = render(
    <MobileProviderMark
      providerId="xd"
      name="Cindy AI · 心动"
      logoKind="xd"
      color="white"
      remote
    />,
  );
  const paths = xd.match(/<path\b[^>]*>/g) ?? [];
  expect(paths.length).toBe(3);
  expect(paths.every((p) => p.includes('fill="white"'))).toBe(true);
  expect(xd).toContain('data-remote="true"');
  const personal = render(
    <MobileProviderMark
      providerId="xd"
      name="Cindy AI · 个人"
      logoKind="cindy"
    />,
  );
  expect(firstPath(personal)).toBeTruthy();
  expect(firstPath(personal)).not.toBe(firstPath(xd));
  expect(personal).not.toContain("<img");
});
it("preserves explicit model brands instead of overriding them with the organization", () => {
  const xd = render(
    <MobileModelIconMark providerId="xd" name="Cindy AI" logoKind="xd" />,
  );
  const claude = render(
    <MobileModelIconMark
      providerId="xd"
      name="Cindy AI"
      logoKind="xd"
      icon="claude"
      customIcon="<svg/>"
    />,
  );
  expect(claude).not.toContain("<img");
  expect(firstPath(claude)).toBeTruthy();
  expect(firstPath(claude)).not.toBe(firstPath(xd));
  const cindy = render(
    <MobileModelIconMark
      providerId="xd"
      name="Cindy AI"
      logoKind="xd"
      icon="cindy"
    />,
  );
  const fallback = render(
    <MobileProviderMark providerId="xd" name="Cindy AI" />,
  );
  expect(firstPath(cindy)).toBeTruthy();
  expect(firstPath(fallback)).toBe(firstPath(cindy));
});

// Unit: the real Mobile mark must switch palette and keep distinct SVG paint
// servers when multiple providers are visible; prior tests covered monochrome only.
it("renders independent spectrum marks and follows the active light/dark theme", () => {
  const pair = <>
    <MobileProviderMark name="Enterprise" providerId="byok-test" logoKind="openai-spectrum" remote />
    <MobileModelIconMark name="Enterprise" providerId="byok-test" logoKind="openai-spectrum" />
  </>;
  themeState.mode = "light";
  const light = render(pair);
  const ids = [...light.matchAll(/<linearGradient id="([^"]+)"/g)].map(match => match[1]);
  expect(ids).toHaveLength(2);
  expect(new Set(ids).size).toBe(2);
  for (const id of ids) expect(light).toContain(`fill="url(#${id})"`);
  expect(light).toContain('data-remote="true"');
  themeState.mode = "dark";
  const dark = render(pair);
  expect(dark.match(/stop-color="[^"]+"/g)).not.toEqual(light.match(/stop-color="[^"]+"/g));
  expect(dark.match(/opacity="[^"]+"/g)).not.toEqual(light.match(/opacity="[^"]+"/g));
  themeState.mode = "light";
});

// Unit: the real picker mark needs to replace a failed native image with the
// existing brand, retaining the remote indicator and resetting for a new image.
it("falls back to the same remote spectrum mark when expo-image reports an error", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const icon = '<svg><title>图</title></svg>';
  const mark = (customIcon?: string) => (
    <MobileModelIconMark name="Enterprise Codex" providerId="byok-test" logoKind="openai-spectrum"
      customIcon={customIcon} remote />
  );
  try {
    act(() => root.render(mark(icon)));
    const image = container.querySelector("img")!;
    const uri = `data:image/svg+xml;base64,${Buffer.from(icon).toString("base64")}`;
    expect(image.getAttribute("src")).toBe(uri);
    expect(image.closest("[data-remote]")).toBeTruthy();
    act(() => { image.dispatchEvent(new Event("error")); });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[data-remote] linearGradient")).toBeTruthy();
    act(() => root.render(mark(icon.replace("图", "标"))));
    expect(container.querySelector("img")).toBeTruthy();
    act(() => root.render(mark()));
    expect(container.querySelector("[data-remote] linearGradient")).toBeTruthy();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

// 2026-12-01：Cindy AI 厂商二级菜单补齐小米、Meta、阶跃星辰图标（与桌面共享 PROVIDER_LOGO_PATHS）。
it("renders vector SVG marks for Xiaomi MiMo, Meta, and StepFun brands", () => {
  for (const [logoKind, name] of [
    ["xiaomimimo", "Xiaomi"],
    ["meta", "Meta"],
    ["stepfun", "StepFun"],
  ] as const) {
    const providerMarkup = render(<MobileProviderMark name={name} logoKind={logoKind} />);
    const modelMarkup = render(<MobileModelIconMark name={name} logoKind={logoKind} />);
    expect(firstPath(providerMarkup)).toBeTruthy();
    expect(firstPath(modelMarkup)).toBe(firstPath(providerMarkup));
    expect(providerMarkup).not.toContain("<span");
  }
});

// 2026-12-05：智能路由图标与桌面统一。桌面 ProviderMark 对没有品牌图的合并路由用 Sparkles(描边 2.2)，
// 不显示首字母；手机端同一条目也要用同一个星光图标，有品牌的合并路由仍显示品牌。
it("uses the desktop Sparkles mark for unbranded smart routes instead of a monogram", () => {
  const route = render(<MobileProviderMark providerId="sroute:mix" name="混合路由" remote />);
  expect(route).toContain('data-lucide="Sparkles"');
  expect(route).toContain('data-stroke="2.2"');
  expect(route).toContain('data-remote="true"');
  expect(route).not.toContain("<span");
  const branded = render(<MobileProviderMark providerId="sroute:claude" name="Claude" logoKind="anthropic" />);
  expect(branded).not.toContain("data-lucide");
  expect(firstPath(branded)).toBeTruthy();
  const plain = render(<MobileProviderMark providerId="byok-x" name="Enterprise" />);
  expect(plain).not.toContain("data-lucide");
  expect(plain).toContain("<span");
});
