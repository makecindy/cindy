import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const DOC_REL_PATH = 'docs/host/channel-coverage.md';
export const DEBT_BASELINE_REL_PATH = 'docs/host/channel-debt-baseline.json';
const directory = 'docs/host/debt-shards';
export const formatPath = directory + '/format.json';
const hash = value => createHash('sha256').update(value).digest('hex');
const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 32 << 20 });
const fail = message => { throw new Error(message); };
const domains = [
  [/^(im:|botImConnection:)/, 'im'], [/^remote-ssh:/, 'ssh'], [/^(model-|maker:provider:|provider-)/, 'models'],
  [/^maker:(worker|session:[^:]*orca)/, 'orca'], [/^maker:session:/, 'sessions'], [/^(git-|worktree:)/, 'worktrees'],
  [/^maker:(schedule|project-automation):/, 'automation'], [/^(plugin-|ghosts:)/, 'plugins'],
];

export function shardPath(kind, channel) {
  if (!['invoke', 'event'].includes(kind) || typeof channel !== 'string' || !channel) fail('Invalid channel identity');
  const family = /^(?:maker:)?([a-z][a-z0-9-]{0,39}):/.exec(channel)?.[1];
  const domain = domains.find(([pattern]) => pattern.test(channel))?.[1] ?? (family ? 'family-' + family : 'other');
  return `${directory}/${domain}/${kind}/${hash(channel)}.json`;
}

export function readInventoryAt(root, ref) {
  const commit = git(root, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim();
  const entries = git(root, 'ls-tree', '-rz', commit, '--', DOC_REL_PATH, DEBT_BASELINE_REL_PATH, directory).split('\0').filter(Boolean);
  const files = new Map();
  const blobs = entries.map(entry => {
    const match = /^100644 blob ([0-9a-f]+)\t([^\r\n\t]+)$/.exec(entry);
    if (!match) fail('Invalid channel inventory tree entry');
    return { oid: match[1], name: match[2] };
  });
  const data = execFileSync('git', ['-C', root, 'cat-file', '--batch'], { input: blobs.map(b => b.oid + '\n').join(''), maxBuffer: 32 << 20 });
  let offset = 0;
  for (const { name } of blobs) {
    const end = data.indexOf(10, offset);
    const length = Number(data.toString('ascii', offset, end).split(' ')[2]);
    files.set(name, data.toString('utf8', end + 1, end + 1 + length));
    offset = end + length + 2;
  }
  return files;
}

function workFiles(root) {
  const out = new Map();
  function visit(name) {
    const target = path.join(root, name);
    const stat = fs.lstatSync(target);
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(target)) visit(name + '/' + child);
    } else if (stat.isFile()) out.set(name, fs.readFileSync(target, 'utf8').replaceAll('\r\n', '\n'));
    else fail('Invalid inventory path: ' + name);
  }
  if (fs.realpathSync(path.join(root, 'docs/host')) !== path.join(fs.realpathSync(root), 'docs/host')) fail('Invalid inventory root');
  for (const name of [DOC_REL_PATH, DEBT_BASELINE_REL_PATH, directory]) visit(name);
  return out;
}

function overlays(files) {
  const records = new Map();
  for (const [name, raw] of files) {
    if (!name.startsWith(directory + '/') || name === formatPath) continue;
    const { kind, channel, row, retiredDebt } = JSON.parse(raw);
    if (name !== shardPath(kind, channel) || typeof retiredDebt !== 'boolean' || (row !== null && typeof row !== 'string')) fail('Invalid shard: ' + name);
    records.set(kind + ':' + channel, { row, retiredDebt, name, raw });
  }
  return records;
}

export function historicalDebt(files) {
  const seed = files.get(DEBT_BASELINE_REL_PATH);
  if (!seed && !files.size) return [];
  const { channels } = JSON.parse(seed);
  const retired = overlays(files);
  return channels.filter(key => !retired.get(key)?.retiredDebt);
}

