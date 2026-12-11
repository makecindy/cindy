import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { ensureBinary } from '../ensure-agent-binaries.mjs';
import { fetchReleaseAsset, installPinnedPlatform } from '../../tools/ripgrep/update.mjs';

const PLATFORM = 'test-fallback-platform';
const CLAUDE_PIN = JSON.parse(fs.readFileSync('tools/claude/latest.json', 'utf8')).version;
const RIPGREP_PIN = JSON.parse(fs.readFileSync('tools/ripgrep/latest.json', 'utf8')).version;
const PI_PIN = JSON.parse(fs.readFileSync('tools/pi/latest.json', 'utf8')).version;

const BIN = Buffer.alloc(4096, 5);
const GZ = zlib.gzipSync(BIN);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

const dirsToClean = [
  path.join('apps', 'claude-code-bin', PLATFORM),
  path.join('apps', 'codex-package-bin', PLATFORM),
  path.join('apps', 'ripgrep-bin', PLATFORM),
  path.join('apps', 'pi-bin', PLATFORM),
];

let server;
let savedCdnBase;

before(async () => {
  server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u === `/manifest-${PLATFORM}-canary.json`) {
      res.end(JSON.stringify({
        claudeCode: { version: CLAUDE_PIN, file: 'x', sha256: sha(GZ), size: GZ.length, binarySha256: sha(BIN) },
        ripgrep: { version: RIPGREP_PIN, file: 'x', sha256: sha(GZ), size: GZ.length, binarySha256: sha(BIN) },
        pi: { version: PI_PIN, file: `pi/${PI_PIN}/${PLATFORM}/pi.dist.tar.gz`, sha256: sha(GZ), size: GZ.length },
      }));
    } else if (
      u === `/claude-code/${CLAUDE_PIN}/${PLATFORM}/claude.gz` ||
      u === `/ripgrep/${RIPGREP_PIN}/${PLATFORM}/rg.gz` ||
      u === `/pi/${PI_PIN}/${PLATFORM}/pi.dist.tar.gz`
    ) {
      res.end(GZ);
    } else {
      res.writeHead(404);
      res.end('nf');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  savedCdnBase = process.env.XDT_CDN_BASE_URL;
  process.env.XDT_CDN_BASE_URL = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (savedCdnBase === undefined) delete process.env.XDT_CDN_BASE_URL;
  else process.env.XDT_CDN_BASE_URL = savedCdnBase;
  for (const d of dirsToClean) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { }
  }
  await new Promise((r) => server.close(r));
});

test('ensureBinary(claude): 上游失败 → 回退 CDN，落地正确二进制 + .version==pin', async () => {
  const binPath = await ensureBinary('claude', PLATFORM, { force: true });
  assert.ok(fs.readFileSync(binPath).equals(BIN), 'binary content == mock CDN binary');
  const ver = fs.readFileSync(path.join(path.dirname(binPath), '.version'), 'utf8').trim();
  assert.equal(ver, CLAUDE_PIN);
});

test('ensureBinary(codex): 完整目录包拒绝单二进制 CDN 回退', async () => {
  await assert.rejects(
    ensureBinary('codex', PLATFORM, { force: true }),
    /directory distribution.*pnpm update:codex-package/s,
  );
  assert.equal(fs.existsSync(path.join('apps', 'codex-package-bin', PLATFORM)), false);
});

test('ensureBinary(pi): dev 启动开启目录包兜底后，上游失败会改走 CDN 目录包，失败不留残留', async () => {
  await assert.rejects(
    ensureBinary('pi', PLATFORM, { force: true, dirDistCdnFallback: true }),
    /upstream: Unknown platform key for pi: test-fallback-platform.*CDN: +Unknown platform key for pi: test-fallback-platform/s,
  );
  const piBinRoot = path.join('apps', 'pi-bin');
  assert.deepEqual(fs.readdirSync(piBinRoot).filter((name) => name.startsWith(PLATFORM)), []);
});

test('ensureBinary(ripgrep): 上游失败 → 回退 CDN，落地正确二进制 + .version==pin', async () => {
  const binPath = await ensureBinary('ripgrep', PLATFORM, { force: true });
  assert.ok(fs.readFileSync(binPath).equals(BIN), 'binary content == mock CDN binary');
  const ver = fs.readFileSync(path.join(path.dirname(binPath), '.version'), 'utf8').trim();
  assert.equal(ver, RIPGREP_PIN);
});

