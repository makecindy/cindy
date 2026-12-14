import { createRequire } from "node:module";
import { createContext, runInContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { buildPdfWebViewHtml } from "@/session/pdfWebViewHtml";

vi.mock("@/session/webviewRuntimeAssets", () => ({
  getCachedPdfRuntime: () => ({
    js: "",
    css: "",
    binaryAssets: {},
  }),
}));

it.each([
  ["canvas", "early"],
  ["text", "early"],
  ["text", "late"],
  ["layer", "early"],
  ["layer", "late"],
  ["text", "stale error"],
  ["text", "current error"],
  ["text", "pagehide"],
] as const)("keeps PDF paints scoped to the active page on tablet resize: %s / %s", async (stage, action) => {
  const { JSDOM } = createRequire(import.meta.url)("jsdom");
  const html = buildPdfWebViewHtml("", { surface: "#fff", textPrimary: "#000" });
  const dom = new JSDOM(html, { runScripts: "outside-only" });
  const { window } = dom;
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  let blocked = false;
  const wait = async (step: string) => {
    if (!blocked || stage !== step) return;
    await gate;
    if (stage === "canvas") throw new DOMException("Canceled", "RenderingCancelledException");
    if (action.endsWith("error")) throw new Error("Text unavailable");
  };
  const errors: string[] = [];
  let intersect!: (changes: { target: Element; isIntersecting: boolean }[]) => void;
  const render = vi.fn(() => ({ cancel() {}, promise: wait("canvas") }));
  const page = {
    getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 900 * scale, scale }),
    render,
    getTextContent: () => wait("text"),
  };
  Object.assign(window, {
    innerWidth: 380, innerHeight: 760,
    ReactNativeWebView: { postMessage: (raw: string) => {
      if (JSON.parse(raw).type === "error") errors.push(raw);
    } },
    IntersectionObserver: class {
      constructor(callback: typeof intersect) { intersect = callback; }
      observe() {}
      disconnect() {}
    },
    pdfjsLib: {
      getDocument: () => ({ destroy() {}, promise: Promise.resolve({ numPages: 3, getPage: async () => page }) }),
      TextLayer: class { render() { return wait("layer"); } },
    },
  });
  window.HTMLCanvasElement.prototype.getContext = () => null;
  try {
    runInContext(window.document.querySelector("script").textContent, dom.getInternalVMContext());
    await flush();
    const third = window.document.querySelector('[data-page="3"]');
    const show = (isIntersecting: boolean) => intersect([{ target: third, isIntersecting }]);
    show(true);
    await flush();
    expect(third.querySelector("canvas")).not.toBeNull();
    expect(parseFloat(third.style.height)).toBeCloseTo(534);
    blocked = true;
    Object.assign(window, { innerWidth: 1180, innerHeight: 740 });
    window.dispatchEvent(new window.Event("resize"));
    await flush();
    expect(render).toHaveBeenCalledTimes(2);
    expect(parseFloat(third.style.height)).toBeCloseTo(716);
    if (action === "pagehide") {
      window.dispatchEvent(new window.Event("pagehide"));
    } else if (action !== "current error") {
      show(false);
      expect(third.childElementCount).toBe(0);
      if (action !== "late") show(true);
    }
    blocked = false;
    resume();
    await flush();
    if (action === "pagehide" || action === "current error") {
      expect(errors).toHaveLength(action === "current error" ? 1 : 0);
      expect(render).toHaveBeenCalledTimes(2);
      return;
    }
    if (action === "late") show(true);
    await flush();
    expect(third.querySelectorAll("canvas")).toHaveLength(1);
    expect(third.querySelectorAll(".textLayer")).toHaveLength(1);
    expect(render).toHaveBeenCalledTimes(3);
    expect(errors).toEqual([]);
  } finally {
    dom.window.close();
  }
});

