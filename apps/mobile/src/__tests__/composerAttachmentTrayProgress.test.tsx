// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerAttachmentTray } from "@/session/ComposerAttachmentTray";
import { i18n } from "@/i18n";
import type { PendingLocalAttachmentUpload } from "@/session/mobileLocalAttachmentUpload";

vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  const flatten = (style: unknown): Record<string, unknown> =>
    Array.isArray(style)
      ? Object.assign({}, ...style.map(flatten))
      : style && typeof style === "object"
        ? (style as Record<string, unknown>)
        : {};
  const view =
    (tag: string) =>
    ({ children, style, testID, onPress, disabled, accessibilityLabel }: {
      children?: ReactNode;
      style?: unknown;
      testID?: string;
      onPress?: () => void;
      disabled?: boolean;
      accessibilityLabel?: string;
    }) =>
      createElement(
        tag,
        {
          "data-testid": testID,
          onClick: onPress,
          disabled,
          "aria-label": accessibilityLabel,
          "data-layout": JSON.stringify(flatten(typeof style === "function" ? style({ pressed: false }) : style)),
        },
        children,
      );
  return {
    View: view("div"),
    Pressable: view("button"),
    Text: view("span"),
    ActivityIndicator: () => createElement("i", { "data-testid": "spinner" }),
    PixelRatio: { roundToNearestPixel: (value: number) => value },
    StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
  };
});
vi.mock("@/components/AppText", async () => ({ Text: (await import("react-native")).Text }));
vi.mock("@/components/FileTypeIcon", () => ({ FileTypeIcon: () => null }));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("lucide-react-native", async () => {
  const { createElement } = await import("react");
  const icon = (name: string) => () => createElement("i", { "data-testid": name });
  return { Clock: icon("clock"), Pen: icon("pen"), RefreshCw: icon("retry-icon"), X: icon("x") };
});
vi.mock("@/theme", async () => {
  const tokens = await import("@/theme/tokens");
  return {
    ...tokens,
    useTheme: () => ({ colors: tokens.lightColors, mode: "light" }),
    useThemedStyles: (make: (value: typeof tokens.lightColors) => unknown) => make(tokens.lightColors),
  };
});

const VIDEO_BYTES = 128 * 1024 * 1024;
const video = (overrides: Partial<PendingLocalAttachmentUpload> = {}): PendingLocalAttachmentUpload => ({
  localId: "local-attachment-upload-1",
  kind: "file",
  previewUri: "file:///synthetic/clip.mp4",
  name: "clip.mp4",
  size: VIDEO_BYTES,
  ...overrides,
});

let root: Root;
let host: HTMLDivElement;
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await i18n.changeLanguage("zh-CN");
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
});

const render = (pendingUploads: PendingLocalAttachmentUpload[], sending = false) => act(() => root.render(
  <ComposerAttachmentTray
    attachments={[]} previews={{}} testIDPrefix="t" pendingUploads={pendingUploads} sending={sending}
    onPreview={() => {}} onPreviewPending={() => {}} onRemove={() => {}}
  />,
));
const statusOf = (index = 0) =>
  host.querySelectorAll('[data-testid="t.attachmentPendingChip"]')[index]
    ?.querySelector('[data-testid="t.attachmentPendingStatus"]') ?? null;