test('installPinnedPlatform(ripgrep): 用 pin 校验过的归档替换带正确 .version 的篡改缓存', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-pinned-test-'));
  try {
    const inner = `ripgrep-${RIPGREP_PIN}-test`;
    fs.mkdirSync(path.join(work, inner));
    fs.writeFileSync(path.join(work, inner, 'rg'), BIN);
    execFileSync('tar', ['-czf', path.join(work, 'rg.tar.gz'), '-C', work, inner]);
    const archive = fs.readFileSync(path.join(work, 'rg.tar.gz'));
    const url = `https://github.com/BurntSushi/ripgrep/releases/download/${RIPGREP_PIN}/${inner}.tar.gz`;
    const pinWith = (archiveSha, assetUrl = url) => ({
      version: RIPGREP_PIN,
      runtimeAssets: { [PLATFORM]: { url: assetUrl, sha256: archiveSha, size: archive.length } },
    });
    const platforms = [{ key: PLATFORM, triple: 'test', archiveExt: 'tar.gz', binFile: 'rg' }];
    const fetchImpl = async (requestedUrl) => { assert.equal(requestedUrl, url); return new Response(archive); };

    const binDir = path.join('apps', 'ripgrep-bin', PLATFORM);
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'rg'), Buffer.alloc(4096, 9));
    fs.writeFileSync(path.join(binDir, '.version'), `${RIPGREP_PIN}\n`);

    await assert.rejects(installPinnedPlatform(PLATFORM, { pin: pinWith(sha(BIN)), fetchImpl, platforms }), /SHA256 mismatch/);
    await assert.rejects(
      installPinnedPlatform(PLATFORM, { pin: pinWith(sha(archive), 'https://example.invalid/rg.tar.gz'), fetchImpl, platforms }),
      /is not https:\/\/github\.com\/BurntSushi\/ripgrep\//,
    );
    const staged = await installPinnedPlatform(PLATFORM, { pin: pinWith(sha(archive)), fetchImpl, platforms });
    assert.equal(staged, path.resolve(binDir, 'rg'));
    assert.ok(fs.readFileSync(staged).equals(BIN), 'staged rg == rg inside the verified archive');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

for (const suffix of ['.tar.gz', '.tar.gz.sha256']) {
  test(`ripgrep retries transient asset failures for ${suffix}`, async () => {
    const url = `https://github.com/BurntSushi/ripgrep/releases/download/15.1.0/test${suffix}`;
    const statuses = [500, 502, 200];
    const delays = [];
    const failures = [];
    const result = await fetchReleaseAsset(url, {
      fetchImpl: async (requestedUrl) => {
        assert.equal(requestedUrl, url);
        const response = new Response('asset', { status: statuses.shift() });
        if (!response.ok) failures.push(response);
        return response;
      },
      wait: async (milliseconds) => { delays.push(milliseconds); },
    });
    assert.equal(await result.text(), 'asset');
    assert.deepEqual(delays, [1_000, 2_000]);
    assert.equal(statuses.length, 0);
    assert.ok(failures.every((response) => response.bodyUsed));
  });
}

test('ripgrep exhausts three attempts before preserving the upstream error', async () => {
  let attempts = 0;
  const delays = [];
  await assert.rejects(fetchReleaseAsset('https://example.invalid/rg', {
    fetchImpl: async () => { attempts++; return new Response('unavailable', { status: 503 }); },
    wait: async (milliseconds) => { delays.push(milliseconds); },
  }), /Download failed 503/);
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [1_000, 2_000]);
});

for (const status of [401, 404]) {
  test(`ripgrep does not retry HTTP ${status}`, async () => {
    let attempts = 0;
    await assert.rejects(fetchReleaseAsset('https://example.invalid/rg', {
      fetchImpl: async () => { attempts++; return new Response('unavailable', { status }); },
      wait: async () => { assert.fail('permanent errors must not retry'); },
    }), new RegExp(`Download failed ${status}`));
    assert.equal(attempts, 1);
  });
}
