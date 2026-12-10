import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type BinaryAbi = { kind: 'node'; modules: string } | { kind: 'napi' } | { kind: 'none' };
export type BinaryInfo = { format: 'elf' | 'macho' | 'pe'; arches: string[]; abi: BinaryAbi };
export type ProbeBinary = BinaryInfo & { file: string; sha256: string };
export type ProbeRuntime = {
  kind: 'node' | 'electron';
  version: string;
  modules: string;
  napi: string;
  platform: string;
  arch: string;
  execPath: string;
};
export type NativeAbiProbeReport = {
  schemaVersion: 1;
  runtime: ProbeRuntime;
  betterSqlite3: { version: string; binary: ProbeBinary; userVersion: number; matched: number; integrity: string };
  sqliteVec: { binary: ProbeBinary; version: string; nearest: number[] };
  nodePty: { version: string; binary: ProbeBinary; echoed: boolean; exitCode: number };
  sharp: { version: string; binary: ProbeBinary; libvips: string; width: number; height: number; first: number[]; last: number[] };
};
export type NativeAbiProbeInput = { require: NodeJS.Require; sqliteVec: string; temporary: string; trace?: (stage: string) => void };

type Statement = { run(...values: unknown[]): unknown; get(...values: unknown[]): unknown; all(...values: unknown[]): unknown[] };
type ProbeDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): Statement;
  pragma(sql: string, options?: { simple: boolean }): unknown;
  transaction(run: () => void): () => void;
  loadExtension(file: string): unknown;
  close(): unknown;
};
type ProbePty = {
  onData(listener: (data: string) => void): unknown;
  onExit(listener: (event: { exitCode: number }) => void): unknown;
  kill(): void;
};
type SharpPipeline = {
  flop(): SharpPipeline;
  resize(width: number, height: number, options: { kernel: string }): SharpPipeline;
  png(): SharpPipeline;
  raw(): SharpPipeline;
  toBuffer(): Promise<Buffer>;
  toBuffer(options: { resolveWithObject: true }): Promise<{ data: Buffer; info: { width: number; height: number; channels: number } }>;
};
type SharpModule = ((input: Buffer, options?: { raw: { width: number; height: number; channels: number } }) => SharpPipeline) & {
  versions: { vips: string };
};

const MACHO_ARCH: Record<number, string> = { 0x01000007: 'x64', 0x0100000c: 'arm64', 7: 'ia32' };
const ELF_ARCH: Record<number, string> = { 0x3e: 'x64', 0xb7: 'arm64', 0x03: 'ia32' };
const PE_ARCH: Record<number, string> = { 0x8664: 'x64', 0xaa64: 'arm64', 0x14c: 'ia32' };

export function describeBinary(bytes: Buffer): BinaryInfo | null {
  const text = bytes.toString('latin1');
  const nodeAbi = /node_register_module_v(\d+)/.exec(text);
  const abi: BinaryAbi = nodeAbi
    ? { kind: 'node', modules: nodeAbi[1] }
    : text.includes('napi_register_module_v1') ? { kind: 'napi' } : { kind: 'none' };
  const name = (table: Record<number, string>, value: number) => table[value] ?? `unknown-${value.toString(16)}`;
  if (bytes.length >= 20 && bytes.readUInt32BE(0) === 0x7f454c46) {
    return { format: 'elf', arches: [name(ELF_ARCH, bytes.readUInt16LE(0x12))], abi };
  }
  if (bytes.length >= 8 && [0xfeedfacf, 0xfeedface].includes(bytes.readUInt32LE(0))) {
    return { format: 'macho', arches: [name(MACHO_ARCH, bytes.readInt32LE(4))], abi };
  }
  if (bytes.length >= 8 && [0xcafebabe, 0xcafebabf].includes(bytes.readUInt32BE(0))) {
    const stride = bytes.readUInt32BE(0) === 0xcafebabf ? 32 : 20;
    const count = bytes.readUInt32BE(4);
    if (count === 0 || bytes.length < 8 + count * stride) return null;
    return { format: 'macho', arches: Array.from({ length: count }, (_, i) => name(MACHO_ARCH, bytes.readInt32BE(8 + i * stride))), abi };
  }
  if (bytes.length >= 0x40 && bytes.toString('latin1', 0, 2) === 'MZ') {
    const header = bytes.readUInt32LE(0x3c);
    if (bytes.length < header + 6 || bytes.readUInt32LE(header) !== 0x4550) return null;
    return { format: 'pe', arches: [name(PE_ARCH, bytes.readUInt16LE(header + 4))], abi };
  }
  return null;
}

