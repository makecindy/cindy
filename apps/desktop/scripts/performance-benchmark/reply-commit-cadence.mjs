import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const [indexFile, outputFile] = process.argv.slice(2);
assert(indexFile && outputFile, 'Expected paired stream index and new output JSON');
const index = JSON.parse(await readFile(indexFile, 'utf8'));
assert.equal(index.passed, true);
const rows = [];
const ids = new Set();
for (const pair of index.pairs) {
  for (const round of pair.rounds) {
    assert.equal(round.passed, true);
    const { quality } = round;
    assert.equal(quality.coverage, 'complete');
    assert.equal(quality.partial, false);
    for (const key of ['droppedEvents', 'droppedSpans', 'incompleteSpans']) assert.equal(quality[key], 0);
    const bytes = await readFile(round.rawReport);
    const report = JSON.parse(bytes);
    assert.equal(report.reportId, round.start.reportId);
    assert(!ids.has(report.reportId));
    ids.add(report.reportId);
    const events = report.events.filter(e => e.kind === 'reply-stream');
    assert(events.every(e => e.label === 'reply.stream.dom_commit'));
    assert.equal(events.length, quality.domCommits);
    assert.equal(events.reduce((n, e) => n + e.deltaCount, 0), quality.emittedDeltaEvents);
    assert(events.length >= 2);
    // The event timestamp marks the oldest inbound delta, not the DOM commit.
    const origin = events[0].at;
    const commits = events.map(e => {
      assert(Number.isFinite(e.at) && Number.isFinite(e.durationMs) && e.durationMs >= 0);
      return (e.at - origin) + e.durationMs;
    });
    const gapsMs = commits.slice(1).map((t, i) => +(t - commits[i]).toFixed(3));
    assert(gapsMs.every(g => g >= 0));
    const spanMs = commits.at(-1) - commits[0];
    assert(spanMs > 0);
    rows.push({ reportId: report.reportId, pair: pair.pair, condition: round.condition,
      sourceSha256: createHash('sha256').update(bytes).digest('hex'),
      commits: commits.length, spanMs: +spanMs.toFixed(3), gapsMs,
      intervalsPerSecond: +(1000 * gapsMs.length / spanMs).toFixed(3) });
  }
}
assert(rows.length > 0);
await writeFile(outputFile, JSON.stringify({ schemaVersion: 1, scope: 'first-to-last-viewport-DOM-commit', rows }, null, 2) + '\n', { flag: 'wx' });
