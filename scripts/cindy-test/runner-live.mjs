import { openPage } from "./browser.mjs";
import { observe } from "./live.mjs";
import { waitForTrigger, triggered, dispatch, normalize } from "./actions.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
const signal = AbortSignal.timeout(30000);
const env = await openPage(
  { target: "site", url: "https://wayou.github.io/t-rex-runner/" },
  signal,
);
const live = observe(env, signal);
const dir = "artifacts/cindy-test/runner-" + Date.now();
try {
  await mkdir(dir, { recursive: true });
  await delay(850);
  await env.key("Space");
  await delay(1800);
  const watch = {
    left: 115,
    top: 182,
    width: 100,
    height: 31,
    below: 145,
    pixels: 24,
  };
  const command = normalize(
    { action: "key", key: "Space", label: "跳跃", observation: "跑道", watch },
    env,
    800,
    480,
  );
  for (let i = 0; i < 3; i++) {
    const frame = await waitForTrigger(live, env, command.watch, signal);
    if (!frame) throw Error("NO_OBSTACLE");
    await dispatch(env, command);
    await delay(230);
    const airborne = await env.fresh();
    await delay(390);
    const landed = await env.fresh();
    const region = { left: 32, width: 60, height: 60, below: 145, pixels: 100 };
    const jump = await triggered(airborne, { ...region, top: 95 });
    const land = await triggered(landed, { ...region, top: 168 });
    await Promise.all(
      [frame, airborne, landed].map((f, j) =>
        writeFile(dir + "/" + i + "-" + j + ".jpg", f),
      ),
    );
    console.log({ dir, i, jump, land, frames: live.frames });
    if (!jump || !land) throw Error("JUMP_UNVERIFIED");
  }
} finally {
  live.close();
  await env.close();
}
