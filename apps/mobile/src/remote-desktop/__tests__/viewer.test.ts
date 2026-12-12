import { describe, expect, it, vi } from "vitest";
import vm from "node:vm";
import { DESKTOP_TRANSFORM_SCRIPT } from "../geometry";
import { remoteDesktopViewerHtml } from "../viewerHtml";

const desktopTransform = vm.runInNewContext(
  `(${DESKTOP_TRANSFORM_SCRIPT})`,
) as (
  vw: number,
  vh: number,
  dw: number,
  dh: number,
  zoom: number,
  fx: number,
  fy: number,
  fillHeight?: boolean,
) => {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
  maxZoom: number;
};

function viewer(
  rtc = false,
  frameCallback = true,
  nativeMedia = false,
  androidHardwareInput = false,
) {
  const messages: Array<{
    type: string;
    epoch: string;
    sequence: number;
    id?: number;
    value?: string;
    action?: string;
    fieldTap?: boolean;
    events?: Array<{
      kind: string;
      code?: string;
      text?: string;
      down?: boolean;
      dx?: number;
      dy?: number;
    }>;
  }> = [];
  const listeners: Record<string, (event: unknown) => void> = {};
  const documentListeners: Record<string, (event: unknown) => void> = {};
  const windowListeners: Record<string, (event: unknown) => void> = {};
  let resize = () => {};
  let activeElement: object | null = null;
  const elements = Object.fromEntries(
    [
      "stage",
      "keyboard-input",
      "image",
      "video",
      "bg",
      "bg-canvas",
      "network-status",
      "cursor",
      "cursor-image",
      "mouse-buttons",
      "mouse-left",
      "mouse-right",
      "mouse-middle",
      "mouse-wheel",
      "mouse-wheel-grip",
      "mouse-up",
      "mouse-down",
    ].map((id) => [
      id,
      {
        id,
        clientWidth: 400,
        clientHeight: 600,
        style: {} as Record<string, string>,
        addEventListener: (name: string, handler: (e: unknown) => void) => {
          listeners[`${id}:${name}`] = handler;
        },
        textContent: "",
        value: "",
        focus() {
          activeElement = this;
        },
        blur() {
          if (activeElement === this) activeElement = null;
        },
        getBoundingClientRect() {
          return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight };
        },
        setSelectionRange() {},
        attributes: new Set<string>(),
        setAttribute(name: string) { this.attributes.add(name); },
        setPointerCapture() {},
        removeAttribute(name: string) { this.attributes.delete(name); },
        hasAttribute(name: string) { return this.attributes.has(name); },
        play: async () => {},
      },
    ]),
  );
  const bgDraws: unknown[][] = [];
  const bgContext = {
    setTransform() {},
    clearRect: vi.fn(),
    drawImage: (...args: unknown[]) => {
      bgDraws.push(args);
    },
  };
  (
    elements as unknown as Record<
      string,
      {
        getContext?: () => unknown;
        naturalWidth?: number;
        naturalHeight?: number;
      }
    >
  )["bg-canvas"].getContext = () => bgContext;
  (
    elements as unknown as Record<
      string,
      {
        getContext?: () => unknown;
        naturalWidth?: number;
        naturalHeight?: number;
      }
    >
  )["image"].naturalWidth = 1920;
  (
    elements as unknown as Record<
      string,
      {
        getContext?: () => unknown;
        naturalWidth?: number;
        naturalHeight?: number;
      }
    >
  )["image"].naturalHeight = 1080;
  Object.assign(elements.image, { complete: true });
  const intervals: Array<() => void> = [];
  const timers = new Map<number, { at: number; run: () => void }>();
  const frames = new Map<number, (time: number) => void>();
  const videoFrames = new Map<number, () => void>();
  let id = 0;
  const video = Object.assign(elements.video, {
    videoWidth: 1920,
    videoHeight: 1080,
    readyState: 2,
    onplaying: null as null | (() => void),
    requestVideoFrameCallback: frameCallback
      ? (fn: () => void) => {
          videoFrames.set(++id, fn);
          return id;
        }
      : undefined,
    cancelVideoFrameCallback: (key: number) => videoFrames.delete(key),
  });
  const dataChannel = { readyState: 'open', bufferedAmount: 0, send: vi.fn(), close() {} };
  class Peer {
    connectionState = 'connected';
    localDescription = { sdp: "offer" };
    createDataChannel() {
      return dataChannel;
    }
    addTransceiver() {}
    async createOffer() {
      return { sdp: "offer" };
    }
    async setLocalDescription() {}
    close() {}
  }
  let now = 0;
  let orientation: number | undefined;
  const source = remoteDesktopViewerHtml("#fff", "#111", nativeMedia, androidHardwareInput).match(
    /<script>([\s\S]*)<\/script>/,
  )![1];
  vm.runInNewContext(source, {
    RTCPeerConnection: Peer,
    Date: { now: () => now },
    performance: { now: () => now },
    matchMedia: () => ({ matches: false }),
    document: {
      getElementById: (key: string) => elements[key],
      get activeElement() {
        return activeElement;
      },
      addEventListener: (key: string, fn: (e: unknown) => void) => {
        documentListeners[key] = fn;
      },
      body: { style: {} },
      documentElement: { style: { setProperty() {} } },
    },
    window: {
      RTCPeerConnection: rtc ? Peer : undefined,
      get orientation() {
        return orientation;
      },
      ReactNativeWebView: {
        postMessage: (text: string) => messages.push(JSON.parse(text)),
      },
      addEventListener: (key: string, fn: (e: unknown) => void) => {
        windowListeners[key] = fn;
      },
    },
    ResizeObserver: class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
    },
    setInterval: (fn: () => void) => intervals.push(fn),
    clearInterval() {},
    setTimeout: (run: () => void, delay: number) => {
      timers.set(++id, { at: now + delay, run });
      return id;
    },
    clearTimeout: (key: number) => timers.delete(key),
    requestAnimationFrame: (fn: (time: number) => void) => {
      frames.set(++id, fn);
      return id;
    },
    cancelAnimationFrame: (key: number) => frames.delete(key),
  });
  return {
    resize: () => resize(),
    focused: () => activeElement,
    dataChannel,
    messages,
    elements,
    bgDraws,
    bgClear: bgContext.clearRect,
    videoFrames,
    playVideo: () => {
      const config = messages.findLast((m) => m.type === "iceConfig");
      windowListeners.message({
        data: JSON.stringify({ ...config, iceServers: [] }),
      });
      video.onplaying!();
    },
    videoFrame: () => {
      const pending = [...videoFrames.values()];
      videoFrames.clear();
      pending.forEach((fn) => fn());
    },
    timeupdate: () => listeners["video:timeupdate"]({}),
    send: (message: object) =>
      windowListeners.message({ data: JSON.stringify(message) }),
    flush: () => intervals.forEach((fn) => fn()),
    advanceTimers: (elapsed: number) => {
      now += elapsed;
      for (const [key, timer] of [...timers]) {
        if (timer.at <= now && timers.delete(key)) timer.run();
      }
    },
    frame: (elapsed = 16) => {
      now += elapsed;
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach((fn) => fn(now));
    },
    pointer: (
      type: string,
      pointerId: number,
      x: number,
      y: number,
      event: Partial<PointerEvent> = {},
    ) =>
      listeners[`stage:${type}`]({
        type,
        pointerId,
        clientX: x,
        clientY: y,
        pointerType: "touch",
        target: elements.stage,
        preventDefault() {},
        ...event,
      }),
    wheel: (x: number, y: number, deltaX: number, deltaY: number, event: Partial<WheelEvent> = {}) => {
      const preventDefault = vi.fn();
      listeners["stage:wheel"]?.({
        clientX: x,
        clientY: y,
        deltaX,
        deltaY,
        deltaMode: 0,
        target: elements.stage,
        preventDefault,
        ...event,
      });
      return preventDefault;
    },
    mouse: (
      name: string,
      type: string,
      y = 0,
      target = `mouse-${name}`,
      event: Partial<PointerEvent> = {},
    ) =>
      listeners[`mouse-${name}:${type}`]({
        type,
        pointerId: 9,
        clientY: y,
        target: { id: target },
        detail: 1,
        preventDefault() {},
        ...event,
      }),
    ack: () => {
      const last = messages.filter((m) => m.type === "input").at(-1);
      if (last)
        windowListeners.message({
          data: JSON.stringify({
            type: "ack",
            epoch: last.epoch,
            sequence: last.sequence,
          }),
        });
    },
    rotate: (angle: number) => {
      orientation = angle;
      windowListeners.orientationchange({});
    },
    blur: () => windowListeners.blur({}),
    key: (type: string, code: string, key?: string, event: Partial<KeyboardEvent> = {}) => {
      const preventDefault = vi.fn();
      documentListeners[type]({ type, code, key, target: activeElement, preventDefault, ...event });
      return preventDefault;
    },
    keyboardInput: (type: string, event: object = {}) =>
      listeners[`keyboard-input:${type}`]({
        type,
        target: elements["keyboard-input"],
        preventDefault() {},
        ...event,
      }),
  };
}

describe("display change with a kept stream", () => {
  it("only re-lays out the desktop without reconnecting media", () => {
    const v = viewer(true);
    v.send({ type: "init", epoch: "one", width: 1920, height: 1080 });
    const negotiations = () =>
      v.messages.filter((m) => m.type === "iceConfig").length;
    const before = negotiations();
    expect(before).toBe(1);
    v.send({ type: "mouseButtons", topInset: 0, bottomInset: 100 });
    v.send({ type: "displayGeometry", width: 800, height: 1000 });
    expect(v.elements.video.style).toMatchObject({
      width: "400px",
      height: "500px",
    });
    expect(negotiations()).toBe(before);
    v.send({ type: "displayGeometry", width: 100, height: 1000 });
    expect(v.elements.video.style).toMatchObject({ width: "400px" });
  });

  it("moves the native video frame to the new geometry", () => {
    const v = viewer(true, true, true);
    v.send({ type: "init", epoch: "native", width: 1920, height: 1080 });
    const viewport = () =>
      v.messages.findLast((m) => m.type === "nativeViewport") as unknown as {
        width: number;
        height: number;
      };
    const wide = viewport();
    v.send({ type: "displayGeometry", width: 900, height: 1600 });
    const tall = viewport();
    expect(tall.width / tall.height).toBeCloseTo(900 / 1600, 2);
    expect(wide.width / wide.height).toBeCloseTo(1920 / 1080, 2);
  });
});

describe("native media overlay", () => {
  it("leaves RTC negotiation to native and shares the exact input geometry", () => {
    const v = viewer(true, true, true);
    v.send({ type: "init", epoch: "native", width: 1920, height: 1080 });
    expect(v.messages.some((m) => m.type === "iceConfig")).toBe(false);
    const viewport = v.messages.findLast(
      (m) => m.type === "nativeViewport",
    ) as unknown as { x: number; y: number; width: number; height: number };
    expect(v.elements.image.style.left).toBe(viewport.x + "px");
    expect(v.elements.image.style.top).toBe(viewport.y + "px");
    expect(v.elements.image.style.width).toBe(viewport.width + "px");
    expect(v.elements.image.style.height).toBe(viewport.height + "px");
    v.send({ type: "videoSettings", audio: true });
    expect(v.messages.some((m) => m.type === "iceConfig")).toBe(false);
  });

  it("shares backdrop fit policy across native video and orientation changes", () => {
    const v = viewer(false, true, true);
    v.send({ type: "init", epoch: "native", width: 1920, height: 1080 });
    const viewport = () =>
      v.messages.findLast((m) => m.type === "nativeViewport");
    expect(viewport()).toMatchObject({ fillHeight: false });
    v.send({ type: "nativeVideo", epoch: "native", active: true });
    v.send({ type: "viewport", fillHeight: true });
    expect(viewport()).toMatchObject({ fillHeight: false });
    v.send({ type: "fit" });
    expect(viewport()).toMatchObject({ fillHeight: false });
    expect(v.elements.bg.style.display).toBe("none");
    v.send({ type: "viewport", fillHeight: false });
    expect(viewport()).toMatchObject({ fillHeight: false });
  });

  it("keeps browser pixels out of native video and restores JPEG after stop/reconnect", () => {
    const v = viewer(false, true, true);
    v.send({ type: "init", epoch: "first", width: 1920, height: 1080 });
    v.send({ type: "nativeVideo", epoch: "first", active: true });
    v.send({ type: "fit" });
    v.frame();
    expect(v.elements.image.style.visibility).toBe("hidden");
    expect(v.elements.bg.style.display).toBe("none");
    v.send({ type: "stop" });
    expect(v.elements.image.style.visibility).toBe("");
    v.send({ type: "init", epoch: "next", width: 1920, height: 1080 });
    v.send({ type: "nativeVideo", epoch: "first", active: true });
    expect(v.elements.image.style.visibility).toBe("");
    v.send({ type: "nativeVideo", epoch: "next", active: true });
    v.send({ type: "nativeVideo", epoch: "next", active: false });
    expect(v.elements.image.style.visibility).toBe("");
  });
});

