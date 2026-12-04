import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { bindIsolatedRecording, summarize } from './turn-reply-receipts.mjs';

// The first input is the historical isolated success/cancel run's collection
// record; the second is the preserved Codex remote-401 export.
const [terminalRecord, remoteFailure, output, ...extra] = process.argv.slice(2);
const remoteReportId = process.env.CINDY_FAILURE_REPORT_ID;
assert(terminalRecord && remoteFailure && output && !extra.length && remoteReportId,
  'Expected COLLECTION FAILURE_REPORT NEW_OUTPUT and CINDY_FAILURE_REPORT_ID from the independent stop receipt');
const collection = JSON.parse(await readFile(terminalRecord, 'utf8'));
const files = ['success','cancel'].map(name => {
  const entries = collection.scenarios.filter(s => s.scenario === name && s.passed);
  assert.equal(entries.length,1);
  return { file:entries[0].trace.reportFile, reportId:entries[0].stop.reportId };
});
files.push({ file:remoteFailure, reportId:remoteReportId });
const reports = [], attempts = [], hashes = [];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
for (const {file,reportId} of files) {
  const bytes = await readFile(file);
  const r = JSON.parse(bytes);
  reports.push(r);
  attempts.push(bindIsolatedRecording({ attempt:reports.length,engine:'codex',stoppedReportId:reportId },r));
  hashes.push(sha(bytes));
}
const result = summarize(attempts,reports);
assert.deepEqual(result.rows.map(r=>r.terminal),['success','cancelled','failed']);
await writeFile(output, JSON.stringify({ ...result, reportSha256:hashes,
  reconcilerSha256:sha(await readFile(new URL(import.meta.url))),
  analyzerSha256:sha(await readFile(new URL('./turn-reply-receipts.mjs',import.meta.url))) },null,2),{flag:'wx'});
