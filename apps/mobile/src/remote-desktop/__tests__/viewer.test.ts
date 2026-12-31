import { describe, expect, it, vi } from "vitest";
import vm from "node:vm";
import { parseRemoteDesktopRequest } from "@cindy/device-link";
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

function viewer(rtc = false, frameCallback = true, nativeMedia = false, android = false) {
  const messages: Array<{
    type: string;
    epoch: string;
    sequence: number;
    fieldTap?: boolean;
    active?: boolean;
    text?: string;
    events?: Array<{ kind: string; code?: string; text?: string; down?: boolean }>;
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
  const moveChannel = { ...dataChannel, send: vi.fn() };
  class Peer {
    connectionState = 'connected';
    localDescription = { sdp: "offer" };
    createDataChannel(label: string) {
      return label === "input-move-v1" ? moveChannel : dataChannel;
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
  const source = remoteDesktopViewerHtml("#fff", "#111", nativeMedia).match(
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
      navigator: { userAgent: android ? "Android 16; wv" : "iPhone" },
      devicePixelRatio: android ? 3 : 1,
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
    setTimeout: android ? setTimeout : () => 1,
    clearTimeout: android ? clearTimeout : () => {},
    requestAnimationFrame: (fn: (time: number) => void) => {
      frames.set(++id, fn);
      return id;
    },
    cancelAnimationFrame: (key: number) => frames.delete(key),
  });
  return {
    resize: () => resize(),
    dataChannel,
    moveChannel,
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
    frame: (elapsed = 16) => {
      now += elapsed;
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach((fn) => fn(now));
    },
    pointer: (type: string, pointerId: number, x: number, y: number) =>
      listeners[`stage:${type}`]({
        type,
        pointerId,
        clientX: x,
        clientY: y,
        preventDefault() {},
      }),
    mouse: (name: string, type: string, y = 0, target = `mouse-${name}`) =>
      listeners[`mouse-${name}:${type}`]({
        type,
        pointerId: 9,
        clientY: y,
        target: { id: target },
        detail: 1,
        preventDefault() {},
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
    key: (type: string, code: string, key?: string) =>
      documentListeners[type]({ code, key, preventDefault() {} }),
    keyboardInput: (type: string, event: object = {}) =>
      listeners[`keyboard-input:${type}`]({ preventDefault() {}, ...event }),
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
  function liveTouchViewer() {
    const v = viewer(false, true, true);
    v.send({ type: "init", epoch: "native", width: 1920, height: 1080 });
    v.send({ type: "mode", mode: "touch" });
    v.send({ type: "control", enabled: true });
    v.send({ type: "nativeVideo", epoch: "native", active: true });
    v.messages.length = 0;
    return v;
  }

  it.each([
    ["ASCII", "a".repeat(18000)],
    ["Chinese", "中".repeat(12288) + "😀"],
    ["mixed", "文本\t😀\n".repeat(3000)],
    ["escaped", "\u0001".repeat(4096)],
  ])("delivers %s input within Windows native and fallback limits", (_, text) => {
    const v = liveTouchViewer();
    v.send({ type: "keyboard", enabled: true });
    v.elements["keyboard-input"].value = "\u200b" + text;
    v.keyboardInput("input");
    const batches = () => v.messages.filter((m) => m.type === "input");
    for (let index = 0; index < batches().length && index < 64; index++) {
      const { sequence, events } = batches()[index];
      expect(Buffer.byteLength(JSON.stringify({ sequence, events }))).toBeLessThanOrEqual(32768);
      parseRemoteDesktopRequest({ op: "input", lease: "native", sequence, events });
      v.ack();
    }
    expect(batches().flatMap((m) => m.events?.map((e) => e.text)).join("")).toBe(text);
  });

  it("drops the unsent text tail when control is revoked before acknowledgement", () => {
    const v = liveTouchViewer();
    v.send({ type: "keyboard", enabled: true });
    v.elements["keyboard-input"].value = "\u200b" + "中".repeat(12288) + "tail";
    v.keyboardInput("input");
    const first = v.messages.find((m) => m.type === "input")!;
    expect(first.events?.map((event) => event.text).join("")).toBe("中".repeat(8192));
    v.send({ type: "control", enabled: false, release: true });
    v.send({ type: "ack", epoch: first.epoch, sequence: first.sequence });
    v.send({ type: "control", enabled: true });
    v.flush();
    expect(v.messages.filter((m) => m.type === "input").slice(1).map((m) => m.events))
      .toEqual([[{ kind: "release" }]]);
  });

  it("preserves text-transfer progress across slow split acknowledgements within protocol limits", () => {
    for (const text of ["a".repeat(32000), "中".repeat(28672)]) {
      const slow = liveTouchViewer();
      slow.send({ type: "keyboard", enabled: true });
      slow.elements["keyboard-input"].value = "\u200b" + text;
      slow.keyboardInput("input");
      const batches = () => slow.messages.filter((m) => m.type === "input");
      for (let index = 0; index < 16; index++) {
        const current = batches()[index];
        if (!current) break;
        expect(
          Buffer.byteLength(
            JSON.stringify({ sequence: current.sequence, events: current.events }),
          ),
        ).toBeLessThanOrEqual(32768);
        parseRemoteDesktopRequest({
          op: "input",
          lease: "native",
          sequence: current.sequence,
          events: current.events,
        });
        slow.frame(900);
        slow.send({ type: "ack", epoch: current.epoch, sequence: current.sequence });
        slow.flush();
      }
      expect(slow.messages.some((m) => m.type === "inputOverflow")).toBe(false);
      expect(batches().length).toBeGreaterThanOrEqual(3);
      expect(batches().flatMap((m) => m.events?.map((event) => event.text)).join("")).toBe(text);
    }
  });

  it("keeps Chinese candidate navigation and cancellation on the phone", () => {
    const v = liveTouchViewer();
    v.send({ type: "keyboard", enabled: true });
    v.keyboardInput("compositionstart");
    for (const code of ["ArrowDown", "ArrowRight", "Escape"]) {
      v.key("keydown", code, code);
      v.key("keyup", code, code);
    }
    v.elements["keyboard-input"].value = "\u200b深圳";
    v.keyboardInput("compositionend");
    expect(v.messages.flatMap((m) => m.events ?? [])).toEqual([{ kind: "text", text: "深圳" }]);
    v.ack();
    v.key("keydown", "ArrowRight", "ArrowRight");
    v.flush();
    expect(v.messages.at(-1)?.events).toEqual([{ kind: "key", code: "ArrowRight", down: true }]);
  });

  it.each([80, 120])("applies an unambiguous two-finger pinch to %i points in the first frame", (span) => {
    const v = liveTouchViewer();
    v.pointer("pointerdown", 1, 150, 300);
    v.pointer("pointerdown", 2, 250, 300);
    v.pointer("pointermove", 1, 200 - span / 2, 300);
    v.pointer("pointermove", 2, 200 + span / 2, 300);
    v.frame(16);
    expect(parseFloat(v.elements.image.style.width)).toBeCloseTo(4 * span);
    v.pointer("pointerup", 1, 200 - span / 2, 300);
    v.pointer("pointerup", 2, 200 + span / 2, 300);
    v.flush();
    expect(v.messages.filter((m) => m.type === "input")).toEqual([]);
  });

  it("waits for the trailing finger before classifying a large parallel swipe", () => {
    const v = liveTouchViewer();
    v.pointer("pointerdown", 1, 150, 300);
    v.pointer("pointerdown", 2, 250, 300);
    v.pointer("pointermove", 1, 180, 300);
    v.frame(16);
    expect(v.elements.image.style.width).toBe("400px");
    v.pointer("pointermove", 2, 280, 300);
    v.frame(16);
    v.flush();
    expect(v.elements.image.style.width).toBe("400px");
    expect(v.messages.flatMap((m) => m.events ?? [])).toMatchObject([
      { kind: "move" }, { kind: "scroll", dx: -30, dy: 0 },
    ]);
  });

  it("zooms a sheet, scrolls, taps, right-drags and types Chinese before switching windows", () => {
    const v = liveTouchViewer();
    v.send({ type: "mouseButtons", enabled: true, native: true });
    const settle = () => { v.flush(); v.ack(); };
    const events = () => v.messages.flatMap((m) => m.events ?? []);
    const pair = (left: number, right: number, y: number, type: string) => {
      v.pointer(type, 1, left, y);
      v.pointer(type, 2, right, y);
      v.frame();
    };
    pair(150, 250, 300, "pointerdown");
    pair(100, 300, 300, "pointermove");
    v.frame(40);
    pair(100, 300, 300, "pointerup");
    settle();
    expect(parseFloat(v.elements.image.style.width)).toBeCloseTo(800);
    expect(events()).toEqual([]);
    pair(190, 290, 320, "pointerdown");
    pair(190, 290, 300, "pointermove");
    pair(190, 290, 300, "pointerup");
    settle();
    v.pointer("pointerdown", 3, 240, 300);
    v.pointer("pointerup", 3, 240, 300);
    settle();
    const right = (event: string) => v.send({ type: "nativeMouse", control: "right", event, id: 0, y: 100 });
    right("pointerdown");
    settle();
    v.pointer("pointerdown", 4, 240, 300);
    v.pointer("pointermove", 4, 244, 300);
    right("pointerup");
    settle();
    v.pointer("pointerup", 4, 244, 300);
    settle();
    v.send({ type: "keyboard", enabled: true });
    v.keyboardInput("compositionstart");
    v.key("keydown", "ArrowDown", "ArrowDown");
    v.elements["keyboard-input"].value = "\u200b统计";
    v.keyboardInput("compositionend");
    settle();
    v.send({ type: "keyboard", enabled: false });
    for (const code of ["AltLeft", "Tab"]) v.key("keydown", code);
    for (const code of ["Tab", "AltLeft"]) v.key("keyup", code);
    settle();
    const cell = { x: expect.closeTo(0.55), y: expect.closeTo(0.5) };
    const end = { x: expect.closeTo(0.555), y: expect.closeTo(0.5) };
    expect(events()).toEqual([
      { kind: "move", ...cell },
      { kind: "scroll", dx: 0, dy: 20 },
      { kind: "button", button: 0, down: true, ...cell },
      { kind: "button", button: 0, down: false, ...cell },
      { kind: "button", button: 2, down: true, ...cell },
      { kind: "move", ...end },
      { kind: "button", button: 2, down: false, ...end },
      { kind: "text", text: "统计" },
      { kind: "key", code: "AltLeft", down: true },
      { kind: "key", code: "Tab", down: true },
      { kind: "key", code: "Tab", down: false },
      { kind: "key", code: "AltLeft", down: false },
    ]);
    expect(v.messages.filter((m) => m.fieldTap)).toHaveLength(1);

    v.key("keydown", "ShiftLeft");
    right("pointerdown");
    settle();
    v.send({ type: "releaseInput" });
    settle();
    v.send({ type: "control", enabled: false });
    const paused = events().length;
    expect(events().at(-1)).toEqual({ kind: "release" });
    v.pointer("pointerdown", 5, 200, 300);
    v.pointer("pointerup", 5, 200, 300);
    settle();
    v.send({ type: "control", enabled: true });
    v.key("keyup", "ShiftLeft");
    right("pointerup");
    settle();
    expect(events()).toHaveLength(paused);
    v.pointer("pointerdown", 6, 240, 300);
    v.pointer("pointerup", 6, 240, 300);
    settle();
    expect(events().slice(paused)).toEqual([
      { kind: "button", button: 0, down: true, ...cell },
      { kind: "button", button: 0, down: false, ...cell },
    ]);
  });

  it.each(["touch", "pointer"])("suppresses an extra left press when a mouse button overlaps a %s gesture", (mode) => {
    vi.useFakeTimers();
    try {
      const v = liveTouchViewer();
      v.send({ type: "mode", mode });
      v.ack();
      v.send({ type: "mouseButtons", enabled: true, native: true });
      const right = (event: string) => v.send({ type: "nativeMouse", control: "right", event, id: 0, y: 90 });
      for (const buttonFirst of [true, false]) {
        if (buttonFirst) right("pointerdown");
        v.pointer("pointerdown", 1, 200, 300);
        if (!buttonFirst) right("pointerdown");
        v.ack();
        right("pointerup");
        v.ack();
        vi.advanceTimersByTime(401);
        v.pointer("pointerup", 1, 200, 300);
        v.flush();
        v.ack();
      }
      const press = { kind: "button", button: 2, x: 0.5, y: 0.5 };
      expect(v.messages.flatMap((m) => m.events ?? []).filter((e) => e.kind === "button"))
        .toEqual([true, false, true, false].map((down) => ({ ...press, down })));
    } finally {
      vi.useRealTimers();
    }
  });

  it("consumes only the native touchpad tap that shared a mouse button", () => {
    const v = liveTouchViewer();
    v.send({ type: "mouseButtons", native: true, enabled: true });
    v.send({ type: "nativeTouchpad", phase: "start" });
    for (const event of ["pointerdown", "pointerup"]) {
      v.send({ type: "nativeMouse", control: "right", event, id: 0, y: 100 });
      v.ack();
    }
    v.send({ type: "nativeTouchpad", tap: true });
    v.send({ type: "nativeTouchpad", phase: "end" });
    expect(v.messages.filter((m) => m.fieldTap)).toHaveLength(0);
    v.send({ type: "nativeTouchpad", phase: "start" });
    v.send({ type: "nativeTouchpad", tap: true });
    v.send({ type: "nativeTouchpad", phase: "end" });
    expect(v.messages.filter((m) => m.fieldTap)).toHaveLength(1);
  });

  it("does not send a late modifier release after returning from view only", () => {
    const v = liveTouchViewer();
    v.key("keydown", "ControlLeft");
    v.flush();
    v.ack();
    v.send({ type: "control", enabled: false, release: true });
    v.ack();
    v.send({ type: "control", enabled: true });
    v.key("keyup", "ControlLeft");
    v.flush();
    expect(v.messages.flatMap((m) => m.events ?? [])).toEqual([
      { kind: "key", code: "ControlLeft", down: true },
      { kind: "release" },
    ]);
  });

  it("sends a live tap and its focus hint together before the input timer", async () => {
    const v = liveTouchViewer();
    v.pointer("pointerdown", 1, 100, 300);
    v.pointer("pointerup", 1, 100, 300);
    await Promise.resolve();
    const batches = () => v.messages.filter((m) => m.type === "input");
    expect(batches()).toMatchObject([{
      epoch: "native",
      fieldTap: true,
      events: [
        { kind: "button", down: true, x: 0.25, y: 0.5 },
        { kind: "button", down: false, x: 0.25, y: 0.5 },
      ],
    }]);
    v.ack();
    v.flush();
    expect(batches()).toHaveLength(1);
  });

  it("keeps a drag start ordered and sends the latest movement and release on matching ACK", async () => {
    const v = liveTouchViewer();
    const batches = () => v.messages.filter((m) => m.type === "input");
    v.pointer("pointerdown", 1, 100, 300);
    v.frame(65);
    v.pointer("pointermove", 1, 140, 300);
    await Promise.resolve();
    expect(batches()).toMatchObject([{ events: [
      { kind: "button", down: true, x: 0.25 },
      { kind: "move", x: 0.35 },
    ] }]);
    const { sequence } = batches()[0];
    v.pointer("pointermove", 1, 160, 300);
    v.pointer("pointermove", 1, 180, 300);
    v.pointer("pointerup", 1, 200, 300);
    v.send({ type: "ack", epoch: "previous", sequence });
    v.send({ type: "ack", epoch: "native", sequence: sequence - 1 });
    await Promise.resolve();
    expect(batches()).toHaveLength(1);
    v.ack();
    expect(batches().at(1)).toMatchObject({
      sequence: sequence + 1,
      events: [{ kind: "move", x: 0.45 }, { kind: "button", down: false, x: 0.5 }],
    });
    v.ack();
    v.flush();
    expect(batches()).toHaveLength(2);
  });

  it("sends a touch scroll and its aim together on the reliable WebRTC channel", () => {
    const v = viewer(true);
    v.send({ type: "init", epoch: "one", width: 1920, height: 1080 });
    v.playVideo();
    v.send({ type: "control", enabled: true });
    v.send({ type: "mode", mode: "touch" });
    v.flush();
    v.dataChannel.send.mockClear();
    v.frame(100);
    v.pointer("pointerdown", 1, 100, 250);
    v.pointer("pointerdown", 2, 200, 250);
    v.pointer("pointermove", 1, 100, 230);
    v.pointer("pointermove", 2, 200, 230);
    v.frame(120);
    v.flush();
    expect(v.moveChannel.send).not.toHaveBeenCalled();
    expect(v.dataChannel.send).toHaveBeenCalledOnce();
    expect(JSON.parse(v.dataChannel.send.mock.calls[0][0]).events).toMatchObject([
      { kind: "move", x: 0.375 },
      { kind: "scroll", dx: 0, dy: 20 },
    ]);
  });

  it("sends the initial scroll aim and two-finger delta as one native batch", async () => {
    const v = liveTouchViewer();
    v.pointer("pointerdown", 1, 100, 250);
    v.pointer("pointerdown", 2, 200, 250);
    v.pointer("pointermove", 1, 100, 230);
    v.pointer("pointermove", 2, 200, 230);
    v.frame();
    await Promise.resolve();
    expect(v.messages.filter((m) => m.type === "input")).toMatchObject([{ events: [
      { kind: "move", x: 0.375 },
      { kind: "scroll", dx: 0, dy: 20 },
    ] }]);
  });

  it("leaves screenshot input on the fallback timer and cancels a stopped native batch", async () => {
    const v = liveTouchViewer();
    const tap = () => {
      v.pointer("pointerdown", 1, 100, 300);
      v.pointer("pointerup", 1, 100, 300);
    };
    const batches = () => v.messages.filter((m) => m.type === "input");
    tap();
    v.send({ type: "nativeVideo", epoch: "native", active: false });
    await Promise.resolve();
    expect(batches()).toHaveLength(0);
    v.flush();
    expect(batches()).toHaveLength(1);
    v.ack();
    v.send({ type: "nativeVideo", epoch: "native", active: true });
    tap();
    v.send({ type: "stop" });
    await Promise.resolve();
    v.flush();
    expect(batches()).toHaveLength(1);
  });

  it("moves the cursor without rewriting the native video geometry until it changes", async () => {
    const v = liveTouchViewer();
    v.send({ type: "mode", mode: "pointer" });
    await Promise.resolve();
    expect(v.messages.filter((m) => m.type === "input").at(-1)?.events).toEqual([{ kind: "release" }]);
    v.ack();
    const videoWidth = vi.fn();
    Object.defineProperty(v.elements.video.style, "width", { set: videoWidth });
    const before = v.elements.cursor.style.left;
    v.pointer("pointerdown", 1, 100, 300);
    for (let x = 110; x <= 180; x += 2) v.pointer("pointermove", 1, x, 300);
    await Promise.resolve();
    expect(videoWidth).not.toHaveBeenCalled();
    expect(v.elements.cursor.style.left).not.toBe(before);
    expect(v.messages.filter((m) => m.type === "input").at(-1)?.events).toMatchObject([{ kind: "move" }]);
    v.elements.stage.clientWidth = 320;
    v.pointer("pointermove", 1, 190, 300);
    expect(videoWidth).toHaveBeenCalledWith("320px");
  });

  it("skips unchanged native viewports during drag and resends geometry on resize and reconnect", () => {
    const v = liveTouchViewer();
    const viewports = () => v.messages.filter((m) => m.type === "nativeViewport");
    v.pointer("pointerdown", 1, 100, 300);
    v.frame(65);
    for (let x = 110; x <= 250; x += 2) v.pointer("pointermove", 1, x, 300);
    v.pointer("pointerup", 1, 250, 300);
    expect(viewports()).toHaveLength(0);
    v.elements.stage.clientWidth = 320;
    v.resize();
    expect(viewports()).toMatchObject([{ epoch: "native", width: 320, height: 180 }]);
    v.send({ type: "stop" });
    v.send({ type: "init", epoch: "again", width: 1920, height: 1080 });
    expect(viewports().at(-1)).toMatchObject({ epoch: "again", width: 320, height: 180 });
    v.messages.length = 0;
    v.send({ type: "nativeVideo", epoch: "again", active: true });
    v.send({ type: "resume" });
    expect(viewports()).toHaveLength(2);
  });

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
  it('keeps view-only release on the live video channel without relaying or replaying input', () => {
    const v = viewer(true);
    v.send({ type: 'init', epoch: 'one', width: 1920, height: 1080 });
    v.playVideo();
    v.send({ type: 'control', enabled: true });
    const down = { kind: 'button', button: 0, x: 0.35, y: 0.55, down: true };
    v.send({ type: 'events', events: [down] });
    v.send({ type: 'control', enabled: false, release: true });
    v.send({ type: 'control', enabled: false, release: true });
    v.send({ type: 'events', events: [{ kind: 'text', text: 'ignored' }] });
    v.flush();
    const batches = v.dataChannel.send.mock.calls.map(([data]) => JSON.parse(data));
    expect(batches.map(batch => batch.events)).toEqual([[down], [{ kind: 'release' }]]);
    expect(batches[1].sequence).toBeGreaterThan(batches[0].sequence);
    expect(v.messages.filter(m => m.type === 'input')).toEqual([]);
  });
  it('discards queued input but preserves a congested release across a quick return from view only', () => {
    const v = viewer(true);
    v.send({ type: 'init', epoch: 'one', width: 1920, height: 1080 });
    v.playVideo();
    v.send({ type: 'control', enabled: true });
    v.dataChannel.bufferedAmount = 16384;
    v.send({ type: 'events', events: [{ kind: 'text', text: 'stale' }] });
    v.send({ type: 'control', enabled: false, release: true });
    expect(v.dataChannel.send).not.toHaveBeenCalled();
    expect(v.messages.filter(m => m.type === 'input')).toEqual([]);
    v.send({ type: 'control', enabled: false, release: true });
    v.send({ type: 'control', enabled: true });
    v.send({ type: 'control', enabled: true });
    v.dataChannel.bufferedAmount = 0;
    v.flush();
    expect(v.dataChannel.send).toHaveBeenCalledOnce();
    expect(JSON.parse(v.dataChannel.send.mock.calls[0][0]).events).toEqual([{ kind: 'release' }]);
  });
  it.each(['stop', 'init'])('does not carry a blocked view-only release across %s', type => {
    const v = viewer(true);
    v.send({ type: 'init', epoch: 'one', width: 1920, height: 1080 });
    v.playVideo();
    v.send({ type: 'control', enabled: true });
    v.dataChannel.bufferedAmount = 16384;
    v.send({ type: 'control', enabled: false, release: true });
    v.send({ type, epoch: 'two', width: 1920, height: 1080 });
    v.dataChannel.bufferedAmount = 0;
    v.flush();
    expect(v.dataChannel.send).not.toHaveBeenCalled();
    expect(v.messages.filter(m => m.type === 'input')).toEqual([]);
  });
  it.each([false, true])('forwards a single ordinary release without WebRTC, native media=%s', native => {
    const v = viewer(false, true, native);
    v.send({ type: 'init', epoch: 'one', width: 1920, height: 1080 });
    v.send({ type: 'control', enabled: true });
    v.send({ type: 'events', events: [{ kind: 'text', text: 'in flight' }] });
    v.send({ type: 'control', enabled: false, release: true });
    v.flush();
    const inputs = v.messages.filter(m => m.type === 'input');
    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toEqual({
      type: 'input', epoch: 'one', sequence: expect.any(Number), events: [{ kind: 'release' }],
    });
    expect(inputs[1].sequence).toBeGreaterThan(inputs[0].sequence);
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
  it("reports mobile IME composition preedit and clears it on end or blur", () => {
    const v = viewer();
    v.send({ type: "init", epoch: "ime", width: 1280, height: 800 });
    v.send({ type: "control", enabled: true });
    v.send({ type: "keyboard", enabled: true });

    v.keyboardInput("compositionstart", { data: "f" });
    v.elements["keyboard-input"].value = "\u200bfang dong";
    v.keyboardInput("compositionupdate", { data: "fang dong" });
    v.keyboardInput("input", { isComposing: true });
    v.elements["keyboard-input"].value = "\u200b房东";
    v.keyboardInput("compositionend");

    const compositions = v.messages
      .filter((m) => m.type === "composition")
      .map((m) => ({ active: m.active, text: m.text }));
    expect(compositions).toEqual([
      { active: true, text: "f" },
      { active: true, text: "fang dong" },
      { active: false, text: "" },
    ]);
    expect(v.messages.flatMap((m) => m.events ?? [])).toEqual([
      { kind: "text", text: "房东" },
    ]);

    v.keyboardInput("compositionstart", { data: "ni" });
    v.keyboardInput("blur");
    expect(v.messages.filter((m) => m.type === "composition").at(-1)).toMatchObject({
      active: false,
      text: "",
    });
  });
  it("forwards extended hardware keys and iPad macKeyboard CapsLock when host supports extendedKeys", () => {
    const v = viewer();
    v.send({
      type: "init",
      epoch: "hw",
      width: 1280,
      height: 800,
      extendedKeys: true,
      macKeyboard: true,
    });
    v.send({ type: "control", enabled: true });

    v.key("keydown", "ShiftRight", "Shift");
    v.key("keyup", "ShiftRight", "Shift");
    v.flush();
    v.ack();
    v.key("keydown", "CapsLock", "CapsLock");
    v.ack();
    v.key("keyup", "CapsLock", "CapsLock");
    v.ack();

    expect(v.messages.flatMap((m) => m.events ?? [])).toEqual([
      { kind: "key", code: "ShiftRight", down: true },
      { kind: "key", code: "ShiftRight", down: false },
      { kind: "key", code: "CapsLock", down: true },
      { kind: "key", code: "CapsLock", down: false },
      { kind: "key", code: "CapsLock", down: true },
      { kind: "key", code: "CapsLock", down: false },
    ]);
  });
  it("downgrades right modifiers and drops CapsLock on legacy hosts without extendedKeys", () => {
    const v = viewer();
    v.send({
      type: "init",
      epoch: "legacy-hw",
      width: 1280,
      height: 800,
      extendedKeys: false,
      macKeyboard: true,
    });
    v.send({ type: "control", enabled: true });

    v.key("keydown", "ShiftRight", "Shift");
    v.key("keyup", "ShiftRight", "Shift");
    v.key("keydown", "CapsLock", "CapsLock");
    v.key("keyup", "CapsLock", "CapsLock");
    v.flush();

    expect(v.messages.flatMap((m) => m.events ?? [])).toEqual([
      { kind: "key", code: "ShiftLeft", down: true },
      { kind: "key", code: "ShiftLeft", down: false },
    ]);
    expect(remoteDesktopViewerHtml("#fff", "#111")).toContain(
      "#keyboard-input{position:absolute;left:50%;bottom:8px;transform:translateX(-50%)",
    );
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
  it.each([true, false])("drags from the original touch at fit without a long press (native=%s)", (native) => {
    const v = viewer(false, true, native);
    v.send({ type: "control", enabled: true });
    v.send({ type: "mode", mode: "touch" });
    v.flush();
    v.ack();
    v.pointer("pointerdown", 1, 100, 300);
    v.pointer("pointermove", 1, 105, 300);
    v.frame(65);
    v.pointer("pointermove", 1, 140, 300);
    v.flush();
    const events = () => v.messages.flatMap((m) => m.events ?? []).filter((e) => e.kind !== "release");
    expect(events()).toEqual([
      { kind: "button", button: 0, down: true, x: 0.25, y: 0.5 },
      { kind: "move", x: 0.35, y: 0.5 },
    ]);
    v.ack();
    v.pointer("pointermove", 1, 175, 300);
    v.pointer("pointerup", 1, 200, 300);
    v.flush();
    expect(events().filter((e) => e.kind === "button")).toEqual([
      { kind: "button", button: 0, down: true, x: 0.25, y: 0.5 },
      { kind: "button", button: 0, down: false, x: 0.5, y: 0.5 },
    ]);
    expect(v.messages.some((m) => m.fieldTap)).toBe(false);
  });
  it("finishes a quick fitted drag that ends before the second-finger grace period", () => {
    const v = viewer(false, true, true);
    v.send({ type: "control", enabled: true });
    v.send({ type: "mode", mode: "touch" });
    v.flush();
    v.ack();
    v.pointer("pointerdown", 1, 100, 300);
    v.pointer("pointermove", 1, 150, 300);
    v.pointer("pointerup", 1, 160, 300);
    v.flush();
    expect(v.messages.flatMap((m) => m.events ?? []).filter((e) => e.kind !== "release")).toEqual([
      { kind: "button", button: 0, down: true, x: 0.25, y: 0.5 },
      { kind: "move", x: 0.4, y: 0.5 },
      { kind: "button", button: 0, down: false, x: 0.4, y: 0.5 },
    ]);
  });
  it("does not press for a staggered two-finger gesture or a swipe starting outside the picture", () => {
    const v = viewer(false, true, true);
    v.send({ type: "control", enabled: true });
    v.send({ type: "mode", mode: "touch" });
    v.flush();
    v.ack();
    v.pointer("pointerdown", 1, 110, 300);
    v.pointer("pointermove", 1, 100, 300);
    v.pointer("pointerdown", 2, 260, 300);
    v.pointer("pointermove", 2, 280, 300);
    v.frame(80);
    v.pointer("pointerup", 2, 280, 300);
    v.pointer("pointerup", 1, 100, 300);
    v.send({ type: "fit" });
    v.pointer("pointerdown", 3, 150, 80);
    v.frame(90);
    v.pointer("pointermove", 3, 150, 300);
    v.pointer("pointerup", 3, 150, 300);
    v.flush();
    expect(v.messages.flatMap((m) => m.events ?? []).filter((e) => e.kind === "button")).toEqual([]);
  });
  it.each(["pointercancel", "lostpointercapture"])("cancels a pending or active fitted drag on %s", (cancel) => {
    vi.useFakeTimers();
    try {
      const v = viewer(false, true, false, true);
      v.send({ type: "control", enabled: true });
      v.send({ type: "mode", mode: "touch" });
      v.flush();
      v.ack();
      const events = () => v.messages.flatMap((m) => m.events ?? []);
      v.pointer("pointerdown", 1, 100, 300);
      v.pointer("pointermove", 1, 150, 300);
      v.pointer(cancel, 1, 150, 300);
      vi.advanceTimersByTime(450);
      v.flush();
      v.ack();
      expect(events().filter((e) => e.kind === "button")).toEqual([]);
      v.pointer("pointerdown", 2, 100, 300);
      v.pointer("pointermove", 2, 160, 300);
      vi.advanceTimersByTime(25);
      v.pointer("pointermove", 2, 180, 300);
      vi.advanceTimersByTime(25);
      v.flush();
      v.ack();
      expect(events().slice(-2)).toEqual([
        { kind: "button", button: 0, down: true, x: 0.25, y: 0.5 },
        { kind: "move", x: 0.45, y: 0.5 },
      ]);
      v.pointer(cancel, 2, 180, 300);
      v.pointer("pointerup", 2, 180, 300);
      vi.advanceTimersByTime(450);
      v.flush();
      expect(events().at(-1)).toEqual({ kind: "release" });
      expect(events().filter((e) => e.kind === "button")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("leaves a zoomed swipe local and preserves long-press dragging after zoom", () => {
    vi.useFakeTimers();
    try {
      const v = viewer(false, true, false, true);
      v.send({ type: "control", enabled: true });
      v.send({ type: "mode", mode: "touch" });
      v.flush();
      v.ack();
      v.pointer("pointerdown", 1, 150, 300);
      v.pointer("pointerdown", 2, 250, 300);
      v.pointer("pointermove", 1, 100, 300);
      v.pointer("pointermove", 2, 300, 300);
      v.frame();
      v.frame(40);
      v.pointer("pointerup", 1, 100, 300);
      v.pointer("pointerup", 2, 300, 300);
      expect(parseFloat(v.elements.image.style.width)).toBeCloseTo(800);
      v.pointer("pointerdown", 3, 100, 300);
      v.frame(90);
      v.pointer("pointermove", 3, 160, 300);
      v.pointer("pointerup", 3, 160, 300);
      v.flush();
      v.ack();
      const events = () => v.messages.flatMap((m) => m.events ?? []).filter((e) => e.kind !== "release");
      expect(events()).toEqual([]);
      v.pointer("pointerdown", 4, 100, 300);
      vi.advanceTimersByTime(401);
      v.pointer("pointermove", 4, 160, 300);
      v.pointer("pointerup", 4, 160, 300);
      v.flush();
      expect(events().map((e) => [e.kind, e.down])).toEqual([
        ["button", true], ["move", undefined], ["button", false],
      ]);
    } finally {
      vi.useRealTimers();
    }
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

describe("mobile keyboard camera", () => {
  function desktop(mode = "touch", native = true, portrait = false) {
    const v = viewer(false, true, native);
    const { stage, image } = v.elements;
    stage.clientWidth = portrait ? 400 : 800;
    stage.clientHeight = portrait ? 800 : 400;
    v.send({ type: "init", epoch: "camera", width: 1920, height: 1080, fillHeight: !portrait });
    v.send({ type: "mode", mode });
    v.send({ type: "control", enabled: true });
    if (native) v.send({ type: "nativeVideo", epoch: "camera", active: true });
    const tick = () => { for (let i = 0; i < 24; i++) v.frame(20); };
    const rect = () => ({
      x: parseFloat(image.style.left), y: parseFloat(image.style.top),
      width: parseFloat(image.style.width), height: parseFloat(image.style.height),
    });
    const tap = (y: number) => {
      v.pointer("pointerdown", 1, stage.clientWidth / 2, y);
      v.pointer("pointerup", 1, stage.clientWidth / 2, y);
      v.flush();
      const input = v.messages.findLast(m => m.fieldTap);
      expect(input?.fieldTap).toBe(true);
      v.ack();
      return input?.events?.at(-1);
    };
    const cursor = (y: number) => v.send({
      type: "nativeCursor", epoch: "camera",
      cursor: { x: 0.5, y, width: 18, height: 18, hotX: 9, hotY: 9, visible: true, png: "iVBORw0KGgo=" },
    });
    const keyboard = (bottom: number, duration = 0, resized = false) => v.send({
      type: "mouseButtons",
      keyboardActive: bottom > 0,
      keyboardOpen: bottom > 0 && !resized,
      bottomInset: resized ? 0 : bottom,
      keyboardMotionMs: duration,
    });
    const resize = (height: number) => { stage.clientHeight = height; v.resize(); tick(); };
    const pinch = (y: number) => {
      v.pointer("pointerdown", 1, 320, y);
      v.pointer("pointerdown", 2, 480, y);
      v.pointer("pointermove", 1, 240, y);
      v.pointer("pointermove", 2, 560, y);
      v.frame();
      v.frame(40);
      v.pointer("pointerup", 1, 240, y);
      v.pointer("pointerup", 2, 560, y);
      tick();
    };
    tick();
    return { v, rect, tap, tick, keyboard, cursor, resize, pinch };
  }
  it.each([true, false])("reveals a fitted tap and maps a second tap through the shifted picture (native=%s)", (native) => {
    const { v, rect, tap, tick, keyboard, cursor } = desktop("touch", native);
    const original = rect();
    tap(320);
    cursor(0.1);
    keyboard(240, 200);
    v.frame(80);
    expect(rect().y).toBeLessThan(0);
    expect(rect().y).toBeGreaterThan(-240);
    tick();
    expect(rect()).toEqual({ ...original, y: -240 });
    if (native) expect(v.messages.findLast(m => m.type === "nativeViewport")).toMatchObject(rect());
    expect(tap(80)).toMatchObject({ x: 0.5, y: 0.8 });
    keyboard(0, 200);
    tick();
    expect(rect()).toEqual(original);
  });
  it.each(["touch", "pointer"])("tracks the clicked field through changing keyboard heights in %s mode", mode => {
    const { rect, keyboard, tap, cursor, tick } = desktop(mode);
    cursor(0.65);
    tap(260);
    cursor(0.1);
    for (const [bottom, expected] of [[80, 0], [200, -160], [240, -180], [200, -160], [0, 0]]) {
      keyboard(bottom);
      tick();
      expect(rect().y).toBeCloseTo(expected);
    }
  });
  it("limits the lift to the bottom of the desktop and leaves an unobscured field alone", () => {
    const { rect, tap, keyboard, tick } = desktop();
    tap(380);
    keyboard(200);
    tick();
    expect(rect().y).toBeCloseTo(-200);
    keyboard(0);
    tick();
    tap(90);
    keyboard(240);
    tick();
    expect(rect().y).toBe(0);
  });
  it("leaves reading room when the field touches the keyboard or the bottom edge", () => {
    for (const y of [160, 398]) {
      const { rect, tap, keyboard } = desktop();
      tap(y);
      keyboard(240);
      expect(rect().y + y).toBeCloseTo(148);
      keyboard(0);
      expect(rect().y).toBe(0);
    }
  });
  it("animates a system resize and reverses smoothly when the keyboard is reopened", () => {
    const { v, rect, tap, tick, keyboard } = desktop();
    tap(320);
    keyboard(240, 200, true);
    v.elements.stage.clientHeight = 160;
    v.resize();
    v.frame(50);
    expect(rect().y).toBeLessThan(0);
    expect(rect().y).toBeGreaterThan(-240);
    tick();
    expect(rect().y).toBe(-240);
    keyboard(0, 200);
    v.frame(60);
    const partial = rect();
    keyboard(240, 200, true);
    expect(rect()).toEqual(partial);
    tick();
    expect(rect().y).toBe(-240);
    expect(rect().height).toBe(400);
  });
  it("preserves the fitted image through rotation and keeps panning available", () => {
    const { v, rect, tap, keyboard, resize, tick } = desktop();
    tap(320);
    keyboard(240);
    v.elements.stage.clientWidth = 400;
    v.send({ type: "viewport", fillHeight: false });
    resize(800);
    keyboard(400, 0, true);
    resize(400);
    expect(rect().height).toBeCloseTo(225);
    expect(rect().y).toBeCloseTo(175);
    v.pointer("pointerdown", 1, 200, 270);
    v.pointer("pointermove", 1, 200, 240);
    v.pointer("pointerup", 1, 200, 240);
    tick();
    expect(rect().y).toBeCloseTo(145);
  });
  it("ignores an old tap and uses the current cursor when opening from the toolbar", () => {
    const { v, rect, tap, keyboard, cursor } = desktop();
    tap(320);
    v.frame(5100);
    cursor(0.2);
    keyboard(240);
    expect(rect().y).toBe(0);
  });
  it("keeps the manual offset when a panned view is reopened from the toolbar mid-dismissal", () => {
    const { v, rect, tap, keyboard, tick } = desktop();
    tap(320);
    keyboard(240);
    tick();
    v.pointer("pointerdown", 1, 400, 110);
    v.pointer("pointermove", 1, 400, 130);
    v.pointer("pointerup", 1, 400, 130);
    tick();
    expect(rect().y).toBeCloseTo(-220);
    keyboard(0, 200);
    v.frame(60);
    expect(rect().y).toBeGreaterThan(-220);
    keyboard(240, 200);
    tick();
    expect(rect().y).toBeCloseTo(-220);
    keyboard(200, 0);
    tick();
    expect(rect().y).toBeCloseTo(-220);
    keyboard(0, 200);
    tick();
    expect(rect().y).toBeCloseTo(20);
  });
  it.each([
    [260, 60, -120],
    [220, -30, -170],
  ])("keeps the manual drag for tap y=%s when reopened mid-dismissal", (tapY, drag, expected) => {
    const { v, rect, tap, keyboard, tick } = desktop();
    tap(tapY);
    keyboard(240);
    tick();
    v.pointer("pointerdown", 1, 400, 110);
    v.pointer("pointermove", 1, 400, 110 + drag);
    v.pointer("pointerup", 1, 400, 110 + drag);
    tick();
    expect(rect().y).toBeCloseTo(expected);
    keyboard(0, 200);
    v.frame(60);
    keyboard(240, 200);
    tick();
    expect(rect().y).toBeCloseTo(expected);
  });
  it("keeps the manual drag for a cursor-revealed view reopened mid-dismissal", () => {
    const { v, rect, cursor, keyboard, tick } = desktop();
    cursor(0.8);
    keyboard(240);
    tick();
    expect(rect().y).toBeCloseTo(-177);
    v.pointer("pointerdown", 1, 400, 110);
    v.pointer("pointermove", 1, 400, 130);
    v.pointer("pointerup", 1, 400, 130);
    tick();
    expect(rect().y).toBeCloseTo(-157);
    keyboard(0, 200);
    v.frame(60);
    keyboard(240, 200);
    tick();
    expect(rect().y).toBeCloseTo(-157);
  });
  it("does not shrink fitted displays when keyboard insets replace the toolbar", () => {
    const { v, rect, tap, tick } = desktop();
    const panel = (keyboardActive: boolean) => v.send({
      type: "mouseButtons", fitToInsets: true, topInset: 20,
      bottomInset: keyboardActive ? 240 : 20, keyboardActive,
    });
    panel(false);
    tick();
    const original = rect();
    tap(320);
    panel(true);
    tick();
    expect(rect().height).toBe(original.height);
    expect(rect().y + 320 - original.y).toBeLessThan(160);
    panel(false);
    tick();
    expect(rect()).toEqual(original);
  });
  it("freezes the scale across system resize, overlay handoff and delayed restoration", () => {
    const { v, rect, tap, keyboard, resize, tick } = desktop("touch", false);
    const original = rect();
    tap(320);
    keyboard(240, 0, true);
    resize(160);
    expect(rect()).toEqual({ ...original, y: -240 });
    keyboard(200);
    expect(rect().y).toBeCloseTo(-240);
    expect(v.messages.findLast(m => m.type === "viewportChanged")).toMatchObject({ height: 400 });
    resize(400);
    expect(rect()).toEqual({ ...original, y: -200 });
    keyboard(240, 0, true);
    resize(160);
    keyboard(0);
    expect(rect().height).toEqual(original.height);
    resize(400);
    tick();
    expect(rect()).toEqual(original);
  });
  it("tracks a partial keyboard slide and cancels it without changing the tap anchor", () => {
    const { v, rect, tap, keyboard, tick } = desktop();
    tap(320);
    keyboard(240, 150);
    tick();
    v.send({ type: "keyboardSlide", fraction: 0.5 });
    expect(rect().y).toBeCloseTo(-120);
    v.send({ type: "keyboardSlide", fraction: 0, settle: true });
    tick();
    expect(rect().y).toBeCloseTo(-240);
    v.send({ type: "keyboardSlide", fraction: 1, settle: true });
    tick();
    expect(rect().y).toBe(0);
    keyboard(0);
    v.send({ type: "keyboardSlide", fraction: 0.5 });
    expect(rect().y).toBe(0);
  });
  it("keeps portrait fit and brings the bottom edge above a tall keyboard", () => {
    const { rect, tap, keyboard, resize } = desktop("touch", true, true);
    const original = rect();
    tap(490);
    keyboard(400, 0, true);
    resize(400);
    expect(rect()).toEqual({ ...original, y: 175 });
    resize(800);
    keyboard(0);
    expect(rect()).toEqual(original);
  });
  it("lets a fitted swipe pan without dragging remotely and removes only the automatic lift", () => {
    const { v, rect, tap, keyboard, tick } = desktop();
    tap(320);
    keyboard(240);
    tick();
    v.messages.length = 0;
    v.pointer("pointerdown", 1, 400, 60);
    v.pointer("pointermove", 1, 400, 110);
    v.pointer("pointerup", 1, 400, 110);
    tick();
    v.flush();
    expect(v.messages.flatMap(m => m.events ?? []).some(e => e.kind === "button")).toBe(false);
    expect(rect().y).toBeCloseTo(-190);
    keyboard(0);
    tick();
    expect(rect().y).toBeCloseTo(50);
  });
  it.each([true, false])("keeps the manual offset when refocusing a visible field after dismissal (native=%s)", native => {
    const { v, rect, tap, keyboard, tick } = desktop("touch", native);
    tap(320);
    keyboard(240);
    tick();
    v.pointer("pointerdown", 1, 400, 110);
    v.pointer("pointermove", 1, 424, 79);
    v.pointer("pointerup", 1, 424, 79);
    tick();
    keyboard(0, 180);
    tick();
    const manual = rect();
    expect(manual.y).toBeCloseTo(-31);
    expect(tap(89)).toMatchObject({ y: 0.3 });
    v.frame(90);
    expect(rect()).toEqual(manual);
    keyboard(240, 180);
    tick();
    expect(rect()).toEqual(manual);
    keyboard(0, 180);
    tick();
    expect(rect()).toEqual(manual);
    tap(289);
    keyboard(240);
    tick();
    expect(rect().y).toBeLessThan(manual.y);
    keyboard(0);
    tick();
    expect(rect()).toEqual(manual);
    v.send({ type: "fit" });
    tick();
    expect(rect().y).toBeCloseTo(0);
  });
  it("undoes keyboard movement after zoom and preserves a pinch made while typing", () => {
    const { rect, tap, pinch, keyboard, tick } = desktop();
    pinch(200);
    const original = rect();
    tap(320);
    keyboard(240);
    tick();
    expect(rect().y).toBeCloseTo(original.y - 240);
    keyboard(0);
    tick();
    expect(rect()).toEqual(original);
    tap(320);
    keyboard(240);
    tick();
    pinch(80);
    const changed = rect();
    expect(changed.height).toBeGreaterThan(original.height);
    keyboard(0);
    tick();
    expect(rect().height).toBe(changed.height);
    expect(rect().y).toBeCloseTo(changed.y + 240);
  });
  it("cancels a partial lift on a quick dismissal and forgets the tap on a display change", () => {
    const { v, rect, tap, keyboard, tick } = desktop();
    tap(320);
    keyboard(240, 200);
    v.frame(50);
    keyboard(0, 120);
    tick();
    expect(rect().y).toBe(0);
    v.send({ type: "displayGeometry", width: 1920, height: 1080, restore: true });
    keyboard(160);
    tick();
    expect(rect().y).toBe(0);
  });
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
  it("limits only the blurred Android backdrop and draws the last update after motion ends", () => {
    vi.useFakeTimers();
    try {
      const v = viewer(true, true, false, true);
      v.send({ type: "init", epoch: "bg", width: 1920, height: 1080, trickleIce: true });
      v.playVideo();
      v.videoFrame();
      v.frame();
      v.frame();
      v.frame();
      expect(v.elements["bg-canvas"]).toMatchObject({ width: 100, height: 150 });
      expect(v.elements.video.style).toMatchObject({ width: "400px", height: "225px" });
      v.bgDraws.length = 0;
      v.send({ type: "control", enabled: true });
      v.send({ type: "mode", mode: "touch" });
      v.pointer("pointerdown", 1, 200, 300);
      v.pointer("pointerup", 1, 200, 300);
      v.frame();
      expect(v.bgDraws).toHaveLength(0);
      for (let i = 0; i < 5; i++) v.videoFrame();
      expect(v.bgDraws).toHaveLength(0);
      vi.advanceTimersByTime(100);
      expect(v.bgDraws).toHaveLength(3);
      expect(v.bgDraws[0][0]).toBe(v.elements.video);
      v.elements.stage.clientWidth = 600;
      v.elements.stage.clientHeight = 400;
      v.send({ type: "viewport", fillHeight: false });
      v.frame();
      expect(v.elements["bg-canvas"]).toMatchObject({ width: 150, height: 100 });
      expect(v.bgDraws).toHaveLength(6);
      v.videoFrame();
      v.send({ type: "stop" });
      v.frame();
      v.bgDraws.length = 0;
      vi.advanceTimersByTime(200);
      expect(v.bgDraws).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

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

  it("accepts only the current lease's screenshot in a protected viewer and preserves ordinary compatibility", () => {
    const v = viewer(true);
    const init = { type: "init", width: 1920, height: 1080 };
    const image = v.elements.image as unknown as { onload: (() => void) | null; src?: string };
    v.send({ ...init, epoch: "ordinary" });
    const legacy = { type: "frame", jpeg: "b2xk" };
    v.send(legacy);
    image.onload!();
    expect(v.messages).toContainEqual({ type: "framePresented", epoch: "ordinary" });
    v.send({ ...init, epoch: "protected", privacyActive: true });
    v.send({ type: "frame", epoch: "protected", jpeg: "bmV3" });
    const loaded = image.onload!;
    v.send({ ...legacy, epoch: "ordinary" });
    v.send(legacy);
    expect(image.onload).toBe(loaded);
    expect(image.src).toBe("data:image/jpeg;base64,bmV3");
    loaded();
    expect(v.messages.filter((m) => m.type === "framePresented" && m.epoch === "protected"))
      .toEqual([{ type: "framePresented", epoch: "protected" }]);
  });

  it("clears the protected screenshot when an ordinary session replaces it directly", () => {
    const v = viewer(true);
    const init = { type: "init", width: 1920, height: 1080, trickleIce: true };
    v.send({ ...init, epoch: "protected", privacyActive: true });
    v.send({ type: "frame", epoch: "protected", jpeg: "QUJD" });
    const remove = vi.spyOn(v.elements.image, "removeAttribute");
    v.send({ ...init, epoch: "ordinary" });
    expect(remove).toHaveBeenCalledWith("src");
    v.send({ type: "frame", epoch: "protected", jpeg: "QUJD" });
    expect(v.elements.image).toHaveProperty("onload", null);
  });

  it("retires pending paints and ignores stale channel and stop events after a protected restart", () => {
    const v = viewer(true);
    const init = { type: "init", width: 1920, height: 1080, privacyActive: true, trickleIce: true };
    const image = v.elements.image as unknown as { onload: (() => void) | null };
    const channel = v.dataChannel as typeof v.dataChannel & { onclose: () => void };
    const closed = () => v.messages.filter((m) => m.type === "channelClosed");
    v.send({ ...init, epoch: "old" });
    v.playVideo();
    v.send({ type: "frame", epoch: "old", jpeg: "QUJD", displayRevision: 1 });
    const stalePaint = image.onload!;
    stalePaint();
    v.frame();
    const staleClose = channel.onclose;
    staleClose();
    expect(closed()).toEqual([{ type: "channelClosed", epoch: "old", attemptId: "1" }]);
    expect(image.onload).toBeNull();
    v.send({ type: "frame", epoch: "old", jpeg: "QUJD" });
    expect(image.onload).toBeNull();
    v.send({ ...init, epoch: "new" });
    v.playVideo();
    v.send({ type: "stop", epoch: "old" });
    stalePaint();
    staleClose();
    v.videoFrame();
    v.frame();
    v.frame();
    expect(v.messages.some((m) => m.type === "framePresented")).toBe(false);
    expect(v.elements.video.style.display).toBe("block");
    expect(closed()).toHaveLength(1);
    channel.onclose();
    expect(closed().at(-1)).toMatchObject({ epoch: "new" });
    expect(v.elements.video.style.display).toBe("none");
  });

  it("confirms only the switched display screenshot that survives until paint", () => {
    const view = landscapeViewer();
    const image = view.elements.image as unknown as { onload: () => void };
    const presented = () => view.messages.filter((message) => message.type === "framePresented");
    view.send({ type: "frame", jpeg: "b2xk", displayRevision: 1 });
    image.onload();
    view.frame();
    view.send({ type: "frame", jpeg: "bmV3", displayRevision: 2 });
    image.onload();
    view.frame();
    expect(presented()).toEqual([]);
    view.frame();
    expect(presented()).toEqual([{ type: "framePresented", epoch: "bg", displayRevision: 2 }]);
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

  it("handles Android standalone touchpad move, tap, right-click, scroll, buttons, and release without hiding web mouse buttons", () => {
    const v = viewer();
    v.elements.stage.clientWidth = 390;
    v.elements.stage.clientHeight = 844;
    v.send({ type: "init", epoch: "pad", width: 1600, height: 900 });
    v.send({ type: "control", enabled: true });
    v.send({
      type: "mouseButtons",
      native: false,
      touchpad: true,
      enabled: true,
      fitToInsets: true,
      topInset: 119,
      bottomInset: 366,
    });
    expect(v.elements["mouse-buttons"].style.display).toBe("block");

    v.send({ type: "nativeTouchpad", phase: "start" });
    v.send({ type: "nativeTouchpad", dx: 39, dy: 0 });
    v.flush();
    v.ack();
    expect(v.messages.flatMap((m) => m.events ?? [])).toContainEqual({
      kind: "move",
      x: 0.6,
      y: 0.5,
    });

    const beforeRightTap = v.messages.flatMap((m) => m.events ?? []).length;
    v.send({ type: "nativeTouchpad", tap: true, button: 2 });
    v.flush();
    v.ack();
    expect(
      v.messages.flatMap((m) => m.events ?? []).slice(beforeRightTap),
    ).toEqual([
      { kind: "button", button: 2, down: true, x: 0.6, y: 0.5 },
      { kind: "button", button: 2, down: false, x: 0.6, y: 0.5 },
    ]);

    const beforeScroll = v.messages.flatMap((m) => m.events ?? []).length;
    v.send({ type: "nativeTouchpad", scrollDx: 0, scrollDy: 40 });
    v.flush();
    v.ack();
    expect(
      v.messages.flatMap((m) => m.events ?? []).slice(beforeScroll),
    ).toEqual([{ kind: "scroll", dx: 0, dy: 40 }]);

    const beforeHold = v.messages.flatMap((m) => m.events ?? []).length;
    v.send({ type: "nativeTouchpad", button: 0, down: true });
    v.ack();
    v.send({ type: "nativeTouchpad", tap: true });
    v.flush();
    expect(
      v.messages.flatMap((m) => m.events ?? []).slice(beforeHold),
    ).toEqual([{ kind: "button", button: 0, down: true, x: 0.6, y: 0.5 }]);

    const beforeDisable = v.messages.flatMap((m) => m.events ?? []).length;
    v.send({ type: "mouseButtons", native: false, touchpad: false, enabled: false });
    v.ack();
    expect(
      v.messages.flatMap((m) => m.events ?? []).slice(beforeDisable),
    ).toEqual([{ kind: "button", button: 0, down: false, x: 0.6, y: 0.5 }]);

    const afterDisable = v.messages.flatMap((m) => m.events ?? []).length;
    v.send({ type: "nativeTouchpad", dx: 20, dy: 10 });
    v.flush();
    expect(v.messages.flatMap((m) => m.events ?? [])).toHaveLength(afterDisable);
  });

  it("keeps screen touch and standalone touchpad gestures independent when used together", () => {
    const v = viewer();
    v.elements.stage.clientWidth = 390;
    v.elements.stage.clientHeight = 844;
    v.send({ type: "init", epoch: "mix", width: 1600, height: 900 });
    v.send({ type: "mode", mode: "touch" });
    v.send({ type: "control", enabled: true });
    v.send({
      type: "mouseButtons",
      native: false,
      touchpad: true,
      enabled: false,
      fitToInsets: true,
      topInset: 119,
      bottomInset: 366,
    });

    v.send({ type: "nativeTouchpad", button: 0, down: true });
    v.ack();
    const afterPadDown = v.messages.flatMap((m) => m.events ?? []).length;
    v.pointer("pointerdown", 1, 195, 250);
    v.pointer("pointerup", 1, 195, 250);
    v.flush();
    expect(
      v.messages.flatMap((m) => m.events ?? []).slice(afterPadDown),
    ).toEqual([]);

    v.send({ type: "nativeTouchpad", button: 0, down: false });
    v.ack();
    const afterPadUp = v.messages.flatMap((m) => m.events ?? []).length;
    v.pointer("pointerdown", 2, 195, 250);
    v.pointer("pointerup", 2, 195, 250);
    v.flush();
    expect(
      v.messages.flatMap((m) => m.events ?? []).slice(afterPadUp),
    ).toEqual([
      { kind: "button", button: 0, down: true, x: 0.5, y: expect.any(Number) },
      { kind: "button", button: 0, down: false, x: 0.5, y: expect.any(Number) },
    ]);
  });

  it.each([0, 2] as const)(
    "consumes an active screen touch when pressing and releasing touchpad button %i so lifting the screen finger adds no extra click",
    (button) => {
      const v = viewer();
      v.elements.stage.clientWidth = 390;
      v.elements.stage.clientHeight = 844;
      v.send({ type: "init", epoch: "consume", width: 1600, height: 900 });
      v.send({ type: "mode", mode: "touch" });
      v.send({ type: "control", enabled: true });
      v.send({
        type: "mouseButtons",
        native: false,
        touchpad: true,
        enabled: false,
        fitToInsets: true,
        topInset: 119,
        bottomInset: 366,
      });

      const before = v.messages.flatMap((m) => m.events ?? []).length;
      v.pointer("pointerdown", 1, 195, 250);
      v.send({ type: "nativeTouchpad", button, down: true });
      v.ack();
      v.send({ type: "nativeTouchpad", button, down: false });
      v.ack();
      v.pointer("pointerup", 1, 195, 250);
      v.flush();

      expect(
        v.messages.flatMap((m) => m.events ?? []).slice(before),
      ).toEqual([
        { kind: "button", button, down: true, x: 0.5, y: 0.5 },
        { kind: "button", button, down: false, x: 0.5, y: 0.5 },
      ]);
    },
  );

  it("marks fieldTap only for stationary left touchpad button clicks and omits it for drags, cancellations, and right clicks", () => {
    const v = viewer();
    v.elements.stage.clientWidth = 390;
    v.elements.stage.clientHeight = 844;
    v.send({ type: "init", epoch: "field", width: 1600, height: 900 });
    v.send({ type: "control", enabled: true });
    v.send({
      type: "mouseButtons",
      native: false,
      touchpad: true,
      enabled: false,
      fitToInsets: true,
      topInset: 119,
      bottomInset: 366,
    });

    const inputMessages = () => v.messages.filter((m) => m.type === "input");

    v.send({ type: "nativeTouchpad", button: 0, down: true });
    v.ack();
    v.send({ type: "nativeTouchpad", button: 0, down: false });
    v.ack();
    expect(inputMessages().at(-1)?.fieldTap).toBe(true);

    v.send({ type: "nativeTouchpad", button: 0, down: true });
    v.ack();
    v.send({ type: "nativeTouchpad", dx: 39, dy: 0 });
    v.flush();
    v.ack();
    v.send({ type: "nativeTouchpad", button: 0, down: false });
    v.ack();
    expect(inputMessages().at(-1)?.fieldTap).toBeUndefined();

    v.send({ type: "nativeTouchpad", button: 0, down: true });
    v.ack();
    v.send({ type: "nativeTouchpad", button: 0, down: false, cancel: true });
    v.ack();
    expect(inputMessages().at(-1)?.fieldTap).toBeUndefined();

    v.send({ type: "nativeTouchpad", button: 2, down: true });
    v.ack();
    v.send({ type: "nativeTouchpad", button: 2, down: false });
    v.ack();
    expect(inputMessages().at(-1)?.fieldTap).toBeUndefined();
  });

  it("keeps the desktop view stable when opening and closing the portrait keyboard from standalone touchpad layout", () => {
    const v = viewer();
    v.elements.stage.clientWidth = 390;
    v.elements.stage.clientHeight = 844;
    v.send({ type: "init", epoch: "kb", width: 1600, height: 900 });
    v.send({ type: "control", enabled: true });
    v.send({
      type: "mouseButtons",
      native: true,
      touchpad: true,
      enabled: false,
      fitToInsets: true,
      topInset: 119,
      bottomInset: 366,
      keyboardActive: false,
    });
    const beforeTop = parseFloat(v.elements.image.style.top);
    const beforeHeight = parseFloat(v.elements.image.style.height);

    v.send({
      type: "mouseButtons",
      native: true,
      touchpad: false,
      enabled: false,
      fitToInsets: false,
      topInset: 119,
      bottomInset: 16,
      portraitKeyboardTopInset: 111,
      keyboardActive: true,
      keyboardMotionMs: 0,
    });
    expect(parseFloat(v.elements.image.style.top)).toBeCloseTo(beforeTop, 1);

    v.elements.stage.clientHeight = 520;
    v.resize();
    const duringTop = parseFloat(v.elements.image.style.top);
    expect(duringTop + beforeHeight).toBeLessThanOrEqual(520 - 16 + 1);

    v.elements.stage.clientHeight = 844;
    v.resize();
    v.send({
      type: "mouseButtons",
      native: true,
      touchpad: true,
      enabled: false,
      fitToInsets: true,
      topInset: 119,
      bottomInset: 366,
      portraitKeyboardTopInset: 0,
      keyboardActive: false,
      keyboardMotionMs: 0,
    });
    expect(parseFloat(v.elements.image.style.top)).toBeCloseTo(beforeTop, 1);
  });

  function standaloneTouchpadTimerViewer() {
    const v = viewer(false, true, false, true);
    v.elements.stage.clientWidth = 390;
    v.elements.stage.clientHeight = 844;
    v.send({ type: "init", epoch: "pad-overlap", width: 1600, height: 900 });
    v.send({ type: "mode", mode: "touch" });
    v.send({ type: "control", enabled: true });
    v.send({
      type: "mouseButtons",
      native: false,
      touchpad: true,
      enabled: false,
      fitToInsets: true,
      topInset: 119,
      bottomInset: 366,
    });
    return v;
  }

  it.each([
    ["two-finger", { type: "nativeTouchpad", tap: true, button: 2 }, 2],
    ["single-finger", { type: "nativeTouchpad", tap: true }, 0],
  ] as const)(
    "consumes an active screen touch when %s touchpad tap fires so neither hold nor release emits an extra click",
    (_label, tapMessage, button) => {
      vi.useFakeTimers();
      try {
        const v = standaloneTouchpadTimerViewer();
        for (const waitForHold of [false, true]) {
          const before = v.messages.flatMap((m) => m.events ?? []).length;
          v.pointer("pointerdown", 1, 195, 250);
          v.send(tapMessage);
          v.ack();
          if (waitForHold) {
            vi.advanceTimersByTime(401);
            v.flush();
            v.ack();
          }
          v.pointer("pointerup", 1, 195, 250);
          v.flush();
          v.ack();
          expect(
            v.messages.flatMap((m) => m.events ?? []).slice(before),
          ).toEqual([
            { kind: "button", button, down: true, x: 0.5, y: 0.5 },
            { kind: "button", button, down: false, x: 0.5, y: 0.5 },
          ]);
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("leaves an active screen gesture intact when a touchpad tap is blocked", () => {
    vi.useFakeTimers();
    try {
      const v = standaloneTouchpadTimerViewer();
      v.send({ type: "nativeTouchpad", phase: "start" });
      v.send({ type: "nativeTouchpad", button: 2, down: true });
      v.ack();
      v.send({ type: "nativeTouchpad", button: 2, down: false });
      v.ack();

      const beforeTap = v.messages.flatMap((m) => m.events ?? []).length;
      v.pointer("pointerdown", 1, 195, 250);
      v.send({ type: "nativeTouchpad", tap: true, button: 2 });
      v.flush();
      v.pointer("pointerup", 1, 195, 250);
      v.flush();
      v.ack();
      expect(
        v.messages.flatMap((m) => m.events ?? []).slice(beforeTap),
      ).toEqual([
        { kind: "button", button: 0, down: true, x: 0.5, y: expect.any(Number) },
        { kind: "button", button: 0, down: false, x: 0.5, y: expect.any(Number) },
      ]);

      const beforeHold = v.messages.flatMap((m) => m.events ?? []).length;
      v.pointer("pointerdown", 2, 195, 250);
      v.send({ type: "nativeTouchpad", tap: true });
      v.flush();
      vi.advanceTimersByTime(401);
      v.flush();
      v.ack();
      v.pointer("pointerup", 2, 195, 250);
      v.flush();
      v.ack();
      expect(
        v.messages.flatMap((m) => m.events ?? []).slice(beforeHold),
      ).toEqual([
        { kind: "button", button: 0, down: true, x: 0.5, y: expect.any(Number) },
        { kind: "button", button: 0, down: false, x: 0.5, y: expect.any(Number) },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("consumes an active screen touch during touchpad movement and scroll without triggering long press or extra click", () => {
    vi.useFakeTimers();
    try {
      const v = standaloneTouchpadTimerViewer();
      let pointerId = 1;

      for (const waitForHold of [false, true]) {
        const beforeMove = v.messages.flatMap((m) => m.events ?? []).length;
        v.pointer("pointerdown", pointerId, 195, 250);
        v.send({ type: "nativeTouchpad", dx: 39, dy: 0 });
        v.flush();
        v.ack();
        if (waitForHold) {
          vi.advanceTimersByTime(401);
          v.flush();
          v.ack();
        }
        v.pointer("pointerup", pointerId++, 195, 250);
        v.flush();
        v.ack();
        expect(
          v.messages.flatMap((m) => m.events ?? []).slice(beforeMove),
        ).toEqual([
          { kind: "move", x: expect.any(Number), y: 0.5 },
        ]);

        const beforeScroll = v.messages.flatMap((m) => m.events ?? []).length;
        v.pointer("pointerdown", pointerId, 195, 250);
        v.send({ type: "nativeTouchpad", scrollDx: 0, scrollDy: 40 });
        v.ack();
        if (waitForHold) {
          vi.advanceTimersByTime(401);
          v.flush();
          v.ack();
        }
        v.pointer("pointerup", pointerId++, 195, 250);
        v.flush();
        v.ack();
        expect(
          v.messages.flatMap((m) => m.events ?? []).slice(beforeScroll),
        ).toEqual([{ kind: "scroll", dx: 0, dy: 40 }]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["left", 0],
    ["right", 2],
    ["wheel", 1],
  ] as const)(
    "consumes an active screen touch when a detail-zero %s mouse control click fires",
    (control, button) => {
      vi.useFakeTimers();
      try {
        const v = viewer(false, true, false, true);
        v.send({ type: "init", epoch: "detail0", width: 1920, height: 1080 });
        v.send({ type: "mode", mode: "touch" });
        v.send({ type: "control", enabled: true });
        v.send({ type: "mouseButtons", native: true, enabled: true });

        let pointerId = 1;
        for (const waitForHold of [false, true]) {
          const before = v.messages.flatMap((m) => m.events ?? []).length;
          v.pointer("pointerdown", pointerId, 200, 300);
          v.send({ type: "nativeMouse", control, event: "click", id: 0, y: 90 });
          v.ack();
          if (waitForHold) {
            vi.advanceTimersByTime(401);
            v.flush();
            v.ack();
          }
          v.pointer("pointerup", pointerId++, 200, 300);
          v.flush();
          v.ack();
          expect(
            v.messages.flatMap((m) => m.events ?? []).slice(before),
          ).toEqual([
            { kind: "button", button, down: true, x: 0.5, y: 0.5 },
            { kind: "button", button, down: false, x: 0.5, y: 0.5 },
          ]);
        }

        v.send({ type: "mouseButtons", native: true, enabled: false });
        const beforeBlocked = v.messages.flatMap((m) => m.events ?? []).length;
        v.pointer("pointerdown", pointerId, 200, 300);
        v.send({ type: "nativeMouse", control, event: "click", id: 0, y: 90 });
        v.pointer("pointerup", pointerId, 200, 300);
        v.flush();
        v.ack();
        expect(
          v.messages.flatMap((m) => m.events ?? []).slice(beforeBlocked),
        ).toEqual([
          { kind: "button", button: 0, down: true, x: 0.5, y: 0.5 },
          { kind: "button", button: 0, down: false, x: 0.5, y: 0.5 },
        ]);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