describe("Android remote desktop hardware input", () => {
  function androidViewer(mode = "pointer", focusHardware = true) {
    const v = viewer(false, true, false, true);
    const init = (epoch: string) =>
      v.send({ type: "init", epoch, width: 1920, height: 1080 });
    init("android");
    v.send({ type: "mode", mode });
    v.send({ type: "control", enabled: true });
    if (focusHardware) v.send({ type: "focusHardware", enabled: true });
    const input = () => v.messages.flatMap((m) => m.events ?? []);
    const flushInput = () => {
      v.ack();
      v.flush();
      v.ack();
      return input();
    };
    const mousePointer = (type: string, x: number, y: number, button: number, buttons: number) =>
      v.pointer(type, 5, x, y, { pointerType: "mouse", button, buttons });
    return { ...v, init, input, flushInput, mousePointer };
  }

  it("maps only opted-in left Ctrl shortcuts and preserves terminal Ctrl+C", () => {
    const v = androidViewer();
    const copy = (side: string) => {
      const before = v.input().length;
      v.key("keydown", side, "Control");
      v.key("keydown", "KeyC", "c", { ctrlKey: true });
      v.key("keyup", "KeyC", "c");
      v.key("keyup", side, "Control");
      return v.flushInput().slice(before).map((e) => (e.down ? "+" : "-") + e.code);
    };
    const raw = ["+ControlLeft", "+KeyC", "-KeyC", "-ControlLeft"];
    v.send({ type: "peripherals", epoch: "android", mac: true });
    expect(copy("ControlLeft")).toEqual(raw);
    v.send({ type: "peripherals", epoch: "android", mac: true, macShortcuts: true });
    expect(copy("ControlLeft")).toEqual([
      "+ControlLeft", "-ControlLeft", "+MetaLeft", "+KeyC", "-KeyC", "-MetaLeft", "+ControlLeft", "-ControlLeft",
    ]);
    expect(copy("ControlRight")).toEqual(raw);
    v.send({ type: "peripherals", epoch: "android", mac: false, macShortcuts: true });
    expect(copy("ControlLeft")).toEqual(raw);
  });

  it("pairs numpad releases across Num Lock changes, overlapping digits and scanless events", () => {
    const v = androidViewer();
    const key = (code: string, value: string, end = value) => {
      v.key("keydown", code, value);
      v.key("keyup", code, end);
    };
    v.key("keydown", "Digit4", "4");
    key("Numpad4", "4");
    v.key("keyup", "Digit4", "4");
    key("Numpad4", "ArrowLeft", "4");
    v.key("keydown", "Numpad1", "Unidentified", { getModifierState: () => false });
    v.key("keyup", "Numpad1", "1");
    key("NumpadDecimal", "Delete", ".");
    key("NumpadEnter", "Enter");
    key("", "a");
    key("Unidentified", "7");
    const events = v.flushInput();
    expect(events.filter((e) => e.down).map((e) => e.code)).toEqual([
      "Digit4", "ArrowLeft", "End", "Delete", "Enter", "KeyA", "Digit7",
    ]);
    for (const { code } of events)
      expect(events.filter((e) => e.code === code && e.down)).toHaveLength(
        events.filter((e) => e.code === code && !e.down).length,
      );
  });

  it("sends numpad plus and multiply as literal symbols on a non-US keyboard", () => {
    const v = androidViewer();
    v.send({ type: "peripherals", epoch: "android", mac: true });
    v.key("keydown", "Equal", "´");
    v.key("keyup", "Equal", "´");
    v.key("keydown", "ShiftLeft", "Shift");
    v.key("keydown", "Digit8", "(", { shiftKey: true });
    v.key("keyup", "Digit8", "(", { shiftKey: true });
    v.key("keyup", "ShiftLeft", "Shift");
    const before = v.flushInput().length;

    const numpad = { location: 3 };
    v.key("keydown", "", "+", numpad);
    v.key("keyup", "", "+", numpad);
    v.key("keydown", "NumpadMultiply", "*");
    v.key("keydown", "NumpadMultiply", "*", { repeat: true });
    v.key("keyup", "NumpadMultiply", "*");
    v.key("keydown", "NumpadMultiply", "*", { repeat: true });
    expect(v.flushInput().slice(before)).toEqual([
      { kind: "text", text: "+" },
      { kind: "text", text: "*" },
      { kind: "text", text: "*" },
    ]);
  });

  it("types keypad punctuation literally across layouts, including keys without scan codes", () => {
    const v = androidViewer();
    for (const [code, key] of [
      ["NumpadSubtract", "-"], ["NumpadDivide", "/"], ["NumpadEqual", "="],
      ["NumpadDecimal", ","], ["NumpadDecimal", "."], ["NumpadComma", ","],
      ["Unidentified", ","], ["", "="],
    ]) {
      v.key("keydown", code, key, { location: 3 });
      v.key("keyup", code, key, { location: 3 });
    }
    expect(v.flushInput()).toEqual(["-", "/", "=", ",", ".", ",", ",", "="]
      .map((text) => ({ kind: "text", text })));
  });

  it("accepts Android WebView keypad events without a code or numpad location", () => {
    const v = androidViewer();
    for (const [key, keyCode] of [
      ["-", 109], ["/", 111], ["=", 0], [",", 0], [".", 110], ["*", 106], ["+", 107],
    ] as const) {
      v.key("keydown", "", key, { keyCode, location: 0 });
      v.key("keyup", "", key, { keyCode, location: 0 });
    }
    expect(v.flushInput()).toEqual(["-", "/", "=", ",", ".", "*", "+"]
      .map((text) => ({ kind: "text", text })));
    v.key("keydown", "ControlLeft", "Control");
    v.key("keydown", "", "Unidentified", { keyCode: 110, ctrlKey: true });
    v.key("keyup", "", ".", { keyCode: 110 });
    v.key("keyup", "ControlLeft", "Control");
    expect(v.flushInput().slice(7).map((e) => [e.code, e.down])).toEqual([
      ["ControlLeft", true], ["Period", true], ["Period", false], ["ControlLeft", false],
    ]);
  });

  it("keeps keypad navigation held across Num Lock changes and forwards modified divide", () => {
    const v = androidViewer();
    v.key("keydown", "NumpadDecimal", "Delete");
    v.key("keydown", "NumpadDecimal", ".", { repeat: true });
    v.key("keyup", "NumpadDecimal", ".");
    v.key("keydown", "ControlLeft", "Control");
    v.key("keydown", "NumpadDivide", "/", { ctrlKey: true });
    v.key("keyup", "NumpadDivide", "/");
    v.key("keyup", "ControlLeft", "Control");
    expect(v.flushInput().map((e) => [e.code, e.down])).toEqual([
      ["Delete", true], ["Delete", true], ["Delete", false],
      ["ControlLeft", true], ["Slash", true], ["Slash", false], ["ControlLeft", false],
    ]);
  });

  it("keeps the existing modified numpad shortcut", () => {
    const v = androidViewer();
    v.key("keydown", "ControlLeft", "Control");
    v.key("keydown", "NumpadAdd", "+", { ctrlKey: true });
    v.key("keyup", "NumpadAdd", "+", { ctrlKey: true });
    v.key("keyup", "ControlLeft", "Control");
    expect(v.flushInput()).toEqual([
      { kind: "key", code: "ControlLeft", down: true },
      { kind: "key", code: "ShiftLeft", down: true },
      { kind: "key", code: "Equal", down: true },
      { kind: "key", code: "Equal", down: false },
      { kind: "key", code: "ShiftLeft", down: false },
      { kind: "key", code: "ControlLeft", down: false },
    ]);
  });

  it("keeps linked clipboard actions ordered, ignores repeat and cancels on blur", () => {
    const v = androidViewer();
    v.send({ type: "peripherals", epoch: "android", linked: true });
    for (const code of ["KeyC", "KeyV"]) {
      v.key("keydown", code, code.slice(-1), { ctrlKey: true });
      v.key("keydown", code, code.slice(-1), { ctrlKey: true, repeat: true });
      v.key("keyup", code);
    }
    const actions = () => v.messages.filter((m) => m.type === "hardwareAction");
    expect(actions().map((m) => m.action)).toEqual(["copy"]);
    v.send({ type: "hardwareDone", id: actions()[0].id, epoch: "old", ok: true });
    expect(actions()).toHaveLength(1);
    v.send({ type: "hardwareDone", id: actions()[0].id, epoch: "android", ok: true });
    expect(actions().map((m) => m.action)).toEqual(["copy", "paste"]);
    v.blur();
    expect(v.messages).toContainEqual({ type: "hardwareCancel", epoch: "android", id: actions()[1].id });
    v.send({ type: "hardwareDone", id: actions()[1].id, epoch: "android", ok: true });
    expect(v.flushInput()).toEqual([{ kind: "release" }]);
  });

  it("switches a live drag only with negotiated support and retains the up event until completion", () => {
    const v = androidViewer();
    const select = (dragDisplay: boolean) => v.send({
      type: "peripherals", epoch: "android", multiple: true, dragDisplay, forward: "next",
    });
    select(false);
    v.mousePointer("pointerdown", 100, 300, 0, 1);
    v.ack();
    const side = () => v.send({ type: "sideButton", epoch: "android", button: 4 });
    side();
    expect(v.messages.some((m) => m.type === "hardwareAction")).toBe(false);
    select(true);
    side();
    const action = v.messages.find((m) => m.type === "hardwareAction")!;
    expect(action).toMatchObject({ dragging: true, action: "next", x: 0.25, y: 0.5 });
    v.mousePointer("pointermove", 200, 300, -1, 1);
    v.mousePointer("pointerup", 300, 300, 0, 0);
    expect(v.flushInput()).toHaveLength(1);
    v.send({ type: "hardwareDone", epoch: "android", id: action.id, width: 1280, height: 800, ok: true });
    expect(v.flushInput().map((e) => [e.kind, e.down])).toEqual([
      ["button", true], ["move", undefined], ["button", false],
    ]);
  });

  it("uses the configured hotkey, suppresses duplicate side events and validates cursor hints", () => {
    const v = androidViewer();
    v.send({ type: "peripherals", epoch: "android", back: "undo", action: "paste", hotkey: "KeyK" });
    v.mousePointer("pointerdown", 100, 300, 3, 8);
    v.send({ type: "sideButton", epoch: "android", button: 3 });
    v.key("keydown", "KeyK", "k", { ctrlKey: true, altKey: true });
    v.key("keyup", "KeyK", "k");
    expect(v.flushInput().filter((e) => e.down).map((e) => e.code)).toEqual([
      "ControlLeft", "KeyZ", "ControlLeft", "KeyV",
    ]);
    v.mousePointer("pointermove", 100, 300, -1, 0);
    for (const shape of ["text", "ew-resize", "url(bad)"]) {
      v.send({ type: "frame", epoch: "android", jpeg: "",
        cursor: { shape, x: 0.5, y: 0.5, width: 18, height: 18, hotX: 9, hotY: 9, visible: true, png: "iVBORw0KGgo=" } });
      expect(v.elements.stage.style.cursor).toBe(shape.startsWith("url") ? "default" : shape);
    }
  });

  it("coalesces high-frequency motion to a frame and drains releases first on a slow relay", () => {
    const v = androidViewer();
    for (let x = 1; x <= 200; x++) v.mousePointer("pointermove", x, 300, -1, 0);
    expect(v.input()).toHaveLength(0);
    v.frame(8);
    expect(v.input()).toEqual([{ kind: "move", x: 0.5, y: 0.5 }]);
    v.mousePointer("pointerdown", 200, 300, 0, 1);
    for (let x = 200; x < 350; x++) v.mousePointer("pointermove", x, 300, -1, 1);
    v.mousePointer("pointerup", 350, 300, 0, 0);
    v.frame(270);
    expect(v.input()).toHaveLength(1);
    v.ack();
    expect(v.input().map((e) => e.kind)).toEqual(["move", "button", "move", "button"]);
    expect(v.input().at(-1)).toMatchObject({ down: false });
  });

  it("releases only the removed device while the other peripheral remains usable", () => {
    const v = androidViewer();
    v.key("keydown", "ShiftLeft", "Shift");
    v.mousePointer("pointerdown", 100, 300, 0, 1);
    v.send({ type: "hardwareRemoved", epoch: "android", keyboard: true, pointer: false });
    v.mousePointer("pointermove", 120, 300, -1, 1);
    expect(v.flushInput().map((e) => [e.kind, e.down])).toEqual([
      ["key", true], ["button", true], ["key", false], ["move", undefined],
    ]);
    v.key("keydown", "ControlLeft", "Control");
    v.send({ type: "hardwareRemoved", epoch: "android", keyboard: false, pointer: true });
    v.key("keyup", "ControlLeft", "Control");
    expect(v.flushInput().slice(-3).map((e) => [e.kind, e.down])).toEqual([
      ["key", true], ["button", false], ["key", false],
    ]);
  });

  it("zooms around the trackpad gesture, pans a held drag and stops on device removal", () => {
    const v = androidViewer();
    v.send({ type: "peripherals", epoch: "android", reverse: true, speed: 1.5 });
    v.wheel(200, 300, 0, 8, { shiftKey: true });
    expect(v.flushInput().at(-1)).toEqual({ kind: "scroll", dx: -12, dy: 0 });
    const left = () => parseFloat(v.elements.image.style.left);
    v.wheel(200, 300, 0, -250, { ctrlKey: true });
    expect(left()).toBeLessThan(0);
    const before = left();
    v.mousePointer("pointerdown", 220, 300, 0, 1);
    v.mousePointer("pointermove", 398, 300, -1, 1);
    v.frame(30);
    expect(left()).toBeLessThan(before);
    v.send({ type: "hardwareRemoved", epoch: "android" });
    const after = left();
    v.frame(80);
    expect(left()).toBe(after);
    expect(v.flushInput().at(-1)).toEqual({ kind: "release" });
  });

  it("waits for the native screen to enable hardware input before forwarding mouse or keys", () => {
    const v = androidViewer("pointer", false);
    v.mousePointer("pointermove", 100, 300, -1, 0);
    v.mousePointer("pointerdown", 100, 300, 0, 1);
    v.mousePointer("pointerup", 100, 300, 0, 0);
    v.wheel(100, 300, 4, 4);
    v.key("keydown", "KeyA", "a");
    expect(v.flushInput()).toEqual([]);
    expect(v.focused()).toBeNull();

    v.send({ type: "focusHardware", enabled: true });
    v.mousePointer("pointermove", 100, 300, -1, 0);
    v.key("keydown", "KeyA", "a");
    v.key("keyup", "KeyA", "a");
    expect(v.flushInput()).toEqual([
      { kind: "move", x: 0.25, y: 0.5 },
      { kind: "key", code: "KeyA", down: true },
      { kind: "key", code: "KeyA", down: false },
    ]);
  });

  it.each(["pointer", "touch"])("aims mouse hover and right and middle clicks in %s mode", (mode) => {
    const v = androidViewer(mode);
    v.mousePointer("pointermove", 100, 300, -1, 0);
    expect(v.flushInput()).toEqual([{ kind: "move", x: 0.25, y: 0.5 }]);

    v.mousePointer("pointerdown", 200, 300, 2, 2);
    v.mousePointer("pointerup", 200, 300, 2, 0);
    v.flushInput();
    v.mousePointer("pointerdown", 300, 300, 1, 4);
    v.mousePointer("pointerup", 300, 300, 1, 0);
    expect(v.flushInput().filter((e) => e.kind === "button")).toEqual([
      { kind: "button", button: 2, down: true, x: 0.5, y: 0.5 },
      { kind: "button", button: 2, down: false, x: 0.5, y: 0.5 },
      { kind: "button", button: 1, down: true, x: 0.75, y: 0.5 },
      { kind: "button", button: 1, down: false, x: 0.75, y: 0.5 },
    ]);
    expect(v.focused()).toBe(v.elements.stage);
    expect(v.messages.some((m) => m.fieldTap)).toBe(false);
  });

  it.each(["pointercancel", "lostpointercapture"])("starts dragging immediately and releases the remaining chord on %s", (end) => {
    const v = androidViewer();
    v.mousePointer("pointerdown", 100, 300, 0, 1);
    expect(v.input().filter((e) => e.kind === "button")).toEqual([
      { kind: "button", button: 0, down: true, x: 0.25, y: 0.5 },
    ]);
    v.ack();
    v.mousePointer("pointermove", 200, 345, -1, 1);
    expect(v.flushInput()).toContainEqual({ kind: "move", x: 0.5, y: 0.7 });

    v.mousePointer("pointermove", 200, 345, 2, 3);
    v.mousePointer("pointermove", 250, 300, 0, 2);
    v.mousePointer(end, 0, 0, -1, 0);
    v.mousePointer("pointerup", 250, 300, 2, 0);
    expect(v.flushInput().filter((e) => e.kind === "button")).toEqual([
      { kind: "button", button: 0, down: true, x: 0.25, y: 0.5 },
      { kind: "button", button: 2, down: true, x: 0.5, y: 0.7 },
      { kind: "button", button: 0, down: false, x: 0.625, y: 0.5 },
      { kind: "button", button: 2, down: false, x: 0.625, y: 0.5 },
    ]);
  });

  it("ignores black-bar input and completes a video drag that ends outside the picture", () => {
    const v = androidViewer();
    v.mousePointer("pointermove", 200, 150, -1, 0);
    v.mousePointer("pointerdown", 200, 150, 0, 1);
    v.mousePointer("pointermove", 200, 300, -1, 1);
    v.mousePointer("pointerup", 200, 300, 0, 0);
    v.wheel(200, 150, 10, 10);
    expect(v.flushInput()).toEqual([]);

    v.mousePointer("pointerdown", 200, 300, 0, 1);
    v.mousePointer("pointerup", 200, 450, 0, 0);
    expect(v.flushInput().filter((e) => e.kind === "button")).toEqual([
      { kind: "button", button: 0, down: true, x: 0.5, y: 0.5 },
      { kind: "button", button: 0, down: false, x: 0.5, y: 1 },
    ]);
  });

  it("keeps the inset wheel usable between Android hardware scrolls", () => {
    const v = androidViewer();
    v.send({ type: "mouseButtons", enabled: true, wheelRightInset: 68 });
    v.wheel(240, 300, 0, 4);
    v.flushInput();
    v.mouse("wheel", "pointerdown", 100);
    v.frame(300);
    v.mouse("wheel", "pointermove", 80);
    v.flushInput();
    v.mouse("wheel", "pointercancel", 80);
    v.wheel(240, 300, 0, 5);
    expect(v.flushInput().filter((event) => event.kind === "scroll").map((event) => event.dy))
      .toEqual([4, -24, 5]);
    expect(v.elements["mouse-wheel"].style.marginRight).toBe("68px");
  });

  it("targets the wheel location and preserves small horizontal and vertical deltas", () => {
    const v = androidViewer();
    for (let i = 0; i < 4; i++) {
      expect(v.wheel(260, 300, 0.5, -0.75)).toHaveBeenCalled();
    }
    const events = v.flushInput();
    const firstScroll = events.findIndex((e) => e.kind === "scroll");
    expect(firstScroll).toBeGreaterThan(0);
    expect(events.slice(0, firstScroll).findLast((e) => e.kind === "move")).toEqual({
      kind: "move", x: 0.65, y: 0.5,
    });
    const scrolls = events.filter((e) => e.kind === "scroll");
    expect(scrolls.every((e) => Number.isInteger(e.dx) && Number.isInteger(e.dy))).toBe(true);
    expect(scrolls.reduce((sum, e) => sum + (e.dx ?? 0), 0)).toBe(2);
    expect(scrolls.reduce((sum, e) => sum + (e.dy ?? 0), 0)).toBe(-3);
  });

  it("keeps control during small wheel drift behind a slow ACK and re-aims across a click", () => {
    const v = androidViewer();
    v.mousePointer("pointermove", 60, 300, -1, 0);
    v.flush();
    for (let i = 0; i < 40; i++) {
      const x = 100 + i % 2;
      v.mousePointer("pointermove", x, 300, -1, 0);
      v.wheel(x, 300, 1, -3);
    }
    v.mousePointer("pointerdown", 200, 300, 0, 1);
    v.mousePointer("pointerup", 200, 300, 0, 0);
    v.wheel(300, 300, 0, 12);
    v.wheel(100, 300, 0, 8);
    expect(v.messages.some((message) => message.type === "inputOverflow")).toBe(false);
    expect(v.flushInput()).toEqual([
      { kind: "move", x: 0.15, y: 0.5 },
      { kind: "move", x: 0.25, y: 0.5 },
      { kind: "scroll", dx: 40, dy: -120 },
      { kind: "button", button: 0, down: true, x: 0.5, y: 0.5 },
      { kind: "button", button: 0, down: false, x: 0.5, y: 0.5 },
      { kind: "move", x: 0.75, y: 0.5 },
      { kind: "scroll", dx: 0, dy: 12 },
      { kind: "move", x: 0.25, y: 0.5 },
      { kind: "scroll", dx: 0, dy: 8 },
    ]);
  });

  it("aims at the visible picture on an offset stage and clamps drags to fitted insets", () => {
    const v = androidViewer();
    v.send({ type: "displayGeometry", width: 1080, height: 1920, restore: true });
    v.flushInput();
    const chrome = { type: "mouseButtons", enabled: false, topInset: 60, bottomInset: 100 };
    v.send(chrome);
    const stage = v.elements.stage;
    const bounds = stage.getBoundingClientRect;
    stage.getBoundingClientRect = () => ({ ...bounds.call(stage), left: 45, top: 70 });
    const before = v.flushInput().length;
    v.mousePointer("pointermove", 60, 370, -1, 0);
    v.mousePointer("pointermove", 245, 645, -1, 0);
    expect(v.flushInput().slice(before)).toEqual([
      { kind: "move", x: 0.5, y: 575 / 600 },
    ]);

    stage.getBoundingClientRect = bounds;
    v.send({ ...chrome, fitToInsets: true });
    v.pointer("pointerdown", 1, 160, 260);
    v.pointer("pointerdown", 2, 240, 260);
    v.pointer("pointermove", 1, 80, 260);
    v.pointer("pointermove", 2, 320, 260);
    v.frame();
    v.frame(40);
    v.pointer("pointerup", 1, 80, 260);
    v.pointer("pointerup", 2, 320, 260);
    v.frame(300);
    stage.getBoundingClientRect = () => ({ ...bounds.call(stage), left: 45, top: 70 });
    const style = v.elements.image.style;
    const left = parseFloat(style.left), top = parseFloat(style.top);
    const width = parseFloat(style.width), height = parseFloat(style.height);
    expect(top).toBeLessThan(30);
    expect(top + height).toBeGreaterThan(560);
    const afterZoom = v.flushInput().length;
    v.mousePointer("pointermove", 245, 100, -1, 0);
    v.mousePointer("pointermove", 245, 630, -1, 0);
    v.mousePointer("pointerdown", 245, 370, 0, 1);
    v.mousePointer("pointerup", 245, 630, 0, 0);
    const x = (200 - left) / width;
    expect(v.flushInput().slice(afterZoom)).toEqual([
      { kind: "button", button: 0, down: true, x, y: (300 - top) / height },
      { kind: "button", button: 0, down: false, x, y: (500 - top) / height },
    ]);
  });

  it("keeps host cursor feedback hidden during hardware mouse use", () => {
    const v = androidViewer();
    const cursorAt = (x: number) => v.send({
      type: "nativeCursor", epoch: "android",
      cursor: { x, y: 0.5, width: 18, height: 18, hotX: 9, hotY: 9, visible: true, png: "iVBORw0KGgo=" },
    });
    cursorAt(0.25);
    expect(v.elements.cursor.style.display).toBe("block");
    v.mousePointer("pointermove", 300, 300, -1, 0);
    const before = v.flushInput().length;
    cursorAt(0.1);
    expect(v.elements.cursor.style.display).toBe("none");
    v.pointer("pointerdown", 1, 100, 300);
    v.pointer("pointermove", 1, 120, 300);
    v.pointer("pointerup", 1, 120, 300);
    expect(v.flushInput().slice(before)).toEqual([{ kind: "move", x: 0.8, y: 0.5 }]);
    expect(v.elements.cursor.style.display).toBe("block");
  });

  it.each([["pointer", "touch"], ["touch", "touch"], ["touch", ""]])(
    "shows hidden controls without a remote click in %s mode with pointer type '%s'",
    (mode, pointerType) => {
      const v = androidViewer(mode);
      v.mousePointer("pointermove", 100, 300, -1, 0);
      const before = v.flushInput().length;
      v.send({ type: "mouseButtons", enabled: false, revealOnTouch: true });
      v.pointer("pointerdown", 1, 200, 300, { pointerType });
      v.send({ type: "mouseButtons", enabled: true, revealOnTouch: false });
      v.pointer("pointermove", 1, 201, 301, { pointerType });
      v.pointer("pointerup", 1, 201, 301, { pointerType });
      expect(v.flushInput().slice(before)).toEqual([]);
      expect(v.messages.filter((m) => m.type === "hardwareActivity").at(-1)?.value).toBe("touch");
      expect(v.messages.some((m) => m.fieldTap)).toBe(false);
      v.pointer("pointerdown", 2, 200, 300);
      v.pointer("pointerup", 2, 200, 300);
      expect(v.flushInput().slice(before).map((e) => [e.kind, e.down])).toEqual([
        ["button", true], ["button", false],
      ]);
    },
  );

  it.each(["pointer", "touch"])("does not start a drag when holding to reveal the toolbar in %s mode", (mode) => {
    const v = androidViewer(mode);
    v.send({ type: "mouseButtons", enabled: false, revealOnTouch: true });
    v.pointer("pointerdown", 1, 200, 300);
    v.send({ type: "mouseButtons", enabled: true, revealOnTouch: false });
    v.advanceTimers(500);
    v.pointer("pointerup", 1, 200, 300);
    expect(v.flushInput()).toEqual([]);
    v.pointer("pointerdown", 2, 200, 300);
    v.advanceTimers(500);
    v.pointer("pointerup", 2, 200, 300);
    expect(v.flushInput().map((e) => [e.kind, e.down])).toEqual([
      ["button", true], ["button", false],
    ]);
  });

  it.each(["pointer", "touch"])("does not turn a fast swipe into a click when Android sends only the end position in %s mode", (mode) => {
    const v = androidViewer(mode);
    v.pointer("pointerdown", 1, 100, 300);
    v.pointer("pointerup", 1, 160, 300);
    expect(v.flushInput()).toEqual(mode === "touch" ? [] : [{ kind: "move", x: 0.65, y: 0.5 }]);
    expect(v.messages.some((m) => m.fieldTap)).toBe(false);
  });

  it("drops a touch drag at the finger's final position, ignoring the mouse until release", () => {
    const v = androidViewer("touch");
    v.pointer("pointerdown", 1, 100, 300);
    v.advanceTimers(405);
    v.send({ type: "sideButton", button: 3, epoch: "android" });
    v.mousePointer("pointerdown", 300, 300, 2, 2);
    v.mousePointer("pointerup", 300, 300, 2, 0);
    v.wheel(340, 300, 0, 120);
    v.pointer("pointermove", 1, 180, 300);
    v.pointer("pointerup", 1, 220, 300);
    expect(v.flushInput()).toEqual([
      { kind: "button", button: 0, down: true, x: 0.25, y: 0.5 },
      { kind: "move", x: 0.55, y: 0.5 },
      { kind: "button", button: 0, down: false, x: 0.55, y: 0.5 },
    ]);
    v.mousePointer("pointermove", 320, 300, -1, 0);
    expect(v.flushInput().at(-1)).toEqual({ kind: "move", x: 0.8, y: 0.5 });
  });

  it.each([
    ["pointer", "pointerup"], ["touch", "pointerup"],
    ["pointer", "pointercancel"], ["touch", "lostpointercapture"],
  ])("continues panning locally in %s mode after a pinch ends with %s", (mode, end) => {
    const v = androidViewer(mode);
    v.pointer("pointerdown", 1, 100, 300);
    v.pointer("pointerdown", 2, 300, 300);
    v.pointer("pointermove", 1, 50, 300);
    v.pointer("pointermove", 2, 350, 300);
    v.frame();
    v.frame(45);
    v.pointer(end, 2, 350, 300);
    const left = () => parseFloat(v.elements.image.style.left);
    const before = left();
    v.pointer("pointermove", 1, 51, 300);
    expect(left()).toBeCloseTo(before);
    v.pointer("pointermove", 1, 90, 300);
    v.pointer("pointerup", 1, 90, 300);
    expect(left()).toBeCloseTo(before + 40);
    expect(v.flushInput()).toEqual([]);
  });

  it.each(["pointerup", "pointercancel"])("rebases a pinch when a third finger replaces a contact after %s", (end) => {
    const v = androidViewer("touch");
    v.pointer("pointerdown", 1, 100, 300);
    v.pointer("pointerdown", 2, 300, 300);
    v.pointer("pointermove", 1, 50, 300);
    v.pointer("pointermove", 2, 350, 300);
    v.frame();
    v.frame(45);
    v.pointer("pointerdown", 3, 190, 300);
    v.pointer(end, 2, 350, 300);
    v.pointer("pointermove", 3, 191, 300);
    v.frame();
    v.frame(45);
    expect(parseFloat(v.elements.image.style.width)).toBeCloseTo(600);
    v.pointer("pointermove", 3, 225, 300);
    v.frame();
    v.frame(45);
    expect(parseFloat(v.elements.image.style.width)).toBeCloseTo(750);
    v.pointer("pointerup", 3, 225, 300);
    v.pointer("pointerup", 1, 50, 300);
    expect(v.flushInput()).toEqual([]);
  });

  it("keeps a touchpad swipe responsive when revealing controls and ignores incidental mouse hover", () => {
    const v = androidViewer();
    v.send({ type: "mouseButtons", enabled: false, revealOnTouch: true });
    v.pointer("pointerdown", 1, 100, 300);
    v.pointer("pointermove", 1, 102, 300);
    v.mousePointer("pointermove", 360, 300, -1, 0);
    v.pointer("pointermove", 1, 140, 300);
    v.pointer("pointerup", 1, 140, 300);
    expect(v.flushInput()).toEqual([{ kind: "move", x: 0.6, y: 0.5 }]);
    expect(v.messages.some((m) => m.value === "mouse")).toBe(false);
  });

  it("keeps the toolbar reachable as the pointer moves back from the edge", () => {
    const v = androidViewer();
    for (const x of [200, 390, 370, 340, 260])
      v.mousePointer("pointermove", x, 300, -1, 0);
    expect(v.messages.filter((m) => m.type === "hardwareActivity").map((m) => m.value))
      .toEqual(["mouse", "edge", "mouse"]);
  });

  it("does not let a second input source take over an active mouse drag", () => {
    const v = androidViewer();
    v.mousePointer("pointerdown", 100, 300, 0, 1);
    v.pointer("pointerdown", 1, 100, 300);
    v.pointer("pointermove", 1, 240, 320);
    v.pointer("pointerup", 1, 240, 320);
    v.mousePointer("pointerup", 100, 300, 0, 0);
    expect(v.flushInput()).toEqual([
      { kind: "button", button: 0, down: true, x: 0.25, y: 0.5 },
      { kind: "button", button: 0, down: false, x: 0.25, y: 0.5 },
    ]);
  });

  it("maps a delayed drag release against the destination display after switching aspect ratios", () => {
    const v = androidViewer();
    v.send({ type: "peripherals", epoch: "android", multiple: true, dragDisplay: true, forward: "next" });
    v.mousePointer("pointerdown", 100, 300, 0, 1);
    v.send({ type: "sideButton", button: 4, epoch: "android" });
    v.mousePointer("pointermove", 240, 345, -1, 1);
    v.mousePointer("pointerup", 360, 390, 0, 0);
    v.ack();
    const request = v.messages.find((m) => m.type === "hardwareAction")!;
    expect(v.input()).toHaveLength(1);
    v.send({ type: "hardwareDone", epoch: "android", id: request.id, ok: true, width: 800, height: 1600 });
    expect(v.flushInput().slice(1)).toEqual([
      { kind: "move", x: expect.closeTo(190 / 300), y: expect.closeTo(345 / 600) },
      { kind: "button", button: 0, down: false, x: 1, y: expect.closeTo(390 / 600) },
    ]);
  });

  it("lets the remote application use a saved display shortcut with one display", () => {
    const v = androidViewer();
    v.send({ type: "peripherals", epoch: "android", multiple: false, hotkey: "KeyK", action: "next" });
    v.key("keydown", "KeyK", "k", { ctrlKey: true, altKey: true });
    v.key("keyup", "KeyK", "k");
    expect(v.flushInput()).toEqual([
      { kind: "key", code: "KeyK", down: true }, { kind: "key", code: "KeyK", down: false },
    ]);
    expect(v.messages.some((m) => m.type === "hardwareAction")).toBe(false);
  });

  it("ignores touches after Android window focus is lost", () => {
    const v = androidViewer("touch");
    v.send({ type: "focusHardware", enabled: false });
    v.pointer("pointerdown", 1, 200, 300);
    v.pointer("pointerup", 1, 200, 300);
    expect(v.flushInput()).toEqual([]);
  });

  it.each([
    ["pointer", 0.85],
    ["touch", 0.35],
  ] as const)("preserves %s finger movement and virtual button ownership after mouse cancellation", (mode, x) => {
    const v = androidViewer(mode);
    v.send({ type: "mouseButtons", enabled: true });
    v.mousePointer("pointermove", 300, 300, -1, 0);
    v.flushInput();
    v.mouse("left", "pointerdown");
    v.ack();
    v.mousePointer("pointerdown", 300, 300, 2, 2);
    v.ack();
    v.mousePointer("pointercancel", 0, 0, -1, 0);
    v.flushInput();

    const beforeFinger = v.input().length;
    v.elements.stage.blur();
    v.pointer("pointerdown", 1, 100, 300);
    expect(v.focused()).toBe(v.elements.stage);
    v.pointer("pointermove", 1, 140, 300);
    v.pointer("pointerup", 1, 140, 300);
    expect(v.flushInput().slice(beforeFinger)).toEqual([
      { kind: "move", x: expect.closeTo(x), y: 0.5 },
    ]);
    v.mouse("left", "pointerup");
    expect(v.flushInput().filter((e) => e.kind === "button")).toEqual([
      { kind: "button", button: 0, down: true, x: 0.75, y: 0.5 },
      { kind: "button", button: 2, down: true, x: 0.75, y: 0.5 },
      { kind: "button", button: 2, down: false, x: 0.75, y: 0.5 },
      { kind: "button", button: 0, down: false, x: expect.closeTo(x), y: 0.5 },
    ]);
    expect(v.input().some((e) => e.kind === "release")).toBe(false);
  });

  it("keeps a mouse drag and modifier held when a finger contact is cancelled", () => {
    const v = androidViewer();
    v.mousePointer("pointerdown", 100, 300, 0, 1);
    v.flushInput();
    v.key("keydown", "ShiftLeft", "Shift");
    v.flushInput();
    v.pointer("pointerdown", 1, 100, 300);
    v.pointer("pointercancel", 1, 100, 300);
    v.mousePointer("pointermove", 250, 300, -1, 1);
    v.mousePointer("pointerup", 300, 300, 0, 0);
    v.key("keyup", "ShiftLeft", "Shift");

    expect(v.flushInput()).toEqual([
      { kind: "button", button: 0, down: true, x: 0.25, y: 0.5 },
      { kind: "key", code: "ShiftLeft", down: true },
      { kind: "move", x: 0.625, y: 0.5 },
      { kind: "button", button: 0, down: false, x: 0.75, y: 0.5 },
      { kind: "key", code: "ShiftLeft", down: false },
    ]);
  });

  it("activates a virtual mouse button only once with the hardware primary button", () => {
    const v = androidViewer();
    v.send({ type: "mouseButtons", enabled: true });
    const click = (name: string, button: number) => {
      const event = { pointerType: "mouse", button };
      v.mouse(name, "pointerdown", 50, undefined, event);
      v.mouse(name, "pointerup", 50, undefined, event);
      v.mouse(name, "click", 50, undefined, event);
      v.flushInput();
    };
    click("left", 2);
    click("right", 1);
    click("wheel", 2);
    expect(v.input()).toEqual([]);

    click("right", 0);
    expect(v.input()).toEqual([
      { kind: "button", button: 2, down: true, x: 0.5, y: 0.5 },
      { kind: "button", button: 2, down: false, x: 0.5, y: 0.5 },
    ]);
  });

  it("keeps overlapping Shift sides held and forwards ordinary hardware repeat", () => {
    const v = androidViewer();
    expect(v.focused()).toBe(v.elements.stage);
    expect(v.key("keydown", "ShiftLeft", "Shift")).toHaveBeenCalled();
    v.key("keydown", "ShiftRight", "Shift");
    v.key("keyup", "ShiftLeft", "Shift");
    v.key("keydown", "KeyA", "A", { shiftKey: true });
    v.key("keydown", "KeyA", "A", { shiftKey: true, repeat: true });
    v.key("keyup", "KeyA", "A", { shiftKey: true });
    v.key("keyup", "ShiftRight", "Shift");
    expect(v.flushInput()).toEqual([
      { kind: "key", code: "ShiftLeft", down: true },
      { kind: "key", code: "KeyA", down: true },
      { kind: "key", code: "KeyA", down: true },
      { kind: "key", code: "KeyA", down: false },
      { kind: "key", code: "ShiftLeft", down: false },
    ]);
  });

  it("keeps IME candidate keys local and forwards committed text only once", () => {
    const v = androidViewer();
    v.send({ type: "keyboard", enabled: true });
    expect(v.focused()).toBe(v.elements["keyboard-input"]);
    v.keyboardInput("compositionstart");
    v.elements["keyboard-input"].value = "\u200b候选";
    v.keyboardInput("input", { isComposing: true });
    for (const code of ["ArrowDown", "Enter", "Escape"]) {
      expect(v.key("keydown", code, code)).not.toHaveBeenCalled();
      v.key("keyup", code, code);
    }
    v.keyboardInput("beforeinput", { inputType: "insertLineBreak" });
    expect(v.flushInput()).toEqual([]);

    v.keyboardInput("compositionend");
    v.keyboardInput("input", { isComposing: false });
    expect(v.key("keydown", "Enter", "Process", { keyCode: 229 })).not.toHaveBeenCalled();
    v.key("keyup", "Enter", "Enter");
    v.flushInput();
    expect(v.key("keydown", "Backspace", "Backspace")).not.toHaveBeenCalled();
    v.keyboardInput("beforeinput", { inputType: "deleteContentBackward" });
    v.key("keyup", "Backspace", "Backspace");
    expect(v.flushInput()).toEqual([
      { kind: "text", text: "候选" },
      { kind: "key", code: "Backspace", down: true },
      { kind: "key", code: "Backspace", down: false },
    ]);
  });

  it("releases held hardware when control ends and starts a new epoch with no held input", () => {
    const v = androidViewer();
    v.mousePointer("pointerdown", 100, 300, 0, 1);
    v.key("keydown", "ControlRight", "Control");
    expect(v.flushInput()).toContainEqual({ kind: "key", code: "ControlLeft", down: true });
    const beforeDisable = v.input().length;
    v.send({ type: "control", enabled: false, release: true });
    v.mousePointer("pointermove", 180, 300, -1, 1);
    v.mousePointer("pointerup", 180, 300, 0, 0);
    v.key("keydown", "KeyA", "a");
    v.wheel(180, 300, 8, 8);
    const disabledEvents = v.flushInput().slice(beforeDisable);
    expect(disabledEvents.length).toBeGreaterThan(0);
    expect(disabledEvents.every((e) => e.kind === "release")).toBe(true);

    v.send({ type: "stop" });
    v.init("reconnected");
    v.send({ type: "control", enabled: true });
    v.send({ type: "focusHardware", enabled: true });
    const beforeReconnect = v.input().length;
    v.key("keyup", "ControlRight", "Control");
    v.mousePointer("pointerup", 180, 300, 0, 0);
    v.key("keydown", "KeyB", "b");
    v.key("keyup", "KeyB", "b");
    expect(v.flushInput().slice(beforeReconnect)).toEqual([
      { kind: "key", code: "KeyB", down: true },
      { kind: "key", code: "KeyB", down: false },
    ]);
    expect(v.messages.findLast((m) => m.type === "input")?.epoch).toBe("reconnected");
  });

  it.each(["native window blur", "viewer suspension"])("only sends release after the outstanding ACK on %s", (reason) => {
    const v = androidViewer();
    v.send({ type: "focusHardware", enabled: true });
    v.key("keydown", "KeyA", "a");
    v.flush();
    const sent = v.messages.findLast((m) => m.type === "input");
    expect(sent?.events).toEqual([{ kind: "key", code: "KeyA", down: true }]);

    v.key("keyup", "KeyA", "a");
    v.key("keydown", "KeyB", "b");
    v.key("keyup", "KeyB", "b");
    v.pointer("pointerdown", 1, 200, 300);
    v.pointer("pointerup", 1, 200, 300);
    if (reason === "native window blur") v.blur();
    else v.send({ type: "focusHardware", enabled: false });
    expect(v.messages.filter((m) => m.type === "input")).toEqual([sent]);

    v.ack();
    v.flush();
    expect(v.messages.filter((m) => m.type === "input").slice(1)).toEqual([
      expect.objectContaining({
        sequence: sent!.sequence! + 1,
        events: [{ kind: "release" }],
      }),
    ]);
    expect(v.messages.some((m) => m.fieldTap)).toBe(false);
  });
});

