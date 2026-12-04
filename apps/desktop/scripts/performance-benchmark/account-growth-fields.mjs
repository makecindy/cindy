import { createHash } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import path from 'node:path';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const engines = new Map([['pi-growth','pi'], ['claude-growth','claude-code'], ['codex-growth','codex']]);

// Read bytes and stat the same open file. A concurrently changing read can
// supply the existing transcript parser but cannot prove a growth endpoint.
export async function growthSnapshot(file, prefixBytes) {
  const handle = await open(file, 'r');
  try {
    const start = await handle.stat({bigint:true});
    const bytes = await handle.readFile();
    const end = await handle.stat({bigint:true});
    const stable = end.isFile() && start.size === end.size && BigInt(bytes.length) === end.size
      && start.mtimeNs === end.mtimeNs && start.ctimeNs === end.ctimeNs;
    const stamp = stable ? {
      file:hash(file), instance:end.ino > 0n ? hash([end.dev,end.ino,end.birthtimeNs].join('/')) : null,
      bytes:bytes.length, contentSha256:hash(bytes), atMs:Date.now(),
    } : null;
    if (stamp && Number.isSafeInteger(prefixBytes) && prefixBytes >= 0 && prefixBytes <= bytes.length) {
      stamp.beforePrefixBytes = prefixBytes;
      stamp.beforePrefixSha256 = hash(bytes.subarray(0, prefixBytes));
    }
    return {bytes, stamp};
  } finally {
    await handle.close();
  }
}

export function validGrowthPair(endpoint, previous) {
  const last = previous?.write?.after;
  const before = endpoint.write?.before, after = endpoint.write?.after;
  return !!(last && before && after && last.file === before.file && last.instance === before.instance
    && last.atMs <= before.atMs && last.bytes === previous.bytes && last.bytes === before.beforePrefixBytes
    && before.bytes >= last.bytes && digest(last.contentSha256) && last.contentSha256 === before.beforePrefixSha256
    && digest(endpoint.file) && before.file === endpoint.file && after.file === endpoint.file
    && digest(before.instance) && after.instance === before.instance && digest(before.contentSha256) && digest(after.contentSha256)
    && Number.isSafeInteger(before.bytes) && before.bytes >= 0 && Number.isSafeInteger(after.bytes)
    && before.bytes <= after.bytes && after.bytes === endpoint.bytes && after.beforePrefixBytes === before.bytes
    && after.beforePrefixSha256 === before.contentSha256 && Number.isSafeInteger(before.atMs)
    && Number.isSafeInteger(after.atMs) && before.atMs <= after.atMs);
}

// verifiedAccountFields means the projection and its whole registered UI/native
// source set have already been reopened. Bind each individual endpoint to the
// accepted attempt before admitting that field to the run inventory.
export async function accountGrowthFields({sceneId, runId, engine, file, raw, adapter, proof}) {
  if (!engines.has(sceneId) || engines.get(sceneId) !== engine || adapter !== 'account-physical-fields'
    || !proof?.verifiedAccountFields || raw?.schema !== 'cindy-account-physical-fields-v1'
    || raw.runId !== runId || raw.sceneId !== sceneId || raw.engine !== engine
    || path.basename(file) !== 'account-physical-fields.json') return [];
  const dir = path.dirname(file);
  const bytes = await readFile(path.join(dir, 'receipt.json'));
  if (hash(bytes) !== raw.receiptSha256) return [];
  const receipt = JSON.parse(bytes);
  if (receipt.runId !== runId || receipt.sceneId !== sceneId) return [];
  const sources = new Map(receipt.sources.map(s => [s.file,s.sha256]));
  async function member(name) {
    if (!/^[\w.-]+\.json$/.test(name) || !sources.has(name)) return null;
    const data = await readFile(path.join(dir, name));
    return hash(data) === sources.get(name) ? JSON.parse(data) : null;
  }
  const exp = await member('experience.json');
  const turns = exp?.attempts, endpoints = exp?.facts?.transcriptEndpoints;
  if (exp?.task !== 'growth' || exp.engine !== engine || exp.scope !== 'packaged-account-ui'
    || exp.facts.completed !== true || !Array.isArray(turns) || !Array.isArray(endpoints)
    || turns.length < 3 || turns.length !== exp.facts.plannedTurns || turns.length !== exp.facts.observedTurns
    || endpoints.length !== turns.length || new Set(turns.map(t => t.sid)).size !== 1
    || new Set(turns.map(t => t.attemptId)).size !== turns.length) return [];
  const sizes = raw.fields.filter(f => f.id === 'F4.nativeBytes');
  const deltas = raw.fields.filter(f => f.id === 'F4.deltaBytes');
  const pointsMatch = (rows, attemptId, pointer, value, inputs) => rows.filter(f =>
    f.sample === attemptId && f.unit === 'B' && f.value === value && f.evidence?.file === 'experience.json'
    && f.evidence.sha256 === sources.get('experience.json') && f.evidence.pointer === pointer
    && Array.isArray(f.evidence.inputs) && f.evidence.inputs.length === inputs.length
    && inputs.every((p, i) => f.evidence.inputs[i] === p)).length === 1;
  let sizesMatch = sizes.length === turns.length, deltasMatch = deltas.length === turns.length - 1;
  for (const [i, t] of turns.entries()) {
    const e = endpoints[i];
    if (t.accepted !== 't'+(i+1)+'-accepted.json') return [];
    const a = await member(t.accepted);
    if (!a || a.runId !== runId || a.sceneId !== sceneId || a.engine !== engine || a.terminal !== 'success'
      || a.attemptId !== t.attemptId || a.sid !== t.sid || a.traceSha256 !== t.traceSha256) return [];
    const native = await member(a.nativeReceipt);
    if (typeof native?.source !== 'string' || !digest(native.sha256) || !Number.isSafeInteger(e?.bytes)
      || e.bytes < 0 || hash(native.source) !== e.file || !Number.isSafeInteger(e.line) || e.line < 1 || native.line !== e.line
      || (i && (endpoints[i-1].file !== e.file || endpoints[i-1].line >= e.line))) return [];
    const p = '/facts/transcriptEndpoints/'+i;
    if (e.write && (e.write.sid !== t.sid || e.write.attemptId !== t.attemptId || e.write.after?.file !== e.file
      || e.write.after.bytes !== e.bytes || !digest(e.write.after.contentSha256) || (i && (
        e.write.after.instance !== endpoints[i-1].write?.after?.instance || e.bytes < endpoints[i-1].bytes)))) sizesMatch = false;
    sizesMatch &&= pointsMatch(sizes, t.attemptId, p+'/bytes', e.bytes, []);
    if (i && deltasMatch) {
      const ui = await member(a.uiReceipt);
      const b = p+'/write/before/bytes', z = p+'/write/after/bytes';
      deltasMatch = validGrowthPair(e, endpoints[i-1]) && e.write.attemptId === t.attemptId && e.write.sid === t.sid
        && ui?.attemptId === t.attemptId && ui.sid === t.sid
        && e.write.before.atMs <= Date.parse(ui.startedUtc) && Date.parse(ui.startedUtc) <= Date.parse(ui.finishedUtc)
        && Date.parse(ui.finishedUtc) <= e.write.after.atMs
        && pointsMatch(deltas, t.attemptId, z, e.write.after.bytes - e.write.before.bytes, [b,z]);
    }
  }
  return [...(sizesMatch ? ['F4.nativeBytes'] : []), ...(deltasMatch ? ['F4.deltaBytes'] : [])];
}
