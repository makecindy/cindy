import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

import { downloadDirDistFromCdn, downloadFromCdn } from '../agent-binary-cdn-fallback.mjs';
import { isValidDirDist } from '../ensure-agent-binaries.mjs';
import { unpackCdnDist as unpackCodexPackage } from '../../tools/codex-package/update.mjs';
import { unpackCdnDist as unpackPi } from '../../tools/pi/update.mjs';
import { verifyDirDistManifest } from '../../tools/shared/dir-dist-manifest.mjs';

const VERSION = '2.1.186';
const BINARY = Buffer.alloc(2048, 9);
const GZ = zlib.gzipSync(BINARY);

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
const GZ_SHA = sha256(GZ);
const BIN_SHA = sha256(BINARY);

let server;
let base;
let routes;

before(async () => {
  server = http.createServer((req, res) => {
    const urlPath = req.url.split('?')[0];
    const handler = routes.get(urlPath);
    if (typeof handler !== 'function') {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  process.env.XDT_CDN_BASE_URL = base;
});

after(async () => {
  delete process.env.XDT_CDN_BASE_URL;
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  routes = new Map();
});

function tmpBinPath(name = 'claude') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdn-fb-test-'));
  return path.join(dir, name);
}

function serveJson(obj) {
  return (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
}
function serveGz() {
  return (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(GZ);
  };
}
function manifest(field, overrides = {}) {
  return {
    [field]: {
      version: VERSION,
      file: `claude-code/${VERSION}/darwin-arm64/claude.gz`,
      sha256: GZ_SHA,
      size: GZ.length,
      binarySha256: BIN_SHA,
      ...overrides,
    },
  };
}

test('downloadFromCdn: 成功兜底——gunzip 后 binPath 内容正确，sha 全校验', async () => {
  routes.set('/manifest-darwin-arm64-canary.json', serveJson(manifest('claudeCode')));
  routes.set(`/claude-code/${VERSION}/darwin-arm64/claude.gz`, serveGz());

  const binPath = tmpBinPath();
  const r = await downloadFromCdn({ kind: 'claude', version: VERSION, platformKey: 'darwin-arm64', binPath });

  assert.equal(r.gzVerified, true);
  assert.equal(r.binaryVerified, true);
  assert.deepEqual(fs.readFileSync(binPath), BINARY);
  assert.equal(fs.existsSync(`${binPath}.gz.tmp`), false);
  assert.equal(fs.existsSync(`${binPath}.tmp`), false);
});

test('downloadFromCdn: manifest version 不匹配 pin → 跳过 sha 校验仍成功', async () => {
  routes.set('/manifest-darwin-arm64-canary.json', serveJson(manifest('claudeCode', { version: '9.9.9' })));
  routes.set(`/claude-code/${VERSION}/darwin-arm64/claude.gz`, serveGz());

  const binPath = tmpBinPath();
  const r = await downloadFromCdn({ kind: 'claude', version: VERSION, platformKey: 'darwin-arm64', binPath });

  assert.equal(r.gzVerified, false);
  assert.equal(r.binaryVerified, false);
  assert.deepEqual(fs.readFileSync(binPath), BINARY);
});

test('downloadFromCdn: .gz sha256 mismatch → 抛错且不落地', async () => {
  routes.set('/manifest-darwin-arm64-canary.json', serveJson(manifest('claudeCode', { sha256: 'deadbeef'.repeat(8) })));
  routes.set(`/claude-code/${VERSION}/darwin-arm64/claude.gz`, serveGz());

  const binPath = tmpBinPath();
  await assert.rejects(
    () => downloadFromCdn({ kind: 'claude', version: VERSION, platformKey: 'darwin-arm64', binPath }),
    /\.gz sha256 mismatch/,
  );
  assert.equal(fs.existsSync(binPath), false);
});

test('downloadFromCdn: 二进制 binarySha256 mismatch → 抛错', async () => {
  routes.set('/manifest-darwin-arm64-canary.json', serveJson(manifest('claudeCode', { binarySha256: 'cafe'.repeat(16) })));
  routes.set(`/claude-code/${VERSION}/darwin-arm64/claude.gz`, serveGz());

  const binPath = tmpBinPath();
  await assert.rejects(
    () => downloadFromCdn({ kind: 'claude', version: VERSION, platformKey: 'darwin-arm64', binPath }),
    /binary sha256 mismatch/,
  );
  assert.equal(fs.existsSync(binPath), false);
});

test('downloadFromCdn: win32 平台拼出 .exe.gz URL', async () => {
  let hitPath = null;
  routes.set('/manifest-win32-x64-canary.json', serveJson({
    codex: { version: VERSION, file: 'x', sha256: GZ_SHA, size: GZ.length, binarySha256: BIN_SHA },
  }));
  routes.set(`/codex/${VERSION}/win32-x64/codex.exe.gz`, (req, res) => {
    hitPath = req.url.split('?')[0];
    res.writeHead(200);
    res.end(GZ);
  });

  const binPath = tmpBinPath('codex.exe');
  const r = await downloadFromCdn({ kind: 'codex', version: VERSION, platformKey: 'win32-x64', binPath });
  assert.equal(hitPath, `/codex/${VERSION}/win32-x64/codex.exe.gz`);
  assert.equal(r.binaryVerified, true);
});

test('downloadFromCdn: ripgrep 没有 manifest 字段时也按约定 URL 兜底成功', async () => {
  let hitPath = null;
  routes.set(`/ripgrep/${VERSION}/darwin-arm64/rg.gz`, (req, res) => {
    hitPath = req.url.split('?')[0];
    res.writeHead(200);
    res.end(GZ);
  });

  const binPath = tmpBinPath('rg');
  const r = await downloadFromCdn({ kind: 'ripgrep', version: VERSION, platformKey: 'darwin-arm64', binPath });
  assert.equal(hitPath, `/ripgrep/${VERSION}/darwin-arm64/rg.gz`);
  assert.equal(r.gzVerified, false);
  assert.equal(r.binaryVerified, false);
  assert.deepEqual(fs.readFileSync(binPath), BINARY);
});

test('downloadFromCdn: 不支持的 kind 直接抛错', async () => {
  const binPath = tmpBinPath('rg');
  await assert.rejects(
    () => downloadFromCdn({ kind: 'gemini', version: VERSION, platformKey: 'darwin-arm64', binPath }),
    /not supported for kind: gemini/,
  );
});

const CODEX_ENTRYPOINT = Buffer.alloc(2048, 3);
const PI_BINARY = Buffer.alloc(2048, 4);
const CODEX_ARCHIVE_PATH = `/codex-package/${VERSION}/linux-x64/codex-package.dist.tar.gz`;
const PI_ARCHIVE_PATH = `/pi/${VERSION}/linux-x64/pi.dist.tar.gz`;

function packDist(files) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cdn-dist-pack-'));
  try {
    for (const [relativePath, content] of Object.entries(files)) {
      const absolutePath = path.join(work, 'pkg', ...relativePath.split('/'));
      fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
      fs.writeFileSync(absolutePath, content);
    }
    execFileSync('tar', ['-czf', 'dist.tar.gz', '-C', 'pkg', '.'], { cwd: work });
    return fs.readFileSync(path.join(work, 'dist.tar.gz'));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function codexPackageFiles(target = 'x86_64-unknown-linux-musl') {
  return {
    'codex-package.json': JSON.stringify({
      layoutVersion: 1,
      version: VERSION,
      target,
      variant: 'codex',
      entrypoint: 'bin/codex',
      resourcesDir: 'codex-resources',
      pathDir: 'codex-path',
    }),
    'bin/codex': CODEX_ENTRYPOINT,
    'bin/codex-code-mode-host': 'host',
    'codex-path/rg': 'rg',
    'codex-resources/notice.txt': 'resources',
  };
}

function serveDirDist(field, archivePath, archive, overrides = {}) {
  let hits = 0;
  routes.set('/manifest-linux-x64-canary.json', serveJson({
    [field]: { version: VERSION, file: archivePath.slice(1), sha256: sha256(archive), size: archive.length, ...overrides },
  }));
  routes.set(archivePath, (req, res) => {
    hits++;
    res.end(archive);
  });
  return { hits: () => hits };
}

const validCodexDist = (dir) => isValidDirDist(dir, path.join(dir, 'bin', 'codex'));
const validPiDist = (dir) => isValidDirDist(dir, path.join(dir, 'pi'));

function previousRuntime(t, binDir) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cdn-dist-dest-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const destDir = path.join(root, binDir, 'linux-x64');
  fs.mkdirSync(destDir, { recursive: true });
  fs.writeFileSync(path.join(destDir, 'stale.txt'), 'old');
  fs.writeFileSync(path.join(destDir, '.version'), '0.0.1\n');
  return destDir;
}

test('downloadDirDistFromCdn(codex): 校验 sha 与包清单后整体替换旧目录，不留暂存目录', async (t) => {
  const archive = packDist(codexPackageFiles());
  serveDirDist('codexPackage', CODEX_ARCHIVE_PATH, archive);
  const destDir = previousRuntime(t, 'codex-package-bin');

  await downloadDirDistFromCdn({ kind: 'codex', version: VERSION, platformKey: 'linux-x64', destDir, unpack: unpackCodexPackage, validate: validCodexDist });

  assert.deepEqual(fs.readFileSync(path.join(destDir, 'bin', 'codex')), CODEX_ENTRYPOINT);
  assert.equal(fs.readFileSync(path.join(destDir, '.version'), 'utf8').trim(), VERSION);
  assert.equal(fs.existsSync(path.join(destDir, 'stale.txt')), false);
  assert.equal(verifyDirDistManifest(destDir), true);
  assert.deepEqual(fs.readdirSync(path.dirname(destDir)), ['linux-x64']);
});

test('downloadDirDistFromCdn(pi): 包里缺主题文件时按 pi 的规则补齐', async (t) => {
  const archive = packDist({ pi: PI_BINARY, 'photon_rs_bg.wasm': 'wasm' });
  serveDirDist('pi', PI_ARCHIVE_PATH, archive);
  const destDir = previousRuntime(t, 'pi-bin');

  await downloadDirDistFromCdn({ kind: 'pi', version: VERSION, platformKey: 'linux-x64', destDir, unpack: unpackPi, validate: validPiDist });

  assert.deepEqual(fs.readFileSync(path.join(destDir, 'pi')), PI_BINARY);
  assert.deepEqual(
    fs.readFileSync(path.join(destDir, 'theme', 'dark.json')),
    fs.readFileSync(path.join('tools', 'pi', 'theme', 'dark.json')),
  );
  assert.equal(fs.readFileSync(path.join(destDir, '.version'), 'utf8').trim(), VERSION);
  assert.equal(verifyDirDistManifest(destDir), true);
});

for (const [label, files, overrides, expected] of [
  ['sha256 不符', codexPackageFiles(), { sha256: 'ab'.repeat(32) }, /archive sha256 mismatch/],
  ['包内目标平台不符', codexPackageFiles('aarch64-apple-darwin'), {}, /manifest target mismatch/],
]) {
  test(`downloadDirDistFromCdn(codex): ${label}时拒绝安装并保留原目录`, async (t) => {
    const archive = packDist(files);
    serveDirDist('codexPackage', CODEX_ARCHIVE_PATH, archive, overrides);
    const destDir = previousRuntime(t, 'codex-package-bin');

    await assert.rejects(
      downloadDirDistFromCdn({ kind: 'codex', version: VERSION, platformKey: 'linux-x64', destDir, unpack: unpackCodexPackage, validate: validCodexDist }),
      expected,
    );

    assert.equal(fs.readFileSync(path.join(destDir, 'stale.txt'), 'utf8'), 'old');
    assert.equal(fs.readFileSync(path.join(destDir, '.version'), 'utf8').trim(), '0.0.1');
    assert.deepEqual(fs.readdirSync(path.dirname(destDir)), ['linux-x64']);
  });
}

test('downloadDirDistFromCdn: 清单版本与 pin 不一致时不下载', async (t) => {
  const archive = packDist(codexPackageFiles());
  const served = serveDirDist('codexPackage', CODEX_ARCHIVE_PATH, archive, { version: '9.9.9' });
  const destDir = previousRuntime(t, 'codex-package-bin');

  await assert.rejects(
    downloadDirDistFromCdn({ kind: 'codex', version: VERSION, platformKey: 'linux-x64', destDir, unpack: unpackCodexPackage, validate: validCodexDist }),
    new RegExp(`no verifiable codexPackage@${VERSION.replaceAll('.', '\\.')} for linux-x64`),
  );
  assert.equal(served.hits(), 0);
  assert.equal(fs.readFileSync(path.join(destDir, 'stale.txt'), 'utf8'), 'old');
});

test('downloadDirDistFromCdn(codex): 入口是 LFS 占位文件时在替换前拒绝，保留原目录且不留暂存目录', async (t) => {
  const files = codexPackageFiles();
  files['bin/codex'] = 'version https://git-lfs.github.com/spec/v1\noid sha256:' + 'cd'.repeat(32) + '\nsize 4096\n';
  const archive = packDist(files);
  serveDirDist('codexPackage', CODEX_ARCHIVE_PATH, archive);
  const destDir = previousRuntime(t, 'codex-package-bin');

  await assert.rejects(
    downloadDirDistFromCdn({ kind: 'codex', version: VERSION, platformKey: 'linux-x64', destDir, unpack: unpackCodexPackage, validate: validCodexDist }),
    /failed directory validation; keeping the existing runtime/,
  );

  assert.equal(fs.readFileSync(path.join(destDir, 'stale.txt'), 'utf8'), 'old');
  assert.equal(fs.readFileSync(path.join(destDir, '.version'), 'utf8').trim(), '0.0.1');
  assert.deepEqual(fs.readdirSync(path.dirname(destDir)), ['linux-x64']);
});

test('downloadDirDistFromCdn: 未提供 validate 时不下载也不动原目录', async (t) => {
  const archive = packDist(codexPackageFiles());
  const served = serveDirDist('codexPackage', CODEX_ARCHIVE_PATH, archive);
  const destDir = previousRuntime(t, 'codex-package-bin');

  await assert.rejects(
    downloadDirDistFromCdn({ kind: 'codex', version: VERSION, platformKey: 'linux-x64', destDir, unpack: unpackCodexPackage }),
    /requires a validate\(dir\) check/,
  );
  assert.equal(served.hits(), 0);
  assert.equal(fs.readFileSync(path.join(destDir, 'stale.txt'), 'utf8'), 'old');
});
