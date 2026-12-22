import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const pngHeader = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');

async function runAdb(args) {
  try {
    const { stdout } = await execute(process.env.XDT_ANDROID_ADB_PATH?.trim() || 'adb', args, {
      encoding: 'buffer',
      timeout: 10000,
      maxBuffer: 48 * 1024 * 1024,
      windowsHide: true,
      shell: false,
    });
    return stdout;
  } catch (error) {
    throw new Error(error.code === 'ENOENT' ? '未找到 adb，请安装 Android 平台工具。' : 'ADB 操作失败，请检查设备连接和调试授权。');
  }
}

async function inspect(command, serial) {
  const dump = (await command('shell', 'dumpsys', 'window')).toString();
  const windows = dump.match(/^\s*mCurrentFocus=.*$/gm);
  const focus = windows?.length === 1 && /Window\{\S+ u(\d+) ([a-zA-Z][\w]*(?:\.[a-zA-Z][\w]*)+)\//.exec(windows[0]);
  const locks = [...dump.matchAll(/(?:\b(?:mShowingLockscreen|mKeyguardShowing|isStatusBarKeyguard)|KeyguardServiceDelegate:?\s+showing)=(true|false)\b/g)];
  const size = /\bcur=(\d+)x(\d+)\b/.exec(dump);
  if (!focus || !locks.length || locks.some((match) => match[1] === 'true') ||
      /\bmTopFocusedDisplayId=(?!0\b)\d+|\bmAwake=false|\bmInteractive=false|\bmDreamingLockscreen=true/.test(dump) ||
      !size || !Number(size[1]) || !Number(size[2])) {
    throw new Error('请解锁设备，在主屏幕打开待测游戏。');
  }
  const [, user, app] = focus;
  const id = createHash('sha256').update(JSON.stringify([serial, user, app, size[0]])).digest('hex');
  return { id, user, app, width: Number(size[1]), height: Number(size[2]) };
}

export function createAndroidDriver(adb = runAdb) {
  async function targets() {
    const devices = (await adb(['devices', '-l'])).toString();
    const online = [...devices.matchAll(/^([\w.:[\]-]+)\s+device\b(.*)$/gm)];
    const results = await Promise.allSettled(online.map(async ([, serial, details]) => {
      const command = (...args) => adb(['-s', serial, ...args]);
      const state = await inspect(command, serial);
      const { user, app, id } = state;
      const packages = await command('shell', 'pm', 'list', 'packages', '-3', '--user', user, app);
      if (!packages.toString().split(/\r?\n/).includes('package:' + app)) return null;
      const model = /\bmodel:([\w.-]+)/.exec(details)?.[1] ?? 'Android';
      return { ...state, command, serial, title: model + ' · ' + app + ' · ' + id.slice(0, 6) };
    }));
    return results.flatMap((item) => item.status === 'fulfilled' && item.value ? [item.value] : []);
  }

  async function listDevices() {
    return (await targets()).map(({ id, title }) => ({ id, title }));
  }

  async function openDevice(id, signal) {
    signal?.throwIfAborted();
    const target = (await targets()).find((candidate) => candidate.id === id);
    if (!target) throw new Error('设备、前台应用或屏幕尺寸已变更，请重新选择。');
    const { command, serial, width, height } = target;
    let closed = false;
    function ensureOpen() {
      signal?.throwIfAborted();
      if (closed) throw new Error('Android 测试已停止。');
    }
    function checkPoint(x, y) {
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height) {
        throw new Error('操作坐标不在画面内。');
      }
    }
    async function verify() {
      ensureOpen();
      const current = await inspect(command, serial);
      ensureOpen();
      if (current.id !== id) throw new Error('前台应用或屏幕尺寸已变化，测试已停止。');
    }
    async function guarded(action) {
      try {
        await verify();
        ensureOpen();
        return await action();
      } catch (error) {
        closed = true;
        throw error;
      }
    }
    return {
      capture: () => guarded(async () => {
        const png = await command('exec-out', 'screencap', '-p');
        if (png.length < 45 || !png.subarray(0, 16).equals(pngHeader) || !png.subarray(-12).equals(pngEnd) ||
            png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height) {
          throw new Error('设备截图无效或尺寸变化，测试已停止。');
        }
        await verify();
        return png;
      }),
      click: (x, y) => guarded(async () => {
        checkPoint(x, y);
        await command('shell', 'input', 'tap', String(x), String(y));
      }),
      drag: (x, y, toX, toY) => guarded(async () => {
        checkPoint(x, y);
        checkPoint(toX, toY);
        if (x === toX && y === toY) throw new Error('拖动起点和终点不能相同。');
        await command('shell', 'input', 'swipe', String(x), String(y), String(toX), String(toY), '240');
        await verify();
      }),
      async close() { closed = true; },
    };
  }
  return { listDevices, openDevice };
}

export const { listDevices, openDevice } = createAndroidDriver();
