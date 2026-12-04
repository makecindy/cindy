import assert from 'node:assert/strict';
import test from 'node:test';
import { adapt } from './report-adapters.mjs';

const sha = 'a'.repeat(64);
const receipt = {
  kind: 'cindy-package-reply-v1', sceneId: 'package-reply', passed: true,
  domProof: true, dispatch: 'acknowledged',
  turn: { terminal: 'success', engine: 'codex', reportId: 'GLOBAL-AAAA-BBBB',
    traceId: 'b'.repeat(32), turnSpanId: 'c'.repeat(16) },
  endState: { settled: true }, terminalSignals: ['success'],
  primaryRequestCount: 1, sdkCount: 1, rawSha256: 'd'.repeat(64),
  otelSha256: 'e'.repeat(64), firstDomMs: 2087.8, presentationMs: null,
};

test('packaged reply records verified visible DOM separately from unknown presentation', () => {
  const result = adapt(receipt, sha, { buildType: 'packaged' });
  assert.equal(result.adapter, 'package-reply');
  assert.deepEqual(result.rows.map((row) => row.id), ['B1.firstDom']);
  assert.equal(result.rows[0].data.median, 2087.8);
  assert.equal(result.rows[0].eligible, true);
  for (const change of [
    { domProof: false }, { passed: false }, { primaryRequestCount: 2 },
    { sdkCount: 0 }, { terminalSignals: ['failed'] },
    { endState: { settled: false } }, { firstDomMs: null },
    { rawSha256: 'invalid' }, { turn: { ...receipt.turn, terminal: 'failed' } },
  ])
    assert.equal(adapt({ ...receipt, ...change }, sha).rows.length, 0);
});

test('prepared-profile process start needs the direct editable milestone', () => {
  const value = {
    schema: 'cindy-package-startup-prepared-v1', status: 'passed', mainExited: true,
    editor: { editable: 1, hash: '#/cc-agent/abc' },
    package: { exeSha256: sha, asarSha256: sha, buildSourceDigest: sha,
      sourceRevision: 'b'.repeat(40) },
    priorReceiptSha256: sha, processToComposerEditableDomMs: 6353,
    startupLines: ['[logger] === App started ===',
      '[startup] milestone main-window-protected-shell-committed t+5980ms',
      '[startup] milestone main-window-composer-editable-dom t+6353ms'],
  };
  const rows = adapt(value, sha).rows;
  assert.deepEqual(rows.map((row) => row.id), ['A1.editable']);
  assert.equal(rows[0].data.median, 6353);
  assert.equal(rows[0].eligible, false);
  assert.equal(adapt({ ...value, startupLines: [...value.startupLines,
    '[startup] milestone main-window-login-page-committed t+3000ms'] }, sha).rows.length, 0);
  assert.equal(adapt({ ...value, processToComposerEditableDomMs: 6200 }, sha).rows.length, 0);
});
