import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { acquireHostAdmission } from '../../../../../packages/maker-core/src/handover-gate.js';
import { acceptLegalTerms, createLspPreferences } from '../../../../desktop/src/main/stage5LocalPreferencesCore.js';
import { createM7LocalSettingsSnapshot, type LocalSettingsWriter } from '../../../../desktop/src/main/host-window-adapters/m7LocalSettingsSnapshot.js';
import { LEGAL_TERMS_VERSION } from '../../../../desktop/src/shared/legalTermsVersion.js';
import { ANALYTICS_SETTINGS_CHANGE_CHANNEL } from '../../../../desktop/src/shared/analyticsSettings.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createLocalPreferencesOwner } from './localPreferencesOwner.js';

const terms = 'analytics:legal-terms-accept';
const lsp = 'maker:lsp-mode:set';
const dev = 'local-agent:developer-connection';

async function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'm7-settings-')));
  const occupancy = await acquireHostAdmission(root, {
    async verifyRetirement(p) { assert.equal(p, root); }, async fenceDatabases(p) { assert.equal(p, root); },
  }, true);
  t.after(() => occupancy.release());
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'lsp-mode-settings.json');
  const consent = path.join(root, 'legal-terms-consent.json');
  const initial = '{"enabled":false}';
  fs.writeFileSync(file, initial);
  const abort = new AbortController();
  const retirement = new AbortController();
  const doc = {};
  const owner = { dataOwnerId: 'A', ownerGeneration: 1 };
  const calls = { notices: [] as unknown[], terms: 0, lsp: 0, read: 0, accepted: '' };
  const settings = { analyticsEnabled: true, analyticsEnabledCustomized: false, privacyConsentAccepted: true,
    allowed: true, legalTermsUpdateRequired: false };
  const state = { hold: 1, doc, owner, authorized: true, bridge: true, remote: false,
    queued: () => {}, committed: () => {}, onRead: () => {}, beforeRename: () => {} };
  const logger = { info() {}, warn() {} };
  const prefs = createLspPreferences(() => file, logger);
  assert.equal(prefs.read().enabled, false);
  let tail = Promise.resolve();
  const writer: LocalSettingsWriter = {
    profile: root,
    withPreferenceWriter(fn) {
      const result = tail.then(() => { state.queued(); return fn(); });
      tail = result.then(() => {}, () => {});
      return result;
    },
    acceptCurrentLegalTerms(check) {
      acceptLegalTerms(LEGAL_TERMS_VERSION, {
        acceptSession(version) { calls.accepted = version; },
        alreadySaved: () => fs.existsSync(consent),
        save(acceptedVersion) {
          check();
          fs.writeFileSync(consent, JSON.stringify({ acceptedVersion }));
          calls.terms++;
        },
        saved: () => state.committed(), persistFailed(error) { throw error; },
      }, check);
    },
    analyticsSettingsPayload() { return { ...settings, legalTermsUpdateRequired: calls.accepted !== LEGAL_TERMS_VERSION }; },
    writeLspModeEnabled(enabled, check) {
      prefs.write(enabled, () => {
        if (fs.readdirSync(root).some(name => name.endsWith('.tmp'))) state.beforeRename();
        check();
      });
      calls.lsp++;
      state.committed();
    },
    readLspModeSettings: () => prefs.read(),
    async developerServer() {
      calls.read++;
      await Promise.resolve();
      state.onRead();
      return { development: true, ownerAvailable: true, started: true, ready: { port: 34001, instance: 'x'.repeat(43) } };
    },
  };
  const bridge = createM7LocalSettingsSnapshot(writer, { document: doc, assertCurrent() { retirement.signal.throwIfAborted(); },
    send(channel, payload) { calls.notices.push({ channel, payload }); } });
  const checks: (() => boolean)[] = [];
  const context: HostIpcHandlerContext = {
    caller: 'local', nativeHostInstance: 'host-a', callerDocument: 'settings', owner, signal: abort.signal,
    assertCallerAuthorized() { if (!state.authorized) throw new Error('caller retired'); },
    registerReplyCheck: check => checks.push(check),
  };
  const invoke = createLocalPreferencesOwner({
    profileDir: root, admission: () => occupancy.admission, owner: () => state.owner,
    profileHoldGeneration: () => state.hold, assertWritable: () => occupancy.admission!.assertCurrent(),
    localWindow: () => state.remote ? null : { document: state.doc, signal: retirement.signal,
      assertCurrent() { retirement.signal.throwIfAborted(); } },
    settings: () => state.bridge ? bridge : null,
  });
  const change = (reason: string) => {
    switch (reason) {
      case 'owner': state.owner = { dataOwnerId: 'B', ownerGeneration: 2 }; break;
      case 'reopen': state.owner = { ...owner, ownerGeneration: 3 }; break;
      case 'hold': state.hold++; break;
      case 'document': state.doc = {}; break;
      case 'caller': state.authorized = false; break;
      case 'abort': abort.abort(); break;
      case 'lease': occupancy.release(); break;
      case 'retire': retirement.abort(); break;
      default: throw new Error(reason);
    }
  };
  const call = (key: Parameters<typeof invoke>[0], ...args: unknown[]) => invoke(key, args, context);
  return { call, invoke, context, checks, change, state, calls, file, consent, initial, writer, settings, prefs, logger };
}