export function replaceFile(file, raw) {
  const temp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(temp, raw, { flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function inventoryRows(document) {
  const rows = new Map();
  for (const line of document.split('\n')) {
    const match = /^\| `([^`]+)` \| (invoke|event) \| /.exec(line);
    if (match) rows.set(match[2] + ':' + match[1], line);
  }
  return rows;
}

export function reconcileShards(root, rows, debts, { base, checkOnly, retire = [] }) {
  const previous = readInventoryAt(root, base ?? git(root, 'merge-base', 'origin/main', 'HEAD').trim());
  const files = workFiles(root);
  const metadata = JSON.parse(files.get(formatPath));
  const document = files.get(DOC_REL_PATH);
  const marker = '# Host 通道覆盖清单（脚本生成）\n';
  const start = document.indexOf(marker);
  const seedDoc = document.slice(start);
  const seedJson = files.get(DEBT_BASELINE_REL_PATH);
  const cutover = !previous.has(formatPath);
  const previousDocument = previous.get(DOC_REL_PATH);
  const packCFormatHash = 'c4cc993ea173e050990d9a3eea09eac8d57fdeed8c047dae242ee39e60646d04';
  const relocateAlignment = previous.size === 3 && !cutover
    && hash(previousDocument) === '17d7ddc8fca0d541e24f07f0422eeb1f989032618d1d794f4985a892dcb95d98'
    && hash(previous.get(formatPath)) === packCFormatHash
    && hash(fs.readFileSync(path.join(root, DOC_REL_PATH))) === 'f31b62698e980afc9f3f0bfe109a8bd2c2cfbb0d23952b8af64e42f240c5c6eb'
    && [DEBT_BASELINE_REL_PATH, formatPath].every(name =>
      fs.readFileSync(path.join(root, name)).equals(Buffer.from(previous.get(name))));
  const repair = previous.size === 3 && !cutover
    && hash(previous.get(formatPath)) === '51259b8ea9fc56944e572f63dabef8c184abca3e148f7e38ed98aaa3dbb76d0d'
    && hash(files.get(formatPath)) === packCFormatHash
    && [DOC_REL_PATH, DEBT_BASELINE_REL_PATH].every(name =>
      fs.readFileSync(path.join(root, name)).equals(Buffer.from(previous.get(name))));
  if (start < 0 || metadata.version !== 2 || hash(seedDoc) !== metadata.document || hash(seedJson) !== metadata.debt ||
      previous.get(DEBT_BASELINE_REL_PATH) !== seedJson || (!relocateAlignment && previousDocument !== (cutover ? seedDoc : document)) ||
      (!cutover && !repair && previous.get(formatPath) !== files.get(formatPath))) fail('Frozen channel inventory changed');
  const baseline = JSON.parse(seedJson);
  const seedDebt = new Set(baseline.channels);
  const allowed = new Set(historicalDebt(previous));
  for (const key of debts) if (!allowed.has(key)) fail('New or revived Host debt: ' + key);
  const initial = inventoryRows(seedDoc);
  const beforeRelocation = relocateAlignment ? inventoryRows(previousDocument) : new Map();
  const domainKeys = [...initial.keys()].map(key => {
    const colon = key.indexOf(':');
    return shardPath(key.slice(0, colon), key.slice(colon + 1));
  });
  if (hash(domainKeys.join('\n')) !== metadata.routing) fail('Frozen resource assignment changed');
  const current = overlays(files), old = overlays(previous);
  const edits = [];
  for (const key of new Set([...initial.keys(), ...beforeRelocation.keys(), ...rows.keys(), ...current.keys(), ...old.keys(), ...seedDebt])) {
    const row = rows.get(key) ?? null;
    const retiredDebt = seedDebt.has(key) && !debts.has(key);
    const record = current.get(key);
    const removed = row === null && (initial.has(key) || old.has(key));
    if (removed && record?.row !== null && !retire.includes(key)) fail('Explicit registration retirement required: ' + key);
    const changed = row !== (initial.get(key) ?? null) || retiredDebt || (removed && old.has(key));
    const colon = key.indexOf(':');
    const kind = key.slice(0, colon), channel = key.slice(colon + 1);
    const raw = changed ? JSON.stringify({ kind, channel, row, retiredDebt }, null, 2) + '\n' : undefined;
    if ((cutover || repair) && (changed || record)) fail('Inventory transition cannot change channels: ' + key);
    if (relocateAlignment && (row !== (beforeRelocation.get(key) ?? null) || retiredDebt || (record && raw !== record.raw))) {
      fail('Alignment relocation must preserve the original rows and all debt: ' + key);
    }
    if (raw !== record?.raw) {
      if (checkOnly) fail('Stale or missing channel shard: ' + key);
      edits.push([path.join(root, shardPath(kind, channel)), raw]);
    }
  }
  for (const [file, raw] of edits) {
    if (raw === undefined) fs.unlinkSync(file);
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      replaceFile(file, raw);
    }
  }
  return { ...baseline, channels: baseline.channels.filter(key => debts.has(key)) };
}