describe("remote desktop viewport", () => {
  it.each(['touch', 'pointer'])('keeps folded-pad motion local across delayed host feedback in %s mode', (mode) => {
    const v = viewer(false, true, true);
    v.elements.stage.clientWidth = 800;
    v.elements.stage.clientHeight = 400;
    v.send({ type: 'init', epoch: 'fold', width: 1600, height: 800 });
    v.send({ type: 'mode', mode });
    v.send({ type: 'control', enabled: true });
    v.send({ type: 'mouseButtons', native: true, enabled: true });
    const hostCursor = (x: number) => v.send({ type: 'nativeCursor', epoch: 'fold', cursor: {
      x, y: 0.5, visible: true, width: 16, height: 16, hotX: 0, hotY: 0, png: 'iVBORw0KGgo=',
    } });
    const moves = () => v.messages.flatMap(m => m.events ?? []).filter(e => e.kind === 'move');
    v.send({ type: 'nativeTouchpad', phase: 'start' });
    v.send({ type: 'nativeTouchpad', dx: 80, dy: 0 });
    v.flush(); v.ack();
    hostCursor(0.2);
    v.send({ type: 'nativeTouchpad', dx: 80, dy: 0 });
    v.flush(); v.ack();
    expect(moves().at(-1)).toMatchObject({ x: 0.7, y: 0.5 });
    v.frame(1000); hostCursor(0.3);
    v.send({ type: 'nativeTouchpad', dx: 80, dy: 0 });
    v.flush(); v.ack();
    expect(moves().at(-1)).toMatchObject({ x: expect.closeTo(0.8), y: 0.5 });
    v.frame(1000);
    v.send({ type: 'nativeTouchpad', phase: 'end' });
    v.frame(199);
    hostCursor(0.3);
    expect(parseFloat(v.elements.cursor.style.left)).toBeCloseTo(640);
    v.frame(2); hostCursor(0.4);
    v.send({ type: 'nativeTouchpad', phase: 'start' });
    v.send({ type: 'nativeTouchpad', dx: 80, dy: 0 });
    v.flush(); v.ack();
    expect(moves().at(-1)).toMatchObject({ x: 0.5, y: 0.5 });
    v.send({ type: 'releaseInput' }); v.ack();
    v.frame(201); hostCursor(0.2);
    v.send({ type: 'nativeTouchpad', dx: 80, dy: 0 });
    v.flush();
    expect(moves().at(-1)).toMatchObject({ x: expect.closeTo(0.3), y: 0.5 });
  });
  it.each(['touch', 'pointer'])('keeps repeated folded-pad strokes at the desktop edge in %s mode', (mode) => {
    const v = viewer(false, true, true);
    v.elements.stage.clientWidth = 800;
    v.elements.stage.clientHeight = 400;
    v.send({ type: 'init', epoch: 'fold', width: 1600, height: 800 });
    v.send({ type: 'mode', mode });
    v.send({ type: 'control', enabled: true });
    v.send({ type: 'mouseButtons', native: true, enabled: true });
    const move = (dx: number) => {
      v.send({ type: 'nativeTouchpad', phase: 'start' });
      v.send({ type: 'nativeTouchpad', dx, dy: 0 });
      v.flush(); v.ack();
      v.send({ type: 'nativeTouchpad', phase: 'end' });
      return v.messages.flatMap(m => m.events ?? []).filter(e => e.kind === 'move').at(-1);
    };
    expect(move(-400)).toMatchObject({ x: 0, y: 0.5 });
    expect(move(-1)).toMatchObject({ x: 0, y: 0.5 });
    expect(move(800)).toMatchObject({ x: 1, y: 0.5 });
    expect(move(1)).toMatchObject({ x: 1, y: 0.5 });
  });
  it('maps lower-pane relative motion against the upper video viewport and rejects invalid input', () => {
    const v = viewer();
    v.elements.stage.clientWidth = 800;
    v.elements.stage.clientHeight = 400;
    v.send({ type: 'init', epoch: 'fold', width: 1600, height: 800 });
    v.send({ type: 'control', enabled: true });
    v.send({ type: 'mouseButtons', native: true, enabled: true, topInset: 0, bottomInset: 0 });
    v.send({ type: 'nativeTouchpad', dx: 80, dy: 40 });
    v.flush();
    expect(v.messages.flatMap(m => m.events ?? [])).toContainEqual({ kind: 'move', x: 0.6, y: 0.6 });
    v.ack();
    const count = v.messages.flatMap(m => m.events ?? []).length;
    v.send({ type: 'nativeTouchpad', dx: Number.NaN, dy: 20 });
    v.flush();
    expect(v.messages.flatMap(m => m.events ?? [])).toHaveLength(count);
    v.send({ type: 'control', enabled: false });
    const afterRelease = v.messages.flatMap(m => m.events ?? []).length;
    v.send({ type: 'nativeTouchpad', dx: 80, dy: 40 });
    v.flush();
    expect(v.messages.flatMap(m => m.events ?? [])).toHaveLength(afterRelease);
  });
  it('allows touchpad taps with hidden buttons and does not release an active drag', () => {
    const v = viewer();
    v.send({ type: 'control', enabled: true });
    v.send({ type: 'mouseButtons', native: true, enabled: false });
    v.send({ type: 'nativeTouchpad', tap: true });
    v.flush();
    expect(v.messages.flatMap(m => m.events ?? [])).toEqual([
      { kind: 'button', button: 0, down: true, x: 0.5, y: 0.5 },
      { kind: 'button', button: 0, down: false, x: 0.5, y: 0.5 },
    ]);
    v.ack();
    v.send({ type: 'mouseButtons', native: true, enabled: true });
    v.send({ type: 'nativeMouse', control: 'left', event: 'pointerdown', id: 0, y: 100 });
    v.ack();
    expect(v.messages.filter(m => m.type === 'input' && m.fieldTap)).toHaveLength(1);
    const beforeTap = v.messages.flatMap(m => m.events ?? []).length;
    v.send({ type: 'nativeTouchpad', tap: true });
    v.flush();
    expect(v.messages.flatMap(m => m.events ?? [])).toHaveLength(beforeTap);
  });
  it('drops expired queued clicks after a slow acknowledgement and requires fresh control intent', () => {
    const v = viewer();
    v.send({ type: 'control', enabled: true });
    v.send({ type: 'events', events: [{ kind: 'text', text: 'first' }] });
    const abandoned = v.messages.filter((m) => m.type === 'input').at(-1)!;
    v.send({ type: 'events', events: [{ kind: 'text', text: 'stale' }] });
    v.frame(2_001);
    v.flush();
    expect(v.messages.filter((m) => m.type === 'inputOverflow')).toHaveLength(1);
    v.flush();
    v.send({ type: 'events', events: [{ kind: 'text', text: 'ignored' }] });
    expect(v.messages.flatMap((m) => m.events ?? [])).toEqual([{ kind: 'text', text: 'first' }]);
    v.send({ type: 'control', enabled: true });
    v.send({ type: 'events', events: [{ kind: 'text', text: 'fresh' }] });
    expect(v.messages.flatMap((m) => m.events ?? [])).toEqual([
      { kind: 'text', text: 'first' }, { kind: 'text', text: 'fresh' },
    ]);
    v.send({ type: 'events', events: [{ kind: 'text', text: 'next' }] });
    v.send({ type: 'ack', epoch: abandoned.epoch, sequence: abandoned.sequence });
    v.flush();
    expect(v.messages.filter((m) => m.type === 'input')).toHaveLength(2);
    v.ack();
    v.flush();
    expect(v.messages.filter((m) => m.type === 'input')).toHaveLength(3);
  });
  it('does not overtake congested data-channel input through the relay', () => {
    const v = viewer(true);
    v.send({ type: 'init', epoch: 'one', width: 1920, height: 1080 });
    v.playVideo();
    v.send({ type: 'control', enabled: true });
    v.dataChannel.bufferedAmount = 16384;
    v.send({ type: 'events', events: [{ kind: 'text', text: 'queued' }] });
    expect(v.dataChannel.send).not.toHaveBeenCalled();
    expect(v.messages.filter((m) => m.type === 'input')).toHaveLength(0);
    v.dataChannel.bufferedAmount = 0;
    v.flush();
    expect(v.dataChannel.send).toHaveBeenCalledOnce();
    expect(JSON.parse(v.dataChannel.send.mock.calls[0][0]).events).toEqual([{ kind: 'text', text: 'queued' }]);
    v.dataChannel.bufferedAmount = 16384;
    v.send({ type: 'events', events: [{ kind: 'text', text: 'expired' }] });
    v.frame(2001);
    v.flush();
    v.dataChannel.bufferedAmount = 0;
    v.flush();
    expect(v.dataChannel.send).toHaveBeenCalledOnce();
    expect(v.messages.filter((m) => m.type === 'inputOverflow')).toHaveLength(1);
  });
  it("carries control requests over the live data channel and relays the reply", () => {
    const v = viewer(true);
    v.send({ type: "init", epoch: "one", width: 1920, height: 1080 });
    v.playVideo();
    const request = { op: "hostMute", lease: "one", enabled: true };
    v.send({ type: "channelRequest", id: "r1", request });
    expect(JSON.parse(v.dataChannel.send.mock.calls.at(-1)![0])).toEqual({
      type: "request",
      id: "r1",
      request,
    });
    expect(
      v.messages.findLast((m) => m.type === "channelRequestState"),
    ).toMatchObject({
      id: "r1",
      sent: true,
      epoch: "one",
    });
    (v.dataChannel as any).onmessage({
      data: JSON.stringify({
        type: "reply",
        id: "r1",
        ok: true,
        result: { ok: true },
      }),
    });
    expect(v.messages.findLast((m) => m.type === "channelReply")).toMatchObject(
      {
        id: "r1",
        ok: true,
        result: { ok: true },
        epoch: "one",
      },
    );
    v.dataChannel.bufferedAmount = 16384;
    const sends = v.dataChannel.send.mock.calls.length;
    v.send({ type: "channelRequest", id: "r2", request });
    expect(v.dataChannel.send.mock.calls).toHaveLength(sends);
    expect(
      v.messages.findLast((m) => m.type === "channelRequestState"),
    ).toMatchObject({
      id: "r2",
      sent: false,
    });
  });
  it('does not replay a batch through the relay if a data-channel send throws', () => {
    const v = viewer(true);
    v.send({ type: 'init', epoch: 'one', width: 1920, height: 1080 });
    v.playVideo();
    v.send({ type: 'control', enabled: true });
    v.dataChannel.bufferedAmount = 16384;
    v.send({ type: 'events', events: Array.from({ length: 32 }, () => ({ kind: 'text', text: 'old' })) });
    v.dataChannel.send.mockImplementationOnce(() => { throw new Error('channel closed'); });
    v.dataChannel.bufferedAmount = 0;
    v.flush();
    v.flush();
    expect(v.dataChannel.send).toHaveBeenCalledOnce();
    expect(v.messages.filter((m) => m.type === 'input')).toHaveLength(0);
    expect(v.messages.filter((m) => m.type === 'inputOverflow')).toHaveLength(1);
  });
  it("reports the final usable width when orientation policy arrives last", () => {
    const v = viewer();
    v.send({ type: "init", epoch: "one", width: 800, height: 1000, fillHeight: true });
    v.send({ type: "mouseButtons", fitToInsets: true, topInset: 60, bottomInset: 40, rightInset: 50 });
    expect(v.messages.findLast(m => m.type === "viewportChanged"))
      .toMatchObject({ width: 350, height: 500 });
    for (let turn = 0; turn < 3; turn++) {
      v.send({ type: "viewport", fillHeight: false });
      expect(v.messages.findLast(m => m.type === "viewportChanged"))
        .toMatchObject({ width: 400, height: 500 });
      v.send({ type: "viewport", fillHeight: true });
      expect(v.messages.findLast(m => m.type === "viewportChanged"))
        .toMatchObject({ width: 350, height: 500 });
    }
  });
  it.each([0, 59, 123])(
    "fits between the top safe area (%s) and toolbar with correct touch coordinates",
    (topInset) => {
      const v = viewer();
      v.send({ type: "init", epoch: "one", width: 1920, height: 1080 });
      v.send({ type: "mouseButtons", topInset, bottomInset: 100 });
      expect(
        v.messages.filter((m) => m.type === "viewportChanged").at(-1),
      ).toMatchObject({
        width: 400,
        height: 500 - topInset,
      });
      v.send({ type: "measureViewport" });
      expect(v.messages.find((m) => m.type === "viewportSize")).toMatchObject({
        width: 400,
        height: 500 - topInset,
      });
      v.send({
        type: "videoSettings",
        width: 800,
        height: (500 - topInset) * 2,
        audio: false,
      });
      expect(v.elements.video.style).toMatchObject({
        width: "400px",
        height: `${500 - topInset}px`,
        left: "0px",
        top: `${topInset}px`,
      });
      v.send({ type: "control", enabled: true });
      v.send({ type: "mode", mode: "touch" });
      v.pointer("pointerdown", 1, 200, (500 + topInset) / 2);
      v.pointer("pointerup", 1, 200, (500 + topInset) / 2);
      v.ack();
      v.flush();
      expect(
        v.messages
          .flatMap((m) => m.events ?? [])
          .filter((e) => e.kind === "button"),
      ).toEqual([
        { kind: "button", button: 0, down: true, x: 0.5, y: 0.5 },
        { kind: "button", button: 0, down: false, x: 0.5, y: 0.5 },
      ]);
    },
  );
  it.each([
    ["left", 0],
    ["right", 2],
  ] as const)(
    "holds and releases the virtual %s button without adding stage clicks",
    (name, button) => {
      const v = viewer();
      v.send({ type: "init", epoch: "one", width: 1920, height: 1080 });
      v.send({ type: "control", enabled: true });
      v.send({ type: "mouseButtons", enabled: true });
      v.mouse(name, "pointerdown");
      v.ack();
      v.pointer("pointerdown", 1, 200, 200);
      v.pointer("pointerup", 1, 200, 200);
      v.mouse(name, "pointerup");
      expect(
        v.messages
          .flatMap((m) => m.events ?? [])
          .filter((e) => e.kind === "button"),
      ).toEqual([
        { kind: "button", button, down: true, x: 0.5, y: 0.5 },
        { kind: "button", button, down: false, x: 0.5, y: 0.5 },
      ]);
    },
  );
  it.each(["pointercancel", "lostpointercapture"])(
    "releases held buttons on %s",
    (end) => {
      const v = viewer();
      v.send({ type: "control", enabled: true });
      v.send({ type: "mouseButtons", enabled: true });
      v.mouse("left", "pointerdown");
      v.ack();
      v.mouse("left", end);
      expect(v.messages.at(-1)?.events?.[0]).toMatchObject({
        kind: "button",
        button: 0,
        down: false,
      });
    },
  );
  it("releases when hidden and prevents input in view-only mode", () => {
    const v = viewer();
    v.send({ type: "control", enabled: true });
    v.send({ type: "mouseButtons", enabled: true });
    v.mouse("right", "pointerdown");
    v.ack();
    v.send({ type: "mouseButtons", enabled: false });
    expect(v.messages.at(-1)?.events?.[0]).toMatchObject({
      kind: "button",
      button: 2,
      down: false,
    });
    expect(v.elements["mouse-buttons"].style.display).toBe("none");
    v.ack();
    v.send({ type: "control", enabled: false });
    v.send({ type: "mouseButtons", enabled: true });
    const count = v.messages.length;
    v.mouse("left", "pointerdown");
    v.mouse("wheel", "pointerdown", 100);
    v.mouse("wheel", "pointermove", 50);
    v.flush();
    expect(v.messages).toHaveLength(count);
    expect(v.elements["mouse-buttons"].style.display).toBe("none");
  });
  it("shares held-button and wheel input with native glass controls", () => {
    const v = viewer();
    v.send({ type: "control", enabled: true });
    v.send({ type: "mouseButtons", enabled: true, native: true });
    const input = (control: string, event: string, y = 100) =>
      v.send({ type: "nativeMouse", control, event, id: 0, y });
    expect(v.elements["mouse-buttons"].style.display).toBe("none");
    input("left", "pointerdown");
    v.ack();
    input("left", "pointercancel");
    v.ack();
    input("wheel", "pointerdown");
    input("wheel", "pointermove", 80);
    v.flush();
    v.ack();
    input("wheel", "pointercancel");
    expect(v.messages.flatMap((m) => m.events ?? [])).toEqual([
      { kind: "button", button: 0, down: true, x: 0.5, y: 0.5 },
      { kind: "button", button: 0, down: false, x: 0.5, y: 0.5 },
      { kind: "scroll", dx: 0, dy: -24 },
    ]);
  });
  it("scrolls with the wheel moved clear of the toolbar and cancels without an extra step", () => {
    const v = viewer();
    v.send({ type: "control", enabled: true });
    v.send({
      type: "mouseButtons",
      enabled: true,
      rightInset: 0,
      wheelRightInset: 68,
    });
    expect(v.elements["mouse-wheel"].style.marginRight).toBe("68px");
    expect(v.elements["mouse-buttons"].style.right).toBe("0px");
    v.mouse("wheel", "pointerdown", 100);
    v.frame(300);
    v.mouse("wheel", "pointermove", 80);
    v.flush();
    v.ack();
    v.mouse("wheel", "pointercancel", 80);
    v.mouse("wheel", "pointerup", 80);
    v.flush();
    expect(v.messages.flatMap((m) => m.events ?? [])).toEqual([
      { kind: "scroll", dx: 0, dy: -24 },
    ]);
    v.send({ type: "mouseButtons", enabled: true, wheelRightInset: 0 });
    expect(v.elements["mouse-wheel"].style.marginRight).toBe("0px");
  });
  it("taps the combined wheel as middle click without scrolling", () => {
    const v = viewer();
    v.send({ type: "control", enabled: true });
    v.send({ type: "mouseButtons", enabled: true });
    v.mouse("wheel", "pointerdown", 100);
    v.frame(100);
    v.mouse("wheel", "pointerup", 100);
    expect(v.messages.flatMap((m) => m.events ?? [])).toEqual([
      { kind: "button", button: 1, down: true, x: 0.5, y: 0.5 },
      { kind: "button", button: 1, down: false, x: 0.5, y: 0.5 },
    ]);
  });
  it("keeps scrolling while held, reverses direction and stops on release", () => {
    const v = viewer();
    v.send({ type: "control", enabled: true });
    v.send({ type: "mouseButtons", enabled: true });
    v.mouse("wheel", "pointerdown", 100);
    v.mouse("wheel", "pointermove", 90);
    v.flush();
    v.ack();
    v.flush();
    v.ack();
    v.mouse("wheel", "pointermove", 124);
    v.flush();
    v.ack();
    v.mouse("wheel", "pointermove", 100);
    v.flush();
    v.mouse("wheel", "pointerup", 100);
    v.flush();
    expect(v.messages.flatMap((m) => m.events ?? [])).toEqual([
      { kind: "scroll", dx: 0, dy: -9 },
      { kind: "scroll", dx: 0, dy: -9 },
      { kind: "scroll", dx: 0, dy: 30 },
    ]);
    expect(v.elements["mouse-wheel-grip"].style.transform).toBe(
      "translateY(0px)",
    );
  });
  it("does not accumulate held wheel ticks while awaiting acknowledgement", () => {
    const v = viewer();
    v.send({ type: "control", enabled: true });
    v.send({ type: "mouseButtons", enabled: true });
    v.mouse("wheel", "pointerdown", 1000);
    v.mouse("wheel", "pointermove", 990);
    v.flush();
    for (let y = 989; y >= 890; y--) {
      v.mouse("wheel", "pointermove", y);
      v.flush();
    }
    expect(v.messages.some((message) => message.type === "inputOverflow")).toBe(
      false,
    );
    v.ack();
    v.flush();
    expect(v.messages.flatMap((message) => message.events ?? [])).toEqual([
      { kind: "scroll", dx: 0, dy: -9 },
      { kind: "scroll", dx: 0, dy: -30 },
    ]);
  });
  it.each(["insets-first", "resize-first", "initial-layout"])("keeps Modern above the fold when switching skins (%s)", (order) => {
    const v = viewer(false, true, true);
    v.elements.stage.clientWidth = order === "initial-layout" ? 0 : 560;
    v.elements.stage.clientHeight = order === "initial-layout" ? 0 : 310;
    v.send({ type: "init", epoch: "fold", width: 1920, height: 1080 });
    const applyInsets = () => v.send({ type: "mouseButtons", fitToInsets: true, topInset: 80, bottomInset: 720 });
    const expand = () => {
      v.elements.stage.clientWidth = 900;
      v.elements.stage.clientHeight = 1400;
      v.resize();
    };
    if (order === "resize-first") { expand(); applyInsets(); }
    else { applyInsets(); expand(); }
    v.frame(300);
    expect(v.messages.findLast(m => m.type === "nativeViewport")).toMatchObject({
      x: 0, y: 126.875, width: 900, height: 506.25,
    });
    for (const el of [v.elements.image, v.elements.video]) {
      expect(el.style.top).toBe("126.875px");
      expect(parseFloat(el.style.top) + parseFloat(el.style.height)).toBeLessThanOrEqual(680);
    }
    expect(v.messages.findLast(m => m.type === "viewportChanged")).toMatchObject({ width: 900, height: 600 });
  });
  it('fits the folded desktop above the touchpad without shrinking the background stage', () => {
    const v = viewer(false, true, true);
    v.elements.stage.clientWidth = 900;
    v.elements.stage.clientHeight = 1400;
    v.send({ type: 'init', epoch: 'fold', width: 1920, height: 1080 });
    v.send({ type: 'mouseButtons', fitToInsets: true, topInset: 80, bottomInset: 720 });
    expect(v.messages.findLast(m => m.type === 'nativeViewport')).toMatchObject({
      x: 0, y: 126.875, width: 900, height: 506.25,
    });
    expect(v.elements.stage.clientHeight).toBe(1400);
    v.send({ type: 'mouseButtons', fitToInsets: false, topInset: 0, bottomInset: 0 });
    expect(v.messages.findLast(m => m.type === 'nativeViewport')).toMatchObject({
      x: 0, y: 446.875, width: 900, height: 506.25,
    });
  });
  it.each([[678, 402], [1366, 1024]])("fits the complete desktop in landscape %sx%s and after rotation", (vw, vh) => {
    const v = viewer(false, true, true);
    v.elements.stage.clientWidth = vw;
    v.elements.stage.clientHeight = vh;
    v.send({
      type: "init",
      epoch: "landscape",
      width: 2560,
      height: 1080,
      fillHeight: true,
    });
    for (const element of [v.elements.image, v.elements.video]) {
      expect(parseFloat(element.style.width)).toBe(vw);
      expect(parseFloat(element.style.height)).toBeCloseTo(vw * 1080 / 2560);
      expect(parseFloat(element.style.left)).toBe(0);
      expect(parseFloat(element.style.top)).toBeCloseTo((vh - vw * 1080 / 2560) / 2);
    }
    expect(v.messages.findLast(m => m.type === "nativeViewport")).toMatchObject({
      fillHeight: false, width: vw, height: vw * 1080 / 2560,
    });
    v.send({ type: "fit" });
    expect(parseFloat(v.elements.image.style.top)).toBeGreaterThan(0);
    v.elements.stage.clientWidth = 400;
    v.elements.stage.clientHeight = 700;
    v.send({ type: "viewport", fillHeight: false });
    expect(v.elements.image.style.width).toBe("400px");
    expect(parseFloat(v.elements.image.style.top)).toBeGreaterThan(0);
  });
  it.each([
    [1, 0.1],
    [1, 0.5],
    [1, 0.9],
    [2, 0.1],
    [2, 0.5],
    [2, 0.9],
  ])(
    "keeps landscape scale %sx with minimal horizontal movement for cursor %s",
    (scale, cursorX) => {
      const v = viewer();
      v.elements.stage.clientWidth = 800;
      v.elements.stage.clientHeight = 400;
      v.send({
        type: "init",
        epoch: "keyboard",
        width: 1920,
        height: 1080,
        fillHeight: true,
      });
      if (scale === 2) {
        v.pointer("pointerdown", 1, 200, 200);
        v.pointer("pointerdown", 2, 400, 200);
        v.pointer("pointermove", 1, 100, 200);
        v.pointer("pointermove", 2, 500, 200);
        v.frame();
        v.frame(40);
        v.pointer("pointerup", 1, 100, 200);
        v.pointer("pointerup", 2, 500, 200);
      }
      v.send({
        type: "frame",
        jpeg: "",
        cursor: {
          x: cursorX,
          y: 0.85,
          width: 18,
          height: 18,
          hotX: 9,
          hotY: 9,
          visible: true,
          png: "iVBORw0KGgo=",
        },
      });
      v.send({
        type: "mouseButtons",
        keyboardOpen: false,
        bottomInset: 0,
        leftInset: 50,
        rightInset: 80,
      });
      for (let i = 0; i < 30; i++) v.frame();
      const width = v.elements.image.style.width;
      expect(parseFloat(v.elements.image.style.height)).toBeCloseTo(
        (800 - 50 - 80) * 1080 / 1920 * scale,
      );
      const originalLeft = v.elements.image.style.left;
      v.send({
        type: "mouseButtons",
        keyboardOpen: true,
        bottomInset: 0,
        leftInset: 50,
        rightInset: 0,
      });
      expect(parseFloat(v.elements.image.style.left)).toBeCloseTo(
        parseFloat(originalLeft),
      );
      const originalTop = parseFloat(v.elements.image.style.top);
      for (const bottomInset of [60, 260, 300, 0]) {
        const previousLeft = parseFloat(v.elements.image.style.left);
        const previousCursorX = previousLeft + cursorX * parseFloat(width);
        const previousCursorY =
          parseFloat(v.elements.image.style.top) +
          0.85 * parseFloat(v.elements.image.style.height);
        const rightInset = bottomInset > 0 ? 0 : 80;
        const expectedCursorX = Math.max(
          67,
          Math.min(800 - rightInset - 17, previousCursorX),
        );
        v.send({
          type: "mouseButtons",
          keyboardOpen: bottomInset > 0,
          bottomInset,
          leftInset: 50,
          rightInset,
        });
        v.blur();
        for (let i = 0; i < 30; i++) v.frame();
        const image = v.elements.image.style;
        expect(image.width).toBe(width);
        expect(parseFloat(image.height)).toBeCloseTo((800 - 50 - 80) * 1080 / 1920 * scale);
        expect(
          parseFloat(image.left) + cursorX * parseFloat(image.width),
        ).toBeCloseTo(expectedCursorX);
        expect(parseFloat(image.left)).toBeCloseTo(
          previousLeft + expectedCursorX - previousCursorX,
        );
        const cursorY = parseFloat(image.top) + 0.85 * parseFloat(image.height);
        if (bottomInset > 0) {
          expect(cursorY).toBeCloseTo(
            Math.max(17, Math.min(400 - bottomInset - 17, previousCursorY)),
          );
        } else {
          expect(cursorY).toBeGreaterThanOrEqual(17);
          expect(cursorY).toBeLessThanOrEqual(400 - 17);
          if (scale === 1) expect(parseFloat(image.top)).toBeCloseTo(originalTop);
        }
      }
    },
  );
  it("lifts an unzoomed ultrawide cursor out from behind the landscape keyboard", () => {
    const v = viewer();
    v.elements.stage.clientWidth = 800;
    v.elements.stage.clientHeight = 400;
    v.send({ type: "init", epoch: "wide", width: 2560, height: 1080, fillHeight: true });
    v.send({ type: "mouseButtons", keyboardOpen: false, bottomInset: 0, leftInset: 50, rightInset: 80 });
    v.send({
      type: "frame",
      jpeg: "",
      cursor: { x: 0.5, y: 0.95, width: 18, height: 18, hotX: 9, hotY: 9, visible: true, png: "iVBORw0KGgo=" },
    });
    for (let i = 0; i < 30; i++) v.frame();
    const style = () => v.elements.image.style;
    const cursorY = () => parseFloat(style().top) + 0.95 * parseFloat(style().height);
    expect(cursorY()).toBeGreaterThan(300);
    v.send({ type: "mouseButtons", keyboardOpen: true, bottomInset: 100, leftInset: 50, rightInset: 0 });
    for (let i = 0; i < 30; i++) v.frame();
    expect(cursorY()).toBeCloseTo(300 - 17);
  });
  it("does not recenter portrait content for a keyboard overlay message", () => {
    const v = viewer();
    const before = { ...v.elements.image.style };
    v.send({ type: "mouseButtons", keyboardOpen: true, bottomInset: 260 });
    expect(v.elements.image.style).toEqual(before);
  });
  it("preserves horizontal position when the keyboard closes before measurement", () => {
    const v = viewer();
    v.elements.stage.clientWidth = 800;
    v.elements.stage.clientHeight = 400;
    v.send({
      type: "init",
      epoch: "quick-keyboard",
      width: 1920,
      height: 1080,
      fillHeight: true,
    });
    v.send({
      type: "mouseButtons",
      keyboardOpen: false,
      bottomInset: 0,
      leftInset: 50,
      rightInset: 80,
    });
    const before = { ...v.elements.image.style };
    const expectUnchanged = () => {
      for (const key of ["left", "top", "width", "height"]) {
        expect(parseFloat(v.elements.image.style[key])).toBeCloseTo(parseFloat(before[key]));
      }
      expect(v.elements.image.style.visibility).toBe(before.visibility);
    };
    for (let i = 0; i < 2; i++) {
      v.send({
        type: "mouseButtons",
        keyboardOpen: true,
        bottomInset: 0,
        leftInset: 50,
        rightInset: 0,
      });
      v.send({
        type: "mouseButtons",
        keyboardOpen: false,
        bottomInset: 0,
        leftInset: 50,
        rightInset: 80,
      });
      expectUnchanged();
      v.blur();
      for (let j = 0; j < 30; j++) v.frame();
      expectUnchanged();
    }
  });
  it("initializes when the native engine cannot serialize function source", () => {
    const stringify = vi
      .spyOn(Function.prototype, "toString")
      .mockReturnValue("function () { [native code] }");
    let result: ReturnType<typeof viewer>;
    try {
      result = viewer();
    } finally {
      stringify.mockRestore();
    }
    expect(result.messages[0]).toMatchObject({ type: "ready" });
    expect(result.elements.image.style.width).toBe("400px");
  });
  it("fits without cropping the computer in portrait and landscape", () => {
    for (const [w, h] of [
      [390, 650],
      [760, 300],
      [390, 260],
    ]) {
      const rect = desktopTransform(w, h, 1920, 1080, 1, 0.5, 0.5);
      expect(rect.x).toBeGreaterThanOrEqual(0);
      expect(rect.y).toBeGreaterThanOrEqual(0);
      expect(rect.x + rect.width).toBeLessThanOrEqual(w);
      expect(rect.y + rect.height).toBeLessThanOrEqual(h);
    }
  });
  it("caps pinch zoom at two viewer points per desktop point", () => {
    for (const [w, h] of [
      [393, 760],
      [852, 340],
    ]) {
      const rect = desktopTransform(w, h, 1512, 982, 100, 0.5, 0.5);
      expect(rect.scale).toBeCloseTo(2);
      expect(rect.width).toBeCloseTo(1512 * 2);
    }
    const small = desktopTransform(1366, 1024, 400, 320, 5, 0.5, 0.5);
    expect(small.maxZoom).toBe(1);
    expect(small.scale).toBeCloseTo(3.2);
  });
  it("preserves the focus at the viewport center across rotation and keyboard resize", () => {
    for (const [w, h] of [
      [390, 650],
      [760, 300],
      [390, 260],
    ]) {
      const rect = desktopTransform(w, h, 1920, 1080, 5, 0.6, 0.6);
      expect((w / 2 - rect.x) / rect.width).toBeCloseTo(0.6);
      expect((h / 2 - rect.y) / rect.height).toBeCloseTo(0.6);
    }
  });
  it("compiles the actual inline viewer and rejects HTML injection through theme values", () => {
    const html = remoteDesktopViewerHtml(
      "</style><script>alert(1)</script>",
      "#fff",
    );
    expect(html).not.toContain("alert(1)");
    const source = html.match(/<script>([\s\S]*)<\/script>/)?.[1];
    expect(source).toBeTruthy();
    expect(() => new vm.Script(source!)).not.toThrow();
  });
  it("keeps ArrowRight and reconnects after a bridge input was left unacknowledged", () => {
    const v = viewer();
    v.send({ type: "init", epoch: "first", width: 1920, height: 1080 });
    v.send({ type: "control", enabled: true });
    v.key("keydown", "ArrowRight");
    v.flush();
    expect(v.messages.at(-1)?.events?.[0]).toEqual({
      kind: "key",
      code: "ArrowRight",
      down: true,
    });
    v.send({ type: "stop" });
    v.send({ type: "init", epoch: "second", width: 1920, height: 1080 });
    v.send({ type: "control", enabled: true });
    v.send({ type: "ack", epoch: "first", sequence: 1 });
    v.key("keydown", "KeyA");
    v.flush();
    expect(v.messages.at(-1)?.epoch).toBe("second");
    expect(v.messages.at(-1)?.events?.[0].code).toBe("KeyA");
  });
  it("sends iOS keyboard characters and deletion only once", () => {
    const v = viewer();
    v.send({ type: "init", epoch: "typing", width: 1920, height: 1080 });
    v.send({ type: "control", enabled: true });
    v.send({ type: "keyboard", enabled: true });

    v.key("keydown", "KeyA", "a");
    v.elements["keyboard-input"].value = "\u200ba";
    v.keyboardInput("input");
    v.key("keyup", "KeyA", "a");
    expect(v.messages.flatMap((m) => m.events ?? [])).toEqual([
      { kind: "text", text: "a" },
    ]);

    v.ack();
    v.key("keydown", "Backspace", "Backspace");
    v.keyboardInput("beforeinput", { inputType: "deleteContentBackward" });
    v.key("keyup", "Backspace", "Backspace");
    expect(v.messages.flatMap((m) => m.events ?? [])).toEqual([
      { kind: "text", text: "a" },
      { kind: "key", code: "Backspace", down: true },
      { kind: "key", code: "Backspace", down: false },
    ]);

    v.ack();
    v.key("keydown", "Enter", "Enter");
    v.keyboardInput("beforeinput", { inputType: "insertLineBreak" });
    v.key("keyup", "Enter", "Enter");
    expect(
      v.messages.flatMap((m) => m.events ?? []).filter((e) => e.code === "Enter"),
    ).toEqual([
      { kind: "key", code: "Enter", down: true },
      { kind: "key", code: "Enter", down: false },
    ]);
  });
  it.each([
    "中".repeat(4095) + "😀tail",
    "中文Ab😀".repeat(819) + "\n",
  ])("commits long IME text without splitting a surrogate pair", (text) => {
    const v = viewer();
    v.send({ type: "init", epoch: "unicode", width: 1280, height: 800 });
    v.send({ type: "control", enabled: true });
    v.send({ type: "keyboard", enabled: true });
    v.keyboardInput("compositionstart");
    v.elements["keyboard-input"].value = "​" + text;
    v.keyboardInput("input", { isComposing: true });
    expect(v.messages.flatMap((m) => m.events ?? []).filter((e) => e.kind === "text")).toEqual([]);
    v.keyboardInput("compositionend");
    v.keyboardInput("input", { isComposing: false });
    v.flush();
    const chunks = v.messages
      .flatMap((m) => m.events ?? [])
      .filter((e) => e.kind === "text")
      .map((e) => e.text!);
    expect(chunks).toHaveLength(2);
    expect(chunks.join("")).toBe(text);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(4096);
      expect(chunk).not.toMatch(/^[\udc00-\udfff]|[\ud800-\udbff]$/);
    }
  });
  it("forwards hardware keys after the mobile keyboard input loses focus", () => {
    const v = viewer();
    v.send({ type: "init", epoch: "typing", width: 1920, height: 1080 });
    v.send({ type: "control", enabled: true });
    v.send({ type: "keyboard", enabled: true });
    v.elements["keyboard-input"].blur();

    for (const [code, key] of [
      ["KeyA", "a"],
      ["Backspace", "Backspace"],
      ["Enter", "Enter"],
    ]) {
      v.key("keydown", code, key);
      v.key("keyup", code, key);
      v.flush();
      v.ack();
    }
    expect(v.messages.flatMap((m) => m.events ?? [])).toEqual([
      { kind: "key", code: "KeyA", down: true },
      { kind: "key", code: "KeyA", down: false },
      { kind: "key", code: "Backspace", down: true },
      { kind: "key", code: "Backspace", down: false },
      { kind: "key", code: "Enter", down: true },
      { kind: "key", code: "Enter", down: false },
    ]);
  });
  it.each([false, true])(
    "recognizes a small pinch with control=%s",
    (control) => {
      const v = viewer();
      v.send({ type: "control", enabled: control });
      v.pointer("pointerdown", 1, 100, 200);
      v.pointer("pointerdown", 2, 300, 200);
      v.pointer("pointermove", 1, 95, 200);
      v.pointer("pointermove", 2, 305, 200);
      v.frame();
      v.frame(40);
      expect(parseFloat(v.elements.image.style.width)).toBeCloseTo(420);
      v.flush();
      expect(v.messages.flatMap((m) => m.events ?? [])).toEqual([]);
    },
  );
  it.each([false, true])("keeps a smaller touch-mode picture centered and correct touch coordinates (native=%s)", (native) => {
    const v = viewer(false, true, native);
    v.send({ type: "init", epoch: "free", width: 1920, height: 1080 });
    v.send({ type: "control", enabled: true });
    v.send({ type: "mode", mode: "touch" });
    v.flush(); v.ack();
    const measurements = () => v.messages.filter(m => m.type === "viewportChanged").length;
    const before = measurements();
    v.pointer("pointerdown", 1, 100, 300);
    v.pointer("pointerdown", 2, 300, 300);
    v.pointer("pointermove", 1, 150, 300);
    v.pointer("pointermove", 2, 250, 300);
    v.frame(); v.frame(40);
    v.pointer("pointerup", 1, 150, 300);
    v.pointer("pointerup", 2, 250, 300);
    for (let i = 0; i < 20; i++) v.frame(20);
    expect(parseFloat(v.elements.image.style.width)).toBeCloseTo(200);
    v.pointer("pointerdown", 1, 200, 300);
    v.pointer("pointermove", 1, 260, 270);
    v.pointer("pointerup", 1, 260, 270);
    for (let i = 0; i < 20; i++) v.frame(20);
    const r = v.elements.image.style;
    expect(parseFloat(r.left)).toBeCloseTo(100);
    expect(parseFloat(r.top)).toBeCloseTo(243.75);
    expect(parseFloat(r.width)).toBeCloseTo(200);
    expect(measurements()).toBe(before);
    const x = parseFloat(r.left) + parseFloat(r.width) * 0.25;
    const y = parseFloat(r.top) + parseFloat(r.height) * 0.75;
    v.pointer("pointerdown", 1, x, y);
    v.pointer("pointerup", 1, x, y);
    v.flush();
    expect(v.messages.flatMap(m => m.events ?? [])).toContainEqual({
      kind: "button", button: 0, down: true, x: 0.25, y: 0.75,
    });
    v.pointer("pointerdown", 1, 60, 300);
    v.pointer("pointerdown", 2, 140, 300);
    v.pointer("pointermove", 1, 50, 300);
    v.pointer("pointermove", 2, 150, 300);
    v.frame(); v.frame(40);
    expect(parseFloat(r.width)).toBeCloseTo(250);
    expect(parseFloat(r.left)).toBeCloseTo(75);
    v.pointer("pointerup", 1, 50, 300);
    v.pointer("pointerup", 2, 150, 300);
    v.send({ type: "fit" });
    expect(r.width).toBe("400px");
    expect(r.left).toBe("0px");
  });
  it("keeps the touch picture continuous across fit during an off-center pinch", () => {
    const v = viewer();
    v.send({ type: "control", enabled: true });
    v.send({ type: "mode", mode: "touch" });
    const move = (center: number, span: number) => {
      v.pointer("pointermove", 1, center - span / 2, 260);
      v.pointer("pointermove", 2, center + span / 2, 260);
      v.frame(); v.frame(40);
    };
    v.pointer("pointerdown", 1, 100, 260);
    v.pointer("pointerdown", 2, 300, 260);
    move(200, 100);
    v.pointer("pointerup", 1, 150, 260);
    v.pointer("pointerup", 2, 250, 260);
    v.frame(400);

    v.pointer("pointerdown", 1, 60, 260);
    v.pointer("pointerdown", 2, 140, 260);
    const style = v.elements.image.style;
    move(100, 158.4);
    expect(parseFloat(style.width)).toBeCloseTo(396);
    expect(parseFloat(style.left)).toBeCloseTo(2);
    move(100, 161.6);
    expect(parseFloat(style.width)).toBeCloseTo(404);
    expect(Math.abs(parseFloat(style.left))).toBeLessThan(4);
    move(120, 208);
    move(125, 161.6);
    expect(Math.abs(parseFloat(style.left))).toBeLessThan(4);
    move(125, 158.4);
    expect(parseFloat(style.left)).toBeCloseTo(2);
  });
  it("pans in touch mode only after enlarging the desktop", () => {
    const v = viewer();
    v.send({ type: "control", enabled: true });
    v.send({ type: "mode", mode: "touch" });
    const left = () => parseFloat(v.elements.image.style.left);
    function drag() {
      const before = left();
      v.pointer("pointerdown", 1, 200, 300);
      v.pointer("pointermove", 1, 240, 300);
      const travel = left() - before;
      v.pointer("pointerup", 1, 240, 300);
      return travel;
    }
    expect(drag()).toBe(0);
    v.pointer("pointerdown", 1, 150, 300);
    v.pointer("pointerdown", 2, 250, 300);
    v.pointer("pointermove", 1, 100, 300);
    v.pointer("pointermove", 2, 300, 300);
    v.frame(); v.frame(40);
    v.pointer("pointerup", 1, 100, 300);
    v.pointer("pointerup", 2, 300, 300);
    expect(parseFloat(v.elements.image.style.width)).toBeCloseTo(800);
    expect(drag()).toBeCloseTo(40);
  });
  it("lets the fitted picture move freely and snaps a nearby release to center", () => {
    const v = viewer();
    const drag = (dx: number, dy: number) => {
      v.pointer("pointerdown", 1, 200, 300);
      v.pointer("pointermove", 1, 200 + dx, 300 + dy);
      const before = { ...v.elements.image.style };
      v.pointer("pointerup", 1, 200 + dx, 300 + dy);
      expect(v.elements.image.style.left).toBe(before.left);
      expect(v.elements.image.style.top).toBe(before.top);
      for (let i = 0; i < 20; i++) v.frame(20);
    };
    drag(120, 140);
    expect(parseFloat(v.elements.image.style.left)).toBeCloseTo(120);
    expect(parseFloat(v.elements.image.style.top)).toBeCloseTo(327.5);
    drag(-70, -100);
    expect(parseFloat(v.elements.image.style.left)).toBeCloseTo(0);
    expect(parseFloat(v.elements.image.style.top)).toBeCloseTo(187.5);
    drag(-50, -40);
    expect(parseFloat(v.elements.image.style.left)).toBeCloseTo(0);
    expect(parseFloat(v.elements.image.style.top)).toBeCloseTo(187.5);
    drag(120, 40);
    expect(parseFloat(v.elements.image.style.left)).toBeCloseTo(120);
    expect(parseFloat(v.elements.image.style.top)).toBeCloseTo(187.5);
  });
  it.each([
    [1.5, 1.15, true], [1.5, 0.85, true], [1.5, 0.7, false],
    [0.6, 0.85, true], [0.6, 1.15, true], [0.6, 1.3, false],
  ])("settles near fit only on release (%s → %s, snap=%s)", (initial, target, snaps) => {
    const v = viewer();
    const begin = () => {
      v.pointer("pointerdown", 1, 100, 250);
      v.pointer("pointerdown", 2, 300, 250);
    };
    const move = (span: number) => {
      v.pointer("pointermove", 1, 200 - span / 2, 250);
      v.pointer("pointermove", 2, 200 + span / 2, 250);
      v.frame(); v.frame(40);
    };
    begin(); move(200 * initial);
    v.pointer("pointerup", 1, 200 - 100 * initial, 250);
    v.pointer("pointerup", 2, 200 + 100 * initial, 250);
    v.frame(400);
    v.pointer("pointerdown", 1, 200, 300);
    v.pointer("pointermove", 1, 240, 320);
    v.pointer("pointerup", 1, 240, 320);
    v.frame(400);
    begin();
    const span = 200 * target / initial;
    move(span);
    const style = v.elements.image.style;
    expect(parseFloat(style.width)).toBeCloseTo(400 * target);
    const left = parseFloat(style.left), top = parseFloat(style.top);
    v.pointer("pointerup", 1, 200 - span / 2, 250);
    v.frame(400);
    expect(parseFloat(style.width)).toBeCloseTo(400 * target);
    expect(parseFloat(style.left)).toBeCloseTo(left);
    v.pointer("pointerup", 2, 200 + span / 2, 250);
    expect(parseFloat(style.width)).toBeCloseTo(400 * target);
    v.frame(140);
    if (snaps) {
      expect(parseFloat(style.width)).toBeGreaterThan(Math.min(400, 400 * target));
      expect(parseFloat(style.width)).toBeLessThan(Math.max(400, 400 * target));
    }
    v.frame(140);
    expect(parseFloat(style.width)).toBeCloseTo(snaps ? 400 : 400 * target);
    expect(parseFloat(style.left)).toBeCloseTo(snaps ? 0 : left);
    expect(parseFloat(style.top)).toBeCloseTo(snaps ? 187.5 : top);
  });
  it("lets a new touch interrupt the release snap without a later jump", () => {
    const v = viewer();
    v.pointer("pointerdown", 1, 100, 300);
    v.pointer("pointerdown", 2, 300, 300);
    v.pointer("pointermove", 1, 92, 300);
    v.pointer("pointermove", 2, 308, 300);
    v.frame(); v.frame(40);
    v.pointer("pointerup", 1, 92, 300);
    v.pointer("pointerup", 2, 308, 300);
    v.frame(100);
    const width = parseFloat(v.elements.image.style.width);
    expect(width).toBeGreaterThan(400);
    expect(width).toBeLessThan(432);
    v.pointer("pointerdown", 1, 100, 300);
    v.frame(400);
    expect(parseFloat(v.elements.image.style.width)).toBeCloseTo(width);
    v.pointer("pointerdown", 2, 300, 300);
    v.pointer("pointermove", 1, 150, 300);
    v.pointer("pointermove", 2, 250, 300);
    v.frame(); v.frame(40);
    expect(parseFloat(v.elements.image.style.width)).toBeCloseTo(width / 2);
  });
  it("stops a real pinch at 2x and resumes from the new limit after a viewport change", () => {
    const v = viewer();
    const width = () => parseFloat(v.elements.image.style.width);
    v.pointer("pointerdown", 1, 190, 200);
    v.pointer("pointerdown", 2, 210, 200);
    v.pointer("pointermove", 1, 150, 200);
    v.pointer("pointermove", 2, 250, 200);
    v.frame();
    v.frame(40);
    v.pointer("pointermove", 1, 0, 200);
    v.pointer("pointermove", 2, 400, 200);
    v.frame();
    expect(width()).toBeCloseTo(1920 * 2);
    v.pointer("pointerup", 1, 0, 200);
    v.pointer("pointerup", 2, 400, 200);
    v.elements.stage.clientWidth = 800;
    v.send({ type: "viewport", fillHeight: false });
    expect(width()).toBeCloseTo(1920 * 2);
    v.pointer("pointerdown", 1, 300, 200);
    v.pointer("pointerdown", 2, 500, 200);
    v.pointer("pointermove", 1, 310, 200);
    v.pointer("pointermove", 2, 490, 200);
    v.frame();
    v.frame(40);
    expect(width()).toBeCloseTo(1920 * 2 * 0.9);
  });
  it("allows one finger to lead a pinch instead of locking into scroll", () => {
    const v = viewer();
    v.send({ type: "control", enabled: true });
    v.pointer("pointerdown", 1, 100, 200);
    v.pointer("pointerdown", 2, 300, 200);
    v.pointer("pointermove", 1, 86, 200);
    v.frame();
    v.frame(40);
    expect(parseFloat(v.elements.image.style.width)).toBeCloseTo(428);
    v.pointer("pointermove", 2, 320, 200);
    v.frame();
    expect(parseFloat(v.elements.image.style.width)).toBeCloseTo(468);
  });
  it("can turn an initial scroll into a pinch without a zoom jump", () => {
    const v = viewer();
    v.send({ type: "control", enabled: true });
    v.pointer("pointerdown", 1, 100, 200);
    v.pointer("pointerdown", 2, 300, 200);
    v.pointer("pointermove", 1, 110, 200);
    v.pointer("pointermove", 2, 310, 200);
    v.frame();
    v.flush();
    expect(v.messages.at(-1)?.events?.[0].kind).toBe("scroll");
    v.pointer("pointermove", 1, 82, 200);
    v.pointer("pointermove", 2, 320, 200);
    v.frame();
    v.frame(40);
    expect(v.elements.image.style.width).toBe("400px");
    v.pointer("pointermove", 1, 72, 200);
    v.pointer("pointermove", 2, 330, 200);
    v.frame();
    expect(parseFloat(v.elements.image.style.width)).toBeCloseTo(
      (400 * 258) / 238,
    );
  });
  it("does not mistake staggered parallel updates for a pinch", () => {
    const v = viewer();
    v.send({ type: "control", enabled: true });
    v.pointer("pointerdown", 1, 100, 200);
    v.pointer("pointerdown", 2, 300, 200);
    for (const delta of [10, 20, 30]) {
      v.pointer("pointermove", 1, 100 + delta, 200);
      v.frame();
      v.pointer("pointermove", 2, 300 + delta, 200);
      v.frame();
    }
    v.frame(60);
    v.flush();
    expect(v.elements.image.style.width).toBe("400px");
    expect(v.messages.at(-1)?.events?.every((e) => e.kind === "scroll")).toBe(
      true,
    );
  });
  it("aims a touch-mode two-finger scroll at the fingers before scrolling", () => {
    const v = viewer();
    v.send({ type: "control", enabled: true });
    v.send({ type: "mode", mode: "touch" });
    v.flush();
    v.ack();
    v.pointer("pointerdown", 1, 100, 250);
    v.pointer("pointerdown", 2, 200, 250);
    v.pointer("pointermove", 1, 100, 230);
    v.pointer("pointermove", 2, 200, 230);
    v.frame();
    v.flush();
    const [move, scroll] = v.messages
      .flatMap((m) => m.events ?? [])
      .filter((e) => e.kind !== "release");
    expect(move).toEqual({
      kind: "move",
      x: expect.closeTo(0.375),
      y: expect.closeTo((230 - 187.5) / 225),
    });
    expect(scroll).toEqual({ kind: "scroll", dx: 0, dy: 20 });
  });
  it("aims a touch-mode scroll that starts in the letterbox once it reaches the desktop", () => {
    const v = viewer();
    v.send({ type: "control", enabled: true });
    v.send({ type: "mode", mode: "touch" });
    v.flush();
    v.ack();
    v.pointer("pointerdown", 1, 100, 150);
    v.pointer("pointerdown", 2, 200, 150);
    v.pointer("pointermove", 1, 100, 170);
    v.pointer("pointermove", 2, 200, 170);
    v.frame();
    v.flush();
    expect(v.messages.flatMap((m) => m.events ?? [])).toEqual([
      { kind: "release" },
    ]);
    v.pointer("pointermove", 1, 100, 200);
    v.pointer("pointermove", 2, 200, 200);
    v.frame();
    v.flush();
    const events = v.messages
      .flatMap((m) => m.events ?? [])
      .filter((e) => e.kind !== "release");
    expect(events).toEqual([
      {
        kind: "move",
        x: expect.closeTo(0.375),
        y: expect.closeTo((200 - 187.5) / 225),
      },
      { kind: "scroll", dx: 0, dy: -30 },
    ]);
  });
  it("keeps the pointer-mode cursor where it is for two-finger scrolls", () => {
    const v = viewer();
    v.send({ type: "control", enabled: true });
    v.pointer("pointerdown", 1, 100, 250);
    v.pointer("pointerdown", 2, 200, 250);
    v.pointer("pointermove", 1, 100, 230);
    v.pointer("pointermove", 2, 200, 230);
    v.frame();
    v.flush();
    expect(v.messages.flatMap((m) => m.events ?? [])).toEqual([
      { kind: "scroll", dx: 0, dy: 20 },
    ]);
  });
  it("carries sub-pixel two-finger scroll distance instead of dropping it", () => {
    const v = viewer();
    v.send({ type: "control", enabled: true });
    v.pointer("pointerdown", 1, 100, 250);
    v.pointer("pointerdown", 2, 200, 250);
    v.pointer("pointermove", 1, 100, 240);
    v.pointer("pointermove", 2, 200, 240);
    v.frame();
    for (let i = 1; i <= 6; i++) {
      v.pointer("pointermove", 1, 100, 240 - i * 0.5);
      v.pointer("pointermove", 2, 200, 240 - i * 0.5);
      v.frame();
    }
    v.flush();
    const dys = v.messages
      .flatMap((m) => m.events ?? [])
      .filter((e) => e.kind === "scroll")
      .map((e) => (e as unknown as { dy: number }).dy);
    expect(dys.every(Number.isInteger)).toBe(true);
    expect(dys.reduce((sum, dy) => sum + dy, 0)).toBe(13);
  });
  it("applies the last pinch position before lifting a finger without clicking", () => {
    const v = viewer();
    v.send({ type: "control", enabled: true });
    v.pointer("pointerdown", 1, 100, 200);
    v.pointer("pointerdown", 2, 300, 200);
    v.pointer("pointermove", 1, 90, 200);
    v.pointer("pointermove", 2, 310, 200);
    v.frame();
    v.frame(40);
    v.pointer("pointermove", 1, 80, 200);
    v.pointer("pointerup", 2, 340, 200);
    expect(parseFloat(v.elements.image.style.width)).toBeCloseTo(520);
    v.pointer("pointerup", 1, 80, 200);
    v.frame();
    v.flush();
    expect(v.messages.flatMap((m) => m.events ?? [])).toEqual([]);
  });
  it("recognizes parallel two-finger movement as scrolling, not a pinch", () => {
    const v = viewer();
    v.send({ type: "init", epoch: "one", width: 1920, height: 1080 });
    v.send({ type: "control", enabled: true });
    v.pointer("pointerdown", 1, 100, 200);
    v.pointer("pointerdown", 2, 200, 200);
    v.pointer("pointermove", 1, 110, 200);
    v.pointer("pointermove", 2, 210, 200);
    v.frame();
    v.pointer("pointermove", 1, 120, 200);
    v.pointer("pointermove", 2, 220, 200);
    v.frame();
    v.flush();
    expect(v.elements.image.style.width).toBe("400px");
    expect(
      v.messages.at(-1)?.events?.every((event) => event.kind === "scroll"),
    ).toBe(true);
  });
  it("lets a light zoom rest well past the desktop edge to clear overlaid chrome", () => {
    const v = viewer();
    v.pointer("pointerdown", 1, 100, 300);
    v.pointer("pointerdown", 2, 300, 300);
    v.pointer("pointermove", 1, 50, 300);
    v.pointer("pointermove", 2, 350, 300);
    v.frame();
    v.frame(40);
    v.pointer("pointerup", 1, 50, 300);
    v.pointer("pointerup", 2, 350, 300);
    for (let i = 0; i < 30; i++) v.frame();
    expect(parseFloat(v.elements.image.style.width)).toBeCloseTo(600);
    v.pointer("pointerdown", 1, 200, 300);
    v.pointer("pointermove", 1, 1200, 1300);
    v.pointer("pointerup", 1, 1200, 1300);
    for (let i = 0; i < 30; i++) v.frame();
    expect(parseFloat(v.elements.image.style.left)).toBeCloseTo(160);
    expect(parseFloat(v.elements.image.style.top)).toBeCloseTo(131.25 + 240);
  });
});

