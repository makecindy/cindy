import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';

export const UPDATE_PARTS_EDGES = 'update-edges.bin';
export const UPDATE_PART_MIN_BYTES = 1_000_000;

const CONCURRENCY = 4;
const MACHO_64 = 0xfeedfacf;
const MACHO_HEADER_BYTES = 32;
const LC_CODE_SIGNATURE = 0x1d;
const WHOLE_FILE = Object.freeze({ head: 0, tail: 0 });

function readAt(fd, position, length) {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const count = fs.readSync(fd, buffer, filled, length - filled, position + filled);
    if (count === 0) throw new Error('unexpected_end_of_file');
    filled += count;
  }
  return buffer;
}

export function signatureEdges(fd, size) {
  if (size <= MACHO_HEADER_BYTES) return WHOLE_FILE;
  const header = readAt(fd, 0, MACHO_HEADER_BYTES);
  if (header.readUInt32LE(0) !== MACHO_64) return WHOLE_FILE;
  const commandBytes = header.readUInt32LE(20);
  const head = MACHO_HEADER_BYTES + commandBytes;
  if (head >= size) return WHOLE_FILE;
  const commands = readAt(fd, MACHO_HEADER_BYTES, commandBytes);
  let offset = 0;
  for (let index = 0; index < header.readUInt32LE(16) && offset + 16 <= commandBytes; index++) {
    const commandSize = commands.readUInt32LE(offset + 4);
    if (commands.readUInt32LE(offset) === LC_CODE_SIGNATURE) {
      const signature = commands.readUInt32LE(offset + 8);
      return signature > head && signature < size ? { head, tail: size - signature } : WHOLE_FILE;
    }
    if (commandSize < 8) return WHOLE_FILE;
    offset += commandSize;
  }
  return WHOLE_FILE;
}

function measured(digest, onBytes = () => {}) {
  return async function* (source) {
    for await (const chunk of source) {
      digest.update(chunk);
      onBytes(chunk.length);
      yield chunk;
    }
  };
}

function bodyStream(file, { head, tail, size }) {
  return fs.createReadStream(file, { start: head, end: size - tail - 1 });
}

async function describeFile(root, relative) {
  const file = path.join(root, relative);
  const stat = fs.statSync(file);
  const fd = fs.openSync(file, 'r');
  let edges, head, tail;
  try {
    edges = signatureEdges(fd, stat.size);
    head = readAt(fd, 0, edges.head);
    tail = readAt(fd, stat.size - edges.tail, edges.tail);
  } finally {
    fs.closeSync(fd);
  }
  const whole = createHash('sha256').update(head);
  const body = createHash('sha256');
  for await (const chunk of bodyStream(file, { ...edges, size: stat.size })) {
    whole.update(chunk);
    body.update(chunk);
  }
  return {
    edges: Buffer.concat([head, tail]),
    entry: {
      path: relative.split(path.sep).join('/'),
      mode: stat.mode & 0o777,
      size: stat.size,
      sha256: whole.update(tail).digest('hex'),
      ...edges,
      bodySha256: body.digest('hex'),
    },
  };
}

async function writePart(file, entry, outputDir) {
  const temporary = path.join(outputDir, `.cindy-part-${entry.bodySha256}.tmp`);
  const digest = createHash('sha256');
  let size = 0;
  try {
    await pipeline(
      bodyStream(file, entry),
      createGzip(),
      measured(digest, (count) => { size += count; }),
      fs.createWriteStream(temporary, { flags: 'wx' }),
    );
    const sha256 = digest.digest('hex');
    const name = `cindy-part-${sha256}.gz`;
    fs.renameSync(temporary, path.join(outputDir, name));
    return { file: name, sha256, size };
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

async function publishedFile(file) {
  const digest = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
  return { file: path.basename(file), sha256: digest.digest('hex'), size: fs.statSync(file).size };
}

async function mapConcurrently(items, work) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  }));
  return results;
}

function largeFiles(root, directory = '') {
  return fs.readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap((item) => {
    const relative = path.join(directory, item.name);
    if (item.isDirectory()) return largeFiles(root, relative);
    return item.isFile() && fs.statSync(path.join(root, relative)).size >= UPDATE_PART_MIN_BYTES ? [relative] : [];
  });
}

export async function createMacUpdateParts({ appPath, artifactDir, baseName, version, arch, run = execFileSync }) {
  const appName = path.basename(appPath);
  const stagingDir = path.join(artifactDir, '.update-parts');
  const stagedApp = path.join(stagingDir, appName);
  const archive = path.join(artifactDir, `${baseName}-parts.zip`);
  const index = path.join(artifactDir, `${baseName}-parts.json`);
  fs.rmSync(stagingDir, { recursive: true, force: true });
  for (const file of [archive, index]) fs.rmSync(file, { force: true });
  fs.mkdirSync(stagingDir, { recursive: true });
  try {
    const parts = new Map();
    const described = await mapConcurrently(largeFiles(appPath), async (relative) => {
      const { edges, entry } = await describeFile(appPath, relative);
      if (!parts.has(entry.bodySha256)) {
        parts.set(entry.bodySha256, writePart(path.join(appPath, relative), entry, artifactDir));
      }
      return { edges, entry: { ...entry, part: await parts.get(entry.bodySha256) } };
    });
    run('/bin/cp', ['-Rcp', appPath, stagedApp], { stdio: 'inherit' });
    for (const { entry } of described) fs.rmSync(path.join(stagedApp, entry.path));
    fs.writeFileSync(path.join(stagingDir, UPDATE_PARTS_EDGES), Buffer.concat(described.map(({ edges }) => edges)));
    run('/usr/bin/ditto', ['-c', '-k', '--norsrc', '--noextattr', stagingDir, archive], { stdio: 'inherit' });
    const smallFiles = await publishedFile(archive);
    fs.writeFileSync(index, JSON.stringify({
      schemaVersion: 1, version, arch, app: appName, package: smallFiles, files: described.map(({ entry }) => entry),
    }));
    const published = new Map(described.map(({ entry }) => [entry.part.file, entry.part]));
    const artifact = (role, { file, sha256, size }) => ({ role, name: file, sha256, size });
    return [
      artifact('update-parts', await publishedFile(index)),
      ...[smallFiles, ...published.values()].map((file) => artifact('update-part', file)),
    ];
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}
