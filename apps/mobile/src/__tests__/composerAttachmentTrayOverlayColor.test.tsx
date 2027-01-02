// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ComposerAttachmentCollapsedBadge,
  ComposerAttachmentTray,
} from "@/session/ComposerAttachmentTray";
import { i18n } from "@/i18n";
import { iconSize, radius, spacing } from "@/theme/tokens";
import { useComposerImageExpansion } from "@/session/useComposerImageExpansion";
import { useComposerPendingImagePreview } from "@/session/useComposerPendingImagePreview";
import type { RemoteSerializedAttachment } from "@/session/types";
import type { PendingLocalAttachmentUpload } from "@/session/mobileLocalAttachmentUpload";

const theme = vi.hoisted(() => ({
  mode: "light",
  files: null as Set<string> | null,
  mounts: 0,
}));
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
    ({
      children,
      style,
      testID,
      onPress,
      disabled,
      accessibilityLabel,
      hitSlop,
    }: {
      children?: ReactNode;
      style?: unknown;
      testID?: string;
      onPress?: () => void;
      disabled?: boolean;
      accessibilityLabel?: string;
      hitSlop?: unknown;
    }) =>
      createElement(
        tag,
        {
          "data-testid": testID,
          onClick: onPress,
          disabled,
          "aria-label": accessibilityLabel,
          "data-hit-slop": hitSlop === undefined ? undefined : JSON.stringify(hitSlop),
          "data-layout": JSON.stringify(flatten(
            typeof style === "function" ? style({ pressed: false }) : style,
          )),
          "data-color": flatten(
            typeof style === "function" ? style({ pressed: false }) : style,
          ).color,
        },
        children,
      );
  return {
    View: view("div"),
    Pressable: view("button"),
    Text: view("span"),
    ActivityIndicator: ({ color }: { color: string }) =>
      createElement("i", { "data-testid": "spinner", "data-color": color }),
    PixelRatio: { roundToNearestPixel: (value: number) => value },
    StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
  };
});
vi.mock("@/components/AppText", async () => ({
  Text: (await import("react-native")).Text,
}));
vi.mock("@/components/FileTypeIcon", () => ({ FileTypeIcon: () => null }));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("@/session/RemoteAttachmentPreview", () => ({
  RemoteAttachmentGallery: ({ items, selectedId }: {
    items: import("@/session/RemoteAttachmentPreview").GalleryAttachment[];
    selectedId: string;
  }) => <div data-testid="draft-gallery" data-initial={selectedId}>
    {items.map(item => item.image?.key ?? item.id).join(",")}
  </div>,
}));
vi.mock("@/session/ImageLightbox", async () => {
  const { useEffect } = await import("react");
  return {
    ImageLightbox: ({
      images,
      initialImageKey,
      onClose,
    }: {
      images: { key: string; url: string }[];
      initialImageKey?: string;
      onClose(): void;
    }) => {
      useEffect(() => {
        theme.mounts += 1;
      }, []);
      return (
        <button data-testid="lightbox" data-keys={images.map(item => item.key).join(",")} data-initial={initialImageKey} onClick={onClose}>
          {theme.files && !theme.files.has(images[0].url)
            ? "missing"
            : images[0].url}
        </button>
      );
    },
  };
});
vi.mock("lucide-react-native", async () => {
  const { createElement } = await import("react");
  const icon =
    (name: string) =>
    ({ color }: { color: string }) =>
      createElement("i", { "data-testid": name, "data-color": color });
  return { Clock: icon("clock"), Pen: icon("pen"), RefreshCw: icon("retry-icon"), X: icon("x") };
});
vi.mock("@/theme", async () => {
  const tokens = await import("@/theme/tokens");
  const colors = () =>
    theme.mode === "light" ? tokens.lightColors : tokens.darkColors;
  return {
    ...tokens,
    useTheme: () => ({ colors: colors(), mode: theme.mode }),
    useThemedStyles: (make: (value: typeof tokens.lightColors) => unknown) =>
      make(colors()),
  };
});

