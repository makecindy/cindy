import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  configureProviderShareGuestPrefs,
  isProviderShareCredentialConsentSkipped,
  resetProviderShareGuestPrefsForTests,
  setProviderShareCredentialConsent,
} from '../providerShareGuestPrefs';
import {
  executeProviderSharePureNodeCommand,
  isProviderShareCommandAction,
  isProviderSharePureNodeAction,
  parseProviderSharePureNodeCommand,
  PROVIDER_SHARE_COMMAND_ACTIONS,
  PROVIDER_SHARE_PURE_NODE_ACTIONS,
  type ProviderShareManagementPorts,
} from '../providerShareManagementRuntimeCore';
import { createProviderShareVisibilityStore } from '../providerShareVisibility';

const PROVIDER = 'openai';

let root: string;
const visibilityFile = () => path.join(root, 'provider-share-visibility.json');
const prefsFile = () => path.join(root, 'provider-share-guest-prefs.json');

function harness() {
  const visibility = createProviderShareVisibilityStore({ filePath: visibilityFile, scopeKey: () => 'owner-a' });
  const ownedChanged = vi.fn();
  const ports: ProviderShareManagementPorts = {
    visibility,
    credentialConsentSkipped: shareId => isProviderShareCredentialConsentSkipped(shareId),
    ownedChanged,
  };
  const phases: string[] = [];
  const admission = { beforeCommit: vi.fn(() => { phases.push('before'); }), afterCommit: vi.fn(() => { phases.push('after'); }) };
  return { ports, ownedChanged, phases, admission, visibility };
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'provider-share-management-core-')));
  resetProviderShareGuestPrefsForTests();
  configureProviderShareGuestPrefs({ resolvePath: prefsFile });
});