it.each([
  [390, 640],
  [760, 240],
])(
  "fits a portrait PDF within %s × %s and restores fit after zoom",
  async (width, height) => {
    const elements: Array<{
      style: Record<string, string>;
      dataset: Record<string, unknown>;
      replaceChildren: () => void;
    }> = [];
    const listeners = new Map<string, () => void>();
    const context = createContext({
      innerWidth: width,
      innerHeight: height,
      atob: () => "",
      window: {
        document: {
          createElement: () => {
            const el = { style: {}, dataset: {}, replaceChildren: () => {} };
            elements.push(el);
            return el;
          },
        },
      },
      document: { getElementById: () => ({ append: () => {} }) },
      addEventListener: (name: string, callback: () => void) =>
        listeners.set(name, callback),
      IntersectionObserver: class {
        observe() {}
        disconnect() {}
      },
      pdfjsLib: {
        getDocument: () => ({
          promise: Promise.resolve({
            numPages: 1,
            getPage: async () => ({
              getViewport: () => ({ width: 612, height: 792 }),
            }),
          }),
        }),
      },
    });
    const html = buildPdfWebViewHtml("", {
      surface: "#fff",
      textPrimary: "#000",
    });
    const script = html.slice(
      html.indexOf("<script>") + 8,
      html.lastIndexOf("</script>"),
    );
    runInContext(script, context);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const page = elements[0];
    const bounds = () => ({
      width: parseFloat(page.style.width),
      height: parseFloat(page.style.height),
    });
    const fit = bounds();
    expect(fit.width).toBeLessThanOrEqual(width - 24);
    expect(fit.height).toBeLessThanOrEqual(height - 24);
    expect(fit.width / fit.height).toBeCloseTo(612 / 792);
    await context.window.__cindyPdfCommand({ type: "zoom", value: 2 });
    expect(bounds().height).toBeCloseTo(fit.height * 2);
    await context.window.__cindyPdfCommand({ type: "zoom", value: 1 });
    expect(bounds()).toEqual(fit);
    context.innerHeight = 200;
    listeners.get("resize")!();
    expect(bounds().height).toBeLessThanOrEqual(176);
  },
);

