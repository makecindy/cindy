import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

function loadNative() {
  if (process.platform !== 'win32') return;
  const filename = typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url);
  const ffi = createRequire(filename)('koffi') as typeof import('koffi');
  const user = ffi.load('user32.dll');
  const gdi = ffi.load('gdi32.dll');
  const dwm = ffi.load('dwmapi.dll');
  return {
    thread: user.func('uint32_t GetWindowThreadProcessId(uintptr_t, void *)'),
    ancestor: user.func('uintptr_t GetAncestor(uintptr_t, uint32_t)'),
    visible: user.func('int IsWindowVisible(uintptr_t)'),
    enabled: user.func('int IsWindowEnabled(uintptr_t)'),
    iconic: user.func('int IsIconic(uintptr_t)'),
    rect: user.func('int GetWindowRect(uintptr_t, void *)'),
    bounds: dwm.func('int DwmGetWindowAttribute(uintptr_t, uint32_t, void *, uint32_t)'),
    windowDC: user.func('uintptr_t GetWindowDC(uintptr_t)'),
    release: user.func('int ReleaseDC(uintptr_t, uintptr_t)'),
    print: user.func('int PrintWindow(uintptr_t, uintptr_t, uint32_t)'),
    memoryDC: gdi.func('uintptr_t CreateCompatibleDC(uintptr_t)'),
    bitmap: gdi.func('uintptr_t CreateCompatibleBitmap(uintptr_t, int, int)'),
    select: gdi.func('uintptr_t SelectObject(uintptr_t, uintptr_t)'),
    clear: gdi.func('int PatBlt(uintptr_t, int, int, int, int, uint32_t)'),
    pixels: gdi.func(
      'int GetDIBits(uintptr_t, uintptr_t, uint32_t, uint32_t, void *, void *, uint32_t)',
    ),
    deleteBitmap: gdi.func('int DeleteObject(uintptr_t)'),
    deleteDC: gdi.func('int DeleteDC(uintptr_t)'),
  };
}

type Native = NonNullable<ReturnType<typeof loadNative>>;
type Frame = { left: number; top: number; width: number; height: number };

function rect(bytes: Buffer): Frame {
  const left = bytes.readInt32LE(0);
  const top = bytes.readInt32LE(4);
  return { left, top, width: bytes.readInt32LE(8) - left, height: bytes.readInt32LE(12) - top };
}

function validSize(width: number, height: number) {
  return (
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    width > 0 &&
    height > 0 &&
    width * height <= 16_777_216
  );
}

function frameSize(api: Native, hwnd: number, width: number, height: number) {
  const bytes = Buffer.alloc(16);
  if (!api.rect(hwnd, bytes)) return;
  const outer = rect(bytes);
  if (!validSize(outer.width, outer.height)) return;
  const fits = (box: Frame) =>
    Math.abs(box.width * height - box.height * width) <= Math.max(box.width, box.height);
  if (fits(outer)) return { outer, crop: { ...outer, left: 0, top: 0 } };
  if (api.bounds(hwnd, 9, bytes, bytes.length) !== 0) return;
  const crop = rect(bytes);
  crop.left -= outer.left;
  crop.top -= outer.top;
  if (
    validSize(crop.width, crop.height) &&
    fits(crop) &&
    crop.left >= 0 &&
    crop.top >= 0 &&
    crop.left + crop.width <= outer.width &&
    crop.top + crop.height <= outer.height
  )
    return { outer, crop };
}