let root: Root;
let host: HTMLDivElement;
beforeEach(async () => {
  theme.files = null;
  theme.mounts = 0;
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await i18n.changeLanguage("zh-CN");
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
});

const pending = (
  localId: string,
  failed?: boolean,
): PendingLocalAttachmentUpload => ({
  localId,
  kind: "image",
  previewUri: `file:///${localId}.jpg`,
  name: `${localId}.jpg`,
  size: 1,
  failed,
});
const attachment = (id: string): RemoteSerializedAttachment => ({
  id,
  name: `${id}.jpg`,
  path: `/tmp/${id}.jpg`,
  ext: "jpg",
  size: 1,
  category: "image",
  mimeType: "image/jpeg",
});
const colorOf = (selector: string) =>
  host.querySelector(selector)?.getAttribute("data-color");

describe("composer attachment tray overlay foreground", () => {
  it("keeps pending items still during send and restores upload indicators on return to editing", () => {
    const render = (sending: boolean) => act(() => root.render(
      <ComposerAttachmentTray
        attachments={[]} previews={{}} testIDPrefix="t"
        pendingUploads={[pending("photo"), { ...pending("document"), kind: "file" }, pending("failed", true)]}
        pastePlaceholderCount={1} sending={sending}
        onPreview={() => {}} onPreviewPending={() => {}} onRemove={() => {}}
      />,
    ));
    render(true);
    expect(host.querySelectorAll('[data-testid="spinner"]')).toHaveLength(0);
    expect(host.querySelectorAll('[data-testid="clock"]')).toHaveLength(3);
    expect(host.querySelector('[data-testid="t.attachmentPendingRetryButton"]')).not.toBeNull();
    render(false);
    expect(host.querySelectorAll('[data-testid="spinner"]')).toHaveLength(3);
  });

  it.each(["light", "dark"])(
    "preserves named file chips through upload completion in %s mode",
    (mode) => {
      theme.mode = mode;
      const preview = vi.fn();
      const remove = vi.fn();
      const files: RemoteSerializedAttachment[] = [
        ["movie.mp4", "file"], ["audio.m4a", "file"],
        ["report.pdf", "pdf"], ["slides.pptx", "office"],
        ["notes.txt", "text"], ["archive.zip", "file"],
        ["missing-preview.jpg", "image"],
        [`${"很长的附件名称".repeat(20)}.mp4`, "file"],
      ].map(([name, category], index) => ({
        ...attachment(String(index)), name,
        category: category as RemoteSerializedAttachment["category"],
      }));
      const render = (uploaded: boolean) => act(() => root.render(
        <ComposerAttachmentTray
          attachments={uploaded ? files : []} previews={{}}
          pendingUploads={uploaded ? [] : files.map((file) => ({
            localId: file.id, kind: "file", name: file.name,
            previewUri: `file:///${file.name}`, size: file.size,
          }))}
          onPreview={preview} onRemove={remove} onPreviewPending={() => {}}
          testIDPrefix="t"
        />,
      ));
      render(false);
      const pendingChips = host.querySelectorAll('[data-testid="t.attachmentPendingChip"]');
      expect(pendingChips).toHaveLength(files.length);
      expect(host.querySelector('[data-testid="t.attachmentTray"]')?.children).toHaveLength(files.length);
      const pendingLayouts = Array.from(pendingChips, chip => JSON.parse(chip.getAttribute("data-layout")!));
      for (const layout of pendingLayouts) {
        expect(layout.minHeight).toBe(44);
        expect(layout.paddingVertical ?? 0).toBe(0);
      }
      render(true);
      expect(host.querySelector('[data-testid="t.attachmentPendingChip"]')).toBeNull();
      const chips = host.querySelectorAll('[data-testid="t.attachmentChip"]');
      expect(chips).toHaveLength(files.length);
      chips.forEach((chip, index) => {
        const button = chip.querySelector<HTMLButtonElement>("button")!;
        expect(button.textContent).toContain(files[index].name);
        expect(button.getAttribute("aria-label")).toContain(files[index].name);
        const layout = JSON.parse(button.getAttribute("data-layout")!);
        expect(layout.flex).toBeUndefined();
        expect(layout.flexShrink).toBe(1);
        expect(layout.minHeight).toBeUndefined();
        expect(layout.alignSelf).toBe("stretch");
        expect(JSON.parse(chip.getAttribute("data-layout")!)).toEqual(pendingLayouts[index]);
        expect(JSON.parse(chip.getAttribute("data-layout")!).maxWidth).toBe("100%");
        act(() => button.click());
        const removeButton = chip.querySelector<HTMLButtonElement>('[data-testid="t.attachmentRemoveButton"]')!;
        expect(JSON.parse(removeButton.getAttribute("data-layout")!).flexShrink).toBe(0);
        act(() => removeButton.click());
      });
      expect(preview.mock.calls).toEqual(files.map((file) => [file.id]));
      expect(remove.mock.calls).toEqual(files.map((file) => [file.id]));
    },
  );

  it("opens for new images but respects collapse through paste and upload completion", () => {
    function Composer({
      uploaded,
      uploading,
      placeholders,
      revision,
    }: {
      uploaded: number;
      uploading: number;
      placeholders: number;
      revision: number;
    }) {
      const expansion = useComposerImageExpansion(
        uploaded + uploading + placeholders,
        revision,
      );
      return (
        <button onClick={expansion.collapse}>
          {expansion.active ? "expanded" : "collapsed"}
        </button>
      );
    }
    const render = (
      uploaded: number,
      uploading: number,
      placeholders = 0,
      revision = 1,
    ) =>
      act(() =>
        root.render(
          <Composer
            uploaded={uploaded}
            uploading={uploading}
            placeholders={placeholders}
            revision={revision}
          />,
        ),
      );
    render(0, 0);
    expect(host.textContent).toBe("collapsed");
    render(0, 1);
    expect(host.textContent).toBe("expanded");
    act(() => host.querySelector("button")!.click());
    render(1, 1);
    expect(host.textContent).toBe("collapsed");
    render(1, 0);
    expect(host.textContent).toBe("collapsed");
    render(1, 0, 1, 2);
    expect(host.textContent).toBe("expanded");
    act(() => host.querySelector("button")!.click());
    render(1, 1, 0, 2);
    expect(host.textContent).toBe("collapsed");
    render(0, 0);
    render(1, 0);
    expect(host.textContent).toBe("expanded");
  });

  it("starts on a pending photo and keeps earlier videos and documents when the photo finishes", () => {
    function Test({ done }: { done: boolean }) {
      const attachments: RemoteSerializedAttachment[] = [
        { ...attachment("video"), name: "clip.mp4", category: "file", mimeType: "video/mp4" },
        { ...attachment("doc"), name: "notes.pdf", category: "pdf", mimeType: "application/pdf" },
      ];
      if (done) attachments.push(attachment("delivered"));
      const preview = useComposerPendingImagePreview({
        attachments, previews: { delivered: "file:///photo.jpg" },
        pendingUploads: done ? [] : [pending("photo")],
        getUploadedAttachmentId: id => done && id === "photo" ? "delivered" : undefined,
      });
      return <><button onClick={() => preview.open("photo")} />{preview.host}</>;
    }
    act(() => root.render(<Test done={false} />));
    act(() => host.querySelector("button")!.click());
    const gallery = host.querySelector('[data-testid="draft-gallery"]')!;
    expect(gallery.textContent).toBe("video,doc,photo");
    expect(gallery.getAttribute("data-initial")).toBe("photo");
    act(() => root.render(<Test done />));
    expect(host.querySelector('[data-testid="draft-gallery"]')).toBe(gallery);
    expect(gallery.textContent).toBe("video,doc,photo");
  });

  it("keeps pending page identities while adjacent uploads finish", () => {
    function Test({ done }: { done: boolean }) {
      const preview = useComposerPendingImagePreview({
        attachments: done ? [attachment("a"), attachment("b")] : [attachment("a")],
        previews: { a: "file:///a.jpg", b: "file:///b.jpg" },
        pendingUploads: done ? [pending("second")] : [pending("first"), pending("second")],
        getUploadedAttachmentId: id => done && id === "first" ? "b" : undefined,
      });
      return <><button onClick={() => preview.open("second")} />{preview.host}</>;
    }
    act(() => root.render(<Test done={false} />));
    act(() => host.querySelector("button")!.click());
    const lightbox = host.querySelector('[data-testid="lightbox"]')!;
    expect(lightbox.getAttribute("data-keys")).toBe("a,first,second");
    expect(lightbox.getAttribute("data-initial")).toBe("second");
    act(() => root.render(<Test done />));
    expect(host.querySelector('[data-testid="lightbox"]')).toBe(lightbox);
    expect(lightbox.getAttribute("data-keys")).toBe("a,first,second");
  });

  it("switches an open preview to the durable URI when the temporary file is deleted", () => {
    theme.files = new Set(["file:///uploading.jpg"]);
    function Composer({
      uploading,
      delivered,
      showTray,
      pendingUri,
    }: {
      uploading: boolean;
      delivered: boolean;
      showTray: boolean;
      pendingUri: string;
    }) {
      const props = {
        attachments: delivered ? [attachment("done")] : [],
        previews: { done: "file:///durable.jpg" },
        pendingUploads: uploading
          ? [{ ...pending("uploading"), previewUri: pendingUri }]
          : [],
        getUploadedAttachmentId: (id: string) =>
          delivered && id === "uploading" ? "done" : undefined,
      };
      const preview = useComposerPendingImagePreview(props);
      return (
        <>
          {showTray && (
            <ComposerAttachmentTray
              {...props}
              onPreviewPending={preview.open}
              onRemove={() => {}}
              onPreview={() => {}}
              testIDPrefix="t"
            />
          )}
          {preview.host}
        </>
      );
    }
    const render = (
      uploading: boolean,
      delivered = false,
      showTray = true,
      pendingUri = "file:///uploading.jpg",
    ) =>
      act(() =>
        root.render(
          <Composer
            uploading={uploading}
            delivered={delivered}
            showTray={showTray}
            pendingUri={pendingUri}
          />,
        ),
      );
    render(true);
    const preview = host.querySelector<HTMLButtonElement>(
      '[data-testid="t.attachmentPendingPreviewButton"]',
    );
    expect(preview).not.toBeNull();
    act(() => preview!.click());
    expect(host.querySelector('[data-testid="lightbox"]')?.textContent).toBe(
      "file:///uploading.jpg",
    );
    render(true, false, false);
    expect(host.querySelector('[data-testid="lightbox"]')?.textContent).toBe(
      "file:///uploading.jpg",
    );
    theme.files.add("file:///original.jpg");
    render(true, false, false, "file:///original.jpg");
    expect(host.querySelector('[data-testid="lightbox"]')?.textContent).toBe(
      "file:///original.jpg",
    );
    expect(theme.mounts).toBe(1);
    theme.files.delete("file:///original.jpg");
    theme.files.delete("file:///uploading.jpg");
    theme.files.add("file:///durable.jpg");
    render(true, true, false);
    expect(host.querySelector('[data-testid="lightbox"]')?.textContent).toBe(
      "file:///durable.jpg",
    );
    render(false, true, false);
    expect(host.querySelector('[data-testid="lightbox"]')?.textContent).toBe(
      "file:///durable.jpg",
    );
    expect(theme.mounts).toBe(1);
    act(() =>
      host
        .querySelector<HTMLButtonElement>('[data-testid="lightbox"]')!
        .click(),
    );
    expect(host.querySelector('[data-testid="lightbox"]')).toBeNull();
  });

  it("keeps unresolved images disabled and retry/cancel separate from preview", () => {
    const retry = vi.fn();
    const cancel = vi.fn();
    act(() =>
      root.render(
        <ComposerAttachmentTray
          attachments={[]}
          previews={{}}
          onRemove={() => {}}
          onPreview={() => {}}
          onPreviewPending={() => {}}
          pendingUploads={[
            { ...pending("unresolved"), previewUri: "" },
            pending("failed", true),
          ]}
          onRetryPending={retry}
          onRemovePending={cancel}
          testIDPrefix="t"
        />,
      ),
    );
    const preview = host.querySelector<HTMLButtonElement>(
      '[data-testid="t.attachmentPendingPreviewButton"]',
    )!;
    expect(preview.disabled).toBe(true);
    act(() => preview.click());
    act(() =>
      host
        .querySelector<HTMLButtonElement>(
          '[data-testid="t.attachmentPendingRetryButton"]',
        )!
        .click(),
    );
    act(() =>
      host
        .querySelector<HTMLButtonElement>(
          '[data-testid="t.attachmentPendingRemoveButton"]',
        )!
        .click(),
    );
    expect(retry).toHaveBeenCalledWith("failed");
    expect(cancel).toHaveBeenCalledWith("unresolved");
    expect(host.querySelector('[data-testid="lightbox"]')).toBeNull();
  });

  it.each(["light", "dark"])(
    "keeps spinner, retry and +N readable on the dark scrim in %s mode",
    async (mode) => {
      theme.mode = mode;
      const { darkColors, lightColors } = await import("@/theme/tokens");
      const colors = mode === "light" ? lightColors : darkColors;
      act(() =>
        root.render(
          <>
            <ComposerAttachmentTray
              attachments={[]}
              previews={{}}
              onRemove={() => {}}
              onPreview={() => {}}
              onPreviewPending={() => {}}
              pendingUploads={[pending("uploading"), pending("failed", true)]}
              testIDPrefix="t"
            />
            <ComposerAttachmentCollapsedBadge
              attachments={[attachment("a"), attachment("b")]}
              previews={{ a: "file:///a.jpg" }}
              onPress={() => {}}
            />
          </>,
        ),
      );
      expect(colorOf('[data-testid="spinner"]')).toBe(colors.swipeActionText);
      expect(colorOf('[data-testid="retry-icon"]')).toBe(
        colors.swipeActionText,
      );
      const retryText = [...host.querySelectorAll("span")].find(
        (node) => node.textContent === i18n.t("composer.attachments.retry"),
      );
      expect(retryText?.getAttribute("data-color")).toBe(
        colors.swipeActionText,
      );
      const plusN = [...host.querySelectorAll("span")].find(
        (node) => node.textContent === "+1",
      );
      expect(plusN?.getAttribute("data-color")).toBe(colors.swipeActionText);
      expect(colors.swipeActionText).not.toBe(darkColors.ctaText);
    },
  );

  it.each(["light", "dark"])(
    "keeps progress and actions on the thumbnail without a separate row in %s mode",
    (mode) => {
      theme.mode = mode;
      const remove = vi.fn();
      const retry = vi.fn();
      const render = (failed: boolean) =>
        act(() =>
          root.render(
            <ComposerAttachmentTray
              attachments={[]}
              previews={{}}
              onRemove={() => {}}
              onPreview={() => {}}
              onPreviewPending={() => {}}
              onRemovePending={remove}
              onRetryPending={retry}
              pendingUploads={[pending("photo", failed)]}
              testIDPrefix="t"
            />,
          ),
        );

      render(false);
      const tray = host.querySelector('[data-testid="t.attachmentTray"]')!;
      expect(tray.children).toHaveLength(1);
      const thumb = tray.querySelector('[data-testid="t.attachmentPendingThumb"]')!;
      expect(thumb.querySelector('[data-testid="spinner"]')).not.toBeNull();
      const removeButton = () =>
        tray.querySelector<HTMLButtonElement>('[data-testid="t.attachmentPendingRemoveButton"]')!;
      act(() => removeButton().click());
      expect(remove).toHaveBeenCalledWith("photo");

      render(true);
      expect(tray.children).toHaveLength(1);
      expect(tray.querySelector('[data-testid="spinner"]')).toBeNull();
      act(() => tray.querySelector<HTMLButtonElement>('[data-testid="t.attachmentPendingRetryButton"]')!.click());
      expect(retry).toHaveBeenCalledWith("photo");
      act(() => removeButton().click());
      expect(remove).toHaveBeenCalledTimes(2);
    },
  );
});