it("reports both landscape directions even when viewport dimensions stay identical", () => {
  const v = viewer();
  v.elements.stage.clientWidth = 874;
  v.elements.stage.clientHeight = 402;
  for (const angle of [90, -90, 90]) {
    v.rotate(angle);
    expect(v.messages.at(-1)).toMatchObject({ type: "orientation", angle });
  }
});

describe("portrait keyboard positioning", () => {
  it.each([48, 96, 128])(
    "centers below %s points of top controls and restores after closing",
    (topInset) => {
      const v = viewer();
      v.send({ type: "init", epoch: "keyboard", width: 1920, height: 1080 });
      v.frame();
      const originalTop = parseFloat(v.elements.image.style.top);
      const originalWidth = v.elements.image.style.width;
      v.send({ type: "mouseButtons", portraitKeyboardTopInset: topInset });
      for (let i = 0; i < 30; i++) v.frame(20);
      expect(parseFloat(v.elements.image.style.top)).toBeCloseTo(
        originalTop + topInset / 2,
      );
      expect(v.elements.image.style.width).toBe(originalWidth);
      v.send({ type: "mouseButtons", portraitKeyboardTopInset: 0 });
      for (let i = 0; i < 30; i++) v.frame(20);
      expect(parseFloat(v.elements.image.style.top)).toBeCloseTo(originalTop);
    },
  );
  it.each([
    [200, 200, 200],
    [200, 500, 600 - 300 - 17],
    [10, 500, 600 - 300 - 17],
  ])("keeps a zoomed cursor at (%s, %s) in view as the keyboard opens", (screenX, screenY, expectedY) => {
    const v = viewer();
    v.send({ type: "init", epoch: "keyboard", width: 1920, height: 1080 });
    v.pointer("pointerdown", 1, 190, 300);
    v.pointer("pointerdown", 2, 210, 300);
    v.pointer("pointermove", 1, 150, 300);
    v.pointer("pointermove", 2, 250, 300);
    v.frame();
    v.frame(40);
    v.pointer("pointermove", 1, 50, 300);
    v.pointer("pointermove", 2, 350, 300);
    v.frame();
    v.pointer("pointerup", 1, 50, 300);
    v.pointer("pointerup", 2, 350, 300);
    for (let i = 0; i < 30; i++) v.frame(20);
    const style = () => v.elements.image.style;
    const top = parseFloat(style().top),
      left = parseFloat(style().left),
      width = parseFloat(style().width),
      height = parseFloat(style().height);
    expect(width).toBeGreaterThan(400);
    const x = (screenX - left) / width,
      y = (screenY - top) / height;
    v.send({
      type: "frame",
      jpeg: "",
      cursor: { x, y, width: 18, height: 18, hotX: 9, hotY: 9, visible: true, png: "iVBORw0KGgo=" },
    });
    v.elements.stage.clientHeight = 300;
    v.resize();
    for (let i = 0; i < 30; i++) v.frame(20);
    expect(parseFloat(style().width)).toBeCloseTo(width);
    expect(parseFloat(style().left) + x * width).toBeCloseTo(screenX);
    expect(parseFloat(style().top) + y * height).toBeCloseTo(expectedY);
  });
  it("limits the offset to available space below the desktop", () => {
    const v = viewer();
    v.elements.stage.clientHeight = 240;
    v.send({ type: "init", epoch: "keyboard", width: 1920, height: 1080 });
    v.send({ type: "mouseButtons", portraitKeyboardTopInset: 96 });
    for (let i = 0; i < 30; i++) v.frame(20);
    expect(
      parseFloat(v.elements.image.style.top) +
        parseFloat(v.elements.image.style.height),
    ).toBeCloseTo(240);
  });
});

