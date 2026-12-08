import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  TimeoutError,
  resolveTimeouts,
  fetchJsonWithTimeout,
  downloadToFileWithTimeout,
  formatProgressLine,
  createDownloadProgressLogger,
} from '../../tools/shared/fetch-with-timeout.mjs';

let server;
let base;

before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/ok.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ hello: 'world' }));
    } else if (req.url === '/notfound') {
      res.writeHead(404);
      res.end('nope');
    } else if (req.url === '/slow.json') {
    } else if (req.url === '/noheaders') {
    } else if (req.url === '/file') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '4096' });
      res.end(Buffer.alloc(4096, 7));
    } else if (req.url === '/trickle') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      const timer = setInterval(() => res.write(Buffer.alloc(1, 7)), 50);
      res.on('close', () => clearInterval(timer));
    } else if (req.url === '/trickle-short') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      let n = 0;
      const timer = setInterval(() => {
        res.write(Buffer.alloc(1, 7));
        if (++n >= 5) { clearInterval(timer); res.end(); }
      }, 50);
      res.on('close', () => clearInterval(timer));
    } else {
      res.writeHead(500);
      res.end('err');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function tmpPath(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fwt-test-'));
  return path.join(dir, name);
}

test('resolveTimeouts: env 覆盖 > 默认值', () => {
  const def = resolveTimeouts();
  assert.equal(def.connectTimeoutMs, 10_000);
  assert.equal(def.stallTimeoutMs, 15_000);
  assert.equal(def.totalTimeoutMs, 1_800_000);
  assert.equal(def.minThroughputBytesPerSec, 200_000);
  assert.equal(def.throughputWindowMs, 30_000);
  assert.equal(resolveTimeouts({ connectTimeoutMs: 1234 }).connectTimeoutMs, 1234);

  process.env.XDT_AGENTBIN_TOTAL_TIMEOUT_MS = '4242';
  assert.equal(resolveTimeouts().totalTimeoutMs, 4242);
  delete process.env.XDT_AGENTBIN_TOTAL_TIMEOUT_MS;
});

test('resolveTimeouts: 吞吐下限 env 允许 0（禁用），窗口 env 不允许 0', () => {
  process.env.XDT_AGENTBIN_MIN_THROUGHPUT_BPS = '0';
  process.env.XDT_AGENTBIN_THROUGHPUT_WINDOW_MS = '0';
  try {
    const r = resolveTimeouts();
    assert.equal(r.minThroughputBytesPerSec, 0);
    assert.equal(r.throughputWindowMs, 30_000);
  } finally {
    delete process.env.XDT_AGENTBIN_MIN_THROUGHPUT_BPS;
    delete process.env.XDT_AGENTBIN_THROUGHPUT_WINDOW_MS;
  }
  assert.equal(resolveTimeouts({ minThroughputBytesPerSec: 0 }).minThroughputBytesPerSec, 0);
});

test('fetchJsonWithTimeout: 正常返回解析后的 JSON', async () => {
  const json = await fetchJsonWithTimeout(`${base}/ok.json`);
  assert.deepEqual(json, { hello: 'world' });
});

test('fetchJsonWithTimeout: 非 2xx 抛错（带 status + url）', async () => {
  await assert.rejects(() => fetchJsonWithTimeout(`${base}/notfound`), /HTTP 404/);
});

test('fetchJsonWithTimeout: total 超时抛 TimeoutError(kind=total)', async () => {
  await assert.rejects(
    () => fetchJsonWithTimeout(`${base}/slow.json`, {}, { totalTimeoutMs: 150 }),
    (err) => err instanceof TimeoutError && err.kind === 'total',
  );
});

test('fetchJsonWithTimeout: env 覆盖 JSON deadline(优先于 60s 默认)', async () => {
  process.env.XDT_AGENTBIN_TOTAL_TIMEOUT_MS = '150';
  try {
    await assert.rejects(
      () => fetchJsonWithTimeout(`${base}/slow.json`),
      (err) => err instanceof TimeoutError && err.kind === 'total',
    );
  } finally {
    delete process.env.XDT_AGENTBIN_TOTAL_TIMEOUT_MS;
  }
});

test('fetchJsonWithTimeout: 显式入参优先于 env', async () => {
  process.env.XDT_AGENTBIN_TOTAL_TIMEOUT_MS = '600000';
  try {
    await assert.rejects(
      () => fetchJsonWithTimeout(`${base}/slow.json`, {}, { totalTimeoutMs: 150 }),
      (err) => err instanceof TimeoutError && err.kind === 'total',
    );
  } finally {
    delete process.env.XDT_AGENTBIN_TOTAL_TIMEOUT_MS;
  }
});

test('downloadToFileWithTimeout: 正常下载落盘', async () => {
  const dest = tmpPath('bin');
  const { size } = await downloadToFileWithTimeout(`${base}/file`, dest);
  assert.equal(size, 4096);
  assert.equal(fs.statSync(dest).size, 4096);
  assert.equal(fs.existsSync(`${dest}.part`), false);
});

test('downloadToFileWithTimeout: connect 超时抛 TimeoutError(kind=connect)，清理 .part', async () => {
  const dest = tmpPath('bin');
  await assert.rejects(
    () => downloadToFileWithTimeout(`${base}/noheaders`, dest, {}, { connectTimeoutMs: 150 }),
    (err) => err instanceof TimeoutError && err.kind === 'connect',
  );
  assert.equal(fs.existsSync(`${dest}.part`), false);
  assert.equal(fs.existsSync(dest), false);
});

test('downloadToFileWithTimeout: 非 2xx 抛错', async () => {
  const dest = tmpPath('bin');
  await assert.rejects(() => downloadToFileWithTimeout(`${base}/notfound`, dest), /HTTP 404/);
});

test('downloadToFileWithTimeout: 持续龟速抛 TimeoutError(kind=throughput)，清理 .part', async () => {
  const dest = tmpPath('bin');
  await assert.rejects(
    () => downloadToFileWithTimeout(`${base}/trickle`, dest, {}, {
      minThroughputBytesPerSec: 10_000,
      throughputWindowMs: 400,
      stallTimeoutMs: 10_000,
      totalTimeoutMs: 60_000,
    }),
    (err) => err instanceof TimeoutError && err.kind === 'throughput',
  );
  assert.equal(fs.existsSync(`${dest}.part`), false);
  assert.equal(fs.existsSync(dest), false);
});

test('downloadToFileWithTimeout: minThroughputBytesPerSec=0 禁用吞吐判定，龟速下载可完成', async () => {
  const dest = tmpPath('bin');
  const { size } = await downloadToFileWithTimeout(`${base}/trickle-short`, dest, {}, {
    minThroughputBytesPerSec: 0,
    throughputWindowMs: 400,
    stallTimeoutMs: 10_000,
    totalTimeoutMs: 60_000,
  });
  assert.equal(size, 5);
});

test('downloadToFileWithTimeout: onProgress 收到累计字节与 Content-Length 总大小', async () => {
  const dest = tmpPath('bin');
  const calls = [];
  await downloadToFileWithTimeout(`${base}/file`, dest, {}, {
    onProgress: (p) => calls.push(p),
  });
  assert.ok(calls.length >= 1);
  const last = calls[calls.length - 1];
  assert.equal(last.receivedBytes, 4096);
  assert.equal(last.totalBytes, 4096);
  for (let i = 1; i < calls.length; i++) assert.ok(calls[i].receivedBytes >= calls[i - 1].receivedBytes);
});

test('downloadToFileWithTimeout: chunked 响应 totalBytes 为 null，回调抛错不影响下载', async () => {
  const dest = tmpPath('bin');
  const calls = [];
  const { size } = await downloadToFileWithTimeout(`${base}/trickle-short`, dest, {}, {
    minThroughputBytesPerSec: 0,
    onProgress: (p) => {
      calls.push(p);
      throw new Error('progress callback boom');
    },
  });
  assert.equal(size, 5);
  assert.ok(calls.length >= 1);
  assert.equal(calls[0].totalBytes, null);
});

test('formatProgressLine: 有/无总大小两种形态', () => {
  assert.equal(
    formatProgressLine({ receivedBytes: 100 * 1024 * 1024, totalBytes: 200 * 1024 * 1024, bytesPerSec: 1.5 * 1024 * 1024 }),
    '50% 100.0/200.0MB @ 1.5MB/s',
  );
  assert.equal(
    formatProgressLine({ receivedBytes: 3 * 1024 * 1024, totalBytes: null, bytesPerSec: 512 * 1024 }),
    '3.0MB @ 0.5MB/s',
  );
});

test('createDownloadProgressLogger: 按 intervalMs 节流，输出走注入的 writeLine', async () => {
  const lines = [];
  const { onProgress, finish } = createDownloadProgressLogger('claude darwin-arm64', {
    intervalMs: 50,
    writeLine: (l) => lines.push(l),
  });
  onProgress({ receivedBytes: 1024, totalBytes: 4096 });
  onProgress({ receivedBytes: 2048, totalBytes: 4096 });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^ {2}\[claude darwin-arm64\] 25% /);
  await new Promise((r) => setTimeout(r, 60));
  onProgress({ receivedBytes: 4096, totalBytes: 4096 });
  assert.equal(lines.length, 2);
  assert.match(lines[1], /100% 0\.0\/0\.0MB/);
  finish();
});

test('downloadToFileWithTimeout: 窗口未攒满前不评估吞吐（短小下载不误伤）', async () => {
  const dest = tmpPath('bin');
  const { size } = await downloadToFileWithTimeout(`${base}/trickle-short`, dest, {}, {
    minThroughputBytesPerSec: 10_000,
    throughputWindowMs: 5_000,
    stallTimeoutMs: 10_000,
    totalTimeoutMs: 60_000,
  });
  assert.equal(size, 5);
});
