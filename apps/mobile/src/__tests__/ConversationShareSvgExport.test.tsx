// @vitest-environment jsdom
import Module, { createRequire } from "node:module";
import { act, createRef, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { buildConversationShareSvgLayout } from "@/session/conversationShareSvgLayout";
import type { ConversationShareSvgHandle } from "@/session/ConversationShareSvg";
import type { ConversationShareMessage } from "@/session/conversationShareWebViewHtml";
import { lightColors, darkColors } from "@/theme/tokens";

const native = vi.hoisted(() => ({
  os: "ios",
  snapshot: vi.fn<(source: string, image: { uri: string; width: number; height: number } | null) => void>(),
  density: 1,
  nextId: 0,
  svgLoads: new Map<number, () => void>(),
  imageLoads: new Map<string, () => void>(),
  imageErrors: new Map<string, () => void>(),
  barrier: undefined as (() => void) | undefined,
  queryCache: vi.fn(),
  capture: vi.fn(),
}));
vi.mock("@/session/conversationShareSvgLayout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/session/conversationShareSvgLayout")>();
  return {
    ...actual,
    buildConversationShareSvgLayout: vi.fn(actual.buildConversationShareSvgLayout),
  };
});
vi.mock("@/session/mermaidWebView", () => ({
  MermaidDiagramWebView: ({ source, onSnapshot }: { source: string; onSnapshot: typeof native.snapshot }) => {
    native.snapshot.mockImplementation(onSnapshot);
    return <span data-diagram={source} />;
  },
}));
vi.mock("@/theme", () => ({ monoFont: "monospace", typeScale: { body: 15 } }));
vi.mock("react-native", async () => {
  const { createElement, useLayoutEffect } = await import("react");
  const uri = (source: string | { uri: string }) =>
    typeof source === "string" ? source : source.uri;
  const Image = Object.assign(
    ({
      source,
      onLoad,
      onError,
    }: {
      source: string | { uri: string };
      onLoad: () => void;
      onError: () => void;
    }) => {
      native.imageLoads.set(uri(source), onLoad);
      native.imageErrors.set(uri(source), onError);
      return createElement("span", { "data-probe": uri(source) });
    },
    {
      resolveAssetSource: (source: string | { uri: string }) => ({
        uri: uri(source),
        width: 100,
        height: 20,
      }),
      queryCache: native.queryCache,
    },
  );
  return {
    Image,
    PixelRatio: { get: () => native.density },
    Platform: {
      get OS() {
        return native.os;
      },
    },
    StyleSheet: { create: (s: unknown) => s },
    View: ({
      children,
      onLayout,
    }: {
      children?: import("react").ReactNode;
      onLayout?: () => void;
    }) => {
      useLayoutEffect(() => {
        if (!onLayout) return;
        native.barrier = onLayout;
        return () => {
          native.barrier = undefined;
        };
      }, [onLayout]);
      return createElement(
        "div",
        { "data-barrier": onLayout ? "true" : undefined },
        children,
      );
    },
  };
});
vi.mock("react-native-svg", async () => {
  const { createElement, forwardRef, useImperativeHandle, useState } =
    await import("react");
  const element = ({ children }: { children?: import("react").ReactNode }) =>
    createElement("span", null, children);
  return {
    default: forwardRef(
      ({ children, height, width }: { children?: import("react").ReactNode; height: number; width: number }, ref) => {
        useImperativeHandle(ref, () => ({ toDataURL: native.capture }), []);
        return createElement("section", { "data-svg": "true", "data-height": height, "data-width": width }, children);
      },
    ),
    Circle: element,
    ClipPath: element,
    Defs: element,
    Rect: element,
    Text: element,
    TSpan: element,
    Image: ({
      href,
      onLoad,
    }: {
      href: string | { uri: string };
      onLoad: () => void;
    }) => {
      const [id] = useState(() => ++native.nextId);
      native.svgLoads.set(id, onLoad);
      return createElement("span", {
        "data-svg-image": id,
        "data-uri": typeof href === "string" ? href : href.uri,
      });
    },
  };
});

