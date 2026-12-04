import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { readBoundedJson } from './analyze.mjs';
import { projectMissing } from './report-missing-abg.mjs';

const [parent, manifest, ...extra] = process.argv.slice(2);
assert(parent && manifest && !extra.length, 'Expected EVIDENCE_ROOT EXTERNAL_MANIFEST_JSON');
const root = await realpath(parent);
const examples = JSON.parse(await readFile(manifest));
for (const [id, entries] of Object.entries(examples)) {
  assert(["A2.ready", "A3.list", "A4.connect", "B3.terminal", "B3.layout"].includes(id));
  for (const entry of entries) {
    const source = await realpath(path.resolve(root, entry.path));
    const relative = path.relative(root, source);
    assert(relative && !relative.startsWith("..") && !path.isAbsolute(relative), "Expected evidence under the supplied root");
    const { value, sha256 } = await readBoundedJson(source);
    assert.equal(sha256, entry.sha256);
    const rows = [];
    assert(projectMissing(value, sha256, (...row) => rows.push(row)));
    assert.equal(rows.length, 1);
    assert.equal(rows[0][0], id);
    assert.equal(rows[0][1].median, entry.ms);
  }
  console.log(id, entries.length);
}
