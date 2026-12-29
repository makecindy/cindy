import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';

const { query, getInstanceConfig } = vi.hoisted(() => ({ query: vi.fn(), getInstanceConfig: vi.fn() }));
vi.mock('../../instance-runtime/config.js', () => ({ getInstanceConfig }));
vi.mock('node:child_process', () => ({ execFile: query }));
vi.mock('node:util', () => ({ promisify: () => query }));
vi.mock('node:os', () => ({ default: { hostname: vi.fn() } }));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  vi.mocked(os.hostname).mockReturnValue('DashdeMacBook-Pro.local');
});
afterEach(() => vi.restoreAllMocks());

describe('deviceName', () => {
  it('shares the pending lookup and reuses its result across reads and initialization', async () => {
    let finish!: (result: { stdout: string }) => void;
    query.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { deviceName, initializeDeviceName } = await import('../deviceName');
    const ready = initializeDeviceName();
    expect(initializeDeviceName()).toBe(ready);
    expect(deviceName()).toBe('DashdeMacBook-Pro');
    finish({ stdout: '  Dash的 MacBook Pro.local\n' });
    await ready;
    await initializeDeviceName();
    expect(deviceName()).toBe('Dash的 MacBook Pro.local');
    expect(deviceName()).toBe('Dash的 MacBook Pro.local');
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith('/usr/sbin/scutil', ['--get', 'ComputerName'], {
      encoding: 'utf8',
      timeout: 500,
      maxBuffer: 16 * 1024,
      killSignal: 'SIGKILL',
    });
  });

  it.each(['throw', 'reject'])('caches fallback when the OS lookup fails via %s', async (mode) => {
    const error = Object.assign(new Error('scutil timed out'), { code: 'ETIMEDOUT' });
    if (mode === 'reject') query.mockRejectedValue(error);
    else
      query.mockImplementation(() => {
        throw error;
      });
    const { deviceName, initializeDeviceName } = await import('../deviceName');
    await initializeDeviceName();
    await initializeDeviceName();
    expect(deviceName()).toBe('DashdeMacBook-Pro');
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('falls back when ComputerName is blank', async () => {
    query.mockResolvedValue({ stdout: ' \n' });
    const { deviceName, initializeDeviceName } = await import('../deviceName');
    await initializeDeviceName();
    expect(deviceName()).toBe('DashdeMacBook-Pro');
  });

  it.each(['win32', 'linux'] as const)('does not run scutil on %s', async (platform) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
    vi.mocked(os.hostname).mockReturnValue('  WORK-PC  ');
    const { deviceName, initializeDeviceName } = await import('../deviceName');
    await initializeDeviceName();
    expect(deviceName()).toBe('WORK-PC');
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    [' Mac.LOCAL. ', 'Mac'],
    ['Mac.local.example', 'Mac.local.example'],
    ['Mac.example.com', 'Mac.example.com'],
    [' ', 'Unknown Device'],
    ['.local', 'Unknown Device'],
  ])('normalizes fallback hostname %j to %j', async (hostname, expected) => {
    query.mockResolvedValue({ stdout: '' });
    vi.mocked(os.hostname).mockReturnValue(hostname);
    const { deviceName, initializeDeviceName } = await import('../deviceName');
    await initializeDeviceName();
    expect(deviceName()).toBe(expected);
  });

  it.each([
    { name: 'orca-archive', suffix: ' · Dev · orca-archive' },
    { name: null, suffix: ' · Dev' },
    { name: 'dev', suffix: ' · Dev' },
    { name: 'DeV', suffix: ' · Dev' },
  ])('labels isolated development devices with $suffix', async ({ name, suffix }) => {
    query.mockResolvedValue({ stdout: 'Test Mac' });
    const { configureIsolatedDevDeviceName, deviceName, initializeDeviceName, localDeviceNameCandidates } = await import('../deviceName');
    configureIsolatedDevDeviceName(name);
    expect(deviceName()).toBe(`DashdeMacBook-Pro${suffix}`);
    await initializeDeviceName();
    expect(deviceName()).toBe(`Test Mac${suffix}`);
    expect(localDeviceNameCandidates()).toEqual([`Test Mac${suffix}`, 'DashdeMacBook-Pro', 'Test Mac']);
  });

  it('keeps the instance name when a long computer name reaches the relay limit', async () => {
    vi.mocked(os.hostname).mockReturnValue('💻'.repeat(50));
    const { configureIsolatedDevDeviceName, deviceName } = await import('../deviceName');
    configureIsolatedDevDeviceName('orca-archive');
    expect(deviceName()).toMatch(/^(?:💻)+ · Dev · orca-archive$/u);
    expect(deviceName().length).toBeLessThanOrEqual(64);
  });

  it('keeps the explicitly provisioned device name', async () => {
    getInstanceConfig.mockReturnValue({ deviceName: 'Cloud workspace' });
    const { configureIsolatedDevDeviceName, deviceName } = await import('../deviceName');
    configureIsolatedDevDeviceName('orca-archive');
    expect(deviceName()).toBe('Cloud workspace');
  });
});
