import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { decodeAotMessage, encodeAotMessage } from '../jsonlProtocol';
import { spawnAotHelperProcess } from '../aotHelperProcess';
import { AOT_HELPER_NAMES, aotHelperBinaryPath, isAotHelperEnabled, startAotHelper } from '../aotHelperHost';

class FakeFallback extends EventEmitter {
  posted: unknown[] = [];
  killCalls = 0;

  constructor(private readonly onPost?: () => void) {
    super();
  }

  postMessage(message: unknown) {
    this.posted.push(message);
    this.onPost?.();
  }

  kill() {
    this.killCalls += 1;
    return true;
  }
}

it('round-trips bigint and binary payloads through the JSONL codec', () => {
  const payload = {
    text: '报告',
    bytes: new Uint8Array([0, 1, 2, 127, 128, 255]),
    buffer: Buffer.from('buffer-bytes'),
    dev: 12345678901234567890n,
    nested: { list: [null, true, 42, 'x'] },
  };
  const decoded = decodeAotMessage(encodeAotMessage(payload)) as {
    text: string;
    bytes: Uint8Array;
    buffer: Uint8Array;
    dev: bigint;
    nested: unknown;
  };
  expect(decoded.text).toBe('报告');
  expect(decoded.bytes).toBeInstanceOf(Uint8Array);
  expect([...decoded.bytes]).toEqual([0, 1, 2, 127, 128, 255]);
  expect(decoded.buffer).toBeInstanceOf(Uint8Array);
  expect(Buffer.from(decoded.buffer).toString()).toBe('buffer-bytes');
  expect(decoded.dev).toBe(12345678901234567890n);
  expect(decoded.nested).toEqual({ list: [null, true, 42, 'x'] });
});

it('parses the unified helper switch and binary paths', () => {
  expect(isAotHelperEnabled('beta-probe', {})).toBe(false);
  expect(isAotHelperEnabled('beta-probe', { CINDY_AOT_HELPERS: '' })).toBe(false);
  expect(isAotHelperEnabled('beta-probe', { CINDY_AOT_HELPERS: '0' })).toBe(false);
  expect(isAotHelperEnabled('beta-probe', { CINDY_AOT_HELPERS: 'false' })).toBe(false);
  expect(isAotHelperEnabled('beta-probe', { CINDY_AOT_HELPERS: '1' })).toBe(true);
  expect(isAotHelperEnabled('beta-probe', { CINDY_AOT_HELPERS: 'all' })).toBe(true);
  expect(isAotHelperEnabled('beta-probe', { CINDY_AOT_HELPERS: '*' })).toBe(true);
  expect(isAotHelperEnabled('beta-probe', { CINDY_AOT_HELPERS: 'directory-probe, beta-probe' })).toBe(true);
  expect(isAotHelperEnabled('beta-probe', { CINDY_AOT_HELPERS: 'review-pdf' })).toBe(false);
  const roots = { packaged: false, resourcesPath: '/res', appPath: '/app' };
  expect(aotHelperBinaryPath('beta-probe', roots, 'darwin')).toBe('/app/resources/tools/aot/beta-probe');
  expect(aotHelperBinaryPath('beta-probe', roots, 'win32')).toBe('/app/resources/tools/aot/beta-probe.exe');
  expect(aotHelperBinaryPath('beta-probe', { packaged: true, resourcesPath: '/res', appPath: '/app' }, 'linux'))
    .toBe('/res/tools/aot/beta-probe');
});

it('keeps the utilityProcess fallback when the switch is off or the binary is missing', async () => {
  const restored = process.env.CINDY_AOT_HELPERS;
  delete process.env.CINDY_AOT_HELPERS;
  try {
    for (const name of AOT_HELPER_NAMES) {
      const fallback = new FakeFallback();
      expect(startAotHelper(name, { fallback: () => fallback })).toBe(fallback);
    }
  } finally {
    if (restored === undefined) delete process.env.CINDY_AOT_HELPERS;
    else process.env.CINDY_AOT_HELPERS = restored;
  }
  const missing = new FakeFallback();
  const helper = startAotHelper('beta-probe', {
    binary: path.join(os.tmpdir(), 'missing-cindy-aot-helper'),
    fallback: () => missing,
  });
  expect(helper).toBe(missing);
  await new Promise(resolve => setImmediate(resolve));
});

it('falls back and replays the pending request when the AOT child exits before replying', async () => {
  const posted = Promise.withResolvers<void>();
  const fallback = new FakeFallback(() => posted.resolve());
  const helper = spawnAotHelperProcess({
    binary: process.execPath,
    args: ['-e', 'process.exit(1)'],
    fallback: () => fallback,
  });
  const received = new Promise<unknown>(resolve => helper.on('message', value => resolve(value)));
  helper.postMessage({ request: 'pending' });
  await posted.promise;
  expect(fallback.posted).toEqual([{ request: 'pending' }]);
  fallback.emit('message', { ok: true });
  expect(await received).toEqual({ ok: true });
  expect(helper.kill()).toBe(true);
  expect(fallback.killCalls).toBe(1);
});

it('keeps captured stderr flowing when the AOT child fails before replying', async () => {
  const fallback = new FakeFallback();
  const helper = spawnAotHelperProcess({
    binary: process.execPath,
    args: ['-e', 'process.stderr.write("boom"); process.exit(1)'],
    captureStderr: true,
    fallback: () => fallback,
  });
  const stderr = await new Promise<string>(resolve => {
    let text = '';
    helper.stderr?.on('data', (chunk) => {
      text += String(chunk);
      if (text.includes('boom')) resolve(text);
    });
  });
  expect(stderr).toContain('boom');
  expect(typeof helper.kill()).toBe('boolean');
});
