import { test } from "node:test";
import assert from "node:assert/strict";
import { sharp } from "./engine.mjs";
import { verifyFlip } from "./flip-verify.mjs";

function render(flips = [], markers = true) {
  const data = Buffer.alloc(800 * 480, 255);
  function rect(x, y, size, color) {
    for (let j = 0; j < size; j++)
      data.fill(color, (y + j) * 800 + x, (y + j) * 800 + x + size);
  }
  rect(280, 199, 241, 153);
  for (let i = 0; i < 25; i++) {
    const x = 280 + (i % 5) * 48,
      y = 199 + Math.floor(i / 5) * 48;
    const shade = (i % 2 === 0) !== flips.includes(i) ? 255 : 76;
    rect(x + 1, y + 1, 47, shade);
    if (!markers) continue;
    for (const [dx, dy] of [
      [0, -6],
      [0, 6],
      [-6, 0],
      [6, 0],
    ]) {
      if (
        (dx < 0 && i % 5 === 0) ||
        (dx > 0 && i % 5 === 4) ||
        (dy < 0 && i < 5) ||
        (dy > 0 && i >= 20)
      )
        continue;
      rect(x + 21 + dx, y + 21 + dy, 7, 153);
      rect(x + 22 + dx, y + 22 + dy, 5, shade);
    }
    rect(x + 21, y + 21, 7, 153);
  }
  return sharp(data, { raw: { width: 800, height: 480, channels: 1 } });
}

test("中心、边缘和角落仅翻转合法邻居，支持 PNG 与 JPEG", async () => {
  const before = await render().png().toBuffer();
  for (const [row, col, flips] of [
    [2, 2, [7, 11, 12, 13, 17]],
    [1, 4, [4, 8, 9, 14]],
    [4, 0, [15, 20, 21]],
  ]) {
    const result = await verifyFlip(
      before,
      await render(flips).jpeg({ quality: 88 }).toBuffer(),
      row,
      col,
    );
    assert.equal(result.ok, true);
    assert.deepEqual(
      result.changed,
      flips.map((i) => [Math.floor(i / 5), i % 5]),
    );
    assert.deepEqual(result.expected, result.changed);
  }
});

test("少翻、多翻、错位、未响应均失败", async () => {
  const before = await render().png().toBuffer();
  for (const flips of [[0, 1], [0, 1, 5, 24], [0, 1, 6], []]) {
    const result = await verifyFlip(
      before,
      await render(flips).png().toBuffer(),
      0,
      0,
    );
    assert.equal(result.ok, false);
    assert.equal(result.changed.length, flips.length);
  }
});

test("模糊、缺失标记、尺寸错误、无效数据和非法坐标不得通过", async () => {
  const before = await render().png().toBuffer();
  const flips = [0, 1, 5];
  for (const frame of [
    render(flips).blur(1),
    render(flips, false),
    render(flips).resize(400, 240),
  ]) {
    assert.equal(
      (await verifyFlip(before, await frame.png().toBuffer(), 0, 0)).ok,
      false,
    );
  }
  assert.equal(
    (await verifyFlip(before, Buffer.from("broken"), 0, 0)).ok,
    false,
  );
  assert.equal((await verifyFlip(before, before, 5, 0)).ok, false);
});
