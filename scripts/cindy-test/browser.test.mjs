import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { openPage } from "./browser.mjs";
import { sharp } from "./engine.mjs";

test("headless stream stays live through inference, unsubscribes and guards canvas hits", { timeout: 15000 }, async (t) => {
  const server = createServer((_, response) => {
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(`<style>body{margin:0}button{position:absolute;left:0;top:0;width:80px;height:80px}</style>
      <canvas width=800 height=480></canvas><button>Other</button>
      <script>
        const canvas = document.querySelector("canvas"), ctx = canvas.getContext("2d");
        document.elementFromPoint = () => canvas;
        let n = 0, clicked = false;
        function paint() {
          ctx.fillStyle = clicked ? "blue" : "red";
          ctx.fillRect(0,0,800,480);
          ctx.fillStyle = "green";
          ctx.fillRect(0,400,++n % 800,80);
          requestAnimationFrame(paint);
        }
        paint();
        canvas.onclick = () => { clicked = true; };
        document.querySelector("button").onclick = () => { location.hash = "other"; };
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
  const samples = [];
  const pending = Promise.withResolvers();
  const unsubscribe = env.subscribe(sample => {
    samples.push(sample);
    if (samples.length === 4) pending.resolve();
  });
  await pending.promise;
  unsubscribe();
  assert.ok(samples.every(({ frame, seq, at }, i) =>
    Buffer.isBuffer(frame) && frame[0] === 255 && at <= performance.now() &&
    (!i || (seq > samples[i - 1].seq && at >= samples[i - 1].at))));
  const count = samples.length;
  assert.equal(await env.isCanvas(100, 100), true);
  assert.equal(await env.isCanvas(40, 40), false);
  assert.equal(await env.isCanvas(900, 40), false);
  const next = Promise.withResolvers();
  const off = env.subscribe(sample => next.resolve(sample));
  await env.click(100, 100);
  await next.promise;
  off();
  const fresh = await env.fresh();
  const pixel = await sharp(fresh).extract({ left: 120, top: 120, width: 1, height: 1 }).raw().toBuffer();
  assert.ok(pixel[2] > 240 && pixel[0] < 10);
  assert.equal(samples.length, count);
  await env.click(40, 40);
  assert.equal(await env.isCanvas(100, 100), false);
  controller.abort();
  await assert.rejects(env.capture(), { name: "AbortError" });
  await assert.rejects(env.fresh(), { name: "AbortError" });
  assert.throws(() => env.subscribe(() => {}), { name: "AbortError" });
});
