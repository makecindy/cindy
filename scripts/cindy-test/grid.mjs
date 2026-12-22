import { sharp } from "./engine.mjs";

function lines(data, width, height, vertical, minimum) {
  const count = vertical ? width : height;
  const length = vertical ? height : width;
  const step = vertical ? width : 1;
  const stride = vertical ? 1 : width;
  const groups = [];
  let previous = [];
  for (let p = 0; p < count; p++) {
    const current = [];
    let first = -1,
      last = -1,
      hits = 0;
    for (let k = 0, i = p * stride; k <= length; k++, i += step) {
      if (
        k < length &&
        ((p && Math.abs(data[i] - data[i - stride]) >= 32) ||
          (p + 1 < count && Math.abs(data[i] - data[i + stride]) >= 32))
      ) {
        if (first < 0) first = k;
        hits++;
        last = k;
      } else if (first >= 0 && (k === length || k - last > 4)) {
        if (last - first >= minimum - 2 && hits >= (last - first) * 0.77) {
          let group = previous.find(
            (g) =>
              Math.abs(g.first - first) <= 4 && Math.abs(g.last - last) <= 4,
          );
          if (!group) {
            group = { first, last, start: p, end: p };
            groups.push(group);
          }
          group.end = p;
          current.push(group);
        }
        first = -1;
        hits = 0;
      }
    }
    previous = [
      ...current,
      ...previous.filter((g) => g.end < p && p - g.end < 4),
    ];
    if (groups.length > 2048) return [];
  }
  return groups
    .filter((g) => g.end - g.start <= 6)
    .map((g) => ({
      ...g,
      position: Math.round((g.start + g.end) / 2),
    }));
}

function sequences(lines, count) {
  const result = [];
  for (const line of lines) {
    const peers = lines.filter(
      (l) =>
        Math.abs(l.first - line.first) <= 4 &&
        Math.abs(l.last - line.last) <= 4,
    );
    if (peers.length !== count + 1 || peers[0] !== line) continue;
    const end = peers.at(-1).position;
    const cell = (end - line.position) / count;
    if (
      cell >= 8 &&
      peers.every(
        (p, i) => Math.abs(p.position - line.position - cell * i) <= 1.5,
      )
    ) {
      result.push({
        start: line.position,
        end,
        cell,
        first: line.first,
        last: line.last,
      });
    }
  }
  return result;
}

export async function detectGrid(frame, rows, cols) {
  if (
    !Buffer.isBuffer(frame) ||
    ![rows, cols].every((n) => Number.isInteger(n) && n >= 2 && n <= 100)
  )
    return null;
  try {
    const {
      data,
      info: { width, height },
    } = await sharp(frame, { limitInputPixels: 16000000 })
      .flatten({ background: "#fff" })
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const horizontal = sequences(
      lines(data, width, height, false, 8 * cols),
      rows,
    );
    if (!horizontal.length) return null;
    const vertical = sequences(
      lines(data, width, height, true, 8 * rows),
      cols,
    );
    let match = null;
    for (const h of horizontal)
      for (const v of vertical) {
        if (
          Math.abs(h.cell - v.cell) > Math.max(1, 0.03 * h.cell) ||
          Math.abs(h.start - v.first) > 4 ||
          Math.abs(h.end - v.last) > 4 ||
          Math.abs(v.start - h.first) > 4 ||
          Math.abs(v.end - h.last) > 4
        )
          continue;
        if (match) return null;
        match = {
          left: v.start,
          top: h.start,
          width: v.end - v.start,
          height: h.end - h.start,
        };
      }
    return match;
  } catch {
    return null;
  }
}