test('terms commit returns and sends the complete original settings exactly once after hold renewal', async t => {
  const f = await fixture(t);
  f.state.committed = () => f.change('hold');
  assert.deepEqual(await f.call(terms), f.settings);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.consent, 'utf8')), { acceptedVersion: LEGAL_TERMS_VERSION });
  assert.deepEqual(f.calls.notices, [{ channel: ANALYTICS_SETTINGS_CHANGE_CHANNEL, payload: f.settings }]);
  assert.equal(f.calls.terms, 1);
  assert.equal(f.checks[0](), true);
  f.change('reopen');
  assert.equal(f.checks[0](), false);
});

test('the same LSP writer updates the existing reader and a cold reader', async t => {
  const f = await fixture(t);
  f.state.committed = () => f.change('hold');
  assert.deepEqual(await f.call(lsp, true), { effective: 'next-session' });
  assert.equal(f.calls.lsp, 1);
  assert.equal(f.prefs.read().enabled, true);
  assert.equal(createLspPreferences(() => f.file, f.logger).read().enabled, true);
  await assert.rejects(f.call(lsp, 'true'), /INVALID_PARAMS/);
});

test('loss of admission at rename preserves the original bytes and removes the staged file', async t => {
  const f = await fixture(t);
  f.state.beforeRename = () => f.change('hold');
  await assert.rejects(f.call(lsp, true));
  assert.equal(fs.readFileSync(f.file, 'utf8'), f.initial);
  assert.equal(fs.readdirSync(path.dirname(f.file)).some(name => name.endsWith('.tmp')), false);
});

const changes = ['lease', 'owner', 'reopen', 'document', 'retire', 'abort', 'caller'];
for (const reason of [...changes, 'hold']) {
  test('queued preference writes recheck ' + reason, async t => {
    const f = await fixture(t);
    f.state.queued = () => f.change(reason);
    const results = await Promise.allSettled([f.call(lsp, true), f.call(terms)]);
    assert.deepEqual(results.map(r => r.status), ['rejected', 'rejected']);
    assert.equal(fs.readFileSync(f.file, 'utf8'), f.initial);
    assert.equal(fs.existsSync(f.consent), false);
    assert.equal(f.calls.accepted, '');
    assert.deepEqual(f.calls.notices, []);
  });
}

for (const reason of changes) {
  test('a committed consent cannot notify or reply after ' + reason, async t => {
    const f = await fixture(t);
    f.state.committed = () => f.change(reason);
    await assert.rejects(f.call(terms));
    assert.equal(f.calls.terms, 1);
    assert.deepEqual(f.calls.notices, []);
    assert.equal(f.checks[0](), false);
  });

  test('an in-flight local connection read is withheld after ' + reason, async t => {
    const f = await fixture(t);
    f.state.onRead = () => f.change(reason);
    await assert.rejects(f.call(dev));
    assert.equal(f.calls.read, 1);
  });
}

test('only a registered native window with the original read bridge gets a developer endpoint', async t => {
  const f = await fixture(t);
  await assert.rejects(f.invoke(dev, [], { ...f.context, nativeHostInstance: undefined }));
  f.state.remote = true;
  await assert.rejects(f.call(dev));
  f.state.remote = false;
  f.state.bridge = false;
  for (const key of [terms, lsp, dev] as const) await assert.rejects(f.call(key, true), /UNSUPPORTED_CAPABILITY/);
  f.state.bridge = true;
  const read = f.writer.developerServer;
  delete f.writer.developerServer;
  await assert.rejects(f.call(dev), /UNSUPPORTED_CAPABILITY/);
  assert.equal(f.calls.read, 0);
  f.writer.developerServer = read;
  const result = await f.call(dev);
  assert.ok(result && 'state' in result && result.state === 'ready' && result.code.includes('34001'));
  assert.equal(f.calls.read, 1);
});

test('retiring a read bridge after the read invalidates the pending response', async t => {
  const f = await fixture(t);
  await f.call(dev);
  assert.equal(f.checks.every(check => check()), true);
  f.state.bridge = false;
  assert.equal(f.checks.every(check => check()), false);
});
