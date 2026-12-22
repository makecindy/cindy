import { randomInt, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import type { TerraFrameCounts } from '../../shared/cindyTest.js';

export type ObserveFrame = (frame: Buffer, at: number) => void;
type Steer = (text: string, jpeg: Buffer) => Promise<void>;
type Sample = { frame: Buffer; at: number };
const maximum = 8 * 1024 * 1024;

async function inspect(frame: Buffer) {
  if (!frame.length || frame.length > maximum) throw Error('CINDY_TEST_VISION_SIZE');
  const image = sharp(frame, { limitInputPixels: 16_000_000 });
  const { format, width, height } = await image.metadata();
  if (!width || !height || (format !== 'png' && format !== 'jpeg'))
    throw Error('CINDY_TEST_VISION_FAILED');
  const pixels = await image.clone().removeAlpha().toColourspace('srgb')
    .resize(96, 64, { fit: 'fill' }).raw().toBuffer();
  return { width, height, pixels, image };
}

function changed(first: Buffer, next: Buffer) {
  let hits = 0;
  for (let i = 0; i < next.length; i += 3) {
    if (Math.abs(next[i] - first[i]) + Math.abs(next[i + 1] - first[i + 1]) +
        Math.abs(next[i + 2] - first[i + 2]) > 72 && ++hits >= 24) return true;
  }
  return false;
}

export function createTerraFrames(
  current: () => boolean,
  now = () => performance.now(),
  stamp = () => String(randomInt(10_000_000, 100_000_000)),
) {
  const metrics: TerraFrameCounts = { sent: 0, accepted: 0, confirmed: 0, stale: 0 };
  let active: ((sample: Sample) => boolean) | undefined;
  function pushFrame(frame: Buffer) {
    return active?.({ frame, at: now() }) ?? false;
  }
  async function begin(frame: Buffer, signal: AbortSignal, steer: Steer, observe: ObserveFrame,
    mode: 'push' | 'requested' = 'push') {
    if (active) throw Error('CINDY_TEST_VISION_BUSY');
    let baseline = await inspect(frame);
    signal.throwIfAborted();
    if (!current()) throw Error('SESSION_CHANGED');
    const initial = randomUUID().slice(0, 12);
    let expected = initial;
    let last: Sample | undefined, queued: Sample | undefined, latestFrame: Sample | undefined;
    let requested = false;
    let pending: Promise<void> | undefined;
    let closed = false, failed = false, sent = 0, lastCheck = -Infinity, lastSent = -Infinity;
    const valid = () => !closed && !signal.aborted && current();
    async function submit(sample: Sample) {
      const next = await inspect(sample.frame);
      if (!valid() || next.width !== baseline.width || next.height !== baseline.height ||
          (mode === 'push' && !changed(baseline.pixels, next.pixels))) return;
      const code = stamp();
      if (!/^\d{8}$/.test(code)) throw Error('CINDY_TEST_VISION_FAILED');
      const width = Math.max(400, next.width);
      const footer = Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="60">` +
        `<rect width="100%" height="100%" fill="black"/><text x="50%" y="44" text-anchor="middle" ` +
        `font-family="monospace" font-size="36" fill="white">FRAME ${code}</text></svg>`,
      );
      const jpeg = await next.image.removeAlpha()
        .extend({ top: 0, left: 0, bottom: 60, right: width - next.width, background: '#000' })
        .composite([{ input: footer, top: next.height, left: 0 }]).jpeg({ quality: 86 }).toBuffer();
      if (!valid() || jpeg.length > maximum || queued) return;
      expected = code;
      lastSent = now();
      metrics.sent++;
      sent++;
      await steer(
        '这是同一测试的更新画面。只按最新图判断，沿用原始像素坐标系和测试规则。' +
        '底部额外的黑条仅供校验，禁止操作。将其中 FRAME 后的八位数字作为字符串填入 frameId，只交付一次结果。',
        jpeg,
      );
      if (mode === 'requested' && !valid()) throw Error('CINDY_TEST_VISION_FAILED');
      metrics.accepted++;
      last = sample;
      baseline = next;
    }
    function offer(sample: Sample): boolean {
      if (!valid() || failed || requested || !Buffer.isBuffer(sample.frame) ||
          !sample.frame.length || sample.frame.length > maximum) return false;
      if (mode === 'requested') {
        latestFrame = sample;
        return false;
      }
      if (sent >= 3 || sample.at - lastCheck < 125 || sample.at - lastSent < 450) return false;
      if (pending) {
        queued = sample;
        return false;
      }
      lastCheck = sample.at;
      pending = submit(sample).catch(() => { failed = true; }).finally(() => {
        pending = undefined;
        const latest = queued;
        queued = undefined;
        if (latest && valid()) offer(latest);
      });
      return true;
    }
    function seal() {
      closed = true;
      queued = undefined;
      latestFrame = undefined;
      if (active === offer) active = undefined;
    }
    async function refresh() {
      if (!valid() || active !== offer || mode !== 'requested' || requested || !latestFrame) {
        failed = true;
        throw Error('CINDY_TEST_VISION_FAILED');
      }
      requested = true;
      const sample = latestFrame;
      latestFrame = undefined;
      pending = submit(sample).catch(() => { failed = true; });
      await pending;
      if (!last || failed || !valid()) {
        failed = true;
        throw Error('CINDY_TEST_VISION_FAILED');
      }
    }
    return {
      instruction: mode === 'requested'
        ? '本轮唯一允许且必须调用的工具是只读的 request_frame。先以空参数调用一次，等待更新图。' +
          '只按最新图判断。将新图底部 FRAME 后的八位数字以字符串填入结果 JSON 的 frameId。没有更新图就 stop。'
        : '当前图的 frameId=' + initial +
        '。如果收到更新画面，只根据最新画面给出一个结果。除 stop 外，在结果 JSON 最外层额外写入当前最新的 frameId 字符串。',
      start() { if (valid()) active = offer; },
      refresh,
      seal,
      async finish(reply: string) {
        seal();
        await pending;
        signal.throwIfAborted();
        if (!current()) throw Error('SESSION_CHANGED');
        if (failed) throw Error('CINDY_TEST_VISION_FAILED');
        const value = JSON.parse(reply);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('CINDY_TEST_VISION_FAILED');
        if (value.action !== 'stop') {
          if ((mode === 'requested' && !last) || value.frameId !== expected) {
            metrics.stale++;
            throw Error('CINDY_TEST_TERRA_STALE');
          }
          if (last) {
            metrics.confirmed++;
            observe(last.frame, last.at);
          }
        }
        delete value.frameId;
        return JSON.stringify(value);
      },
    };
  }
  return { begin, pushFrame, metrics };
}