let ConversationShareSvg: typeof import("@/session/ConversationShareSvg").ConversationShareSvg;
const require = createRequire(import.meta.url);
const oldJpg = require.extensions[".jpg"];
const oldPng = require.extensions[".png"];
const oldWebp = require.extensions[".webp"];
const nodeModule = Module as unknown as {
  _resolveFilename(request: string, ...args: unknown[]): string;
};
const resolveFilename = nodeModule._resolveFilename;
beforeAll(async () => {
  require.extensions[".jpg"] = require.extensions[".png"] = require.extensions[".webp"] = (module, file) => {
    module.exports = file;
  };
  nodeModule._resolveFilename = function (request, ...args) {
    return resolveFilename.call(
      this,
      request.replace(
        /^(\.\.\/\.\.\/assets\/login\/login-wordmark(?:-dark)?)\.png$/,
        "$1@2x.png",
      ),
      ...args,
    );
  };
  ({ ConversationShareSvg } = await import("@/session/ConversationShareSvg"));
});
afterAll(() => {
  nodeModule._resolveFilename = resolveFilename;
  if (oldJpg) require.extensions[".jpg"] = oldJpg;
  else delete require.extensions[".jpg"];
  if (oldPng) require.extensions[".png"] = oldPng;
  else delete require.extensions[".png"];
  if (oldWebp) require.extensions[".webp"] = oldWebp;
  else delete require.extensions[".webp"];
});

const good = "data:image/png;base64,Z29vZA==";
const bad = "data:image/png;base64,YmFk";
const message: ConversationShareMessage = {
  clientId: "m",
  kind: "assistant",
  attachments: [
    { kind: "image", uri: "cindy-media://bad", name: "broken attachment" },
  ],
  body: "before ![broken inline](cindy-media://bad) middle ![good](cindy-media://good) after ![repeat](cindy-media://good)",
  images: new Map([
    ["cindy-media://good", { uri: good, width: 40, height: 20 }],
    ["cindy-media://bad", { uri: bad, width: 40, height: 20 }],
  ]),
};
const decoded: readonly ConversationShareMessage[] = [
  {
    clientId: "decoded",
    kind: "assistant",
    body: "![good](cindy-media://good)",
    images: new Map([
      ["cindy-media://good", { uri: good, width: 40, height: 20 }],
    ]),
  },
];
let root: Root;
let host: HTMLDivElement;
let ref: ReturnType<typeof createRef<ConversationShareSvgHandle>>;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.mocked(buildConversationShareSvgLayout).mockClear();
  native.os = "ios";
  native.density = 1;
  native.svgLoads.clear();
  native.imageLoads.clear();
  native.imageErrors.clear();
  native.capture
    .mockReset()
    .mockImplementation((done: (s: string) => void) => done("png"));
  native.queryCache
    .mockReset()
    .mockImplementation(async (uris: string[]) =>
      Object.fromEntries(uris.map((uri) => [uri, "memory"])),
    );
  native.barrier = undefined;
  host = document.createElement("div");
  root = createRoot(host);
  ref = createRef();
});
afterEach(async () => {
  await act(async () => root.unmount());
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});
function render(
  width = 390,
  dark = false,
  messages: readonly ConversationShareMessage[] = [message],
) {
  const colors = dark ? darkColors : lightColors;
  root.render(
    <StrictMode>
      <ConversationShareSvg
        ref={ref}
        messages={messages}
        allShareableIds={messages.map((entry) => entry.clientId)}
        colors={{
          ...colors,
          dark,
          background: colors.surface,
          codeSurface: colors.chatCodeSurface,
          inlineCode: colors.chatInlineCodeText,
          syntax: {
            comment: colors.syntaxComment,
            function: colors.syntaxFunction,
            keyword: colors.syntaxKeyword,
            number: colors.syntaxNumber,
            property: colors.syntaxProperty,
            string: colors.syntaxString,
          },
        }}
        width={width}
      />
    </StrictMode>,
  );
}
function svgNodes(uri?: string) {
  return Array.from(
    host.querySelectorAll<HTMLElement>("[data-svg-image]"),
  ).filter((node) => !uri || node.dataset.uri === uri);
}
function loadSvgExcept(excluded?: string) {
  for (const node of svgNodes())
    if (node.dataset.uri !== excluded)
      native.svgLoads.get(Number(node.dataset.svgImage))!();
}
async function start() {
  let result!: Promise<string>;
  await act(async () => {
    result = ref.current!.exportPng();
  });
  return { result };
}

