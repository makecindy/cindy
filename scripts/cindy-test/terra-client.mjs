import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { LocalAgentClient } from "../examples/local-agent-client.mjs";

const hash = (parts) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

const frameTool = {
  name: "request_frame",
  description: "Request the latest read-only screenshot once, only when explicitly instructed.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
};

const stepTool = {
  name: "submit_step",
  description: "Propose one reversible click on the latest test frame. Wait for its updated image before the next step. Return done or stop as final JSON only.",
  parameters: {
    type: "object", additionalProperties: false,
    required: ["action", "x", "y", "label", "observation", "risk", "frameId"],
    properties: {
      action: { type: "string", enum: ["click"] },
      x: { type: "integer", minimum: 0 },
      y: { type: "integer", minimum: 0 },
      label: { type: "string", minLength: 1, maxLength: 1000 },
      observation: { type: "string", minLength: 1, maxLength: 1000 },
      risk: { type: "string", enum: ["routine"] },
      frameId: { type: "string", pattern: "^[0-9]{8}$" },
    },
  },
};

function keyboardTool(stepKeys) {
  const allowed = ["W", "A", "S", "D", "Tab", "M", "B", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Space"];
  if (!Array.isArray(stepKeys) || !stepKeys.length || stepKeys.length > allowed.length ||
      new Set(stepKeys).size !== stepKeys.length || !Array.from(stepKeys).every(key => allowed.includes(key)))
    throw Error("TERRA_INVALID_KEYS");
  const { label, observation, risk, frameId } = stepTool.parameters.properties;
  return {
    name: "submit_step",
    description: "Propose one allowed key press on the current frame. Wait for the updated image before proposing another. Return done or stop as final JSON only.",
    parameters: {
      type: "object", additionalProperties: false,
      required: ["action", "key", "label", "observation", "risk", "frameId"],
      properties: {
        action: { type: "string", enum: ["key"] },
        key: { type: "string", enum: [...stepKeys] },
        label, observation, risk, frameId,
      },
    },
  };
}

const gamepadTool = {
  name: "submit_step",
  description: "Propose one short left stick movement. Signed percentages: x right, y forward. Wait for the updated frame. Return done or stop as final JSON only.",
  parameters: {
    type: "object", additionalProperties: false,
    required: ["action", "x", "y", "ms", "label", "observation", "risk", "frameId"],
    properties: {
      ...stepTool.parameters.properties,
      action: { type: "string", enum: ["move"] },
      x: { type: "integer", minimum: -100, maximum: 100 },
      y: { type: "integer", minimum: -100, maximum: 100 },
      ms: { type: "integer", minimum: 100, maximum: 1800 },
    },
  },
};

const coordinate = { type: "integer", minimum: 0, maximum: 1000 };
const { label, observation, risk, frameId } = stepTool.parameters.properties;
const targetTool = {
  name: "submit_step",
  description: "仅首帧可标注一次安全直达的静态目标和角色脚底中心。按主图宽高的千分比标注，排除底部校验条。下张图只读验收。",
  parameters: {
    type: "object", additionalProperties: false,
    required: ["action", "left", "top", "right", "bottom", "footX", "footY", "label", "observation", "risk", "frameId"],
    properties: {
      action: { type: "string", enum: ["target"] },
      left: coordinate, top: coordinate, right: coordinate, bottom: coordinate,
      footX: coordinate, footY: coordinate, label, observation, risk, frameId,
    },
  },
};

function validStep(args, tool) {
  const { required: keys, properties } = tool.parameters;
  return Object.keys(args).length === keys.length && keys.every(key => Object.hasOwn(args, key)) &&
    args.action === properties.action.enum[0] && args.risk === "routine" &&
    (tool === targetTool ? [args.left, args.top, args.right, args.bottom, args.footX, args.footY]
      .every(n => Number.isInteger(n) && n >= 0 && n <= 1000) && args.left < args.right && args.top < args.bottom
      : tool === gamepadTool ? [args.x, args.y].every(n => Number.isInteger(n) && Math.abs(n) <= 100) &&
      (args.x !== 0 || args.y !== 0) && Number.isInteger(args.ms) && args.ms >= 100 && args.ms <= 1800
      : properties.key ? properties.key.enum.includes(args.key)
      : [args.x, args.y].every(n => Number.isSafeInteger(n) && n >= 0)) &&
    typeof args.frameId === "string" && /^\d{8}$/.test(args.frameId) &&
    ["label", "observation"].every(key => typeof args[key] === "string" &&
      args[key].trim() && args[key].length <= properties[key].maxLength);
}

async function awaitFrame(callback, signal) {
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    await Promise.race([cancelled.promise, Promise.resolve().then(callback)]);
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function sharedTerra(models, share, owner) {
  const provider = "remote:" + hash([share, "openai"]);
  const id = hash([provider, "codex", "gpt-6.1-terra"]);
  const matches = models.filter((m) => m.id === id && m.provider === provider &&
    m.engine === "codex" && m.model === "gpt-6.1-terra");
  if (matches.length !== 1) throw Error("TERRA_SHARE_UNAVAILABLE");
  const [model] = matches;
  if (owner && !model.providerLabel?.includes(owner)) throw Error("TERRA_OWNER_MISMATCH");
  if (model.images !== true) throw Error("TERRA_IMAGES_UNAVAILABLE");
  return model;
}

function parts(text, image) {
  if (typeof text !== "string" || !text.trim() || !Buffer.isBuffer(image) ||
    image.length < 4 || image.length > 8 * 1024 * 1024) throw Error("TERRA_INVALID_INPUT");
  const mimeType = image.readUInt16BE() === 0xffd8 ? "image/jpeg" :
    image.readUInt32BE() === 0x89504e47 ? "image/png" : undefined;
  if (!mimeType) throw Error("TERRA_INVALID_IMAGE");
  return [
    { type: "text", text },
    { type: "image", mimeType, data: image.toString("base64") },
  ];
}

export async function openTerraClient({
  discovery, share, owner, signal = new AbortController().signal, cwd = process.cwd(),
  frameRequests = false, stepRequests = false, stepKeys, gamepad = false, tracking = false, onPhase = () => {},
}) {
  signal.throwIfAborted();
  if ((frameRequests && stepRequests) || typeof gamepad !== "boolean" ||
      typeof tracking !== "boolean" || (tracking && !gamepad) ||
      (gamepad && (stepRequests !== true || stepKeys !== undefined))) throw Error("TERRA_TOOL_CONFLICT");
  if (stepKeys !== undefined && stepRequests !== true) throw Error("TERRA_TOOL_CONFLICT");
  const tool = tracking ? targetTool : gamepad ? gamepadTool : stepRequests === true ? (stepKeys === undefined ? stepTool : keyboardTool(stepKeys))
    : frameRequests === true ? frameTool : undefined;
  if (typeof share !== "string" || !/^share:[a-zA-Z0-9_-]{1,120}$/.test(share))
    throw Error("TERRA_SHARE_REQUIRED");
  if (!discovery && !process.env.XDT_USER_DATA_DIR) throw Error("TERRA_DISCOVERY_REQUIRED");
  const client = await LocalAgentClient.discover(
    discovery ?? path.join(process.env.XDT_USER_DATA_DIR, "local-agent", "discovery.json"),
    { id: "dev.cindy.cindytest.terra", name: "CindyTest Terra benchmark", version: "1.0" },
  );
  let sessionId = randomUUID();
  const seenCalls = new Set();
  const shutdown = new AbortController();
  const lifetime = AbortSignal.any([signal, shutdown.signal]);
  const metrics = { turns: 0, steers: 0, usage: null };
  if (gamepad) metrics.frames = [];
  let latest;
  function markFrame(image) {
    if (!gamepad) return;
    latest = { bytes: image.length, transferMs: 0, replyMs: 0, waitMs: 0 };
    metrics.frames.push(latest);
    return performance.now();
  }
  let waiting;
  function accepted(at) {
    if (latest) {
      waiting = performance.now();
      latest.transferMs = Math.round(waiting - at);
    }
  }
  function responded() {
    if (latest && waiting !== undefined) {
      latest.waitMs = Math.round(performance.now() - waiting);
      waiting = undefined;
    }
  }
  let opened = false, closing, active, cursor = 0;
  let pinned;
  async function verifyRoute(cancel) {
    const { models } = await client.request("models", {}, { signal: cancel });
    cancel.throwIfAborted();
    const model = sharedTerra(models, share, owner);
    const effort = (!gamepad || tracking) && model.efforts.includes("low") ? "low" : undefined;
    if (pinned && (model.id !== pinned.id || effort !== pinned.effort)) throw Error("TERRA_SESSION_MISMATCH");
    pinned = { id: model.id, effort };
    return pinned;
  }
  function close() {
    if (closing) return closing;
    signal.removeEventListener("abort", onAbort);
    shutdown.abort();
    closing = (async () => {
      try {
        if (opened) await client.request("session/close", { sessionId });
      } finally {
        await client.disconnect();
      }
    })();
    return closing;
  }
  function onAbort() {
    void close().catch(() => {});
  }
  try {
    await client.connect({ signal });
    onPhase('connected');
    const { id, effort } = await verifyRoute(signal);
    onPhase('resolved');
    const opening = performance.now();
    let result;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      if (tracking) metrics.openAttempts = attempt + 1;
      try {
        result = await client.request("session/open", {
          sessionId, cwd: path.resolve(cwd), model: id, ephemeral: true,
          toolPolicy: "client-only", tools: tool ? [tool] : [],
          ...(effort ? { effort } : {}),
        }, { signal });
        break;
      } catch (error) {
        signal.throwIfAborted();
        const wait = [2000, 5000, 12000, 20000][attempt];
        if (!tracking || wait === undefined || !["REMOTE_AGENT_BUSY", "LOCAL_AGENT_FAILED", "BUSY"].includes(error?.code)) throw error;
        onPhase("retrying");
        await delay(wait + Math.floor(Math.random() * 400), undefined, { signal });
        await verifyRoute(signal);
        sessionId = randomUUID();
      }
    }
    if (result.sessionId !== sessionId || result.resumed !== false)
      throw Error("TERRA_SESSION_MISMATCH");
    opened = true;
    if (tracking) {
      metrics.openMs = Math.round(performance.now() - opening);
      metrics.effort = effort ?? "default";
    }
    signal.throwIfAborted();
    signal.addEventListener("abort", onAbort, { once: true });
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }

  async function steer(text, image, cancel = lifetime) {
    const current = active;
    if (!current?.sent) throw Error("TERRA_NOT_RUNNING");
    if (current.frame) {
      if (current.frame !== "requested") {
        current.frame = "failed";
        throw Error("TERRA_UNEXPECTED_STEER");
      }
      current.frame = "sending";
    }
    const signal = AbortSignal.any([lifetime, current.signal, cancel]);
    signal.throwIfAborted();
    const at = markFrame(image);
    await client.request("steer", { sessionId, parts: parts(text, image) }, { signal });
    accepted(at);
    signal.throwIfAborted();
    if (current.frame === "sending") current.frame = "delivered";
    metrics.steers++;
  }

  async function invoke(text, image, cancel = lifetime, onSent, onEnd, onFrameRequest) {
    if (active) throw Error("TERRA_BUSY");
    if (onFrameRequest !== undefined && (!tool || typeof onFrameRequest !== "function"))
      throw Error("TERRA_TOOL_UNAVAILABLE");
    const signal = AbortSignal.any([lifetime, cancel, AbortSignal.timeout(gamepad ? 600_000 : 90_000)]);
    signal.throwIfAborted();
    const input = parts(text, image);
    const steps = stepRequests === true && !!onFrameRequest;
    const seenFrames = new Set();
    active = { signal, sent: false, frame: onFrameRequest ? "waiting" : undefined };
    try {
      if (tracking && metrics.turns > 0) await verifyRoute(signal);
      const at = markFrame(image);
      await client.request("send", { sessionId, parts: input }, { signal });
      accepted(at);
      metrics.turns++;
      active.sent = true;
      onSent?.();
      let reply = "";
      for (;;) {
        signal.throwIfAborted();
        const batch = await client.request("events", { sessionId, cursor }, { signal });
        for (const { event, seq } of batch.events) {
          signal.throwIfAborted();
          if (seq !== cursor + 1) throw Error("TERRA_EVENT_GAP");
          cursor = seq;
          if (event.type === "text" && typeof event.data === "string") {
            reply += event.data;
            if (reply.length > 8192) throw Error("TERRA_REPLY_TOO_LARGE");
          } else if (event.type === "usage") {
            const keys = ["input", "cached", "output"];
            if (keys.every(k => Number.isSafeInteger(event.data?.[k]) && event.data[k] >= 0)) {
              metrics.usage ??= { input: 0, cached: 0, output: 0 };
              for (const key of keys) metrics.usage[key] += event.data[key];
            }
          } else if (event.type === "host_tool") {
            responded();
            const call = event.data;
            const args = call?.arguments;
            if ((tracking && seenFrames.size > 0) || active.frame !== "waiting" || call?.name !== tool?.name ||
              typeof call.id !== "string" || !call.id.trim() || seenCalls.has(call.id) || !args ||
              typeof args !== "object" || Array.isArray(args) ||
              (steps ? !validStep(args, tool) || seenFrames.has(args.frameId) : Object.keys(args).length))
              throw Error("TERRA_TOOL_UNAVAILABLE");
            seenCalls.add(call.id);
            if (steps) seenFrames.add(args.frameId);
            active.frame = "requested";
            await awaitFrame(steps ? () => onFrameRequest(args) : onFrameRequest, signal);
            if (active.frame !== "delivered") throw Error("TERRA_FRAME_NOT_DELIVERED");
            const started = performance.now();
            await client.request("tool/reply", {
              sessionId, callId: call.id, text: "Updated screenshot delivered.", isError: false,
            }, { signal });
            if (latest) {
              waiting = performance.now();
              latest.replyMs = Math.round(waiting - started);
            }
            if (steps) reply = "";
            active.frame = steps ? "waiting" : "confirmed";
          } else if (event.type === "turn_end") {
            responded();
            active.sent = false;
            onEnd?.();
            signal.throwIfAborted();
            if (onFrameRequest && active.frame !== (steps ? "waiting" : "confirmed"))
              throw Error("TERRA_FRAME_REQUIRED");
            if (event.data?.status !== "completed" || !reply.trim())
              throw Error("TERRA_TURN_FAILED");
            if (steps) {
              let action;
              try { action = JSON.parse(reply)?.action; }
              catch { throw Error("TERRA_INVALID_FINAL"); }
              if (!["done", "stop"].includes(action)) throw Error("TERRA_INVALID_FINAL");
            }
            return reply.trim();
          } else if (event.type === "tool_started") {
            throw Error("TERRA_TOOL_UNAVAILABLE");
          }
        }
        if (batch.cursor !== cursor) throw Error("TERRA_EVENT_GAP");
      }
    } catch (error) {
      await close().catch(() => {});
      throw error;
    } finally {
      active = undefined;
    }
  }
  return { invoke, steer, close, metrics };
}
