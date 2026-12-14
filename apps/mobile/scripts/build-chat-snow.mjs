import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const desktop = new URL('../../desktop/', import.meta.url);
const sharp = createRequire(new URL('package.json', desktop))('sharp');
const atlas = new URL('src/renderer/components/xmas/assets/snow-rim-six.png', desktop);
const plate = await sharp(fileURLToPath(atlas)).extract({ left: 0, top: 330, width: 512, height: 66 }).raw().toBuffer();

async function build(name, width, height, profile) {
  const data = Buffer.alloc(width * height * 4);
  for (let x = 0; x < width; x++) {
    const { u, base, depth } = profile((x + 0.5) / width);
    if (depth <= 0) continue;
    const column = Math.round(22 + 467 * u);
    const pixel = y => 4 * (512 * y + column);
    let first = 0;
    while (first < 65 && plate[pixel(first) + 3] < 200) first++;
    const top = base - depth;
    for (let y = Math.floor(top); y < Math.ceil(base); y++) {
      const coverage = Math.min(y + 1, base) - Math.max(y, top);
      const t = Math.max(0, Math.min(1, (y + 0.5 - top) / depth));
      const src = pixel(Math.round(first + (63 - first) * t));
      const dest = (y * width + x) * 4;
      plate.copy(data, dest, src, src + 3);
      data[dest + 3] = Math.round(255 * coverage);
    }
  }
  const output = fileURLToPath(new URL(`../assets/chat-snow-${name}.png`, import.meta.url));
  await sharp(data, { raw: { width, height, channels: 4 } }).png().toFile(output);
}

await build('button', 220, 220, x => {
  const offset = (x - 0.5) * 220;
  const t = offset / 79;
  const arc = 110 - Math.sqrt(110 ** 2 - offset ** 2);
  const thickness = 28 + 2 * Math.sin(t * 8) + 1.3 * Math.cos(t * 13);
  return {
    u: (1 + t) / 2,
    base: 44 + arc,
    depth: thickness * Math.pow(Math.max(0, 1 - t * t), 0.68),
  };
});

await build('rim', 1024, 48, u => {
  const edge = Math.min(1, Math.min(u, 1 - u) * 16);
  const ridge = 18 + 11 * Math.exp(-(((u - 0.43) / 0.16) ** 2))
    + 3.1 * Math.sin(23 * u) + 1.9 * Math.cos(56 * u) + 0.95 * Math.sin(105 * u);
  return { u, base: 45, depth: ridge * Math.sqrt(1 - (1 - edge) ** 2) };
});
