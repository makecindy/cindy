import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { openPage } from "./browser.mjs";

test("isolated browser receives checked keys, full drag and signed wheel events", { timeout: 15000 }, async (t) => {
  const result = Promise.withResolvers();
  const server = createServer((req, response) => {
    if (req.url === "/events") {
      let body = "";
      req.on("data", chunk => { body += chunk; });
      req.on("end", () => result.resolve(JSON.parse(body)));
      response.writeHead(204).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(`<canvas width=700 height=400></canvas><script>
      const events = [];
      for (const name of ["keydown", "keyup", "mousedown", "mouseup", "wheel"]) {
        document.addEventListener(name, e => {
          e.preventDefault();
          events.push([name, e.code || [e.clientX,e.clientY], e.deltaY || 0, e.buttons || 0]);
          if (name === "wheel" && e.deltaY < 0) fetch("/events", {
            method: "POST", body: JSON.stringify(events)
          });
        }, { passive: false });
      }
    </script>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const controller = new AbortController();
  const env = await openPage({
    target: "site",
    url: "http://127.0.0.1:" + server.address().port,
  }, controller.signal);
  t.after(() => env.close());
  await assert.rejects(env.key("Enter"), /按键/);
  await assert.rejects(env.key("Control+L"), /按键/);
  await assert.rejects(env.drag(5, 20, 800, 0), /越界/);
  await assert.rejects(env.drag(5, 20, -1, 30), /越界/);
  await assert.rejects(env.scroll(80, NaN, 25), /越界/);
  await assert.rejects(env.scroll(22, 55, -801), /越界/);
  await assert.rejects(env.scroll(22, 55, 801), /越界/);
  const keys = ["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"];
  for (const key of keys) await env.key(key);
  const dragging = env.drag(45, 50, 100, 230);
  await assert.rejects(env.key("Space"), /进行/);
  await dragging;
  await env.scroll(53, 31, 800);
  await env.scroll(155, 166, -800);
  assert.deepEqual(await result.promise, [
    ...keys.flatMap(key => [["keydown", key, 0, 0], ["keyup", key, 0, 0]]),
    ["mousedown", [45, 50], 0, 1],
    ["mouseup", [100, 230], 0, 0],
    ["wheel", [53, 31], 800, 0],
    ["wheel", [155, 166], -800, 0],
  ]);
  const running = env.drag(100, 100, 500, 5);
  controller.abort();
  await assert.rejects(running);
  await assert.rejects(env.key("Space"), { name: "AbortError" });
  await assert.rejects(env.scroll(50, 50, 48), { name: "AbortError" });
});
