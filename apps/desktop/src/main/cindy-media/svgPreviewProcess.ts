import { readFile } from 'node:fs/promises';
import sharp from 'sharp';

const MIN_EDGE = 1024;
const MAX_EDGE = 2048;
const MAX_DENSITY = 100_000;
const MAX_RENDER_MS = 20_000;
const MAX_MEMORY_BYTES = 1024 ** 3;

export async function renderSvgPreview(absPath: string): Promise<Buffer> {
  const svg = await readFile(absPath);
  const { width = 0, height = 0 } = await sharp(svg).metadata();
  const edge = Math.max(width, height);
  const scale = Math.min(Math.max(edge, MIN_EDGE), MAX_EDGE) / edge;
  return sharp(svg, { density: Math.min(72 * scale, MAX_DENSITY) }).png().toBuffer();
}

function killSelfOverLimits(): void {
  const deadline = Date.now() + MAX_RENDER_MS;
  setInterval(() => {
    if (Date.now() > deadline || process.memoryUsage.rss() > MAX_MEMORY_BYTES) process.kill(process.pid, 'SIGKILL');
  }, 100);
}

function serve(absPath: string, reply: (preview: Uint8Array | null) => void): void {
  killSelfOverLimits();
  void renderSvgPreview(absPath).then(reply, () => reply(null));
}

const port = process.parentPort;
if (port) port.once('message', ({ data }) => serve(data, preview => port.postMessage(preview)));
else if (process.send && process.env.CINDY_SVG_PREVIEW === '1') {
  process.once('message', data => serve(data as string, preview => process.send!(preview)));
}
