import { describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import { customMcpSecretStorageKey } from '../../shared/providerSecrets.js';
import { createCredentialFiles } from '../stage5CredentialsCore.js';
import fs from 'node:fs';
import path from 'node:path';

describe('safe storage Codex restart invariants', () => {
  const source = () => fs.readFileSync(path.resolve(__dirname, '../bootstrap-electron.ts'), 'utf-8');

  it.each(['store', 'remove'] as const)('prepares before %s and finalizes after publication in the shared writer', async operation => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'credential-order-')));
    try {
      const key = operation === 'store' ? customMcpSecretStorageKey('fixture') : 'api_key';
      const file = path.join(root, 'safe-storage', key + '.enc');
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, 'original');
      const read = () => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
      const order: Array<string | null> = [];
      const files = createCredentialFiles({ root, storageKey: value => value, encrypt: () => Buffer.from('encrypted'),
        withWriter: async (_path, run) => run(), cancel: vi.fn(), readPreviousXd: () => null, notifyXd: vi.fn(),
        prepare: async () => { order.push(read()); return { ok: true }; },
        finalize: async () => { order.push(read()); return { ok: true }; },
      });
      const lease = { document: {}, caller: 'window' as const, signal: new AbortController().signal, assertCurrent: vi.fn() };
      if (operation === 'store') expect(await files.store(lease, key, 'fixture')).toBe(true);
      else expect(await files.remove(lease, key)).toEqual({ success: true });
      expect(order).toEqual(['original', operation === 'store' ? Buffer.from('encrypted').toString('base64') : null]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('delegates both writes to the guarded writer and retains the read allowlist', () => {
    const src = source();
    expect(src).toContain('prepare: prepareApiKeyChangeMaybeRestartCodex');
    expect(src).toContain('finalize: finalizeApiKeyChangeMaybeRestartCodex');
    expect(src).toContain('credentialFiles.store(captureWindowAction(event), key, value)');
    expect(src).toContain('credentialFiles.remove(captureWindowAction(event), key as string)');
    expect(src.slice(src.indexOf("'safe-storage-read'"), src.indexOf("'safe-storage-remove'"))).toContain("isValidRendererKey(key, 'read')");
  });

  it('keeps safe-storage-read fail-closed and downgrades expected permission denials', () => {
    const src = source();
    const start = src.indexOf("'safe-storage-read'");
    const end = src.indexOf("'safe-storage-remove'", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = src.slice(start, end);
    expect(body).toContain('assertTrustedAppRendererEvent(event);');
    expect(body.indexOf('assertTrustedAppRendererEvent(event);')).toBeLessThan(
      body.indexOf('resolveSafeStorageFilepath(key)'),
    );
    expect(body).toContain("isIpcError(err) && err.code === 'PERMISSION_DENIED'");
    expect(body).toContain("safeStorageReadLog.debug('read denied for untrusted renderer')");
    expect(body).toContain("safeStorageReadLog.error('read failed'");
    expect(body).not.toContain("console.error('[safe-storage-read]', err)");
  });

  it('keeps custom-provider runtime reads strict while preserving missing-key null semantics', () => {
    const src = source();
    const start = src.indexOf("'safe-storage-read'");
    const end = src.indexOf("'safe-storage-remove'", start);
    const body = src.slice(start, end);
    expect(body).toContain('isCustomProviderRuntimeKeyStorageKey(key)');
    expect(body).toContain("throwIpcError('INTERNAL', 'custom provider credential is unavailable')");
    expect(body).toContain("throwIpcError('INTERNAL', 'custom provider credential is unreadable')");
    expect(body).toContain('if (!fs.existsSync(filepath)) return null;');
  });
});
