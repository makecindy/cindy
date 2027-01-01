import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';

import { parsePackageArgs } from '../../apps/desktop/scripts/ci/package-lib.mjs';
import {
  UPDATE_PARTS_EDGES,
  UPDATE_PART_MIN_BYTES,
  createMacUpdateParts,
  signatureEdges,
} from '../../apps/desktop/scripts/ci/update-parts.mjs';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const code = (seed, length = UPDATE_PART_MIN_BYTES) => {
  const block = createHash('sha512').update(seed).digest();
  return Buffer.concat(Array.from({ length: Math.ceil(length / block.length) }, () => block), length);
};

function machO({ body, signature, version = 1, magic = 0xfeedfacf, signed = true, signatureOffset }) {
  const commands = Buffer.alloc(24 + 16);
  commands.writeUInt32LE(0x1b, 0);
  commands.writeUInt32LE(24, 4);
  commands.writeUInt32LE(version, 8);
  commands.writeUInt32LE(signed ? 0x1d : 0x26, 24);
  commands.writeUInt32LE(16, 28);
  commands.writeUInt32LE(signatureOffset ?? 32 + commands.length + body.length, 32);
  commands.writeUInt32LE(signature.length, 36);
  const header = Buffer.alloc(32);
  header.writeUInt32LE(magic, 0);
  header.writeUInt32LE(2, 16);
  header.writeUInt32LE(commands.length, 20);
  return Buffer.concat([header, commands, body, signature]);
}

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-update-parts-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeApp(root, files) {
  const app = path.join(root, 'Cindy.app');
  for (const [relative, { bytes, mode = 0o644 }] of Object.entries(files)) {
    const file = path.join(app, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    fs.chmodSync(file, mode);
  }
  return app;
}

const onMac = process.platform === 'darwin';
const copyInsteadOfArchiving = (command, args) => {
  const [source, destination] = args.slice(-2);
  if (command === '/bin/cp') fs.cpSync(source, destination, { recursive: true, verbatimSymlinks: true });
  else {
    fs.cpSync(source, `${destination}.contents`, { recursive: true, verbatimSymlinks: true });
    fs.writeFileSync(destination, 'archive');
  }
};

async function build(app, artifactDir) {
  fs.mkdirSync(artifactDir, { recursive: true });
  const files = await createMacUpdateParts({
    appPath: app, artifactDir, baseName: 'cindy-1.2.3-arm64', version: '1.2.3', arch: 'arm64',
    ...(onMac ? {} : { run: copyInsteadOfArchiving }),
  });
  const archive = path.join(artifactDir, 'cindy-1.2.3-arm64-parts.zip');
  const opened = `${archive}.contents`;
  if (onMac) execFileSync('/usr/bin/ditto', ['-x', '-k', archive, opened]);
  return { files, opened, index: JSON.parse(fs.readFileSync(path.join(artifactDir, 'cindy-1.2.3-arm64-parts.json'), 'utf8')) };
}

function restore({ opened, index }, artifactDir) {
  const edges = fs.readFileSync(path.join(opened, UPDATE_PARTS_EDGES));
  let offset = 0;
  for (const { path: relative, mode, head, tail, part } of index.files) {
    const body = gunzipSync(fs.readFileSync(path.join(artifactDir, part.file)));
    const file = path.join(opened, index.app, relative);
    fs.writeFileSync(file, Buffer.concat([
      edges.subarray(offset, offset + head), body, edges.subarray(offset + head, offset + head + tail),
    ]));
    fs.chmodSync(file, mode);
    offset += head + tail;
  }
  assert.equal(offset, edges.length);
  return path.join(opened, index.app);
}

function snapshot(directory, relative = '') {
  return fs.readdirSync(path.join(directory, relative), { withFileTypes: true }).flatMap((item) => {
    const name = path.join(relative, item.name);
    const file = path.join(directory, name);
    if (item.isSymbolicLink()) return [[name, 'link', fs.readlinkSync(file)]];
    if (item.isDirectory()) return [[name, 'directory'], ...snapshot(directory, name)];
    return [[name, fs.statSync(file).mode & 0o777, sha256(fs.readFileSync(file))]];
  });
}

test('small package plus parts restores the signed app byte for byte', async (t) => {
  const root = temporaryDirectory(t);
  const app = writeApp(root, {
    'Contents/Info.plist': { bytes: 'plist' },
    'Contents/MacOS/Cindy': { bytes: machO({ body: code('main'), signature: code('signature', 900) }), mode: 0o755 },
    'Contents/Frameworks/Engine.framework/Versions/A/Engine': { bytes: machO({ body: code('engine'), signature: code('engine signature', 700) }), mode: 0o755 },
    'Contents/Resources/app.asar': { bytes: code('asar', UPDATE_PART_MIN_BYTES + 7) },
    'Contents/Resources/copy.asar': { bytes: code('asar', UPDATE_PART_MIN_BYTES + 7) },
    'Contents/Resources/just-below.bin': { bytes: code('below', UPDATE_PART_MIN_BYTES - 1) },
  });
  fs.symlinkSync('A', path.join(app, 'Contents/Frameworks/Engine.framework/Versions/Current'));
  const artifactDir = path.join(root, 'artifacts');
  const built = await build(app, artifactDir);

  assert.deepEqual(built.index.files.map(({ path: name }) => name).sort(), [
    'Contents/Frameworks/Engine.framework/Versions/A/Engine',
    'Contents/MacOS/Cindy', 'Contents/Resources/app.asar', 'Contents/Resources/copy.asar',
  ]);
  for (const { path: name } of built.index.files) assert.equal(fs.existsSync(path.join(built.opened, 'Cindy.app', name)), false);
  assert.deepEqual(built.files.map(({ role }) => role), ['update-parts', ...Array(4).fill('update-part')]);
  assert.deepEqual([built.files[0].name, built.files[1].name], ['cindy-1.2.3-arm64-parts.json', built.index.package.file]);
  for (const { name, sha256: digest, size } of built.files) {
    const bytes = fs.readFileSync(path.join(artifactDir, name));
    assert.deepEqual({ digest: sha256(bytes), size: bytes.length }, { digest, size });
    assert.match(name, /^[\w.-]+$/);
  }
  assert.deepEqual(snapshot(restore(built, artifactDir)), snapshot(app));
  assert.deepEqual(fs.readdirSync(artifactDir).filter((name) => name.startsWith('.')), []);
});

test('re-signing keeps the part, while changed code produces another one', async (t) => {
  const root = temporaryDirectory(t);
  const partOf = async (name, options) => {
    const directory = path.join(root, name);
    const app = writeApp(directory, { 'Contents/MacOS/Cindy': { bytes: machO(options), mode: 0o755 } });
    return (await build(app, path.join(directory, 'artifacts'))).index.files[0];
  };
  const first = await partOf('first', { body: code('main'), signature: code('one', 900), version: 1 });
  const signedAgain = await partOf('signed-again', { body: code('main'), signature: code('two', 1200), version: 2 });
  const changed = await partOf('changed', { body: code('other'), signature: code('one', 900), version: 1 });

  assert.equal(signedAgain.bodySha256, first.bodySha256);
  assert.deepEqual(signedAgain.part, first.part);
  assert.notEqual(signedAgain.sha256, first.sha256);
  assert.notEqual(changed.bodySha256, first.bodySha256);
});

test('files without one plain 64-bit code signature are kept whole', (t) => {
  const root = temporaryDirectory(t);
  const body = code('body', 4096);
  const signature = code('signature', 512);
  const whole = {
    universal: Buffer.concat([Buffer.from('cafebabe00000002', 'hex'), body]),
    'big-endian': machO({ body, signature, magic: 0xcffaedfe }),
    unsigned: machO({ body, signature, signed: false }),
    'signature before the code': machO({ body, signature, signatureOffset: 16 }),
    'signature past the end': machO({ body, signature, signatureOffset: 1 << 30 }),
    'cut short': machO({ body, signature }).subarray(0, 40),
    text: Buffer.from('plain text that is longer than a Mach-O header'),
    empty: Buffer.alloc(0),
  };
  const edgesOf = (bytes) => {
    const file = path.join(root, 'file');
    fs.writeFileSync(file, bytes);
    const fd = fs.openSync(file, 'r');
    try {
      return signatureEdges(fd, bytes.length);
    } finally {
      fs.closeSync(fd);
    }
  };
  for (const [name, bytes] of Object.entries(whole)) assert.deepEqual(edgesOf(bytes), { head: 0, tail: 0 }, name);
  assert.deepEqual(edgesOf(machO({ body, signature })), { head: 72, tail: 512 });
});

test('a failed archive leaves no staging directory behind', async (t) => {
  const root = temporaryDirectory(t);
  const app = writeApp(root, { 'Contents/Resources/app.asar': { bytes: code('asar') } });
  const artifactDir = path.join(root, 'artifacts');
  fs.mkdirSync(artifactDir);
  await assert.rejects(createMacUpdateParts({
    appPath: app, artifactDir, baseName: 'cindy-1.2.3-arm64', version: '1.2.3', arch: 'arm64',
    run: () => { throw new Error('disk full'); },
  }), /disk full/);
  assert.deepEqual(fs.readdirSync(artifactDir).filter((name) => name.startsWith('.')), []);
});

test('--update-parts is limited to signed macOS release packages', () => {
  const mac = { platform: 'darwin', arch: 'arm64' };
  const release = ['--region', 'global', '--version', '1.2.3'];
  assert.equal(parsePackageArgs(release, mac).updateParts, false);
  assert.equal(parsePackageArgs([...release, '--update-parts'], mac).updateParts, true);
  for (const [args, host] of [
    [['--update-parts'], mac],
    [[...release, '--update-parts', '--allow-unsigned'], mac],
    [[...release, '--update-parts', '--no-sign'], mac],
    [[...release, '--update-parts', '--stage', 'build'], mac],
    [[...release, '--update-parts'], { platform: 'win32', arch: 'x64' }],
    [[...release, '--update-parts'], { platform: 'linux', arch: 'x64' }],
  ]) assert.throws(() => parsePackageArgs(args, host), /--update-parts/, args.join(' '));
});
