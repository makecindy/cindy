import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const testState = vi.hoisted(() => ({
  profileDir: '',
  warn: vi.fn(),
}));

vi.mock('electron', () => ({ app: { getPath: () => testState.profileDir } }));

beforeEach(async () => {
  testState.profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ssh-prefs-log-'));
  testState.warn.mockClear();
});
afterEach(async () => {
  await fs.rm(testState.profileDir, { recursive: true, force: true });
});

vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: testState.warn,
    error: vi.fn(),
  }),
}));

import { readSshHostPrefs } from '../ssh-host-prefs-store';

describe('ssh-host-prefs-store proxy URL logging', () => {
  it('never copies rejected proxy credentials into the prefs-load warning', async () => {
    await fs.writeFile(path.join(testState.profileDir, 'ssh-host-prefs.json'), JSON.stringify({
      host1: {
        autoConnect: false,
        agentProxy: {
          enabled: true,
          mode: 'env',
          proxyUrl:
            'http://sensitive-user:sensitive-password@proxy.example:8080/path?token=secret',
        },
      },
    }));
    expect(readSshHostPrefs().host1?.agentProxy).toBeUndefined();

    const warningContext = testState.warn.mock.calls.find(
      ([message]) => message === 'invalid agentProxy.proxyUrl in prefs — dropping (was it hand-edited?)',
    )?.[1];
    expect(warningContext).toEqual({ proxyUrl: 'http://proxy.example:8080' });
    expect(JSON.stringify(testState.warn.mock.calls)).not.toMatch(
      /sensitive-user|sensitive-password|token|secret/,
    );
  });

  it('does not copy a rejected tunnel target into the prefs-load warning', async () => {
    await fs.writeFile(path.join(testState.profileDir, 'ssh-host-prefs.json'), JSON.stringify({
      host2: {
        autoConnect: false,
        agentProxy: {
          enabled: true,
          mode: 'tunnel',
          localHost: 'sensitive internal host',
          localPort: 7890,
          remotePort: 17893,
        },
      },
    }));
    expect(readSshHostPrefs().host2?.agentProxy).toBeUndefined();

    const warningContext = testState.warn.mock.calls.find(
      ([message]) => message === 'invalid agentProxy.localHost in prefs — dropping (was it hand-edited?)',
    )?.[1];
    expect(warningContext).toEqual({ localHost: '[redacted]' });
    expect(JSON.stringify(testState.warn.mock.calls)).not.toContain('sensitive internal host');
  });
});
