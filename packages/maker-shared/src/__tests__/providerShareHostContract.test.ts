import fs from 'node:fs';

import { describe, expect, it } from 'vitest';

import { findHostIpcEntry, HOST_IPC_ENTRIES, HOST_IPC_FAMILIES, hostIpcFingerprint } from '../hostIpcRegistry';
import {
  isProviderShareHostCommandAction, PROVIDER_SHARE_HOST_COMMAND, PROVIDER_SHARE_HOST_COMMAND_ACTIONS,
  PROVIDER_SHARE_HOST_EXPORT_ROSTER, PROVIDER_SHARE_HOST_READ_ACTIONS, PROVIDER_SHARE_IPC,
} from '../hostIpcEntries/providerShare';

describe('provider share Host contract', () => {
  it('keeps both channel signatures (change the channel name to change a signature)', () => {
    expect(Object.fromEntries(PROVIDER_SHARE_IPC.map(entry => [entry.channel, hostIpcFingerprint(entry)]))).toEqual({
      [PROVIDER_SHARE_HOST_COMMAND]: 'f257e9cc159d127e',
      [PROVIDER_SHARE_HOST_EXPORT_ROSTER]: '26ffe3088141f28a',
    });
  });

  it('admits only a live native window of this computer on both channels', () => {
    for (const entry of PROVIDER_SHARE_IPC) {
      expect(entry).toMatchObject({
        audience: ['local'], nativeOnly: true, documentScope: 'connection', sender: 'trusted-app-renderer',
      });
    }
  });

  it('treats the command as a write except for the two side-effect-free reads', () => {
    expect(PROVIDER_SHARE_IPC.map(entry => [entry.channel, entry.access])).toEqual([
      [PROVIDER_SHARE_HOST_COMMAND, 'write'], [PROVIDER_SHARE_HOST_EXPORT_ROSTER, 'read'],
    ]);
    expect(PROVIDER_SHARE_HOST_READ_ACTIONS).toEqual(['get-visibility', 'get-run-limits']);
    expect(PROVIDER_SHARE_HOST_READ_ACTIONS.every(isProviderShareHostCommandAction)).toBe(true);
    expect(new Set(PROVIDER_SHARE_HOST_COMMAND_ACTIONS).size).toBe(39);
    for (const action of ['export-everything', '', null, undefined, 1]) expect(isProviderShareHostCommandAction(action)).toBe(false);
  });

  it('is registered in the registry and in the directory that counts as declared', () => {
    const registered = PROVIDER_SHARE_IPC.map(entry => findHostIpcEntry(entry.channel));
    expect(registered).toEqual(PROVIDER_SHARE_IPC);
    expect(Object.keys(HOST_IPC_FAMILIES)).toContain('provider-share');
    expect(HOST_IPC_ENTRIES.filter(entry => entry.channel === PROVIDER_SHARE_HOST_COMMAND || entry.channel === PROVIDER_SHARE_HOST_EXPORT_ROSTER)).toHaveLength(2);
    const declared = new URL('../hostIpcEntries/', import.meta.url);
    const holders = fs.readdirSync(declared).filter(name => fs.readFileSync(new URL(name, declared), 'utf8').includes(PROVIDER_SHARE_HOST_COMMAND));
    expect(holders).toEqual(['providerShare.ts']);
  });
});
