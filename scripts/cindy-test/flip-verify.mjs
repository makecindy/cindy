import { sharp } from "./engine.mjs";

const cells = Array.from({ length: 25 }, (_, i) => [Math.floor(i / 5), i % 5]);

function marker(x, y, row, col) {
  const dx = Math.abs(x - 24);
  const dy = Math.abs(y - 24);
  if (dx <= 3 && dy <= 3) return true;
  if (dx <= 3 && dy <= 9 && (y < 24 ? row > 0 : row < 4))
    return dx === 3 || dy === 9;
  if (dy <= 3 && dx <= 9 && (x < 24 ? col > 0 : col < 4))
    return dy === 3 || dx === 9;
  return false;
}

async function readBoard(frame) {
  if (!Buffer.isBuffer(frame)) return null;
  const image = sharp(frame, { limitInputPixels: 800 * 480 });
  const meta = await image.metadata();
  if (
    meta.width !== 800 ||
    meta.height !== 480 ||
    !["jpeg", "png"].includes(meta.format)
  )
    return null;
  const data = await image
    .extract({ left: 280, top: 199, width: 241, height: 241 })
    .toColourspace("srgb")
    .ensureAlpha()
    .raw()
    .toBuffer();
  const offset = (x, y) => (241 * y + x) * 4;
  const board = [];
  for (const [row, col] of cells) {
    const left = 48 * col,
      top = 48 * row;
    const shade = data[offset(left + 8, top + 8)] > 165 ? 255 : 76;
    let error = 0,
      edgeError = 0,
      edges = 0;
    for (let y = 0; y <= 48; y++) {
      for (let x = 0; x <= 48; x++) {
        const i = offset(left + x, top + y);
        if (data[i + 3] !== 255) return null;
        const edge = !x || !y || x === 48 || y === 48 || marker(x, y, row, col);
        const target = edge ? 153 : shade;
        const delta = Math.max(
          ...[0, 1, 2].map((c) => Math.abs(data[i + c] - target)),
        );
        if (delta > 52) return null;
        if (edge) {
          edgeError += delta;
          edges++;
        }
        error += delta;
      }
    }
    if (error / 2401 > 7 || edgeError / edges > 10) return null;
    board.push(shade);
  }
  return board;
}

export async function verifyFlip(before, after, row, col) {
  if (![row, col].every((v) => Number.isInteger(v) && v >= 0 && v < 5))
    return { ok: false, changed: [], expected: [] };
  const expected = cells.filter(
    ([r, c]) => Math.abs(row - r) + Math.abs(col - c) <= 1,
  );
  const [a, b] = await Promise.all(
    [before, after].map((frame) => readBoard(frame).catch(() => null)),
  );
  if (!a || !b) return { ok: false, changed: [], expected };
  const changed = cells.filter((_, i) => a[i] !== b[i]);
  return {
    ok:
      changed.length === expected.length &&
      changed.every((cell, i) => cell === expected[i]),
    changed,
    expected,
  };
}
