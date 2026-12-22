import { performance } from "node:perf_hooks";
import { sharp, run, validate } from "./engine.mjs";
import { videoWindow } from "./realtime.mjs";

export function attachTerra(client, feed) {
  return async (prompt, frame, signal, observe, onStart) => {
    const turn = await feed.begin(
      frame, signal, (text, jpeg) => client.steer(text, jpeg, signal), observe, "requested",
    );
    try {
      const answer = await client.invoke(
        prompt.replace("额外字段或工具调用", "无关字段或其他工具调用") + "\n" + turn.instruction, frame, signal,
        () => { turn.start(); onStart?.(); }, turn.seal, turn.refresh,
      );
      return await turn.finish(answer);
    } finally {
      turn.seal();
    }
  };
}

export async function probeTerra(client, feed, signal) {
  const [first, updated] = await Promise.all(["#2463eb", "#ef9520"].map(background =>
    sharp({ create: { width: 600, height: 320, channels: 3, background } }).png().toBuffer()));
  let observed = false;
  const result = await attachTerra(client, feed)(
    '只做读图校验，严禁操作。只返回 JSON，action 填 done，color 填最新图片主色的英文小写名，frameId 按要求填写。', first,
    signal, frame => { observed = frame.equals(updated); }, () => feed.pushFrame(updated),
  );
  const answer = JSON.parse(result);
  if (!observed || answer.action !== "done" || answer.color !== "orange")
    throw Error("TERRA_PROBE_UNCONFIRMED");
  return { ...feed.metrics };
}

export async function runTerraTrial({
  arm, client, feed, input, openWindow, openSampler, signal, save, checkProposal,
}) {
  if (!["cindy", "cua"].includes(arm)) throw Error("BAD_ARM");
  const streamed = arm === "cindy";
  const options = validate(input, true);
  if (options.target !== "window" || options.reviewMode !== "visual" ||
      input.execution?.model !== "gpt-6.1-terra" || input.replay || input.baseline)
    throw Error("BAD_TRIAL");
  const start = performance.now();
  let env, sampler, captures = 0, clicks = 0;
  try {
    const raw = await openWindow();
    env = raw;
    const capture = async () => { captures++; return raw.capture(); };
    const click = async (x, y) => {
      signal.throwIfAborted();
      if (clicks >= options.count) throw Error("CLICK_LIMIT");
      await raw.click(x, y, 180);
      clicks++;
    };
    env = { capture, click, inputContext: raw.inputContext, close: () => raw.close(),
      captureImmediatelyAfterInput: true, captureMotionSample: capture };
    if (streamed) {
      sampler = await openSampler();
      const video = await videoWindow(env, sampler?.sample, signal);
      if (!video) throw Error("VIDEO_UNAVAILABLE");
      env = video;
    }
    const setupMs = performance.now() - start;
    const infer = streamed ? attachTerra(client, feed) : client.invoke.bind(client);
    const invoke = async (role, prompt, frame, cancel, previous, observe) => {
      if (role !== "execution") throw Error("UNEXPECTED_REVIEW");
      const response = streamed
        ? await infer(prompt, frame, cancel, observe)
        : await infer(prompt, frame, cancel);
      const context = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
      checkProposal(JSON.parse(response), context);
      return response;
    };
    const result = await run(env, options, signal, save, invoke, streamed ? feed.pushFrame : undefined);
    if (streamed && result.realtime) result.realtime.forwarded = feed.metrics.accepted;
    return {
      arm, setupMs: Math.round(setupMs), wallMs: Math.round(performance.now() - start),
      captures, clicks, ...result, ok: result.ok && clicks === options.count,
      ...(streamed ? { terra: { ...feed.metrics } } : {}),
    };
  } finally {
    try { await sampler?.close(); } finally { await env?.close(); }
  }
}
