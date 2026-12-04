import path from 'node:path';
import { readdir, readFile, realpath } from 'node:fs/promises';

const excluded =
  /^(?:\.|profile|.*-profile|home|.*-home|work|workspace|node_modules|partition.*|owners|cache|user-data|sqlite|runtime|report|diagnosis)$/i;
export const derived = /^(?:comparison|anomalies|diagnosis|run-facts|fields|summary)\.json$/i;
const posix = (f) => f.replaceAll('\\', '/');
export const identity = (...parts) => JSON.stringify(parts);

export async function inventoryRun(raw, state, manifest) {
  const files = [],
    derivedFiles = [],
    skipped = [],
    issues = [],
    visited = new Set();
  async function walk(rel) {
    if (visited.has(rel)) return;
    visited.add(rel);
    const absolute = path.resolve(raw, rel);
    let entries;
    try {
      const resolved = await realpath(absolute);
      if (path.relative(raw, resolved).split(path.sep).includes('..') || resolved !== absolute) {
        skipped.push({ path: rel, reason: 'linked directory' });
        return;
      }
      entries = await readdir(absolute, { withFileTypes: true });
    } catch (e) {
      if (e.code !== 'ENOENT') issues.push({ kind: 'unreadable-directory', path: rel });
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const f = rel + '/' + e.name;
      if (
        e.isSymbolicLink() ||
        (e.isDirectory() && (excluded.test(e.name) || e.name.startsWith('.')))
      ) {
        skipped.push({ path: f, reason: 'private, runtime or linked directory' });
        continue;
      }
      if (e.isDirectory()) await walk(f);
      else if (e.isFile() && derived.test(e.name)) derivedFiles.push(f);
      else if (e.isFile() && /\.(json|jsonl|ndjson|csv)$/i.test(e.name) && !derived.test(e.name))
        files.push(f);
    }
  }
  let plan;
  try {
    const p = JSON.parse(await readFile(path.join(raw, 'preflight.json'), 'utf8'));
    if (p.runId === state.runId) plan = p;
    else issues.push({ kind: 'plan-run-mismatch' });
  } catch (e) {
    issues.push({ kind: e.code === 'ENOENT' ? 'plan-unavailable' : 'plan-unreadable' });
  }
  for (const id of new Set([...state.scenarios, ...(plan?.scenes ?? [])].map((s) => s.id))) {
    if (/^[\w.-]+$/.test(id) && id !== '.' && id !== '..') await walk(id);
  }
  // Review exports keep multiple scenes in one receipts directory.
  await walk('observations');
  for (const s of manifest.sources) {
    const first = posix(s.file).split('/')[0];
    if (posix(s.file).includes('/') && /^[\w-]+$/.test(first) && !excluded.test(first))
      await walk(first);
    else if (
      !posix(s.file).includes('/') &&
      /\.(json|jsonl)$/i.test(first) &&
      !derived.test(first) &&
      !files.includes(first)
    ) {
      try {
        await realpath(path.join(raw, first));
        files.push(first);
      } catch (e) {
        if (e.code !== 'ENOENT') issues.push({ kind: 'unreadable-source', path: first });
      }
    }
  }
  return { files, derivedFiles, skipped, issues, plan };
}

// Compare typed identities, preserving multiplicity; equal totals cannot mask substitutions.
export function reconcile(expected, actual) {
  const tally = (entries) => {
    const m = new Map();
    for (const k of entries) m.set(k, (m.get(k) ?? 0) + 1);
    return m;
  };
  const a = tally(expected),
    b = tally(actual),
    differences = [];
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const wanted = a.get(key) ?? 0,
      found = b.get(key) ?? 0;
    if (wanted !== found || found > 1 || wanted > 1)
      differences.push({
        identity: JSON.parse(key),
        expected: wanted,
        indexed: found,
        kind:
          wanted === 0
            ? 'unattributed'
            : found === 0
              ? 'missing-from-index'
              : wanted !== found
                ? 'count-conflict'
                : 'duplicate',
      });
  }
  return differences;
}
export function indexIdentities(pack) {
  return pack.scenarios.flatMap((s) => [
    identity('scenario', s.id, s.status),
    ...s.windows.map((w) => identity('window', s.id, w.sampleName, w.status)),
    ...s.attempts.map((a) => identity('attempt', s.id, a.window, a.kind, a.attemptKey)),
    ...[...new Set([...s.sources, ...s.windows.flatMap((w) => w.sources)])].map((i) =>
      identity('file', s.id, pack.evidence[i].file),
    ),
  ]);
}