afterEach(() => {
  resetProviderShareGuestPrefsForTests();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('provider share management runtime core', () => {
  it('names every command action once and keeps only the three Electron-free ones in the pure Node subset', () => {
    expect(new Set(PROVIDER_SHARE_COMMAND_ACTIONS).size).toBe(39);
    expect([...PROVIDER_SHARE_PURE_NODE_ACTIONS]).toEqual(['get-visibility', 'set-visibility', 'get-credential-consent']);
    expect(PROVIDER_SHARE_COMMAND_ACTIONS.filter(action => !isProviderSharePureNodeAction(action))).toHaveLength(36);
    expect(isProviderShareCommandAction('revoke-link')).toBe(true);
    expect(isProviderSharePureNodeAction('revoke-link')).toBe(false);
    expect(isProviderShareCommandAction('set-credential-consent')).toBe(true);
    expect(isProviderShareCommandAction('accept-invitation')).toBe(true);
    expect(isProviderSharePureNodeAction('accept-invitation')).toBe(false);
    expect(isProviderShareCommandAction('get-custody')).toBe(true);
    expect(isProviderSharePureNodeAction('get-custody')).toBe(false);
    expect(isProviderShareCommandAction('set-custody')).toBe(true);
    expect(isProviderSharePureNodeAction('set-custody')).toBe(false);
    expect(isProviderShareCommandAction('get-member-token-limit')).toBe(true);
    expect(isProviderShareCommandAction('set-member-token-limit')).toBe(true);
    expect(isProviderShareCommandAction('drop-everything')).toBe(false);
    expect(isProviderSharePureNodeAction('set-credential-consent')).toBe(false);
  });

  it('parses the three actions and refuses malformed input with the existing messages', () => {
    expect(parseProviderSharePureNodeCommand({ action: 'get-visibility', providerId: PROVIDER })).toEqual({ action: 'get-visibility', providerId: PROVIDER });
    expect(parseProviderSharePureNodeCommand({ action: 'set-visibility', providerId: PROVIDER, visibility: { quota: true } }))
      .toEqual({ action: 'set-visibility', providerId: PROVIDER, visibility: { quota: true } });
    expect(parseProviderSharePureNodeCommand({ action: 'get-credential-consent', shareId: '  share-1 ' }))
      .toEqual({ action: 'get-credential-consent', shareId: 'share-1' });
    for (const [raw, message] of [
      [{ action: 'get-visibility', providerId: '' }, 'Invalid providerId'],
      [{ action: 'set-visibility', providerId: PROVIDER, visibility: {} }, 'Invalid share visibility'],
      [{ action: 'set-visibility', providerId: PROVIDER, visibility: { quota: 'yes' } }, 'Invalid share visibility'],
      [{ action: 'set-visibility', providerId: PROVIDER, visibility: { owner: true } }, 'Invalid share visibility'],
      [{ action: 'get-credential-consent', shareId: 'x'.repeat(129) }, 'shareId is required'],
      [{ action: 'leave', memberId: 'm' }, 'Unknown command'],
    ] as const) {
      expect(() => parseProviderSharePureNodeCommand(raw)).toThrow(message);
    }
  });

  it('reads visibility and credential consent without creating any file', async () => {
    const h = harness();
    await expect(executeProviderSharePureNodeCommand({ action: 'get-visibility', providerId: PROVIDER }, h.ports, h.admission))
      .resolves.toEqual({ quota: true, usage: false, revision: 0 });
    await expect(executeProviderSharePureNodeCommand({ action: 'get-credential-consent', shareId: 'share-1' }, h.ports, h.admission))
      .resolves.toEqual({ skip: false });
    expect(fs.readdirSync(root)).toEqual([]);
    expect(h.phases).toEqual([]);
    expect(h.ownedChanged).not.toHaveBeenCalled();
  });

  it('reports the stored credential consent of the share', async () => {
    await setProviderShareCredentialConsent('share-1', 'global', true);
    const h = harness();
    await expect(executeProviderSharePureNodeCommand({ action: 'get-credential-consent', shareId: 'share-1' }, h.ports, h.admission))
      .resolves.toEqual({ skip: true });
    await expect(executeProviderSharePureNodeCommand({ action: 'get-credential-consent', shareId: 'share-2' }, h.ports, h.admission))
      .resolves.toEqual({ skip: false });
  });

  it('checks writability at entry and under the lock, then only delivery after the commit', async () => {
    const h = harness();
    const result = await executeProviderSharePureNodeCommand({ action: 'set-visibility', providerId: PROVIDER, visibility: { usage: true } }, h.ports, h.admission);
    expect(result).toEqual({ quota: true, usage: true, revision: 1 });
    expect(h.phases).toEqual(['before', 'before', 'after']);
    expect(h.ownedChanged).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(visibilityFile(), 'utf8'))).toEqual({ providers: { [PROVIDER]: { quota: true, usage: true, revision: 1 } } });
  });

  it('writes nothing and announces nothing when writability is lost under the lock', async () => {
    const h = harness();
    let calls = 0;
    h.admission.beforeCommit.mockImplementation(() => { calls += 1; if (calls >= 2) throw new Error('lost'); });
    await expect(executeProviderSharePureNodeCommand({ action: 'set-visibility', providerId: PROVIDER, visibility: { quota: false } }, h.ports, h.admission))
      .rejects.toThrow('lost');
    expect(h.admission.beforeCommit).toHaveBeenCalledTimes(3);
    expect(h.admission.afterCommit).not.toHaveBeenCalled();
    expect(fs.existsSync(visibilityFile())).toBe(false);
    expect(fs.readdirSync(root).filter(name => name.endsWith('.tmp'))).toEqual([]);
    expect(h.ownedChanged).not.toHaveBeenCalled();
  });

  it('keeps the commit but withholds the result and the announcement when delivery is lost after it', async () => {
    const h = harness();
    h.admission.afterCommit.mockImplementation(() => { throw new Error('gone'); });
    await expect(executeProviderSharePureNodeCommand({ action: 'set-visibility', providerId: PROVIDER, visibility: { quota: false } }, h.ports, h.admission))
      .rejects.toThrow('gone');
    expect(h.visibility.read(PROVIDER)).toEqual({ quota: false, usage: false, revision: 1 });
    expect(h.ownedChanged).not.toHaveBeenCalled();
  });
});
