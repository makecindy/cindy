// @vitest-environment jsdom
import { act, createElement, forwardRef, memo, useEffect, useImperativeHandle, useMemo, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownFileReader } from "@/session/MarkdownFileReader";
import { TextDocumentPreview } from "@/session/TextDocumentPreview";
import { buildSelectableMarkdownCss } from "@/session/selectableMarkdownHtml";
import { ReadingScaleContext } from "@/theme/ReadingScaleContext";
import { ThemeOverrideProvider } from "@/theme/ThemeProvider";
import {
  DEFAULT_READING_SCALE,
  READING_SCALES,
  READING_SCALE_VALUES,
  darkColors,
  lightColors,
  lineHeight,
  textStyles,
  typeScale,
  type ReadingScale,
} from "@/theme/tokens";

const state = vi.hoisted(() => ({
  webViewHtml: "",
  themeMode: "light" as "light" | "dark",
  listProps: null as { estimatedItemSize?: number; extraData?: unknown } | null,
  renderItemCount: 0,
}));

vi.mock("react-native-webview", () => ({
  WebView: ({ source }: { source?: { html?: string } }) => {
    state.webViewHtml = source?.html ?? "";
    return createElement("div", { "data-testid": "mock-webview" });
  },
}));

vi.mock("@/session/androidLargeHtmlSource", () => ({
  useAndroidLargeHtmlSource: (html: string) => ({
    source: { html },
    bootstrapUrl: undefined,
    origin: undefined,
    handleLoadEnd: () => undefined,
    handleError: () => undefined,
    handleHttpError: () => undefined,
  }),
}));

vi.mock("@/session/useHtmlBrowserViewport", () => ({
  useHtmlBrowserViewport: () => ({
    viewRef: { current: null },
    measure: () => undefined,
    viewportStyle: {},
    obscuredContentInsets: { top: 0, bottom: 0, left: 0, right: 0 },
  }),
}));

vi.mock("@legendapp/list/react-native", () => {
  const MemoizedCell = memo(function MemoizedCell({
    itemKey,
    data,
    extraData,
    renderItem,
    index,
    item,
  }: {
    itemKey: string;
    data: readonly string[];
    extraData: unknown;
    renderItem: (info: { item: string; index: number }) => ReactNode;
    index: number;
    item: string;
  }) {
    const rendered = useMemo(() => {
      state.renderItemCount += 1;
      return renderItem({ item, index });
    }, [itemKey, data, extraData]);
    return createElement("div", { "data-row": index }, rendered);
  });

  return {
    LegendList: forwardRef((props: {
      data: readonly string[];
      extraData?: unknown;
      estimatedItemSize?: number;
      keyExtractor?: (item: string, index: number) => string;
      onLoad?: () => void;
      renderItem: (info: { item: string; index: number }) => ReactNode;
    }, ref) => {
      state.listProps = { estimatedItemSize: props.estimatedItemSize, extraData: props.extraData };
      useImperativeHandle(ref, () => ({ scrollToIndex: () => undefined }));
      useEffect(() => { props.onLoad?.(); }, []);
      return createElement("div", { "data-list": "1" },
        props.data.map((item, index) => {
          const itemKey = props.keyExtractor ? props.keyExtractor(item, index) : String(index);
          return createElement(MemoizedCell, {
            key: itemKey,
            itemKey,
            data: props.data,
            extraData: props.extraData,
            renderItem: props.renderItem,
            index,
            item,
          });
        }));
    }),
  };
});

function flattenStyle(style: unknown): Record<string, unknown> {
  return Object.assign({}, ...(Array.isArray(style) ? style : [style]).filter(Boolean));
}

vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  const View = ({ children, style, testID }: { children?: ReactNode; style?: unknown; testID?: string }) =>
    createElement("div", { "data-testid": testID, "data-style": JSON.stringify(flattenStyle(style)) }, children);
  const Text = ({ children, style }: { children?: ReactNode; style?: unknown }) =>
    createElement("span", { "data-style": JSON.stringify(flattenStyle(style)) }, children);
  return {
    View,
    Text,
    TextInput: () => null,
    ScrollView: View,
    Alert: { alert: () => undefined },
    Linking: { openURL: async () => undefined },
    Appearance: { setColorScheme: () => undefined },
    useColorScheme: () => state.themeMode,
    Platform: { OS: "ios", select: (o: Record<string, unknown>) => o.ios ?? o.default },
    StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  };
});

