import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  getCodexAuthInvalidationMarkerPath,
  readInvalidatedSystemCodexAuthMarker,
  markerMatchesCurrentSystemCodexAuth,
  writeInvalidatedSystemCodexAuthMarker,
  clearInvalidatedSystemCodexAuthMarker,
  settleInvalidationMarkerAfterLogin,
  restoreInvalidationStateOnStartup,
} from '../maker-host/codex-auth-invalidation';

let tmpRoot: string;
let codexHome: string;
let systemAuth: string;
let localAuth: string;

const BAD_SYSTEM_CONTENT = JSON.stringify({ tokens: { access_token: 'invalidated-token' } });
const STALE_LOCAL_CONTENT = JSON.stringify({ tokens: { access_token: 'invalidated-local-token' } });
const FRESH_LOCAL_CONTENT = JSON.stringify({ tokens: { access_token: 'fresh-token' } });

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-auth-invalidation-test-'));
  codexHome = path.join(tmpRoot, 'codex-home');
  systemAuth = path.join(tmpRoot, 'system', 'auth.json');
  localAuth = path.join(codexHome, 'auth.json');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function invalidateWithSystemAuthPresent(reason = 'token_invalidated'): void {
  fs.writeFileSync(systemAuth, BAD_SYSTEM_CONTENT, 'utf-8');
  writeInvalidatedSystemCodexAuthMarker(codexHome, systemAuth, reason);
}

function invalidateWithSystemAndLocalAuthPresent(reason = 'token_invalidated'): void {
  fs.writeFileSync(systemAuth, BAD_SYSTEM_CONTENT, 'utf-8');
  fs.writeFileSync(localAuth, STALE_LOCAL_CONTENT, 'utf-8');
  writeInvalidatedSystemCodexAuthMarker(codexHome, systemAuth, reason, localAuth);
}

function rewriteSystemAuth(): void {
  fs.rmSync(systemAuth, { force: true });
  fs.writeFileSync(
    systemAuth,
    JSON.stringify({ tokens: { access_token: 'relogged-token' } }),
    'utf-8',
  );
}

describe('marker read / write / match', () => {
  it('writes a marker with the current system auth fingerprint and reads it back', () => {
    invalidateWithSystemAuthPresent('refresh_token_reused');
    const marker = readInvalidatedSystemCodexAuthMarker(codexHome);
    expect(marker).not.toBeNull();
    expect(marker!.reason).toBe('refresh_token_reused');
    expect(markerMatchesCurrentSystemCodexAuth(marker!, systemAuth)).toBe(true);
  });

  it('records the current local auth fingerprint when one is provided', () => {
    invalidateWithSystemAndLocalAuthPresent('refresh_token_reused');
    const marker = readInvalidatedSystemCodexAuthMarker(codexHome);
    expect(marker).not.toBeNull();
    expect(marker!.localSha256).toEqual(expect.any(String));
  });

  it('does not write a marker when the system auth.json is absent', () => {
    writeInvalidatedSystemCodexAuthMarker(codexHome, systemAuth, 'token_invalidated');
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toBeNull();
  });

  it('stops matching after the system auth.json is rewritten', () => {
    invalidateWithSystemAuthPresent();
    const marker = readInvalidatedSystemCodexAuthMarker(codexHome)!;
    rewriteSystemAuth();
    expect(markerMatchesCurrentSystemCodexAuth(marker, systemAuth)).toBe(false);
  });

  it('stops matching after the system auth.json is deleted', () => {
    invalidateWithSystemAuthPresent();
    const marker = readInvalidatedSystemCodexAuthMarker(codexHome)!;
    fs.rmSync(systemAuth);
    expect(markerMatchesCurrentSystemCodexAuth(marker, systemAuth)).toBe(false);
  });

  it('self-heals by deleting a corrupt marker file', () => {
    const file = getCodexAuthInvalidationMarkerPath(codexHome);
    fs.writeFileSync(file, 'not-json{{{', 'utf-8');
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toBeNull();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('clearInvalidatedSystemCodexAuthMarker is idempotent', () => {
    invalidateWithSystemAuthPresent();
    clearInvalidatedSystemCodexAuthMarker(codexHome);
    clearInvalidatedSystemCodexAuthMarker(codexHome);
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toBeNull();
  });
});

describe('settleInvalidationMarkerAfterLogin (2026-07-03 回归)', () => {
  it('keeps suppression and the marker while ~/.codex still holds the invalidated token', () => {
    invalidateWithSystemAuthPresent();
    fs.writeFileSync(localAuth, FRESH_LOCAL_CONTENT, 'utf-8');

    const { keepSuppressed } = settleInvalidationMarkerAfterLogin(codexHome, systemAuth);

    expect(keepSuppressed).toBe(true);
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).not.toBeNull();
  });

  it('allows reconcile but retains recovery evidence once the system auth.json changed', () => {
    invalidateWithSystemAuthPresent();
    rewriteSystemAuth();
    fs.writeFileSync(localAuth, FRESH_LOCAL_CONTENT, 'utf-8');

    const { keepSuppressed } = settleInvalidationMarkerAfterLogin(codexHome, systemAuth);

    expect(keepSuppressed).toBe(false);
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)?.reason).toBe('token_invalidated');
  });

  it('allows reconcile but retains recovery evidence when the system auth.json was deleted', () => {
    invalidateWithSystemAuthPresent();
    fs.rmSync(systemAuth);

    const { keepSuppressed } = settleInvalidationMarkerAfterLogin(codexHome, systemAuth);

    expect(keepSuppressed).toBe(false);
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)?.reason).toBe('token_invalidated');
  });

  it('is a no-op pass-through when no marker exists', () => {
    fs.writeFileSync(systemAuth, BAD_SYSTEM_CONTENT, 'utf-8');
    const { keepSuppressed } = settleInvalidationMarkerAfterLogin(codexHome, systemAuth);
    expect(keepSuppressed).toBe(false);
  });
});

