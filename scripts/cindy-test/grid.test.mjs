import { test } from "node:test";
import assert from "node:assert/strict";
import { sharp } from "./engine.mjs";
import { detectGrid } from "./grid.mjs";

function screenshot(grids) {
  const width = 640,
    height = 400;
  const data = Buffer.alloc(width * height, 227);
  for (const {
    left,
    top,
    rows,
    cols,
    size,
    stroke = 1,
    skipped = -1,
  } of grids) {
    for (let y = 0; y <= rows * size; y++) {
      for (let x = 0; x <= cols * size; x++) {
        const i = (y + top) * width + x + left;
        if (
          (x % size < stroke && Math.floor(x / size) !== skipped) ||
          y % size < stroke
        )
          data[i] = 48;
        else if (skipped >= 0) data[i] = 244;
        else
          data[i] =
            (Math.floor(x / size) + Math.floor(y / size)) % 2 ? 161 : 244;
      }
    }
  }
  return sharp(data, { raw: { width, height, channels: 1 } });
}

const board = { left: 17, top: 61, rows: 4, cols: 7, size: 30 };
test("定位不同大小、纵横格数及位置的棋盘", async () => {
  for (const grid of [
    board,
    { left: 270, top: 8, rows: 9, cols: 9, size: 39 },
    { left: 38, top: 40, rows: 3, cols: 6, size: 12 },
  ]) {
    const { left, top, rows, cols, size } = grid;
    const frame = await screenshot([grid]).png().toBuffer();
    assert.deepEqual(await detectGrid(frame, rows, cols), {
      left,
      top,
      width: cols * size,
      height: rows * size,
    });
  }
});

test("容忍 JPEG 压缩与多像素边线", async () => {
  const frame = await screenshot([{ ...board, stroke: 3 }])
    .jpeg({ quality: 88 })
    .toBuffer();
  const match = await detectGrid(frame, 4, 7);
  assert.ok(match);
  assert.ok(
    Math.abs(match.left - board.left) <= 2 &&
      Math.abs(match.top - board.top) <= 2,
  );
  assert.ok(
    Math.abs(match.width - 210) <= 2 && Math.abs(match.height - 120) <= 2,
  );
});

test("空白、格数不符、缺线、重复棋盘和非法输入安全拒绝", async () => {
  for (const grids of [
    [],
    [{ ...board, rows: 5 }],
    [{ ...board, skipped: 3 }],
    [board, { ...board, left: 330, top: 200 }],
  ]) {
    assert.equal(
      await detectGrid(await screenshot(grids).png().toBuffer(), 4, 7),
      null,
    );
  }
  assert.equal(await detectGrid(Buffer.from("broken"), 4, 7), null);
  assert.equal(
    await detectGrid(await screenshot([board]).png().toBuffer(), 4.5, 7),
    null,
  );
});