it("zooms by pinch and double tap, re-laying out pages at the new scale", async () => {
  const elements: Array<{ style: Record<string, string>; dataset: Record<string, unknown>; replaceChildren: () => void; getBoundingClientRect: () => DOMRect }> = [];
  const listeners = new Map<string, (event: unknown) => void>();
  const pagesStyle: Record<string, string> = {};
  const scrollBy = vi.fn();
  const context = createContext({
    innerWidth: 390,
    innerHeight: 640,
    scrollX: 0,
    scrollY: 0,
    scrollBy,
    Date,
    atob: () => "",
    window: {
      document: {
        createElement: () => {
          const el = {
            style: {} as Record<string, string>,
            dataset: {},
            replaceChildren: () => {},
            getBoundingClientRect: () => {
              const width = parseFloat(el.style.width);
              const height = parseFloat(el.style.height);
              return { left: 12, top: 12, width, height, bottom: 12 + height } as DOMRect;
            },
          };
          elements.push(el);
          return el;
        },
      },
    },
    document: { getElementById: () => ({ append: () => {}, style: pagesStyle }) },
    addEventListener: (name: string, callback: (event: unknown) => void) => listeners.set(name, callback),
    IntersectionObserver: class {
      observe() {}
      disconnect() {}
    },
    pdfjsLib: {
      getDocument: () => ({
        promise: Promise.resolve({ numPages: 1, getPage: async () => ({ getViewport: () => ({ width: 612, height: 792 }) }) }),
      }),
    },
  });
  const html = buildPdfWebViewHtml("", { surface: "#fff", textPrimary: "#000" });
  runInContext(html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>")), context);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const height = () => parseFloat(elements[0].style.height);
  const fit = height();
  const touch = (name: string, points: Array<[number, number]>) =>
    listeners.get(name)!({ touches: points.map(([clientX, clientY]) => ({ clientX, clientY })), preventDefault: () => {} });

  touch("touchstart", [[150, 200], [250, 200]]);
  touch("touchmove", [[100, 200], [300, 200]]);
  expect(pagesStyle.transform).toBe("translate(0px,0px) scale(2)");
  expect(height()).toBe(fit);
  touch("touchend", [[100, 200]]);
  expect(pagesStyle.transform).toBe("");
  expect(height()).toBeCloseTo(fit * 2);
  expect(scrollBy).toHaveBeenCalled();

  scrollBy.mockClear();
  touch("touchstart", [[150, 200], [250, 200]]);
  touch("touchmove", [[150, 260], [250, 260]]);
  expect(pagesStyle.transform).toBe("translate(0px,60px) scale(1)");
  touch("touchend", [[150, 260]]);
  expect(scrollBy).toHaveBeenCalledWith(-0, -60);

  for (let i = 0; i < 2; i++) {
    touch("touchstart", [[200, 300]]);
    touch("touchend", []);
  }
  expect(height()).toBeCloseTo(fit);
  for (let i = 0; i < 2; i++) {
    touch("touchstart", [[200, 300]]);
    touch("touchend", []);
  }
  expect(height()).toBeCloseTo(fit * 2.5);
});

it("polyfills ReadableStream async iteration for WebKit when missing without clobbering existing support", async () => {
  const released: string[] = [];
  const cancelled: string[] = [];

  class FakeReadableStream<T> {
    constructor(
      private readonly id: string,
      private readonly chunks: T[],
    ) {}

    getReader() {
      let index = 0;
      return {
        read: async () =>
          index < this.chunks.length
            ? { done: false, value: this.chunks[index++] }
            : { done: true, value: undefined },
        cancel: async () => {
          cancelled.push(this.id);
        },
        releaseLock: () => {
          released.push(this.id);
        },
      };
    }
  }

  const context = createContext({
    Symbol,
    ReadableStream: FakeReadableStream,
    innerWidth: 390,
    innerHeight: 640,
    atob: () => "",
    window: {
      document: {
        createElement: () => ({ style: {}, dataset: {}, replaceChildren: () => {} }),
      },
    },
    document: { getElementById: () => ({ append: () => {} }) },
    addEventListener: () => {},
    IntersectionObserver: class {
      observe() {}
      disconnect() {}
    },
    pdfjsLib: {
      getDocument: () => ({
        promise: Promise.resolve({
          numPages: 0,
          getPage: async () => ({ getViewport: () => ({ width: 612, height: 792 }) }),
        }),
      }),
    },
  });

  const html = buildPdfWebViewHtml("", { surface: "#fff", textPrimary: "#000" });
  runInContext(
    html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>")),
    context,
  );

  const fullStream = new FakeReadableStream("full", ["alpha", "beta"]);
  const valuesDescriptor = Object.getOwnPropertyDescriptor(
    FakeReadableStream.prototype,
    "values",
  );
  const asyncIterDescriptor = Object.getOwnPropertyDescriptor(
    FakeReadableStream.prototype,
    Symbol.asyncIterator,
  );
  expect(valuesDescriptor?.enumerable).toBe(false);
  expect(asyncIterDescriptor?.enumerable).toBe(false);
  const collected: string[] = [];
  for await (const item of fullStream as unknown as AsyncIterable<string>) {
    collected.push(item);
  }
  expect(collected).toEqual(["alpha", "beta"]);
  expect(released).toEqual(["full"]);
  expect(cancelled).toEqual([]);

  const earlyBreakStream = new FakeReadableStream("early", ["one", "two", "three"]);
  const partial: string[] = [];
  for await (const item of earlyBreakStream as unknown as AsyncIterable<string>) {
    partial.push(item);
    break;
  }
  expect(partial).toEqual(["one"]);
  expect(cancelled).toEqual(["early"]);
  expect(released).toEqual(["full", "early"]);

  const existingIterator = vi.fn();
  class NativeReadableStream {}
  Object.defineProperty(NativeReadableStream.prototype, Symbol.asyncIterator, {
    value: existingIterator,
    configurable: true,
    writable: true,
  });
  const nativeContext = createContext({
    Symbol,
    ReadableStream: NativeReadableStream,
    innerWidth: 390,
    innerHeight: 640,
    atob: () => "",
    window: {
      document: {
        createElement: () => ({ style: {}, dataset: {}, replaceChildren: () => {} }),
      },
    },
    document: { getElementById: () => ({ append: () => {} }) },
    addEventListener: () => {},
    IntersectionObserver: class {
      observe() {}
      disconnect() {}
    },
    pdfjsLib: {
      getDocument: () => ({
        promise: Promise.resolve({
          numPages: 0,
          getPage: async () => ({ getViewport: () => ({ width: 612, height: 792 }) }),
        }),
      }),
    },
  });
  runInContext(
    html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>")),
    nativeContext,
  );
  expect(
    Reflect.get(NativeReadableStream.prototype, Symbol.asyncIterator),
  ).toBe(existingIterator);
});