export function inspectBinary(file: string): ProbeBinary {
  const bytes = fs.readFileSync(file);
  const info = describeBinary(bytes);
  if (!info) throw new Error(`Not a native binary: ${file}`);
  return { file, sha256: createHash('sha256').update(bytes).digest('hex'), ...info };
}

function packageVersion(require: NodeJS.Require, name: string) {
  for (const parent of require.resolve.paths(name) ?? []) {
    const manifest = path.join(parent, name, 'package.json');
    if (fs.existsSync(manifest)) return String(JSON.parse(fs.readFileSync(manifest, 'utf8')).version);
  }
  throw new Error(`Cannot locate package ${name}`);
}

function loadedBinary(require: NodeJS.Require, pattern: RegExp) {
  const files = Object.keys(require.cache).filter(file => pattern.test(file.split(path.sep).join('/')));
  if (files.length !== 1) throw new Error(`Expected one loaded binary for ${pattern}, found ${files.length}`);
  return inspectBinary(files[0]);
}

function probeSqlite(input: NativeAbiProbeInput) {
  input.trace?.('abi:better-sqlite3:load:start');
  const Database = input.require('better-sqlite3') as new (file: string) => ProbeDatabase;
  const file = path.join(input.temporary, 'native-abi.db');
  const migrations = [
    'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)',
    'ALTER TABLE notes ADD COLUMN tag TEXT',
    'CREATE INDEX notes_tag ON notes(tag)',
  ];
  const writer = new Database(file);
  input.trace?.('abi:better-sqlite3:load:done');
  writer.transaction(() => {
    migrations.forEach((sql, index) => {
      writer.exec(sql);
      writer.pragma(`user_version = ${index + 1}`);
    });
    const insert = writer.prepare('INSERT INTO notes (body, tag) VALUES (?, ?)');
    for (const [body, tag] of [['one', 'a'], ['two', 'b'], ['three', 'a']]) insert.run(body, tag);
  })();
  writer.close();
  const db = new Database(file);
  try {
    const userVersion = Number(db.pragma('user_version', { simple: true }));
    const matched = Number((db.prepare('SELECT COUNT(*) AS c FROM notes WHERE tag = ?').get('a') as { c: number }).c);
    const integrity = String(db.pragma('integrity_check', { simple: true }));
    input.trace?.('abi:better-sqlite3:probe:done');
    input.trace?.('abi:sqlite-vec:load:start');
    db.loadExtension(input.sqliteVec);
    input.trace?.('abi:sqlite-vec:load:done');
    const vecVersion = String((db.prepare('SELECT vec_version() AS v').get() as { v: string }).v);
    db.exec('CREATE VIRTUAL TABLE probe_vec USING vec0(embedding float[3])');
    const insert = db.prepare('INSERT INTO probe_vec (rowid, embedding) VALUES (?, ?)');
    [[1, 0, 0], [0, 1, 0], [0, 0, 1]].forEach((vector, index) => insert.run(BigInt(index + 1), Buffer.from(new Float32Array(vector).buffer)));
    const nearest = db.prepare('SELECT rowid FROM probe_vec WHERE embedding MATCH ? ORDER BY distance LIMIT 2')
      .all(Buffer.from(new Float32Array([0.1, 0.9, 0]).buffer)).map(row => Number((row as { rowid: number }).rowid));
    input.trace?.('abi:sqlite-vec:probe:done');
    return {
      betterSqlite3: {
        version: packageVersion(input.require, 'better-sqlite3'),
        binary: loadedBinary(input.require, /\/better-sqlite3\/.*\/better_sqlite3\.node$/),
        userVersion, matched, integrity,
      },
      sqliteVec: { binary: inspectBinary(input.sqliteVec), version: vecVersion, nearest },
    };
  } finally {
    db.close();
  }
}

