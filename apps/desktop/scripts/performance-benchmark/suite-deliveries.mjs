import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  mkdir,
  readdir,
  realpath,
  lstat,
  readFile,
  writeFile,
  rename,
  copyFile,
} from 'node:fs/promises';
import { constants, writeFileSync } from 'node:fs';
import path from 'node:path';

const active = new AsyncLocalStorage();
export const currentDelivery = () => active.getStore();
const group = (id) => createHash('sha256').update(id).digest('hex');
const utc = () => new Date().toISOString();
const slash = (f) => f.split(path.sep).join('/');
const privateDir =
  /^(?:\.git|\.codex|\.claude|\.aws|\.ssh|profile|.*-profile|.*-profiles|account|accounts|home|.*-home|owners|user data|appdata|node_modules|workspace)$/i;
const privateFile =
  /^(?:\.env(?:\..*)?|credentials(?:\..*)?|cookies(?:-journal)?|login data(?:-journal)?|auth\.json)$/i;
const allowed = (rel) =>
  rel &&
  !path.isAbsolute(rel) &&
  !rel
    .split(/[\\/]/)
    .some((p) => !p || p === '.' || p === '..' || privateDir.test(p) || privateFile.test(p));
const registry = (root, runId) => path.join(root, 'delivery-calls', group(runId));
export function saveDeliveredJson(base, name, data) {
  if (path.basename(name) !== name || !allowed(name)) throw Error('Unsafe receipt name');
  const call = currentDelivery();
  if (!call) throw Error('Missing delivery call');
  const bytes = JSON.stringify(data, null, 2);
  writeFileSync(path.join(base, name), bytes, { flag: 'wx' });
  try {
    writeFileSync(path.join(call.dir, name), bytes, { flag: 'wx' });
  } catch (e) {
    call.issues.push({ file: name, status: 'registration-failed' });
    throw e;
  }
}
async function contained(root, file) {
  const base = await realpath(root),
    dest = path.resolve(file);
  if (!allowed(path.relative(base, dest)) || path.relative(dest, await realpath(dest)) !== '')
    throw Error('Unsafe delivery path');
}
async function measure(file, signal) {
  signal?.throwIfAborted();
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(file, { signal })) {
    signal?.throwIfAborted();
    bytes += chunk.length;
    hash.update(chunk);
  }
  signal?.throwIfAborted();return { bytes, sha256: hash.digest('hex') };
}
async function scan(dir, signal) {
  signal?.throwIfAborted();
  const artifacts = [],
    issues = [];
  async function visit(rel) {
    signal?.throwIfAborted();
    let entries;
    try {
      entries = await readdir(path.join(dir, rel), { withFileTypes: true });
    } catch {
      signal?.throwIfAborted();
      issues.push({ file: rel || '.', status: 'unreadable' });
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      signal?.throwIfAborted();
      const name = rel ? rel + '/' + e.name : e.name,
        file = path.join(dir, name);
      if (!allowed(name) || e.isSymbolicLink()) {
        issues.push({ file: name, status: 'excluded' });
        continue;
      }
      try {
        await contained(dir, file);
        if (e.isDirectory()) await visit(name);
        else if (e.isFile() && (await lstat(file)).nlink === 1)
          artifacts.push({ file: name, ...(await measure(file, signal)) });
        else issues.push({ file: name, status: 'excluded' });
      } catch {
        signal?.throwIfAborted();
        issues.push({ file: name, status: 'unreadable' });
      }
    }
  }
  if (path.relative(path.resolve(dir), await realpath(dir)) !== '')
    throw Error('Linked delivery directory');
  await visit('');
  signal?.throwIfAborted();
  return { artifacts, issues };
}

