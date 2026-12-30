import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCredentialsPreferences } from './credentials-preferences-stage5.js';
import { createLspPreferences } from '../../../desktop/src/main/stage5LocalPreferencesCore.js';
import { PluginWriteAccessGate } from '../../../desktop/src/main/maker-ipc/pluginWriteAccessGate.js';
import type { CredentialLease } from '../../../desktop/src/main/stage5CredentialsCore.js';

test('private assembly uses the original writer, publishes session consent and authenticates the replying document', async () => {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'credential-preferences-host-'));
  try {
    const file = path.join(root, 'lsp.json');
    await writeFile(file, 'broken');
    let admitted = true, retireInLock = false, notice = 0, accepted = '';
    const privacy = false;
    let authorized = true;
    const owner: CredentialLease = { document: {}, caller: 'window', signal: new AbortController().signal,
      assertCurrent() { if (!admitted) throw new Error('retired'); } };
    const unavailable = (): never => { throw new Error('unexpected resource'); };
    const handlers = createCredentialsPreferences({
      credentials: { root, storageKey: key => key, encrypt: value => Buffer.from(value),
        withWriter: async (_name, write) => write(), prepare: async () => ({ ok: true }),
        finalize: async () => ({ ok: true }), readPreviousXd: unavailable, cancel() {}, notifyXd: unavailable },
      oauth: { claude: { runClaudeCliLogin: unavailable }, xai: { runGrokOAuthLogin: unavailable, logoutGrok(provider, check) { assert.equal(provider, 'xai'); check?.(); authorized = false; } },
        effect: (_provider, _action, context) => context.assertCurrent(), authorized: () => authorized, deviceCode: unavailable },
      tasks: { gate: new PluginWriteAccessGate(), observation: unavailable, database: unavailable, receipt: unavailable, task: unavailable,
        installation: unavailable, live: unavailable, configuration: unavailable, permissionAllowed: unavailable,
        assertIdle: unavailable, confirm: unavailable, withTaskLocks: unavailable, updateConfiguration: unavailable, publish: unavailable },
      withPreferenceWriter: async fn => { await Promise.resolve(); if (retireInLock) admitted = false; return fn(); },
      terms: { alreadySaved: () => false, acceptSession(version) { accepted = version; },
        save() { throw new Error('read-only'); }, saved: unavailable, persistFailed() {} },
      broadcastSettings() { notice++; }, settings: () => ({ accepted, privacy }),
      lsp: createLspPreferences(() => file, { info() {}, warn() {} }),
      developerServer: async () => ({ development: true, ownerAvailable: true, started: false }),
      metadata: { fetch: unavailable, transfer: unavailable },
    });
    assert.equal(Object.keys(handlers).length, 14);
    assert.deepEqual(await handlers['maker:xai-oauth:logout'](owner), { authorized: false });
    retireInLock = true;
    await assert.rejects(handlers['maker:lsp-mode:set'](owner, true), /retired/);
    assert.equal(await readFile(file, 'utf8'), 'broken');
    retireInLock = false;
    admitted = true;
    assert.deepEqual(await handlers['maker:lsp-mode:set'](owner, true), { effective: 'next-session' });
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { enabled: true });
    const result = await handlers['analytics:legal-terms-accept'](owner);
    assert.ok(result.accepted);
    assert.equal(result.privacy, false);
    assert.equal(notice, 1);
    assert.deepEqual(await handlers['local-agent:developer-connection'](owner), { state: 'stopped' });
    await assert.rejects(handlers['maker:retry-plugin-write-access']({ ...owner, caller: 'management' }, 'task'), /Local task UI/);
    assert.equal(await handlers['safe-storage-store'](owner, 'mcp_token_test', 'fixture'), true);
    assert.equal(await readFile(path.join(root, 'safe-storage/mcp_token_test.enc'), 'utf8'), Buffer.from('fixture').toString('base64'));
    assert.deepEqual(await handlers['safe-storage-remove'](owner, 'mcp_token_test'), { success: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