async function probePty(input: NativeAbiProbeInput) {
  input.trace?.('abi:node-pty:load:start');
  const pty = input.require('node-pty') as { spawn(file: string, args: string[], options: object): ProbePty };
  input.trace?.('abi:node-pty:load:done');
  const token = `cindy-native-abi-${process.pid}`;
  const [file, args] = process.platform === 'win32'
    ? ['cmd.exe', ['/d', '/c', `echo ${token}`]]
    : ['/bin/sh', ['-c', `printf '%s\\n' ${token}`]];
  input.trace?.('abi:node-pty:spawn:start');
  const terminal = pty.spawn(file, args, { name: 'xterm', cols: 80, rows: 24, cwd: input.temporary, env: process.env });
  input.trace?.('abi:node-pty:spawn:done');
  let output = '';
  const exitCode = await new Promise<number>((resolve, reject) => {
    let code: number | null = null;
    const settle = () => { if (code !== null && output.includes(token)) { clearTimeout(timer); resolve(code); } };
    const timer = setTimeout(() => {
      terminal.kill();
      reject(new Error(`PTY echo timed out (exit ${code}): ${JSON.stringify(output.slice(-200))}`));
    }, 20_000);
    terminal.onData(data => { output += data; settle(); });
    terminal.onExit(event => { code = event.exitCode; settle(); });
  });
  input.trace?.('abi:node-pty:probe:done');
  return {
    version: packageVersion(input.require, 'node-pty'),
    binary: loadedBinary(input.require, process.platform === 'win32' ? /\/node-pty\/.*\/conpty\.node$/ : /\/node-pty\/.*\/pty\.node$/),
    echoed: output.includes(token),
    exitCode,
  };
}

async function probeSharp(input: NativeAbiProbeInput) {
  input.trace?.('abi:sharp:load:start');
  const sharp = input.require('sharp') as SharpModule;
  input.trace?.('abi:sharp:load:done');
  const source = Buffer.from([255, 0, 0, 0, 0, 255]);
  const png = await sharp(source, { raw: { width: 2, height: 1, channels: 3 } }).flop().resize(4, 2, { kernel: 'nearest' }).png().toBuffer();
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  input.trace?.('abi:sharp:probe:done');
  return {
    version: packageVersion(input.require, 'sharp'),
    binary: loadedBinary(input.require, /\/@img\/sharp-[^/]+\/lib\/sharp-[^/]+\.node$/),
    libvips: sharp.versions.vips,
    width: info.width,
    height: info.height,
    first: [...data.subarray(0, 3)],
    last: [...data.subarray(data.length - info.channels, data.length - info.channels + 3)],
  };
}

export async function runNativeAbiProbe(input: NativeAbiProbeInput): Promise<NativeAbiProbeReport> {
  const runtime: ProbeRuntime = {
    kind: process.versions.electron ? 'electron' : 'node',
    version: process.versions.electron ?? process.versions.node,
    modules: process.versions.modules,
    napi: process.versions.napi ?? '',
    platform: process.platform,
    arch: process.arch,
    execPath: process.execPath,
  };
  return { schemaVersion: 1, runtime, ...probeSqlite(input), nodePty: await probePty(input), sharp: await probeSharp(input) };
}
