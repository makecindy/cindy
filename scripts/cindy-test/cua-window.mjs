import { openCuaGuard } from "./windows.mjs";
import { sharp } from "./engine.mjs";

const keys = new Map([
  ["Space", "space"], ["Tab", "tab"], ["ArrowUp", "up"], ["ArrowDown", "down"],
  ["ArrowLeft", "left"], ["ArrowRight", "right"],
]);

export async function openCuaWindow(id, signal, call, bind = openCuaGuard, delivery = "background", stepKeys) {
  signal.throwIfAborted();
  if (stepKeys !== undefined && (delivery !== "foreground" || !Array.isArray(stepKeys) || !stepKeys.length ||
      !Array.from(stepKeys).every(key => ["A", "D", "W", "S", "M", "B", "Escape", "Tab", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Space"].includes(key))))
    throw Error("WINDOW_INVALID_KEY");
  if (delivery !== "background" && delivery !== "foreground") throw Error("WINDOW_INVALID_ID");
  if (typeof id !== "string" || !/^[1-9]\d{0,18}-[1-9]\d{0,9}-[1-9]\d{0,9}$/.test(id))
    throw Error("WINDOW_INVALID_ID");
  const [window_id, pid, thread] = id.split("-").map(Number);
  if (!Number.isSafeInteger(window_id) || pid > 0xffffffff || thread > 0xffffffff)
    throw Error("WINDOW_INVALID_ID");
  const native = await bind(id);
  let closed = false, ready = false, busy = false, width, height, driverPid;
  function guard() {
    signal.throwIfAborted();
    if (closed) throw Error("WINDOW_CLOSED");
  }
  async function checked(name, args) {
    guard();
    if (busy) throw Error("WINDOW_BUSY");
    busy = true;
    ready = false;
    try {
      const wasFront = await native.check();
      if (name !== "get_window_state" && delivery === "foreground" && wasFront !== true)
        throw Error("WINDOW_FOCUS_CHANGED");
      if (name !== "get_window_state" && native.verifyDriver) {
        await native.verifyDriver(driverPid);
        if ((await native.check()) !== wasFront) throw Error("WINDOW_FOCUS_CHANGED");
      }
      guard();
      let result;
      const confirmFocus = name !== "get_window_state" && delivery === "background"
        ? await native.watchFocus?.() : undefined;
      try {
        guard();
        result = await call(name, { pid, window_id, ...args });
      } catch (error) {
        guard();
        if (error?.code === "USER_INPUT_ACTIVE") throw Error("WINDOW_USER_INPUT_ACTIVE");
        if (error?.code === "STALE_SNAPSHOT") throw Error("WINDOW_STALE_SNAPSHOT");
        if (error?.code === "background_unavailable") throw Error("WINDOW_BACKGROUND_UNAVAILABLE");
        if (error?.code === "foreground_unavailable" || /^foreground_unavailable:/i.test(error?.message ?? ""))
          throw Error("WINDOW_FOREGROUND_UNAVAILABLE");
        if (/^WINDOW_[A-Z_]+$/.test(error?.message)) throw error;
        throw Error("WINDOW_DRIVER_FAILED");
      } finally {
        await confirmFocus?.();
      }
      guard();
      const isFront = await native.check();
      if (wasFront !== isFront) throw Error("WINDOW_FOCUS_CHANGED");
      guard();
      const data = result?.data;
      if (!data || result.ok === false || data.ok === false || data.isError === true ||
          data.effect === "refused") throw Error("WINDOW_DRIVER_FAILED");
      if ((data.pid !== undefined && data.pid !== pid) ||
          (data.window_id !== undefined && data.window_id !== window_id))
        throw Error("WINDOW_LOST");
      if (name !== "get_window_state") {
        if (delivery === "background" && (data.route === "global_input" || data.delivery?.route === "global_input" ||
            data.delivery_mode === "unknown" || data.delivery?.mode === "unknown"))
          throw Error("WINDOW_BACKGROUND_UNAVAILABLE");
        if ((data.delivery_mode && data.delivery_mode !== delivery) ||
            (data.delivery?.mode && data.delivery.mode !== delivery)) throw Error("WINDOW_FOCUS_CHANGED");
        return;
      }
      if (data.pid !== pid || data.window_id !== window_id) throw Error("WINDOW_FRAME_IDENTITY");
      if (native.verifyDriver) {
        if (!Number.isSafeInteger(result.driverPid) || result.driverPid < 1 ||
            (driverPid !== undefined && driverPid !== result.driverPid)) throw Error("WINDOW_DRIVER_IDENTITY");
        if (driverPid === undefined) {
          await native.verifyDriver(result.driverPid);
          guard();
          driverPid = result.driverPid;
        }
      }
      if (!Buffer.isBuffer(result.image) || !result.image.length) throw Error("WINDOW_INVALID_FRAME");
      const size = await sharp(result.image, { limitInputPixels: 16000000 }).metadata()
        .catch(() => { throw Error("WINDOW_INVALID_FRAME"); });
      guard();
      if (!["png", "jpeg"].includes(size.format) || !size.width || !size.height)
        throw Error("WINDOW_INVALID_FRAME");
      if (size.width !== data.screenshot_width || size.height !== data.screenshot_height)
        throw Error("WINDOW_FRAME_SIZE");
      if (width && (size.width !== width || size.height !== height)) throw Error("WINDOW_RESIZED");
      width = size.width;
      height = size.height;
      ready = true;
      return result.image;
    } finally {
      busy = false;
    }
  }
  return {
    delivery,
    stepKeys,
    supportsTab: true,
    inputContext() {
      if (!ready || closed || !driverPid) return undefined;
      return { delivery, boundWindow: true, driverPermissionChecked: true };
    },
    capture: () => checked("get_window_state", { capture_mode: "vision", include_screenshot: true }),
    async click(x, y, holdMs) {
      guard();
      if (stepKeys) throw Error("WINDOW_INVALID_POINT");
      if (!ready || !Number.isInteger(x) || !Number.isInteger(y) ||
        x < 0 || y < 0 || x >= width || y >= height) throw Error("WINDOW_INVALID_POINT");
      if (holdMs !== undefined && (!Number.isInteger(holdMs) ||
          holdMs < 50 || holdMs > 500)) throw Error("WINDOW_INVALID_POINT");
      await checked("click", { delivery_mode: delivery, x, y, ...(holdMs === undefined ? {} : {holdMs}) });
    },
    async key(key) {
      guard();
      if (stepKeys) {
        if (!ready || !stepKeys.includes(key)) throw Error("WINDOW_INVALID_KEY");
        await checked("press_key", { delivery_mode: delivery, key: keys.get(key) ?? key.toLowerCase() });
        return;
      }
      if (ready && delivery === "foreground" && key === "Escape") {
        await checked("press_key", { delivery_mode: delivery, key: "escape" });
        return;
      }
      if (!ready || !keys.has(key)) throw Error("WINDOW_INVALID_KEY");
      await checked("press_key", { delivery_mode: delivery, key: keys.get(key) });
    },
    async close() {
      if (closed) return;
      closed = true;
      await native.close();
    },
  };
}