async function readWindow(
  api: Native,
  hwnd: number,
  { width, height }: Frame,
  valid: () => boolean,
) {
  const source = api.windowDC(hwnd);
  if (!source) return;
  let dc: number | bigint = 0;
  let bitmap: number | bigint = 0;
  let previous: number | bigint | undefined;
  try {
    dc = api.memoryDC(source);
    if (!dc) return;
    bitmap = api.bitmap(source, width, height);
    if (!bitmap) return;
    previous = api.select(dc, bitmap);
    if (!previous || !api.clear(dc, 0, 0, width, height, 0x42) || !valid()) return;
    const painted = await new Promise<boolean>((resolve) => {
      api.print.async(hwnd, dc, 2, (error: unknown, ok: number) => resolve(!error && !!ok));
    });
    if (!painted || !valid() || !api.select(dc, previous)) return;
    previous = undefined;
    const info = Buffer.alloc(40);
    info.writeUInt32LE(40);
    info.writeInt32LE(width, 4);
    info.writeInt32LE(-height, 8);
    info.writeUInt16LE(1, 12);
    info.writeUInt16LE(32, 14);
    const bytes = Buffer.alloc(width * height * 4);
    if (api.pixels(dc, bitmap, 0, height, bytes, info, 0) !== height) return;
    const strideX = Math.max(1, Math.floor(width / 32));
    const strideY = Math.max(1, Math.floor(height / 32));
    const first = bytes.readUIntLE((Math.floor(height / 2) * width + Math.floor(width / 2)) * 4, 3);
    let varied = false;
    for (let y = strideY * 2; !varied && y < height - strideY * 2; y += strideY) {
      for (let x = strideX * 2; x < width - strideX * 2; x += strideX) {
        if (bytes.readUIntLE((y * width + x) * 4, 3) !== first) {
          varied = true;
          break;
        }
      }
    }
    if (!varied) return;
    for (let i = 0, j = 0; i < bytes.length; i += 4, j += 3) {
      const blue = bytes[i];
      bytes[j] = bytes[i + 2];
      bytes[j + 1] = bytes[i + 1];
      bytes[j + 2] = blue;
    }
    return bytes.subarray(0, width * height * 3);
  } finally {
    if (previous) api.select(dc, previous);
    if (bitmap) api.deleteBitmap(bitmap);
    if (dc) api.deleteDC(dc);
    api.release(hwnd, source);
  }
}

export function createWindowSampler(
  binding: string,
  signal: AbortSignal,
  current: () => boolean,
  load = loadNative,
) {
  let busy = false;
  let api: Native | undefined;
  const [hwnd, pid, thread] = binding.split('-').map(Number);
  if (
    /^[1-9]\d{0,18}-[1-9]\d{0,9}-[1-9]\d{0,9}$/.test(binding) &&
    Number.isSafeInteger(hwnd) &&
    pid <= 0xffffffff &&
    thread <= 0xffffffff &&
    !signal.aborted
  ) {
    try {
      api = load();
    } catch {
      api = undefined;
    }
  }
  async function capture(native: Native, width: number, height: number) {
    const owner = Buffer.alloc(4);
    const valid = () =>
      !signal.aborted &&
      current() &&
      native.thread(hwnd, owner) === thread &&
      owner.readUInt32LE() === pid &&
      Number(native.ancestor(hwnd, 2)) === hwnd &&
      !!native.visible(hwnd) &&
      !!native.enabled(hwnd) &&
      !native.iconic(hwnd);
    if (!valid()) return;
    const size = frameSize(native, hwnd, width, height);
    if (!size) return;
    const { outer, crop } = size;
    const bytes = await readWindow(native, hwnd, outer, valid);
    if (!bytes || !valid()) return;
    const check = frameSize(native, hwnd, width, height);
    if (
      !check ||
      check.outer.width !== outer.width ||
      check.outer.height !== outer.height ||
      check.crop.width !== crop.width ||
      check.crop.height !== crop.height ||
      check.crop.left !== crop.left ||
      check.crop.top !== crop.top
    )
      return;
    const image = await sharp(bytes, {
      raw: { width: outer.width, height: outer.height, channels: 3 },
    })
      .extract(crop)
      .resize(width, height, { fit: 'fill' })
      .png({ compressionLevel: 1 })
      .toBuffer();
    if (valid()) return image;
  }
  return async (width: number, height: number): Promise<Buffer | undefined> => {
    if (!api || busy || !validSize(width, height) || signal.aborted) return;
    busy = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = capture(api, width, height)
      .catch(() => undefined)
      .finally(() => {
        busy = false;
      });
    try {
      return await Promise.race([
        pending,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), 500);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
}