// Producers may place any opaque output in dir. Legacy collectors can publish named test receipts.
export async function publishFile(call, root, file, {signal}={}) {
  signal?.throwIfAborted();
  await contained(root, file);
  const rel = path.relative(await realpath(root), path.resolve(file));
  if (!(await lstat(file)).isFile() || (await lstat(file)).nlink !== 1)
    throw Error('Not a regular test artifact');
  const dest = path.join(call.dir, rel);
  if (path.relative(path.resolve(file), dest) === '') return;
  await mkdir(path.dirname(dest), { recursive: true });
  signal?.throwIfAborted();
  await copyFile(file, dest, constants.COPYFILE_EXCL);
  signal?.throwIfAborted();
}
export async function withDelivery(
  { root, runId, sceneId, window = null, kind = 'scene', onStart, explicitScene = false },
  fn,
) {
  const parent = active.getStore();
  if(explicitScene&&parent&&(path.resolve(root)!==path.resolve(parent.root)||runId!==parent.runId))throw Error('Explicit scene cannot change delivery run/root');
  if(explicitScene&&(typeof sceneId!=='string'||!sceneId))throw Error('Explicit scene identity required');
  root = parent?.root ?? path.resolve(root);
  runId = parent?.runId ?? runId;
  sceneId = explicitScene ? sceneId : parent?.sceneId ?? sceneId;
  const id = randomUUID(),
    base = path.join(registry(root, runId), id);
  await mkdir(path.dirname(base), { recursive: true });
  await contained(root, path.dirname(base));
  await mkdir(base);
  const dir = path.join(base, 'files');
  await mkdir(dir);
  const receipt = {
    schema: 'cindy-delivery-call-v1',
    runId,
    sceneId,
    callId: id,
    parentId: parent?.id ?? null,
    window: window ?? parent?.window ?? null,
    kind,
    status: 'running',
    registration: 'unfinished',
    startedUtc: utc(),
    artifacts: [],
    issues: [],
  };
  const save = async () => {
    await writeFile(path.join(base, 'call.tmp'), JSON.stringify(receipt, null, 2));
    await rename(path.join(base, 'call.tmp'), path.join(base, 'call.json'));
  };
  await save();
  const call = { root, runId, sceneId, id, dir, window: receipt.window, issues: [] };
  try {
    await onStart?.(id);
    const result = await active.run(call, () => fn(call));
    receipt.status = result?.blocked ? 'blocked' : 'completed';
    return result;
  } catch (e) {
    receipt.status = /timeout|timed out/i.test(e.name + ' ' + e.message) ? 'timed-out' : 'failed';
    throw e;
  } finally {
    try {
      Object.assign(receipt, await scan(dir));
      receipt.issues.push(...call.issues);
      receipt.registration = receipt.issues.length ? 'incomplete' : 'closed';
    } catch {
      receipt.registration = 'incomplete';
      receipt.issues.push({ file: '.', status: 'unreadable' });
    }
    receipt.finishedUtc = utc();
    await save();
  }
}

export async function readDeliveries(root, runId, out, {signal,workers=1}={}) {
  if(![1,2,4].includes(workers))throw Error('Expected 1, 2 or 4 receipt readers');
  signal?.throwIfAborted();
  const calls = [],
    issues = [],
    base = registry(root, runId);
  let entries;
  try {
    await contained(root, base);
    entries = await readdir(base, { withFileTypes: true });
  } catch (e) {
    signal?.throwIfAborted();
    if (e.code !== 'ENOENT') issues.push({ status: 'unreadable-registry' });
    return { calls, issues };
  }
  async function readCall(e) {
    signal?.throwIfAborted();
    const callDir = path.join(base, e.name),
      doc = path.join(callDir, 'call.json');
    try {
      if (!e.isDirectory()) throw Error();
      await contained(root, doc);
      const r = JSON.parse(await readFile(doc, {encoding:'utf8',signal}));signal?.throwIfAborted();
      if (r.schema !== 'cindy-delivery-call-v1' || r.callId !== e.name || r.runId !== runId)
        throw Error();
      const files = path.join(callDir, 'files');
      let disk;
      try {
        await contained(root, files);
        disk = await scan(files, signal);
      } catch (error) {
        signal?.throwIfAborted();
        if(error.code!=='ENOENT') throw error;
        disk = {artifacts:[],issues:[{file:'.',status:'missing-directory'}]};
      }
      const found = new Map(disk.artifacts.map((a) => [a.file, a]));
      const declared = new Map(r.artifacts.map((a) => [a.file, a]));
      if (declared.size !== r.artifacts.length) throw Error();
      const artifacts = [];
      for (const name of new Set([...declared.keys(), ...found.keys()])) {
        if (!allowed(name)) throw Error();
        const d = declared.get(name),
          f = found.get(name);
        artifacts.push({
          file: slash(path.relative(out, path.join(files, name))),
          name,
          sha256: f?.sha256 ?? null,
          expectedSha256: d?.sha256 ?? null,
          bytes: f?.bytes ?? null,
          status: !d
            ? 'found-only'
            : !f
              ? 'missing'
              : d.sha256 === f.sha256
                ? 'registered'
                : 'hash-mismatch',
        });
      }
      return {call:{
        callId: r.callId,
        parentId: r.parentId,
        runId: r.runId,
        sceneId: r.sceneId,
        kind: r.kind,
        window: r.window,
        status: r.status,
        startedUtc: r.startedUtc,
        finishedUtc: r.finishedUtc ?? null,
        registration: r.registration,
        receipt: slash(path.relative(out, doc)),
        artifacts,
        issues: [
          ...r.issues,
          ...disk.issues.filter(
            (i) => !r.issues.some((j) => j.file === i.file && j.status === i.status),
          ),
        ],
      }};
    } catch {
      signal?.throwIfAborted();
      return {issue:{callId:e.name,status:'unreadable-call'}};
    }
  }
  // Each receipt is independent. Publish in the original directory order even
  // when later calls finish hashing first. Live callers retain one reader.
  entries.sort((a,b)=>a.name.localeCompare(b.name));
  for(let start=0;start<entries.length;start+=workers){
    const batch=await Promise.allSettled(entries.slice(start,start+workers).map(readCall));
    for(const result of batch){
      if(result.status==='rejected')throw result.reason;
      const {call,issue}=result.value;
      if(call)calls.push(call);else issues.push(issue);
    }
  }
  signal?.throwIfAborted();return { calls, issues };
}