describe("composer attachment tray touch targets", () => {
  const layoutOf = (element: Element) =>
    JSON.parse(element.getAttribute("data-layout")!);
  const frameSize = (layout: Record<string, number>) => ({
    width: layout.width ?? layout.minWidth ?? 0,
    height: layout.height ?? layout.minHeight ?? 0,
  });

  it.each([
    ["t.attachmentChip", "t.attachmentRemoveButton"],
    ["t.attachmentPendingChip", "t.attachmentPendingRemoveButton"],
  ] as const)(
    "gives the %s remove button a 44pt frame that keeps the chip and the X in place",
    (chipId, removeId) => {
      const uploaded = chipId === "t.attachmentChip";
      act(() => root.render(
        <ComposerAttachmentTray
          attachments={uploaded
            ? [{ ...attachment("report"), name: "report.pdf", category: "file", mimeType: "application/pdf" }]
            : []}
          previews={{}}
          pendingUploads={uploaded ? [] : [{ ...pending("report"), kind: "file" }]}
          onRemove={() => {}}
          onPreview={() => {}}
          onPreviewPending={() => {}}
          onRemovePending={() => {}}
          testIDPrefix="t"
        />,
      ));
      const chip = host.querySelector(`[data-testid="${chipId}"]`)!;
      const chipLayout = layoutOf(chip);
      const button = chip.querySelector<HTMLButtonElement>(
        `[data-testid="${removeId}"]`,
      )!;
      const layout = layoutOf(button);
      expect(frameSize(layout).width).toBeGreaterThanOrEqual(44);
      expect(frameSize(layout).height).toBeGreaterThanOrEqual(44);
      expect(button.getAttribute("data-hit-slop")).toBeNull();
      expect(layout.justifyContent).toBe("flex-end");
      expect(layout.flexDirection).toBe("row");
      expect(layout.alignItems).toBe("center");
      expect(layout.paddingRight).toBe(spacing.md);
      expect(layout.marginRight).toBe(-spacing.md);
      expect(layout.marginLeft + layout.minWidth + layout.marginRight).toBe(iconSize.sm);
      expect(chipLayout.paddingRight).toBe(spacing.md);
      expect(chipLayout.minHeight).toBe(44);
    },
  );

  it("wraps the 30pt collapsed badge thumbnail in a 44pt pressable that keeps its toolbar footprint", () => {
    act(() => root.render(
      <ComposerAttachmentCollapsedBadge
        attachments={[attachment("a"), attachment("b")]}
        previews={{ a: "file:///a.jpg" }}
        onPress={() => {}}
        testID="t.attachmentCollapsedBadge"
      />,
    ));
    const badge = host.querySelector<HTMLButtonElement>(
      '[data-testid="t.attachmentCollapsedBadge"]',
    )!;
    const frame = layoutOf(badge);
    expect(frameSize(frame).width).toBeGreaterThanOrEqual(44);
    expect(frameSize(frame).height).toBeGreaterThanOrEqual(44);
    expect(frame.alignItems).toBe("center");
    expect(frame.justifyContent).toBe("center");
    expect(frame.width + frame.marginLeft + frame.marginRight).toBe(30 + spacing.sm);
    expect(frame.overflow).toBeUndefined();
    expect(frame.borderRadius).toBeUndefined();
    const thumb = badge.firstElementChild!;
    const box = layoutOf(thumb);
    expect(box.width).toBe(30);
    expect(box.height).toBe(30);
    expect(box.borderRadius).toBe(radius.container);
    expect(box.overflow).toBe("hidden");
    expect(thumb.querySelector("span")?.textContent).toBe("+1");
  });
});
