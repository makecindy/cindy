import { testTarget } from "./server.mjs";
import { attachTerra } from "./terra-benchmark.mjs";
import { openTerraClient } from "./terra-client.mjs";
import { listWindows, openCuaGuard } from "./windows.mjs";

export async function runWindowCase(request, {
  signal, directory, runtime, feed, sampleWindow, createStepSession, onEvent = () => {},
  windows = listWindows, openGuard = openCuaGuard, connect = openTerraClient, execute = testTarget,
}) {
  const { item, windowId, share, owner, foreground } = request;
  const input = item?.input;
  const background = request.background === true;
  const delivery = background ? "background" : "foreground";
  const fast = request.continuous === true;
  const serial = request.serial === true;
  const gamepad = input?.control === "gamepad";
  const tracking = input?.tracking === true;
  if (input?.tracking !== undefined && (!gamepad || !tracking)) throw Error("INVALID_WINDOW_CASE");
  if (input?.control !== undefined && (!gamepad || !fast || foreground !== true || background || serial ||
      request.keyOnly !== undefined || request.keySequence !== undefined || request.sceneClicks || request.motionReview ||
      input.replay || input.decision)) throw Error("INVALID_WINDOW_CASE");
  const tabOnly = request.keyOnly === "Tab";
  const sequence = request.keySequence;
  if (sequence !== undefined && (request.keyOnly !== undefined || foreground !== true || (!serial && !fast) ||
      !Array.isArray(sequence) || sequence.length === 0 || sequence.length > 6 || sequence.length !== input?.count ||
      !Array.from(sequence).every(key => ["A", "D", "W", "S", "M", "B", "Tab", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Space"].includes(key))))
    throw Error("INVALID_WINDOW_CASE");
  if ((request.keyOnly !== undefined && (!tabOnly || foreground !== true || !serial)) ||
      (fast && serial) || (foreground === true) === background || input?.target !== "window" || !input.windowTitle ||
      !input.rules || !input.goal || !Number.isSafeInteger(input.count) ||
      input.count < 1 || input.count > 100 || !owner || !share ||
      !/^[1-9]\d{0,18}-[1-9]\d{0,9}-[1-9]\d{0,9}$/.test(windowId))
    throw Error("INVALID_WINDOW_CASE");
  const keyPlan = sequence?.slice() ?? (tabOnly ? Array(input.count).fill("Tab") : undefined);
  const stepKeys = keyPlan && [...new Set(keyPlan)];
  let dispatched = 0;
  const sceneClicks = request.sceneClicks === true;
  if (sceneClicks && (foreground !== true || keyPlan || (!serial && !fast))) throw Error("INVALID_WINDOW_CASE");
  const motionReview = request.motionReview === true;
  if (motionReview && (!sceneClicks || input.count !== 1)) throw Error("INVALID_WINDOW_CASE");
  const verify = async () => {
    signal.throwIfAborted();
    const matches = (await windows()).filter(w => w.title === input.windowTitle);
    if (matches.length !== 1 || matches[0].id !== windowId) throw Error("WINDOW_LOST");
  };
  await verify();
  const guard = await openGuard(windowId);
  let client, driver, session, closed = false;
  const current = () => !closed && !signal.aborted;
  try {
    onEvent({ stage: "pairing" });
    client = await connect({ share, owner, signal, cwd: directory, frameRequests: !fast && !serial, stepRequests: fast,
      ...(fast && stepKeys ? { stepKeys } : {}), ...(gamepad ? { gamepad, ...(tracking ? { tracking } : {}), onPhase: stage => onEvent({ stage }) } : {}) });
    await verify();
    if (await guard.check() !== !background) throw Error("WINDOW_FOCUS_CHANGED");
    if (gamepad) {
      session = createStepSession({
        start: (text, image, cancel, proposal) => client.invoke(text, image, cancel, undefined, undefined, proposal),
        steer: client.steer,
      }, signal, feed.metrics, undefined, undefined, true, tracking);
      onEvent({ stage: "bound", model: "gpt-6.1-terra", caseId: item.id, control: "gamepad" });
      return await execute({
        target: "window", control: "gamepad", ...(tracking ? { tracking } : {}), id: windowId, goal: input.goal, rules: input.rules,
        count: input.count, execution: { model: "gpt-6.1-terra" },
      }, signal, {
        directory, onEvent, foreground: {}, terra: feed.metrics,
        ...(tracking && typeof client.signalSkydive === "function"
          ? { signalSkydive: client.signalSkydive.bind(client) } : {}),
        async invoke(role, prompt, image, cancel) {
          if (role !== "execution" || !current() || !await guard.check()) throw Error("WINDOW_FOCUS_CHANGED");
          return session.invoke(prompt, image, cancel);
        },
      });
    }
    driver = await runtime.openCindyTestDriver(windowId, signal, current, delivery);
    if (!driver) throw Error(background ? "WINDOW_BACKGROUND_UNAVAILABLE" : "WINDOW_FOREGROUND_UNAVAILABLE");
    if (fast) session = createStepSession({
      start: (text, image, cancel, proposal) => client.invoke(text, image, cancel, undefined, undefined, proposal),
      steer: client.steer,
    }, signal, feed.metrics, undefined, stepKeys);
    const infer = session?.invoke ?? attachTerra(client, feed);
    const invoke = async (role, prompt, image, cancel, previous, observe) => {
      if (role !== "execution" || (!serial && !fast && !observe) || !current()) throw Error("INVALID_WINDOW_TURN");
      if (await guard.check() !== !background) throw Error("WINDOW_FOCUS_CHANGED");
      if (stepKeys) prompt = '逐帧检查安全前提，每步只允许按一个键。顺序为 ' + keyPlan.join("、") +
        '。按键提议格式为 {"action":"key","key":"' + (keyPlan[dispatched] ?? stepKeys[0]) +
        '","risk":"routine","label":"目标","observation":"画面证据"}。禁止点击或组合键。只读验收时仅返回 done 或 stop。' + prompt;
      if (sceneClicks) prompt = "仅使用画面中的可见按钮，每次仅点击一次，不用键盘或局部放大。窗口标题栏不能点击，定位在按钮中心且 y 必须大于40。验收时只返回 done 或 stop。" + prompt;
      const raw = serial ? await client.invoke(prompt, image, cancel) : await infer(prompt, image, cancel, observe);
      const a = JSON.parse(raw);
      if (![keyPlan ? "key" : "click", "stop", "done"].includes(a?.action) ||
          (a.action === "key" && (a.risk !== "routine" || !keyPlan[dispatched] || a.key !== keyPlan[dispatched] ||
            Object.keys(a).length !== 5 || !["label", "observation"].every(k => typeof a[k] === "string" && a[k].trim()))) ||
          (a.action === "click" && (a.risk !== "routine" || !Number.isInteger(a.y) || a.y <= 40)))
        throw Error("INVALID_WINDOW_ACTION");
      return raw;
    };
    const cua = async (name, args) => {
      if (!current() || !["get_window_state", keyPlan ? "press_key" : "click"].includes(name))
        throw Error("INVALID_WINDOW_ACTION");
      if (name !== "get_window_state") {
        if (args.delivery_mode !== delivery || (keyPlan
          ? !keyPlan[dispatched] || args.key !== keyPlan[dispatched].replace(/^Arrow/, "").toLowerCase() || Object.keys(args).length !== 4 || args.window_id !== Number(windowId.split("-")[0]) ||
            args.pid !== Number(windowId.split("-")[1])
          : args.holdMs !== (background ? undefined : 180)))
          throw Error("INVALID_WINDOW_ACTION");
        if (await guard.check() !== !background) throw Error("WINDOW_FOCUS_CHANGED");
      }
      const response = await driver.call(name, args);
      if (name !== "get_window_state") {
        const data = response?.data;
        const label = value => /^[a-z_]{1,40}$/.test(value ?? "") ? value : undefined;
        onEvent({ stage: "input", delivery, ...(keyPlan ? { key: keyPlan[dispatched++] } : { holdMs: args.holdMs }), front: await guard.check(),
          mode: label(data?.delivery?.mode), route: label(data?.route ?? data?.delivery?.route),
          reported: label(data?.delivery_mode), effect: label(data?.effect) });
      }
      return response;
    };
    onEvent({ stage: "bound", model: "gpt-6.1-terra", caseId: item.id });
    return await execute({
      target: "window", id: windowId, goal: input.goal, rules: input.rules,
      count: input.count, execution: { model: "gpt-6.1-terra" },
    }, signal, {
      directory, invoke, cua, ...(background ? {} : { foreground: sequence ? { stepKeys } : tabOnly ? { keyOnly: "Tab" } : { holdMs: 180, ...(sceneClicks ? { sceneClicks } : {}), ...(motionReview ? { motionReview } : {}) } }), sampleWindow,
      serial, pushFrame: fast || serial ? undefined : feed.pushFrame, terra: serial ? undefined : feed.metrics,
    });
  } finally {
    closed = true;
    session?.close();
    if (client?.metrics) onEvent({ stage: "usage", ...client.metrics });
    try {
      await driver?.close();
    } finally {
      try { await guard.close(); } finally { await client?.close(); }
    }
  }
}