describe("SVG export lifecycle", () => {
  it.each(["ios", "android"])("uses the discovery layout for the first %s render only while inputs match", async (os) => {
    native.os = os;
    const messages: readonly ConversationShareMessage[] = [
      { clientId: "first", kind: "assistant", body: "first layout content" },
    ];
    await act(async () => render(390, false, messages));
    const build = vi.mocked(buildConversationShareSvgLayout);
    expect(build).toHaveBeenCalledTimes(2);
    expect(host.textContent?.replaceAll("\u00a0", " ")).toContain("first layout content");
    expect(host.querySelector<HTMLElement>('[data-svg="true"]')!.dataset.width).toBe("780");

    build.mockClear();
    await act(async () => render(320, true, [
      { clientId: "second", kind: "assistant", body: "next layout content" },
    ]));
    expect(build).toHaveBeenCalledTimes(2);
    expect(host.textContent?.replaceAll("\u00a0", " ")).toContain("next layout content");
    expect(host.textContent?.replaceAll("\u00a0", " ")).not.toContain("first layout content");
    expect(host.querySelector<HTMLElement>('[data-svg="true"]')!.dataset.width).toBe("640");
  });

  const source = "graph LR\nA-->B";
  const block = ["```mermaid", source, "```"].join("\n");
  const groupMessage = {
    clientId: "graph",
    kind: "assistant" as const,
    author: { key: "bot", name: "Bot", avatarText: "B" },
    body: [block, block].join("\n\n"),
  };

  it("waits for both copies of a diagram in an iOS group share", async () => {
    await act(async () => render(390, false, [groupMessage]));
    expect(host.querySelector("[data-diagram]")).toBeNull();
    const { result } = await start();
    await act(async () => loadSvgExcept());
    expect(host.querySelector("[data-diagram]")?.getAttribute("data-diagram")).toBe(source);
    await act(async () => native.snapshot(source, { uri: good, width: 210, height: 70 }));
    const copies = svgNodes(good);
    expect(copies).toHaveLength(2);
    await act(async () => native.svgLoads.get(Number(copies[0]!.dataset.svgImage))!());
    expect(native.barrier).toBeUndefined();
    await act(async () => native.svgLoads.get(Number(copies[1]!.dataset.svgImage))!());
    await act(async () => native.barrier!());
    await expect(result).resolves.toBe("png");
    expect(host.textContent).not.toContain("A-->B");
  });

  it("continues after a failed diagram in an iOS SVG export", async () => {
    await act(async () => render(390, false, [{
      ...groupMessage, body: block.replace(source, "invalid") + "\n\n" + block,
    }]));
    const { result } = await start();
    await act(async () => native.snapshot("invalid", null));
    expect(host.querySelector("[data-diagram]")?.getAttribute("data-diagram")).toBe(source);
    await act(async () => native.snapshot(source, { uri: good, width: 210, height: 70 }));
    await act(async () => loadSvgExcept());
    await act(async () => native.barrier!());
    await expect(result).resolves.toBe("png");
    expect(host.textContent).toContain("invalid");
    expect(svgNodes(good)).toHaveLength(1);
  });

  it("cancels an iOS SVG export while the diagram is pending", async () => {
    await act(async () => render(390, false, [groupMessage]));
    const { result } = await start();
    const cancelled = expect(result).rejects.toThrow("cancelled");
    await act(async () => loadSvgExcept());
    expect(native.barrier).toBeUndefined();
    await act(async () => root.render(null));
    await cancelled;
    expect(native.capture).not.toHaveBeenCalled();
  });

  it("waits for the selected diagram to decode and reuses it for repeated blocks", async () => {
    native.os = "android";
    const source = "graph LR\nA-->B";
    const block = ["```mermaid", source, "```"].join("\n");
    await act(async () => render(390, false, [
      { clientId: "graph", kind: "assistant", body: [block, block].join("\n\n") },
    ]));
    const { result } = await start();
    await act(async () => { for (const load of native.imageLoads.values()) load(); });
    expect(native.barrier).toBeUndefined();
    await act(async () => native.snapshot(source, { uri: good, width: 210, height: 70 }));
    expect(native.barrier).toBeUndefined();
    await act(async () => native.imageLoads.get(good)!());
    expect(svgNodes(good)).toHaveLength(2);
    expect(host.textContent).not.toContain("A-->B");
    await act(async () => native.barrier!());
    await expect(result).resolves.toBe("png");
  });

  it("keeps a tall Android conversation below the physical bitmap limit", async () => {
    native.os = "android";
    native.density = 3;
    const messages = Array.from({ length: 100 }, (_, index) => ({
      clientId: `long-${index}`,
      kind: "assistant" as const,
      body: "A message in a long conversation",
    }));
    await act(async () => render(390, false, messages));
    const svg = host.querySelector<HTMLElement>('[data-svg="true"]')!;
    const width = Number(svg.dataset.width);
    const height = Number(svg.dataset.height);
    expect(height).toBeGreaterThan(2_500);
    expect(height).toBeGreaterThan(width * 8);
    expect(width * height * native.density ** 2).toBeLessThanOrEqual(12_000_000);
  });

  it.each([false, true])(
    "waits for each cold iOS occurrence, then captures once after native layout (dark=%s)",
    async (dark) => {
      await act(async () => render(390, dark));
      const { result } = await start();
      const last = svgNodes(good).at(-1)!;
      await act(async () => {
        for (const node of svgNodes())
          if (node !== last)
            native.svgLoads.get(Number(node.dataset.svgImage))!();
      });
      expect(native.barrier).toBeUndefined();
      await act(async () =>
        native.svgLoads.get(Number(last.dataset.svgImage))!(),
      );
      expect(native.capture).not.toHaveBeenCalled();
      await act(async () => {
        native.barrier!();
        native.barrier!();
      });
      await expect(result).resolves.toBe("png");
      expect(native.capture).toHaveBeenCalledTimes(1);
      expect(svgNodes(good)).toHaveLength(2);
      expect(svgNodes(bad)).toHaveLength(2);
    },
  );

  it("freezes timeout fallback before capture, preserving normal occurrences and ignoring late loads", async () => {
    await act(async () => render());
    const goodNodes = svgNodes(good);
    const lateLoads = svgNodes(bad).map((node) =>
      native.svgLoads.get(Number(node.dataset.svgImage))!,
    );
    const { result } = await start();
    await act(async () => loadSvgExcept(bad));
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(native.capture).not.toHaveBeenCalled();
    expect(svgNodes(bad)).toHaveLength(0);
    expect(svgNodes(good)).toEqual(goodNodes);
    expect(host.textContent?.replace(/\u00a0/g, " ")).toContain(
      "broken attachment",
    );
    expect(host.textContent?.replace(/\u00a0/g, " ")).toContain(
      "broken inline",
    );
    expect(host.textContent).not.toContain("cindy-media://bad");
    await act(async () => {
      lateLoads.forEach((load) => load());
      render(420);
    });
    expect(svgNodes(bad)).toHaveLength(0);
    expect(svgNodes(good)).toEqual(goodNodes);
    await act(async () => native.barrier!());
    await expect(result).resolves.toBe("png");
  });

  it.each(["error", "disk", "empty-cache", "query-error"])(
    "handles Android cache hits with no SVG event and %s for a damaged image",
    async (failure) => {
      native.os = "android";
      native.queryCache.mockImplementation(async ([uri]: string[]) => {
        if (uri === bad && failure === "query-error")
          throw new Error("cache unavailable");
        if (uri === bad && failure === "empty-cache") return {};
        return { [uri!]: uri === bad ? "disk" : "memory" };
      });
      await act(async () => render());
      const { result } = await start();
      await act(async () => {
        for (const [uri, load] of native.imageLoads) {
          if (uri === bad && failure === "error")
            native.imageErrors.get(uri)!();
          else load();
        }
      });
      expect(svgNodes(good)).toHaveLength(2);
      expect(svgNodes(bad)).toHaveLength(0);
      expect(host.textContent?.replace(/\u00a0/g, " ")).toContain(
        "broken inline",
      );
      expect(
        native.queryCache.mock.calls.every(([uris]) =>
          uris[0].startsWith("data:"),
        ),
      ).toBe(true);
      expect(native.capture).not.toHaveBeenCalled();
      await act(async () => native.barrier!());
      await expect(result).resolves.toBe("png");
    },
  );

  it("rejects a missing footer within the deadline instead of capturing an incomplete footer", async () => {
    await act(async () => render());
    const { result } = await start();
    const rejected = expect(result).rejects.toThrow("footer is unavailable");
    await act(async () => {
      for (const node of [...svgNodes(good), ...svgNodes(bad)])
        native.svgLoads.get(Number(node.dataset.svgImage))!();
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await rejected;
    expect(native.capture).not.toHaveBeenCalled();
  });

  it.each(["decoding", "layout", "capturing"])(
    "cancels on unmount during %s and ignores late native events",
    async (stage) => {
      native.capture.mockImplementation(() => {});
      await act(async () => render());
      const { result } = await start();
      const rejected = expect(result).rejects.toThrow("cancelled");
      if (stage !== "decoding") await act(async () => loadSvgExcept());
      const lateLayout = native.barrier;
      if (stage === "capturing") await act(async () => native.barrier!());
      const lateCapture = native.capture.mock.calls[0]?.[0];
      await act(async () => root.render(null));
      await rejected;
      await act(async () => {
        native.svgLoads.forEach((load) => load());
        lateLayout?.();
        lateCapture?.("late png");
      });
      expect(native.capture).toHaveBeenCalledTimes(
        stage === "capturing" ? 1 : 0,
      );
    },
  );

  it.each(["throw", "empty", "no-callback", "no-layout"])(
    "bounds capture failure: %s",
    async (failure) => {
      native.capture.mockImplementation((done: (s: string) => void) => {
        if (failure === "throw") throw new Error("capture failed");
        if (failure === "empty") done("");
      });
      await act(async () => render());
      const { result } = await start();
      const rejected = expect(result).rejects.toThrow(
        failure === "throw"
          ? "capture failed"
          : failure === "empty"
            ? "empty"
            : "timed out",
      );
      await act(async () => loadSvgExcept());
      if (failure !== "no-layout") await act(async () => native.barrier!());
      await act(async () => vi.advanceTimersByTimeAsync(20_000));
      await rejected;
    },
  );

  it("keeps the mount layout through capture when every image decoded", async () => {
    await act(async () => render(390, false, decoded));
    const { result } = await start();
    const before = vi.mocked(buildConversationShareSvgLayout).mock.calls.length;
    await act(async () => loadSvgExcept());
    expect(native.capture).not.toHaveBeenCalled();
    expect(vi.mocked(buildConversationShareSvgLayout).mock.calls.length).toBe(before);
    await act(async () => native.barrier!());
    await expect(result).resolves.toBe("png");
    expect(native.capture).toHaveBeenCalledTimes(1);
    expect(svgNodes(good)).toHaveLength(1);
  });

  it("rebuilds for a new width after every image decoded and still captures once", async () => {
    await act(async () => render(390, false, decoded));
    const { result } = await start();
    await act(async () => loadSvgExcept());
    const svg = () => host.querySelector<HTMLElement>('[data-svg="true"]')!;
    expect(svg().dataset.width).toBe("780");
    const before = vi.mocked(buildConversationShareSvgLayout).mock.calls.length;
    await act(async () => render(420, false, decoded));
    expect(vi.mocked(buildConversationShareSvgLayout).mock.calls.length).toBeGreaterThan(before);
    expect(svg().dataset.width).toBe("840");
    await act(async () => native.barrier!());
    await expect(result).resolves.toBe("png");
    expect(native.capture).toHaveBeenCalledTimes(1);
    expect(svgNodes(good)).toHaveLength(1);
  });

  it("keeps the decoded diagram layout through capture", async () => {
    native.os = "android";
    const source = "graph LR\nA-->B";
    const block = ["```mermaid", source, "```"].join("\n");
    await act(async () => render(390, false, [
      { clientId: "graph", kind: "assistant", body: [block, block].join("\n\n") },
    ]));
    const { result } = await start();
    await act(async () => { for (const load of native.imageLoads.values()) load(); });
    await act(async () => native.snapshot(source, { uri: good, width: 210, height: 70 }));
    expect(svgNodes(good)).toHaveLength(2);
    const before = vi.mocked(buildConversationShareSvgLayout).mock.calls.length;
    await act(async () => native.imageLoads.get(good)!());
    expect(native.capture).not.toHaveBeenCalled();
    expect(vi.mocked(buildConversationShareSvgLayout).mock.calls.length).toBe(before);
    await act(async () => native.barrier!());
    await expect(result).resolves.toBe("png");
    expect(native.capture).toHaveBeenCalledTimes(1);
    expect(svgNodes(good)).toHaveLength(2);
    expect(host.textContent).not.toContain("A-->B");
  });

  it("restores the mermaid source block when the diagram snapshot fails to decode", async () => {
    native.os = "android";
    const source = "graph LR\nA-->B";
    const block = ["```mermaid", source, "```"].join("\n");
    await act(async () => render(390, false, [
      { clientId: "graph", kind: "assistant", body: block },
    ]));
    const { result } = await start();
    await act(async () => { for (const load of native.imageLoads.values()) load(); });
    await act(async () => native.snapshot(source, { uri: good, width: 210, height: 70 }));
    expect(svgNodes(good)).toHaveLength(1);
    expect(host.textContent).not.toContain("A-->B");
    const before = vi.mocked(buildConversationShareSvgLayout).mock.calls.length;
    await act(async () => native.imageErrors.get(good)!());
    expect(vi.mocked(buildConversationShareSvgLayout).mock.calls.length).toBeGreaterThan(before);
    expect(svgNodes(good)).toHaveLength(0);
    expect(host.textContent).toContain("A-->B");
    await act(async () => native.barrier!());
    await expect(result).resolves.toBe("png");
    expect(native.capture).toHaveBeenCalledTimes(1);
  });
});
