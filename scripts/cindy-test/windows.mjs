import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { navigationPython } from "./python-runtime.mjs";

function createBridge(graphics = false, python) {
  if (process.platform !== 'win32') throw new Error('WINDOWS_ONLY');
  const script = fileURLToPath(new URL('./windows.ps1', import.meta.url));
  const worker = graphics ? spawn(python?.executable ?? process.env.CINDY_TEST_WGC_PYTHON,
    [...(python?.flags ?? []), fileURLToPath(new URL('./wgc.py', import.meta.url))],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }) : spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', script],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] },
  );
  const lines = createInterface({ input: worker.stdout });
  let pending;
  let stopped = false;
  function stop(reason = 'WINDOW_CLOSED') {
    if (stopped) return;
    stopped = true;
    pending?.reject(new Error(reason));
    worker.kill();
  }
  worker.once('error', () => stop('WINDOW_START_FAILED'));
  worker.stdin.on('error', () => stop('WINDOW_PIPE_FAILED'));
  lines.once('close', () => stop('WINDOW_BRIDGE_EXITED'));
  lines.on('line', line => {
    if (!pending) return stop('WINDOW_PROTOCOL_ERROR');
    if (/^ERR WINDOW_[A-Z_]+$/.test(line)) return stop(line.slice(4));
    pending.resolve(line);
  });
  async function send(command) {
    if (stopped) throw new Error('WINDOW_CLOSED');
    if (pending) throw new Error('WINDOW_BUSY');
    const timer = setTimeout(() => stop('WINDOW_TIMEOUT'), 10_000);
    try {
      return await new Promise((resolve, reject) => {
        pending = { resolve, reject };
        worker.stdin.write(command + '\n');
      });
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  }
  return { send, stop };
}

export async function listWindows() {
  const bridge = createBridge();
  try {
    return JSON.parse(await bridge.send('list'));
  } finally {
    bridge.stop();
  }
}

export function openWindow(id) {
  return bindWindow(id, false);
}

export function openCuaGuard(id) {
  return bindWindow(id, true);
}

export async function openVideoSampler(id, signal, foreground, navigation = false) {
  const python = navigation ? navigationPython("capture") : undefined;
  if (!(python || process.env.CINDY_TEST_WGC_PYTHON) || !/^[1-9]\d{0,18}-[1-9]\d{0,9}-[1-9]\d{0,9}$/.test(id)) return;
  signal.throwIfAborted();
  const bridge = createBridge(true, python);
  const close = () => {
    signal.removeEventListener('abort', close);
    bridge.stop();
  };
  signal.addEventListener('abort', close, { once: true });
  try {
    if (await bridge.send((foreground ? 'observe-front ' : 'bind ') + id) !== 'OK') throw Error('WINDOW_PROTOCOL_ERROR');
    return {
      async preview() {
        const response = await bridge.send("preview");
        signal.throwIfAborted();
        if (!response || response.length > 12_000_000) throw Error("WINDOW_CAPTURE_FAILED");
        return Buffer.from(response, "base64");
      },
      async sample(width, height) {
        if (![width, height].every(n => Number.isSafeInteger(n) && n > 0) || width * height > 16777216) return;
        const response = await bridge.send('capture ' + width + ' ' + height);
        signal.throwIfAborted();
        if (!response || response.length > 12_000_000) return;
        return Buffer.from(response, 'base64');
      },
      close,
    };
  } catch {
    close();
    signal.throwIfAborted();
  }
}

async function bindWindow(id, guardOnly) {
  if (typeof id !== 'string' || !/^\d{1,19}-\d{1,10}-\d{1,10}$/.test(id)) {
    throw new Error('WINDOW_INVALID_ID');
  }
  let bridge = createBridge();
  let graphics = false;
  try {
    if (await bridge.send((guardOnly ? 'guard ' : 'bind ') + id) !== 'OK') throw new Error('WINDOW_PROTOCOL_ERROR');
  } catch (error) {
    bridge.stop();
    throw error;
  }
  const guard = {
    async check() {
      if (graphics) throw new Error('WINDOW_LOST');
      const response = await bridge.send('check');
      if (guardOnly && response === 'FRONT') return true;
      if (response !== 'OK') throw new Error('WINDOW_LOST');
      return false;
    },
    async close() {
      bridge.stop();
    },
  };
  if (guardOnly) return {
    ...guard,
    async nativeButtonCount() {
      const value = await bridge.send('buttons');
      if (!/^\d{1,9}$/.test(value)) throw Error('WINDOW_PROTOCOL_ERROR');
      return Number(value);
    },
    async watchFocus() {
      if (await bridge.send('watch') !== 'OK') throw Error('WINDOW_PROTOCOL_ERROR');
      return async () => {
        if (await bridge.send('confirm') !== 'OK') throw Error('WINDOW_PROTOCOL_ERROR');
      };
    },
    async verifyDriver(pid) {
      if (!Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff)
        throw new Error('WINDOW_DRIVER_IDENTITY');
      const response = await bridge.send('verify ' + pid);
      if (!/^\d{1,10} \d{1,10}$/.test(response)) throw new Error('WINDOW_DRIVER_IDENTITY');
      const [targetLevel, driverLevel] = response.split(' ').map(Number);
      if (targetLevel > driverLevel) throw new Error('WINDOW_DRIVER_PERMISSION');
      return { targetLevel, driverLevel };
    },
  };
  return {
    ...guard,
    async capture() {
      try {
        return Buffer.from(await bridge.send('capture'), 'base64');
      } catch (error) {
        if (graphics || error.message !== 'WINDOW_CAPTURE_FAILED' || !process.env.CINDY_TEST_WGC_PYTHON) throw error;
        graphics = true;
        bridge = createBridge(true);
        if (await bridge.send('bind ' + id) !== 'OK') throw new Error('WINDOW_PROTOCOL_ERROR');
        return Buffer.from(await bridge.send('capture'), 'base64');
      }
    },
    get readOnly() { return graphics; },
    async click(x, y) {
      if (graphics) throw new Error('WINDOW_READ_ONLY');
      if (![x, y].every(n => Number.isInteger(n) && n >= 0 && n <= 32767)) {
        throw new Error('WINDOW_INVALID_POINT');
      }
      if (await bridge.send(`click ${x} ${y}`) !== 'OK') {
        bridge.stop();
        throw new Error('WINDOW_PROTOCOL_ERROR');
      }
    },
  };
}