describe("remote desktop network status layer", () => {
  it("updates plain text and theme styling and clears when dismissed", () => {
    const v = viewer();
    v.send({
      type: "networkStatus",
      text: "Direct\n11 KB/s · 1 ms",
      top: 60,
      right: 8,
      fontSize: 12,
      color: "#737373",
    });
    const status = v.elements["network-status"];
    expect(status.textContent).toBe("Direct\n11 KB/s · 1 ms");
    expect(status.style).toMatchObject({
      display: "block",
      top: "60px",
      right: "8px",
      fontSize: "12px",
      color: "#737373",
    });
    v.send({ type: "networkStatus", text: "<img src=x>", color: "#a3a3a3" });
    expect(status.textContent).toBe("<img src=x>");
    expect(status.style.color).toBe("#a3a3a3");
    v.send({ type: "networkStatus", text: "" });
    expect(status.style.display).toBe("none");
  });

  it("places transparent status above the backdrop but below the desktop", () => {
    const html = remoteDesktopViewerHtml("#fff", "#111");
    const rule = html.match(/#network-status\{([^}]+)\}/)![1];
    expect(rule).toContain("z-index:1");
    expect(rule).toContain("pointer-events:none");
    expect(rule).not.toContain("background");
    expect(html).toContain("#image{z-index:2}");
    expect(html).toContain('id="network-status"');
  });

  it("cuts the native video picture out of the status it would otherwise cover", () => {
    const v = viewer(false, true, true);
    const status = v.elements["network-status"];
    let layoutReads = 0;
    Object.defineProperties(status, {
      offsetLeft: { get: () => (layoutReads++, 250) },
      offsetTop: { get: () => (layoutReads++, 60) },
    });
    v.send({ type: "init", epoch: "native", width: 1920, height: 1080 });
    v.send({ type: "networkStatus", text: "Direct\n1 KB/s", top: 60 });
    expect(status.style.clipPath ?? "").toBe("");
    v.send({ type: "nativeVideo", epoch: "native", active: true });
    const hole = () => {
      const r = v.messages.findLast(
        (m) => m.type === "nativeViewport",
      ) as unknown as { x: number; y: number; width: number; height: number };
      const [l, t] = [r.x - 250, r.y - 60];
      const [rt, b] = [l + r.width, t + r.height];
      return `${l}px ${t}px,${rt}px ${t}px,${rt}px ${b}px,${l}px ${b}px,${l}px ${t}px)`;
    };
    expect(status.style.clipPath).toMatch(
      /^polygon\(evenodd,0 0,100% 0,100% 100%,0 100%,0 0,/,
    );
    expect(status.style.clipPath.endsWith(hole())).toBe(true);
    const width = v.elements.image.style.width;
    const readsBeforePinch = layoutReads;
    v.send({ type: "control", enabled: true });
    v.pointer("pointerdown", 1, 100, 200);
    v.pointer("pointerdown", 2, 300, 200);
    v.pointer("pointermove", 1, 40, 200);
    v.pointer("pointermove", 2, 360, 200);
    v.frame();
    v.frame(40);
    expect(v.elements.image.style.width).not.toBe(width);
    expect(status.style.clipPath.endsWith(hole())).toBe(true);
    expect(layoutReads).toBe(readsBeforePinch);
    v.send({ type: "networkStatus", text: "1.4 FPS · Loss 0%", quality: true });
    expect(status.textContent).toBe("1.4 FPS · Loss 0%");
    expect(status.style.clipPath).toBe("");
    v.send({ type: "nativeVideo", epoch: "native", active: false });
    expect(status.style.clipPath).toBe("");
  });
});

describe("remote desktop three-segment backdrop", () => {
  it.each([true, false])(
    "only repaints live video on media progress (frame callbacks: %s)",
    (callback) => {
      const v = viewer(true, callback);
      v.send({
        type: "init",
        epoch: "bg",
        width: 1920,
        height: 1080,
        trickleIce: true,
      });
      v.playVideo();
      v.videoFrame();
      v.frame();
      v.frame();
      v.frame();
      v.bgDraws.length = 0;
      for (let i = 0; i < 120; i++) v.frame();
      expect(v.bgDraws).toHaveLength(0);
      if (callback) v.videoFrame();
      else {
        v.timeupdate();
        v.frame();
      }
      expect(v.bgDraws).toHaveLength(3);
      expect(v.bgDraws[0][0]).toBe(v.elements.video);
      const stale = [...v.videoFrames.values()][0];
      v.send({ type: "stop" });
      v.frame();
      v.bgDraws.length = 0;
      stale?.();
      v.timeupdate();
      v.frame();
      expect(v.videoFrames.size).toBe(0);
      expect(v.bgDraws).toHaveLength(0);
    },
  );

  it("cancels hidden background callbacks and resumes after the stage changes", () => {
    const v = viewer(true);
    v.send({
      type: "init",
      epoch: "bg",
      width: 1920,
      height: 1080,
      trickleIce: true,
    });
    v.playVideo();
    v.videoFrame();
    v.frame();
    v.frame();
    v.frame();
    expect(v.videoFrames.size).toBe(1);
    const stale = [...v.videoFrames.values()][0];
    v.elements.stage.clientWidth = 1920;
    v.elements.stage.clientHeight = 1080;
    v.send({ type: "viewport", fillHeight: false });
    v.bgDraws.length = 0;
    stale();
    v.frame();
    expect(v.bgDraws).toHaveLength(0);
    expect(v.videoFrames.size).toBe(0);
    v.elements.stage.clientWidth = 400;
    v.send({ type: "viewport", fillHeight: false });
    v.frame();
    expect(v.bgDraws).toHaveLength(3);
    expect(v.videoFrames.size).toBe(1);
    v.send({ type: "stop" });
  });
  function landscapeViewer() {
    const v = viewer();
    v.elements.stage.clientWidth = 874;
    v.elements.stage.clientHeight = 402;
    v.send({ type: "init", epoch: "bg", width: 1920, height: 1080 });
    v.frame();
    return v;
  }
  type Draw = [
    unknown,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const drawsOf = (v: ReturnType<typeof viewer>) => v.bgDraws as Draw[];
  const expectDest = (
    draw: Draw,
    x: number,
    y: number,
    w: number,
    h: number,
  ) => {
    expect(draw[5]).toBeCloseTo(x, 6);
    expect(draw[6]).toBeCloseTo(y, 6);
    expect(draw[7]).toBeCloseTo(w, 6);
    expect(draw[8]).toBeCloseTo(h, 6);
  };
  const expectSrc = (
    draw: Draw,
    x: number,
    y: number,
    w: number,
    h: number,
  ) => {
    expect(draw[1]).toBeCloseTo(x, 6);
    expect(draw[2]).toBeCloseTo(y, 6);
    expect(draw[3]).toBeCloseTo(w, 6);
    expect(draw[4]).toBeCloseTo(h, 6);
  };
  const px = (id: string, prop: string, v: ReturnType<typeof viewer>) =>
    parseFloat(v.elements[id].style[prop]);

  it("fills side bars with stretched edges around an undistorted center", () => {
    const v = landscapeViewer();
    expect(v.elements.bg.style.display).toBe("block");
    const scale = 402 / 1080;
    const fitWidth = 1920 * scale;
    const centerW = fitWidth * 0.9;
    const side = 874 / 2 - centerW / 2;
    expect(px("image", "width", v)).toBeCloseTo(fitWidth, 2);
    expect(px("image", "left", v)).toBeCloseTo((874 - fitWidth) / 2, 2);
    expect(drawsOf(v)).toHaveLength(3);
    expectDest(drawsOf(v)[0], 0, 0, side, 402);
    expectSrc(drawsOf(v)[0], 0, 0, 96, 1080);
    expectDest(drawsOf(v)[1], side, 0, centerW, 402);
    expectSrc(drawsOf(v)[1], 96, 0, 1728, 1080);
    expectDest(drawsOf(v)[2], side + centerW, 0, side, 402);
    expectSrc(drawsOf(v)[2], 1824, 0, 96, 1080);
    expect(side + centerW + side).toBeCloseTo(874, 2);
  });

  it("fills both safe areas and the toolbar while the picture respects side insets", () => {
    const v = landscapeViewer();
    v.bgDraws.length = 0;
    v.send({ type: "viewport", fillHeight: true });
    v.send({
      type: "mouseButtons",
      enabled: true,
      leftInset: 56,
      rightInset: 68,
    });
    v.frame();
    const fitWidth = 1920 * (402 / 1080);
    const vw = 874 - 56 - 68;
    const centerW = fitWidth * 0.9;
    const side = 874 / 2 - centerW / 2;
    expect(px("image", "left", v)).toBeCloseTo(56 + (vw - fitWidth) / 2, 2);
    expect(drawsOf(v)).toHaveLength(3);
    expectDest(drawsOf(v)[0], 0, 0, side, 402);
    expectDest(drawsOf(v)[1], side, 0, centerW, 402);
    expect(drawsOf(v)[2][5]).toBeCloseTo(side + centerW, 6);
    expect(drawsOf(v)[2][8]).toBeCloseTo(402, 6);
    expect(side + centerW + side).toBeCloseTo(874, 2);
  });

  it("stretches top and bottom bars around an undistorted center in portrait", () => {
    const v = viewer();
    v.send({ type: "init", epoch: "bg", width: 1920, height: 1080 });
    v.frame();
    expect(v.elements.bg.style.display).toBe("block");
    const scale = 400 / 1920;
    const fitHeight = 1080 * scale;
    const centerH = fitHeight * 0.9;
    const side = 600 / 2 - centerH / 2;
    expect(px("image", "height", v)).toBeCloseTo(fitHeight, 2);
    expect(px("image", "top", v)).toBeCloseTo((600 - fitHeight) / 2, 2);
    expect(drawsOf(v)).toHaveLength(3);
    expectDest(drawsOf(v)[0], 0, 0, 400, side);
    expectSrc(drawsOf(v)[0], 0, 0, 1920, 54);
    expectDest(drawsOf(v)[1], 0, side, 400, centerH);
    expectSrc(drawsOf(v)[1], 0, 54, 1920, 972);
    expectDest(drawsOf(v)[2], 0, side + centerH, 400, side);
    expectSrc(drawsOf(v)[2], 0, 1026, 1920, 54);
    expect(side + centerH + side).toBeCloseTo(600, 2);
  });

  it("hides the backdrop when the fitted picture covers the whole stage", () => {
    const v = landscapeViewer();
    v.bgDraws.length = 0;
    v.send({ type: "init", epoch: "bg-wide", width: 1748, height: 804 });
    v.send({ type: "viewport", fillHeight: true });
    v.frame();
    expect(v.elements.bg.style.display).toBe("none");
    expect(drawsOf(v)).toHaveLength(0);
    v.pointer("pointerdown", 1, 100, 200);
    v.pointer("pointerdown", 2, 300, 200);
    v.pointer("pointermove", 1, 150, 200);
    v.pointer("pointermove", 2, 250, 200);
    v.frame(); v.frame(40);
    expect(v.elements.bg.style.display).toBe("block");
    v.pointer("pointerup", 1, 150, 200);
    v.pointer("pointerup", 2, 250, 200);
    v.send({ type: "fit" });
    expect(v.elements.bg.style.display).toBe("none");
  });

  it("draws JPEG fallback frames into the backdrop canvas", () => {
    const v = landscapeViewer();
    v.bgDraws.length = 0;
    v.send({ type: "frame", jpeg: "QUJD" });
    (v.elements.image as unknown as { onload?: () => void }).onload?.();
    v.frame();
    expect(v.messages.at(-1)?.type).toBe("framePresented");
    expect(drawsOf(v)).toHaveLength(3);
    for (const draw of drawsOf(v)) expect(draw[0]).toBe(v.elements.image);
  });

  it.each([
    { complete: false, naturalWidth: 0, naturalHeight: 0 },
    { complete: false, naturalWidth: 1920, naturalHeight: 1080 },
    { complete: true, naturalWidth: 0, naturalHeight: 0 },
  ])(
    "preserves the previous backdrop until a JPEG is drawable: %j",
    (pending) => {
      const v = landscapeViewer();
      expect(drawsOf(v)).toHaveLength(3);
      v.bgDraws.length = 0;
      v.bgClear.mockClear();
      v.send({ type: "frame", jpeg: "QUJD" });
      const image = Object.assign(v.elements.image, pending);
      v.frame();
      expect(v.bgClear).not.toHaveBeenCalled();
      expect(drawsOf(v)).toHaveLength(0);

      Object.assign(image, {
        complete: true,
        naturalWidth: 1920,
        naturalHeight: 1080,
      });
      (image as unknown as { onload: () => void }).onload();
      v.frame();
      expect(v.bgClear).toHaveBeenCalledTimes(1);
      expect(drawsOf(v)).toHaveLength(3);
      for (const draw of drawsOf(v)) expect(draw[0]).toBe(image);
    },
  );

  it("fills side bars for a portrait desktop on a landscape stage", () => {
    const v = viewer();
    v.elements.stage.clientWidth = 800;
    v.elements.stage.clientHeight = 400;
    v.send({ type: "init", epoch: "bg", width: 1080, height: 1920 });
    v.frame();
    const fitWidth = 1080 * (400 / 1920);
    const centerW = fitWidth * 0.9;
    const side = 800 / 2 - centerW / 2;
    expect(v.elements.bg.style.display).toBe("block");
    expect(drawsOf(v)).toHaveLength(3);
    expectDest(drawsOf(v)[1], side, 0, centerW, 400);
    expect(side + centerW + side).toBeCloseTo(800, 2);
  });
});