describe('restoreInvalidationStateOnStartup', () => {
  it('restores the invalidated state when the marker matches and no local auth.json exists', () => {
    invalidateWithSystemAuthPresent('token_invalidated');
    const restored = restoreInvalidationStateOnStartup(codexHome, systemAuth, localAuth);
    expect(restored.suppressReconcile).toBe(true);
    expect(restored.invalidatedReason).toBe('token_invalidated');
  });

  it('restores the invalidated state when local auth.json is still hard-linked to the invalidated system auth', () => {
    invalidateWithSystemAuthPresent('token_invalidated');
    fs.linkSync(systemAuth, localAuth);

    const restored = restoreInvalidationStateOnStartup(codexHome, systemAuth, localAuth);

    expect(restored.suppressReconcile).toBe(true);
    expect(restored.invalidatedReason).toBe('token_invalidated');
  });

  it('restores the invalidated state when local auth.json is a copied stale invalidated token', () => {
    invalidateWithSystemAuthPresent('token_invalidated');
    fs.writeFileSync(localAuth, BAD_SYSTEM_CONTENT, 'utf-8');

    const restored = restoreInvalidationStateOnStartup(codexHome, systemAuth, localAuth);

    expect(restored.suppressReconcile).toBe(true);
    expect(restored.invalidatedReason).toBe('token_invalidated');
  });

  it('restores the invalidated state when local auth.json matches the invalidated local fingerprint', () => {
    invalidateWithSystemAndLocalAuthPresent('token_invalidated');

    const restored = restoreInvalidationStateOnStartup(codexHome, systemAuth, localAuth);

    expect(restored.suppressReconcile).toBe(true);
    expect(restored.invalidatedReason).toBe('token_invalidated');
  });

  it('suppresses reconcile and requires account verification when a fresh local auth.json exists', () => {
    invalidateWithSystemAuthPresent();
    fs.writeFileSync(localAuth, FRESH_LOCAL_CONTENT, 'utf-8');

    const restored = restoreInvalidationStateOnStartup(codexHome, systemAuth, localAuth);

    expect(restored.suppressReconcile).toBe(true);
    expect(restored.invalidatedReason).toBeNull();
    expect(restored.recoveryRequiredReason).toBe('token_invalidated');
  });

  it('allows reconcile but retains a recovery requirement when system auth changed', () => {
    invalidateWithSystemAuthPresent();
    rewriteSystemAuth();

    const restored = restoreInvalidationStateOnStartup(codexHome, systemAuth, localAuth);

    expect(restored.suppressReconcile).toBe(false);
    expect(restored.invalidatedReason).toBeNull();
    expect(restored.recoveryRequiredReason).toBe('token_invalidated');
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)?.reason).toBe('token_invalidated');
  });

  it('returns a clean state when no marker exists', () => {
    const restored = restoreInvalidationStateOnStartup(codexHome, systemAuth, localAuth);
    expect(restored.suppressReconcile).toBe(false);
    expect(restored.invalidatedReason).toBeNull();
  });
});
