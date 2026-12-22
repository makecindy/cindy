import assert from 'node:assert/strict';
import test from 'node:test';
import { createAndroidDriver } from './android.mjs';

const unlocked = 'mCurrentFocus=Window{f1b4 u0 com.example.game/.Main}\ncur=1x1\nKeyguardServiceDelegate\n  showing=false';

function fixture() {
  const state = {
    dump: unlocked,
    packages: 'package:com.example.game\n',
    screenshot: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
    taps: [],
  };
  const driver = createAndroidDriver(async (args) => {
    if (args[0] === 'devices') return 'List of devices attached\r\nabc unauthorized\r\nxyz offline\r\nemulator-5554\tdevice model:Pixel transport_id:1\r\n';
    assert.deepEqual(args.slice(0, 2), ['-s', 'emulator-5554']);
    if (args[3] === 'dumpsys') return state.dump;
    if (args[3] === 'pm') {
      assert.deepEqual(args.slice(4, 9), ['list', 'packages', '-3', '--user', '0']);
      return state.packages;
    }
    if (args[3] === 'screencap') {
      state.afterCapture?.();
      return state.screenshot;
    }
    if (args[3] === 'input') return state.taps.push(args.slice(4));
    assert.fail('未知 ADB 命令');
  });
  return { state, ...driver };
}

test('只列出可用设备，绑定前台应用，关闭后禁止输入', async () => {
  const { state, listDevices, openDevice } = fixture();
  const devices = await listDevices();
  assert.equal(devices.length, 1);
  assert.match(devices[0].title, /Pixel · com\.example\.game/);
  await assert.rejects(openDevice('emulator-5554'), /重新选择/);
  const device = await openDevice(devices[0].id);
  assert.deepEqual(await device.capture(), state.screenshot);
  await device.click(0, 0);
  await device.close();
  await assert.rejects(device.click(0, 0), /已停止/);
  assert.deepEqual(state.taps, [['tap', '0', '0']]);
});

test('排除系统界面、锁屏、未知锁屏状态及多显示器焦点冲突', async () => {
  const { state, listDevices } = fixture();
  for (const dump of [
    unlocked.replace('com.example.game', 'com.android.settings'),
    unlocked.replace('showing=false', 'showing=true'),
    unlocked.replace('KeyguardServiceDelegate', 'unknown'),
    unlocked + '\nmTopFocusedDisplayId=1',
    unlocked + '\nmCurrentFocus=null',
  ]) {
    state.dump = dump;
    assert.deepEqual(await listDevices(), []);
  }
});

test('切换应用、锁屏、尺寸变化均永久停止本次测试', async () => {
  for (const next of [unlocked.replace('game', 'other'), unlocked.replace('1x1', '1x2'), unlocked.replace('false', 'true')]) {
    const { state, listDevices, openDevice } = fixture();
    const [{ id }] = await listDevices();
    const device = await openDevice(id);
    state.dump = next;
    await assert.rejects(device.click(0, 0), /变化|解锁/);
    await assert.rejects(openDevice(id), /重新选择/);
    state.dump = unlocked;
    await assert.rejects(device.capture(), /已停止/);
    assert.deepEqual(state.taps, []);
  }
});

test('截图期间切换应用或实际 PNG 尺寸不匹配时丢弃结果', async () => {
  const { state, listDevices, openDevice } = fixture();
  const [{ id }] = await listDevices();
  const device = await openDevice(id);
  state.afterCapture = () => { state.dump = unlocked.replace('game', 'other'); };
  await assert.rejects(device.capture(), /变化/);
  state.dump = unlocked;
  state.afterCapture = undefined;
  state.screenshot.writeUInt32BE(2, 16);
  await assert.rejects((await openDevice(id)).capture(), /截图无效/);
});

test('拒绝越界、非整数和包含命令的坐标', async () => {
  const { state, listDevices, openDevice } = fixture();
  const [{ id }] = await listDevices();
  for (const x of [-1, 1, NaN, 0.5, '0; reboot']) {
    await assert.rejects((await openDevice(id)).click(x, 0), /坐标/);
  }
  assert.deepEqual(state.taps, []);
});
