import assert from 'node:assert/strict';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { readBoundedJson } from './analyze.mjs';
import { devSpecialistProof } from './dev-specialist-proof.mjs';
import { pinnedDiagnosticInput } from './pinned-diagnostic-input.mjs';
import { pinnedToolInput } from './pinned-tool-input.mjs';
import { scenes, evidenceRoot } from './suite-scenes.mjs';
import { supplementalOwners } from './supplemental-scenes.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const digest = /^[a-f0-9]{64}$/;
const safeRelative = name => typeof name === 'string' && name.length > 0 && name.length <= 1024 &&
  !/[\\:\x00]/.test(name) && name.split('/').every(part => part && part !== '.' && part !== '..');

async function canonicalFile(file) {
  const actual = await realpath(file);
  assert.equal(path.relative(path.resolve(file),actual),'','Redirected specialist evidence');
  const stat = await lstat(actual);
  assert(stat.isFile() && stat.nlink === 1, 'Expected a regular specialist receipt');
  return actual;
}

// The specialist may write to its own run-named folder outside the suite.
// The suite keeps a copy of that folder for replay. Never switch families
// or search for similar files when the named run's provenance fails.
async function devProof(file, sha, logicalDir, scene, runId) {
  const name = path.basename(file);
  assert(scene.lazy ? name === 'report.json' : /^\d+-(pi|claude-code|codex)-success(?:-report)?\.json$/.test(name),
    'Unexpected dev specialist input');
  const owner = scene.lazy ? 's1-lazy-' + runId : 's2-mock-local-' + runId.slice(0,22) +
    (scene.replyMode === '--cadence' ? '-cad' : '-codex');
  const archived = path.join(logicalDir,owner);
  const hasArchive = await lstat(archived).catch(error => { if (error.code !== 'ENOENT') throw error; });
  const source = hasArchive ? archived : path.join(evidenceRoot,owner);
  const original = await canonicalFile(path.join(source,name));
  const proof = await devSpecialistProof(original,sha,scene.id,runId);
  assert(proof,'Unverified dev specialist receipt');
  return proof;
}

/** Verify a logical child independently while its parent keeps physical run ownership. */
export async function supplementalProof(file, sha256, source) {
  if (source?.specialist === undefined) {
    const resolved = await realpath(file).catch(error => { if (error.code !== 'ENOENT') throw error; return path.resolve(file); });
    const parts = (process.platform === 'win32' ? resolved.toLowerCase() : resolved).split(path.sep);
    assert(!parts.some((part,i) => part === 'specialists' && i > 0 && i + 2 < parts.length &&
      supplementalOwners.get(parts[i+1]) === parts[i-1]), 'Nested specialist metadata missing');
    return null;
  }
  const sp = source.specialist;
  assert(sp && typeof source.sceneId === 'string' && uuid.test(source.runId) && uuid.test(sp.runId) && source.runId.toLowerCase() !== sp.runId.toLowerCase() &&
    digest.test(sp.receiptSha256) && digest.test(sha256), 'Invalid specialist identity');
  assert.equal(supplementalOwners.get(sp.id),source.sceneId,'Unexpected specialist owner');
  const scene = scenes.find(s => s.id === sp.id);
  assert(scene && scene.scope === sp.scope,'Invalid specialist scope');
  const actual = await canonicalFile(file);
  let logicalDir = path.dirname(actual);
  for (;;) {
    const parent = path.dirname(logicalDir);
    if (path.basename(logicalDir) === scene.id && path.basename(parent) === 'specialists' &&
      path.basename(path.dirname(parent)) === source.sceneId) break;
    assert(parent !== logicalDir,'Specialist file outside its physical owner');
    logicalDir = parent;
  }
  const relative = path.relative(logicalDir,actual).split(path.sep).join('/');
  const receipt = await readBoundedJson(await canonicalFile(path.join(logicalDir,'specialist-receipt.json')),4*1024*1024);
  const doc = receipt.value;
  assert(receipt.sha256 === sp.receiptSha256 && doc.schema === 'cindy-supplemental-scene-v1' &&
    doc.status === 'collected' && doc.suiteRunId === source.runId && doc.sceneId === source.sceneId &&
    doc.runId === sp.runId && doc.id === sp.id && doc.scope === sp.scope, 'Specialist receipt owner or hash mismatch');
  assert(Array.isArray(doc.artifacts) && doc.artifacts.length <= 8192,'Invalid specialist artifact list');
  const seen = new Set();
  for (const row of doc.artifacts) {
    assert(safeRelative(row.file) && row.file !== 'specialist-receipt.json' && digest.test(row.sha256),'Invalid specialist artifact');
    const key = process.platform === 'win32' ? row.file.toLowerCase() : row.file;
    assert(!seen.has(key),'Duplicate specialist artifact');
    seen.add(key);
  }
  assert(doc.artifacts.some(a => a.file === relative && a.sha256 === sha256),'Specialist input outside artifact register');
  // The reporting callers have just read and hashed this file. On replay the
  // same SHA is checked against inputs.json and the original artifact register.
  if (source.sha256 !== undefined) assert.equal(source.sha256,sha256,'Specialist source digest mismatch');
  let inner;
  if (scene.replyMode || scene.lazy) {
    inner = await devProof(actual,sha256,logicalDir,scene,sp.runId);
  } else if (scene.familyRunner || scene.id === 'renderer-final-layout' || scene.id === 'input-composition') {
    inner = await pinnedToolInput(actual,sha256,scene.id) ?? await pinnedDiagnosticInput(actual,sha256,scene.id);
    assert(inner,'Unverified pinned specialist receipt');
  }
  return { ...inner, specialist: { id:sp.id, runId:sp.runId, scope:scene.scope, receiptSha256:receipt.sha256 } };
}