vi.mock("@/components/AppText", async () => ({
  Text: (await import("react-native")).Text,
  TextInput: (await import("react-native")).TextInput,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/i18n", () => ({
  i18n: { t: (key: string) => key },
}));
vi.mock("lucide-react-native", () => ({
  Copy: () => null,
  Search: () => null,
  WrapText: () => null,
  ListOrdered: () => null,
  ChevronLeft: () => null,
  ChevronRight: () => null,
  X: () => null,
}));
vi.mock("@/session/messageActions", () => ({ writeClipboardText: async () => undefined }));
vi.mock("@/session/PreviewChrome", () => ({
  PreviewToolbar: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  PreviewIconButton: () => null,
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function parseCssRule(html: string, selector: string): string {
  const styleBlock = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
  const match = styleBlock.match(new RegExp(`(?:^|\n)\\s*${selector}\\s*\\{([^}]*)\\}`));
  return match?.[1] ?? "";
}

function parsePx(block: string, prop: string): number {
  const match = block.match(new RegExp(`${prop}:\\s*(\\d+)px`));
  expect(match, `missing ${prop} in ${block}`).not.toBeNull();
  return Number(match![1]);
}

describe("reader reading scale integration", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    state.webViewHtml = "";
    state.themeMode = "light";
    state.listProps = null;
    state.renderItemCount = 0;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("keeps buildSelectableMarkdownCss defaults unchanged when optional metrics are omitted", () => {
    const css = buildSelectableMarkdownCss({});
    expect(css).toContain(`font-size: ${typeScale.bodySmall}px;`);
    expect(css).toContain("line-height: 21px;");
    expect(css).toContain(`font-size: ${typeScale.title}px;`);
    expect(css).toContain(`font-size: ${typeScale.subtitle}px;`);
    expect(css).toContain(`line-height: ${lineHeight.listTitle}px;`);
  });

  it("scales MarkdownFileReader body, headings, and code across all 5 tiers and restores default", async () => {
    const renderMd = async (scale: ReadingScale, mode: "light" | "dark" = "light") => {
      state.themeMode = mode;
      await act(async () => {
        root.render(
          <ThemeOverrideProvider mode={mode}>
            <ReadingScaleContext.Provider value={scale}>
              <MarkdownFileReader markdown={"# 标题\n\n## 副标\n\n正文"} onFailure={() => undefined} />
            </ReadingScaleContext.Provider>
          </ThemeOverrideProvider>,
        );
      });
    };

    for (const mode of ["light", "dark"] as const) {
      const expectedTextColor = mode === "light" ? lightColors.textPrimary : darkColors.textPrimary;
      for (const scale of READING_SCALES) {
        const m = READING_SCALE_VALUES[scale];
        await renderMd(scale, mode);
        const body = parseCssRule(state.webViewHtml, "body");
        const h1 = parseCssRule(state.webViewHtml, "h1");
        const h2 = parseCssRule(state.webViewHtml, "h2");
        const pre = parseCssRule(state.webViewHtml, "pre");

        expect(body).toContain(`color: ${expectedTextColor};`);
        expect(parsePx(body, "font-size")).toBe(Math.round(typeScale.body * m));
        expect(parsePx(body, "line-height")).toBe(Math.round(lineHeight.bodyRelaxed * m));
        expect(parsePx(h1, "font-size")).toBe(Math.round(typeScale.title * m));
        expect(parsePx(h1, "line-height")).toBe(Math.round(lineHeight.listTitle * m));
        expect(parsePx(h2, "font-size")).toBe(Math.round(typeScale.subtitle * m));
        expect(parsePx(h2, "line-height")).toBe(Math.round(lineHeight.listTitle * m));
        expect(parsePx(pre, "font-size")).toBe(Math.round(typeScale.bodySmall * m));
        expect(parsePx(pre, "line-height")).toBe(Math.round(21 * m));
        expect(parsePx(h1, "font-size")).toBeGreaterThan(parsePx(h2, "font-size"));
        expect(parsePx(h2, "font-size")).toBeGreaterThan(parsePx(body, "font-size"));
        expect(parsePx(body, "font-size")).toBeGreaterThan(parsePx(pre, "font-size"));
      }
    }

    await renderMd(DEFAULT_READING_SCALE, "light");
    expect(parsePx(parseCssRule(state.webViewHtml, "body"), "font-size")).toBe(typeScale.body);
    expect(parsePx(parseCssRule(state.webViewHtml, "body"), "line-height")).toBe(lineHeight.bodyRelaxed);
  });

  it("scales TextDocumentPreview rows, line numbers, and estimatedItemSize across all 5 tiers and refreshes LegendList on live switch", async () => {
    const sampleLines = ["// 中文与 English", "const n = 42;"];
    const sampleText = sampleLines.join("\n");
    const sampleLineNumbers = [999, 1000];
    const renderTxt = async (scale: ReadingScale, mode: "light" | "dark" = "light") => {
      state.themeMode = mode;
      await act(async () => {
        root.render(
          <ThemeOverrideProvider mode={mode}>
            <ReadingScaleContext.Provider value={scale}>
              <TextDocumentPreview text={sampleText} lines={sampleLines} lineNumbers={sampleLineNumbers} />
            </ReadingScaleContext.Provider>
          </ThemeOverrideProvider>,
        );
      });
    };

    const rowStyles = () => {
      const spans = Array.from(host.querySelectorAll("[data-row=\"0\"] span[data-style]"));
      return {
        lineNo: JSON.parse(spans[0].getAttribute("data-style") || "{}") as Record<string, unknown>,
        code: JSON.parse(spans[1].getAttribute("data-style") || "{}") as Record<string, unknown>,
      };
    };

    for (const mode of ["light", "dark"] as const) {
      const expectedTextColor = mode === "light" ? lightColors.textPrimary : darkColors.textPrimary;
      for (const scale of READING_SCALES) {
        const m = READING_SCALE_VALUES[scale];
        await renderTxt(scale, mode);
        const styles = rowStyles();
        expect(state.listProps?.estimatedItemSize).toBe(Math.round(textStyles.bodySmall.lineHeight * m));
        expect(styles.lineNo.fontSize).toBeCloseTo(textStyles.caption.fontSize * m, 5);
        expect(styles.lineNo.lineHeight).toBe(Math.round(textStyles.caption.lineHeight * m));
        expect(styles.lineNo.minWidth).toBe(Math.round(40 * m));
        expect(styles.code.color).toBe(expectedTextColor);
        expect(styles.code.fontSize).toBeCloseTo(textStyles.bodySmall.fontSize * m, 5);
        expect(styles.code.lineHeight).toBe(Math.round(textStyles.bodySmall.lineHeight * m));
      }
    }

    await renderTxt("md");
    const extraMd = state.listProps?.extraData;
    state.renderItemCount = 0;
    await renderTxt("md");
    expect(state.listProps?.extraData).toBe(extraMd);
    expect(state.renderItemCount).toBe(0);

    state.renderItemCount = 0;
    await renderTxt("xl");
    expect(state.listProps?.extraData).not.toBe(extraMd);
    expect(state.renderItemCount).toBe(sampleLines.length);
    expect(rowStyles().code.fontSize).toBeCloseTo(textStyles.bodySmall.fontSize * READING_SCALE_VALUES.xl, 5);

    state.renderItemCount = 0;
    await renderTxt("md");
    expect(state.renderItemCount).toBe(sampleLines.length);
    expect(rowStyles().code.fontSize).toBe(textStyles.bodySmall.fontSize);

    for (const scale of ["xs", "xl", "sm", "lg", "md"] as const) {
      await renderTxt(scale);
      expect(rowStyles().code.fontSize).toBeCloseTo(textStyles.bodySmall.fontSize * READING_SCALE_VALUES[scale], 5);
      expect(rowStyles().lineNo.fontSize).toBeCloseTo(textStyles.caption.fontSize * READING_SCALE_VALUES[scale], 5);
    }
  });
});