describe("composer attachment tray upload feedback", () => {
  it("shows file verification progress without claiming uploaded bytes", () => {
    render([video({ hashPercent: 50 })]);
    expect(statusOf()?.textContent).toBe("准备中 · 已校验 50%");
  });

  it("keeps the stage and offers cancellation only when available during a stall", () => {
    const cancel = vi.fn();
    const file = video({ stalled: true, progress: { loaded: VIDEO_BYTES / 2, total: VIDEO_BYTES } });
    const draw = (disabled: boolean) => act(() => root.render(
      <ComposerAttachmentTray
        attachments={[]} previews={{}} testIDPrefix="t" pendingUploads={[file, video({ localId: "other" })]}
        onPreview={() => {}} onPreviewPending={() => {}} onRemove={() => {}}
        onRemovePending={cancel} removeDisabled={disabled}
      />,
    ));
    draw(false);
    expect(statusOf()?.textContent).toBe("上传中 50%");
    expect(statusOf()?.parentElement?.textContent).toContain("进度暂未更新，可等待或点 × 取消");
    expect(statusOf(1)?.parentElement?.textContent).not.toContain("进度暂未更新");
    const button = host.querySelector<HTMLButtonElement>('[data-testid="t.attachmentPendingRemoveButton"]')!;
    button.click();
    expect(cancel).toHaveBeenCalledExactlyOnceWith(file.localId);
    draw(true);
    expect(button.disabled).toBe(true);
    expect(host.textContent).toContain("进度暂未更新");
    expect(host.textContent).not.toContain("点 × 取消");
    render([{ ...file, stalled: false }]);
    expect(host.textContent).not.toContain("进度暂未更新");
  });

  it("labels a file without byte counts as preparing and never invents a percentage", () => {
    render([video()]);
    expect(statusOf()?.textContent).toBe("准备中…");
    expect(host.textContent).not.toContain("%");
    expect(host.querySelectorAll('[data-testid="spinner"]')).toHaveLength(1);
    expect(host.textContent).toContain("clip.mp4 · 128.0 MB");
  });

  it("shows the reported share of bytes while uploading and rounds down", () => {
    render([video({ progress: { loaded: 0, total: VIDEO_BYTES } })]);
    expect(statusOf()?.textContent).toBe("上传中 0%");
    render([video({ progress: { loaded: VIDEO_BYTES * 0.379, total: VIDEO_BYTES } })]);
    expect(statusOf()?.textContent).toBe("上传中 37%");
    render([video({ progress: { loaded: VIDEO_BYTES - 1, total: VIDEO_BYTES } })]);
    expect(statusOf()?.textContent).toBe("上传中 99%");
    render([video({ progress: { loaded: VIDEO_BYTES, total: VIDEO_BYTES } })]);
    expect(statusOf()?.textContent).toBe("处理中…");
    expect(host.textContent).not.toContain("%");
    expect(JSON.parse(statusOf()!.getAttribute("data-layout")!).flexShrink).toBe(0);
  });

  it.each([
    ["every byte was handed over", { progress: { loaded: VIDEO_BYTES, total: VIDEO_BYTES } }],
    ["the upload ended without byte counts", { uploaded: true }],
    ["the upload ended below the total", { uploaded: true, progress: { loaded: VIDEO_BYTES / 2, total: VIDEO_BYTES } }],
  ])("shows processing with a spinner and no percentage once %s", (_case, state) => {
    render([video(state)]);
    expect(statusOf()?.textContent).toBe("处理中…");
    expect(host.textContent).not.toContain("%");
    expect(host.querySelectorAll('[data-testid="spinner"]')).toHaveLength(1);
    render([video({ kind: "image", name: "photo.jpg", ...state })]);
    expect(host.querySelector('[data-testid="t.attachmentPendingThumbProgress"]')).toBeNull();
    expect(host.querySelectorAll('[data-testid="spinner"]')).toHaveLength(1);
    render([video({ failed: true, ...state })]);
    expect(host.textContent).toContain("clip.mp4 · 上传失败");
    expect(statusOf()).toBeNull();
  });

  it("keeps the name and size readable beside the status for a very long file name", () => {
    const name = `${"很长的合成视频名称".repeat(20)}.mp4`;
    render([video({ name, progress: { loaded: VIDEO_BYTES / 2, total: VIDEO_BYTES } })]);
    const chip = host.querySelector('[data-testid="t.attachmentPendingChip"]')!;
    expect(chip.textContent).toContain(`${name} · 128.0 MB`);
    expect(statusOf()?.textContent).toBe("上传中 50%");
    expect(JSON.parse(chip.getAttribute("data-layout")!).maxWidth).toBe("100%");
  });

  it("stacks the status under the file name so neither can crowd out the other or the cancel button", () => {
    const name = `${"很长的合成视频名称".repeat(20)}.mp4`;
    render([video({ name, progress: { loaded: VIDEO_BYTES / 2, total: VIDEO_BYTES } })]);
    const chip = host.querySelector('[data-testid="t.attachmentPendingChip"]')!;
    const status = statusOf()!;
    const stack = status.parentElement!;
    expect(stack).not.toBe(chip);
    expect(stack.parentElement).toBe(chip);
    const stackLayout = JSON.parse(stack.getAttribute("data-layout")!);
    expect(stackLayout.flexShrink).toBe(1);
    expect(stackLayout.flexDirection ?? "column").toBe("column");
    expect(Array.from(stack.children, (child) => child.textContent)).toEqual([`${name} · 128.0 MB`, "上传中 50%"]);
    const remove = chip.querySelector('[data-testid="t.attachmentPendingRemoveButton"]')!;
    expect(remove.parentElement).toBe(chip);
    expect(JSON.parse(remove.getAttribute("data-layout")!).flexShrink).toBe(0);
    expect(JSON.parse(chip.getAttribute("data-layout")!).minHeight).toBe(44);
  });

  it("keeps the single-line chip when there is no status to show", () => {
    render([video({ failed: true })]);
    const failedChip = host.querySelector('[data-testid="t.attachmentPendingChip"]')!;
    expect(Array.from(failedChip.children).some((child) => child.textContent === "clip.mp4 · 上传失败")).toBe(true);
    render([video({ progress: { loaded: VIDEO_BYTES / 2, total: VIDEO_BYTES } })], true);
    const sendingChip = host.querySelector('[data-testid="t.attachmentPendingChip"]')!;
    expect(Array.from(sendingChip.children).some((child) => child.textContent === "clip.mp4 · 128.0 MB")).toBe(true);
  });

  it("shows no progress on a failed upload even if stale numbers are still attached", () => {
    render([video({ failed: true, progress: { loaded: VIDEO_BYTES / 2, total: VIDEO_BYTES } })]);
    expect(statusOf()).toBeNull();
    expect(host.textContent).toContain("clip.mp4 · 上传失败");
    expect(host.textContent).not.toContain("%");
    expect(host.textContent).not.toContain("准备中");
  });

  it("gives each pending file its own status and drops it when the file leaves the list", () => {
    render([
      video({ localId: "a", name: "a.mp4", progress: { loaded: VIDEO_BYTES / 4, total: VIDEO_BYTES } }),
      video({ localId: "b", name: "b.mp4" }),
    ]);
    expect(statusOf(0)?.textContent).toBe("上传中 25%");
    expect(statusOf(1)?.textContent).toBe("准备中…");
    render([video({ localId: "c", name: "a.mp4" })]);
    expect(host.querySelectorAll('[data-testid="t.attachmentPendingChip"]')).toHaveLength(1);
    expect(statusOf(0)?.textContent).toBe("准备中…");
  });

  it("keeps pending files still while a send is in flight", () => {
    render([video({ progress: { loaded: VIDEO_BYTES / 4, total: VIDEO_BYTES } })], true);
    expect(statusOf()).toBeNull();
    expect(host.querySelectorAll('[data-testid="clock"]')).toHaveLength(1);
  });

  it("adds the percentage to an image thumbnail only when bytes are reported", () => {
    const image = video({ kind: "image", name: "photo.jpg", previewUri: "file:///synthetic/photo.jpg" });
    render([image]);
    expect(host.querySelector('[data-testid="t.attachmentPendingThumbProgress"]')).toBeNull();
    expect(host.querySelectorAll('[data-testid="spinner"]')).toHaveLength(1);
    render([{ ...image, progress: { loaded: VIDEO_BYTES * 0.62, total: VIDEO_BYTES } }]);
    expect(host.querySelector('[data-testid="t.attachmentPendingThumbProgress"]')?.textContent).toBe("62%");
    render([{ ...image, failed: true, progress: { loaded: VIDEO_BYTES * 0.62, total: VIDEO_BYTES } }]);
    expect(host.querySelector('[data-testid="t.attachmentPendingThumbProgress"]')).toBeNull();
  });
});
