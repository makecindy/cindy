import { sharp } from "./engine.mjs";

const fields = {
  click: ["x", "y"],
  drag: ["x", "y", "toX", "toY"],
  scroll: ["x", "y", "deltaY"],
  key: ["key"],
};
export function capabilities(env) {
  return Object.keys(fields).filter((k) => typeof env[k] === "function");
}
export function normalize(input, env, width, height, replay = false) {
  const action =
    replay && !Object.hasOwn(input, "action") ? "click" : input.action;
  if (!capabilities(env).includes(action)) return null;
  const names = [...fields[action]];
  if (action === "key" && Object.hasOwn(input, "watch")) names.push("watch");
  if (!replay && Object.keys(input).length !== names.length + 3) return null;
  if (!names.every((k) => Object.hasOwn(input, k))) return null;
  const point = (x, y) =>
    Number.isInteger(x) &&
    Number.isInteger(y) &&
    x >= 0 &&
    y >= 0 &&
    x < width &&
    y < height;
  if (action === "key") {
    if (env.stepKeys) {
      if (env.delivery !== "foreground" || replay || names.includes("watch") ||
          !env.stepKeys.includes(input.key)) return null;
      return { action, key: input.key };
    }
    if (
      !(env.supportsTab && input.key === "Tab") &&
      !["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(
        input.key,
      )
    )
      return null;
    if (names.includes("watch")) {
      const w = input.watch;
      if (
        !w ||
        Object.keys(w).length !== 6 ||
        !["left", "top", "width", "height", "below", "pixels"].every((k) =>
          Number.isInteger(w[k]),
        ) ||
        !point(w.left, w.top) ||
        w.width < 1 ||
        w.height < 1 ||
        w.left + w.width > width ||
        w.top + w.height > height ||
        w.below < 1 ||
        w.below > 255 ||
        w.pixels < 1 ||
        w.pixels > w.width * w.height ||
        !env.subscribe
      )
        return null;
    }
  } else if (!point(input.x, input.y)) return null;
  if (action === "drag" && !point(input.toX, input.toY)) return null;
  if (
    action === "scroll" &&
    (!Number.isInteger(input.deltaY) ||
      !input.deltaY ||
      Math.abs(input.deltaY) > 800)
  )
    return null;
  return { action, ...Object.fromEntries(names.map((k) => [k, input[k]])) };
}

export async function dispatch(env, p) {
  switch (p.action) {
    case "key":
      return env.key(p.key);
    case "drag":
      return env.drag(p.x, p.y, p.toX, p.toY);
    case "scroll":
      return env.scroll(p.x, p.y, p.deltaY);
    case "click":
    case undefined:
      return env.click(p.x, p.y);
    default:
      throw Error("INVALID_ACTION");
  }
}

export async function triggered(frame, watch) {
  const { left, top, width, height, below, pixels } = watch;
  const data = await sharp(frame, { limitInputPixels: 16000000 })
    .extract({ left, top, width, height })
    .removeAlpha()
    .greyscale()
    .raw()
    .toBuffer();
  let hits = 0;
  for (const value of data) if (value < below && ++hits >= pixels) return true;
  return false;
}

export async function waitForTrigger(live, env, watch, signal) {
  let since = performance.now();
  const end = since + 8000;
  while (performance.now() < end) {
    const frame = await live.next(since, 60);
    since = performance.now();
    signal.throwIfAborted();
    if (await triggered(frame, watch)) {
      const current = await env.fresh();
      if ((await triggered(current, watch)) && performance.now() < end)
        return current;
    }
  }
  return null;
}
