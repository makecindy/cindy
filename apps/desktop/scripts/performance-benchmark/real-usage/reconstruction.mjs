import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
const sha = (text) => createHash('sha256').update(text).digest('hex');
// Observational reader only; no engine calls or runtime installation. Limits cover
// the full input; a truncated or changing file never becomes a measured pair.
const limits = { historyBytes: 32 * 1024 * 1024, sidecarBytes: 4 * 1024 * 1024, records: 100000 };
const missing = reason => ({ status: reason, durationMs: null });
const textId = value => typeof value === 'string' && value.length > 0 && value.length <= 512;
const opaqueId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const nativeKeys = new Set(['schema','pid','session','entry','trigger','turnIndex','startNs','endNs','status']);
const safeNative = r => r && typeof r==='object' && !Array.isArray(r) && Object.keys(r).length===nativeKeys.size &&
  Object.keys(r).every(key=>nativeKeys.has(key)) && r.schema==='pi-reconstruct-v1' && opaqueId(r.session) && opaqueId(r.entry) &&
  ['manual','threshold','overflow'].includes(r.trigger) && ['completed','failed'].includes(r.status);
const endpoints = r => safeNative(r) &&
  Number.isSafeInteger(r.pid) && r.pid > 0 && Number.isSafeInteger(r.turnIndex) && r.turnIndex >= 0 &&
  [r.startNs,r.endNs].every(s=>typeof s === 'string' && /^\d{1,20}$/.test(s)) && BigInt(r.endNs) >= BigInt(r.startNs);
export function joinReconstruction(history, sidecar, entry, turns) {
  if(typeof history!=='string'||typeof sidecar!=='string'||!textId(entry)||!Array.isArray(turns))return missing('invalid-records');
  if(Buffer.byteLength(history)>limits.historyBytes||Buffer.byteLength(sidecar)>limits.sidecarBytes||turns.length>limits.records)return missing('read-budget-exceeded');
  try { return joinRecords(history,sidecar,entry,turns); } catch { return missing('invalid-records'); }
}
function joinRecords(history, sidecar, entry, turns) {
  const unknown = (reason) => ({ status: reason, durationMs: null });
  const lines = history.trimEnd().split(/\r?\n/);
  const sidecarLines=sidecar.split(/\r?\n/);
  if(lines.length>limits.records||sidecarLines.length>limits.records)return unknown('read-budget-exceeded');
  // Keep physical JSONL offsets even when a producer leaves a blank line.
  const physical = lines.map(s=>s.trim()?JSON.parse(s):null);
  const records=physical.filter(Boolean),header = records[0];
  if (header?.type !== 'session' || !header.id) return unknown('missing-session');
  if(records.slice(1).some(r=>!textId(r.id)))return unknown('invalid-records');
  const byId = new Map(records.slice(1).map((r) => [r.id, r]));
  if (byId.size !== records.length - 1) return unknown('ambiguous-history');
  const compact = byId.get(entry);
  if (compact?.type !== 'compaction') return unknown('missing-compaction');
  function userAncestor(r) {
    const seen = new Set();
    while (r && !seen.has(r.id)) {
      if (r.message?.role === 'user') return r.id;
      seen.add(r.id);
      r = byId.get(r.parentId);
    }
  }
  const user = userAncestor(compact);
  const matching = turns.filter((t) => {
    const i = t?.native?.line - 1;
    return (
      user && Number.isSafeInteger(i) && i>=0 && physical[i]?.message?.role==='assistant' && lines[i] && sha(lines[i]) === t.native.sha256 && userAncestor(physical[i]) === user &&
      opaqueId(user) && opaqueId(t.acceptance?.sid) && opaqueId(t.acceptance?.attemptId)
    );
  });
  if (matching.length !== 1) return unknown('unbound-turn');
  const pairs = sidecarLines
    .filter(s=>s.trim())
    .map((s) => ({ raw: s, r: JSON.parse(s) }))
    .filter(
      ({ r }) => r.schema === 'pi-reconstruct-v1' && r.session === header.id && r.entry === entry,
    );
  if (pairs.length !== 1) return unknown(pairs.length ? 'ambiguous-instance' : 'missing-endpoints');
  const { raw, r } = pairs[0];
  // Never return raw native text until the fixed metadata-only producer schema is
  // validated. In particular, failed callbacks do not bypass the privacy gate.
  // The fixed producer emits JSON.stringify. Exact reserialization also rejects
  // duplicate keys whose overwritten values could otherwise hide private text.
  if (!endpoints(r) || JSON.stringify(r)!==raw) return unknown('invalid-endpoints');
  if (r.status !== 'completed') return unknown('reconstruction-failed');
  const identity = {
    schema: r.schema,
    session: r.session,
    entry,
    nativeUserEntry: user,
    turnIndex: r.turnIndex,
    pid: r.pid,
    trigger: r.trigger,
    attemptId: matching[0].acceptance.attemptId,
    sid: matching[0].acceptance.sid,
    startNs: r.startNs,
    endNs: r.endNs,
    nativeRecordSha256: sha(raw),
    rawRecord: raw,
  };
  return {
    ...identity,
    status: 'completed',
    durationMs: Number(BigInt(r.endNs) - BigInt(r.startNs)) / 1e6,
  };
}
export function validReconstruction(x) {
  try {
    if(typeof x?.rawRecord!=='string'||Buffer.byteLength(x.rawRecord)>limits.sidecarBytes)return false;
    const r = JSON.parse(x.rawRecord);
    return (
      endpoints(r) && JSON.stringify(r)===x.rawRecord &&
      x.status === 'completed' &&
      r.status === 'completed' &&
      x.schema === 'pi-reconstruct-v1' &&
      ['session', 'entry', 'pid', 'turnIndex', 'trigger', 'startNs', 'endNs'].every(
        (k) => x[k] === r[k],
      ) &&
      x.nativeRecordSha256 === sha(x.rawRecord) &&
      [x.sid,x.attemptId,x.nativeUserEntry].every(opaqueId) &&
      [x.startNs, x.endNs].every((s) => typeof s === 'string' && /^\d{1,20}$/.test(s)) &&
      BigInt(x.endNs) >= BigInt(x.startNs) &&
      x.durationMs === Number(BigInt(x.endNs) - BigInt(x.startNs)) / 1e6
    );
  } catch {
    return false;
  }
}
async function readBounded(file, maxBytes, signal) {
  signal?.throwIfAborted();const handle=await open(file,'r');
  try {
    const before=await handle.stat();
    if(!before.isFile()||before.size>maxBytes)throw Error('read-budget-exceeded');
    const bytes=Buffer.alloc(before.size+1);let length=0;
    while(length<bytes.length){signal?.throwIfAborted();const read=await handle.read(bytes,length,bytes.length-length,null);if(!read.bytesRead)break;length+=read.bytesRead;}
    const after=await handle.stat();signal?.throwIfAborted();
    if(length!==before.size||before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs)throw Error('source-changed');
    return bytes.subarray(0,length).toString('utf8');
  } finally {await handle.close();}
}
export async function reconstructionFor(file, entry, turns, {signal} = {}) {
  try {
    const sidecar = await readBounded(file + '.reconstruct.ndjson', limits.sidecarBytes, signal);
    const history = await readBounded(file, limits.historyBytes, signal);
    return joinReconstruction(history, sidecar, entry, turns);
  } catch (e) {
    signal?.throwIfAborted();
    return {
      status: e.code === 'ENOENT' ? 'missing-endpoints' : ['read-budget-exceeded','source-changed'].includes(e.message)?e.message:'unreadable-records',
      durationMs: null,
    };
  }
}
