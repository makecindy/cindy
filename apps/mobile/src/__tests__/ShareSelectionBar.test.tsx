// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ShareSelectionBar } from "@/session/ShareSelectionBar";

const state = vi.hoisted(() => ({ fontScale: 1, layout: undefined as any }));
vi.mock("react-native", () => ({
  useWindowDimensions: () => ({ width: 1000, fontScale: state.fontScale }),
  StyleSheet: { create: (styles: any) => styles, hairlineWidth: 1 },
  View: ({ children, testID, onLayout, style }: any) => {
    if (testID === "session.shareImage.bar") state.layout = onLayout;
    return (
      <div
        data-testid={testID}
        data-direction={
          Object.assign({}, ...[style].flat().filter(Boolean)).flexDirection
        }
      >
        {children}
      </div>
    );
  },
  Pressable: ({
    accessibilityLabel,
    accessibilityState,
    children,
    disabled,
    onPress,
    testID,
  }: any) => (
    <button
      aria-disabled={accessibilityState?.disabled ? "true" : "false"}
      aria-label={accessibilityLabel}
      data-testid={testID}
      disabled={Boolean(disabled)}
      onClick={() => {
        if (!disabled) onPress?.();
      }}
    >
      {children}
    </button>
  ),
}));
vi.mock("@/theme", () => ({
  useTheme: () => ({ colors: {} }),
  useThemedStyles: (factory: any) => factory({}),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("lucide-react-native", () => ({
  FileText: () => null,
  Share: () => null,
  X: () => null,
}));
vi.mock("@/components/AppText", () => ({
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("@/session/HomeHeaderGlassButton", () => ({
  HomeHeaderGlassButton: () => null,
}));
vi.mock("@/session/ShareImageNativeButton", () => ({
  ShareImageNativeButton: ({ children }: { children: ReactNode }) => (
    <>{children}</>
  ),
}));

it("uses panel width and responds to resizing and larger fonts", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = () =>
    root.render(
      <ShareSelectionBar count={1} onCancel={() => {}} onShare={() => {}} />,
    );
  try {
    await act(render);
    const bar = () =>
      host.querySelector('[data-testid="session.shareImage.bar"]')!;
    await act(() => state.layout({ nativeEvent: { layout: { width: 320 } } }));
    expect(bar().getAttribute("data-direction")).toBe("column");
    await act(() => state.layout({ nativeEvent: { layout: { width: 500 } } }));
    expect(bar().getAttribute("data-direction")).toBe("row");
    state.fontScale = 1.5;
    await act(render);
    expect(bar().getAttribute("data-direction")).toBe("column");
  } finally {
    await act(() => root.unmount());
    state.fontScale = 1;
  }
});

it("hides the Markdown share button when onShareMarkdown is omitted", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(() =>
      root.render(
        <ShareSelectionBar count={2} onCancel={() => {}} onShare={() => {}} />,
      ),
    );
    expect(host.querySelector('[data-testid="session.shareImage.share"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="session.shareImage.shareMarkdown"]')).toBeNull();
  } finally {
    await act(() => root.unmount());
  }
});

it("triggers image and Markdown actions independently with distinct accessibility labels", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const onShare = vi.fn();
  const onShareMarkdown = vi.fn();
  try {
    await act(() =>
      root.render(
        <ShareSelectionBar
          count={2}
          onCancel={() => {}}
          onShare={onShare}
          onShareMarkdown={onShareMarkdown}
        />,
      ),
    );
    const imageBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="session.shareImage.share"]',
    )!;
    const markdownBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="session.shareImage.shareMarkdown"]',
    )!;
    expect(imageBtn.getAttribute("aria-label")).toBe("session.shareImage.share");
    expect(markdownBtn.getAttribute("aria-label")).toBe("session.shareImage.shareMarkdown");
    expect(imageBtn.getAttribute("aria-label")).not.toBe(
      markdownBtn.getAttribute("aria-label"),
    );

    await act(() => markdownBtn.click());
    expect(onShareMarkdown).toHaveBeenCalledTimes(1);
    expect(onShare).not.toHaveBeenCalled();

    await act(() => imageBtn.click());
    expect(onShare).toHaveBeenCalledTimes(1);
    expect(onShareMarkdown).toHaveBeenCalledTimes(1);
  } finally {
    await act(() => root.unmount());
  }
});

it("disables both buttons when count is zero or busy and stacks earlier with two buttons", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const onShare = vi.fn();
  const onShareMarkdown = vi.fn();
  try {
    await act(() =>
      root.render(
        <ShareSelectionBar
          count={0}
          onCancel={() => {}}
          onShare={onShare}
          onShareMarkdown={onShareMarkdown}
        />,
      ),
    );
    const imageBtn = () =>
      host.querySelector<HTMLButtonElement>('[data-testid="session.shareImage.share"]')!;
    const markdownBtn = () =>
      host.querySelector<HTMLButtonElement>('[data-testid="session.shareImage.shareMarkdown"]')!;
    expect(imageBtn().disabled).toBe(true);
    expect(markdownBtn().disabled).toBe(true);
    await act(() => {
      imageBtn().click();
      markdownBtn().click();
    });
    expect(onShare).not.toHaveBeenCalled();
    expect(onShareMarkdown).not.toHaveBeenCalled();

    await act(() =>
      root.render(
        <ShareSelectionBar
          busy
          busyTarget="markdown"
          count={2}
          onCancel={() => {}}
          onShare={onShare}
          onShareMarkdown={onShareMarkdown}
        />,
      ),
    );
    expect(imageBtn().disabled).toBe(true);
    expect(markdownBtn().disabled).toBe(true);
    expect(markdownBtn().textContent).toBe("session.shareImage.generating");
    expect(imageBtn().textContent).toBe("session.shareImage.share");

    const bar = () => host.querySelector('[data-testid="session.shareImage.bar"]')!;
    await act(() => state.layout({ nativeEvent: { layout: { width: 460 } } }));
    expect(bar().getAttribute("data-direction")).toBe("column");
    await act(() => state.layout({ nativeEvent: { layout: { width: 560 } } }));
    expect(bar().getAttribute("data-direction")).toBe("row");
    state.fontScale = 1.5;
    await act(() =>
      root.render(
        <ShareSelectionBar
          count={2}
          onCancel={() => {}}
          onShare={onShare}
          onShareMarkdown={onShareMarkdown}
        />,
      ),
    );
    expect(bar().getAttribute("data-direction")).toBe("column");
  } finally {
    await act(() => root.unmount());
    state.fontScale = 1;
  }
});
