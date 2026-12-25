import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { LEGAL_TERMS_VERSION as version } from '../../../shared/legalTermsVersion.js';
import { ANALYTICS_SETTINGS_CHANGE_CHANNEL, type AnalyticsSettingsPayload } from '../../../shared/analyticsSettings.js';
import { createOverrideSettingsFile } from '../../maker-host/override-settings-file.js';
import { createM7LocalSettingsSnapshot } from '../m7LocalSettingsSnapshot.js';
import { createLegalTermsProcess, type LegalTermsProcessPorts, type RegisteredSettingsWindow } from '../localSettingsWindowCore.js';

const profiles: string[] = [];
afterEach(async () => {
  for (const dir of profiles.splice(0)) await fs.promises.rm(dir, { recursive: true, force: true });
});

type Hook = () => void;
function fixture(owner: string | null = 'member') {
  const profile = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'legal-window-')));
  profiles.push(profile);
  const file = join(profile, 'legal-terms-consent.json');
  const store = createOverrideSettingsFile<{ acceptedVersion: string | null }>({
    filePath: () => file, defaults: { acceptedVersion: null }, label: 'legal-terms',
    normalize: raw => ({ acceptedVersion: (raw as { acceptedVersion?: string })?.acceptedVersion ?? null }),
    preserveUnreadableFile: true, log: { info: vi.fn(), warn: vi.fn() },
  });
  const state = {
    owner, generation: 1, hold: 0, authorized: true, degrade: false, writes: 0,
    queued: undefined as Hook | undefined, before: undefined as Hook | undefined, committed: undefined as Hook | undefined,
    failed: undefined as Hook | undefined, publish: undefined as Hook | undefined,
  };
  function window() {
    const target = {
      profile, document: {}, owner, generation: 1, alive: true as boolean,
      assertCurrent() { if (!target.alive) throw new Error('retired'); },
      send: vi.fn((_channel: typeof ANALYTICS_SETTINGS_CHANGE_CHANNEL, _payload: AnalyticsSettingsPayload) => undefined),
    } satisfies RegisteredSettingsWindow & { alive: boolean };
    return target;
  }
  const origin = window(), peer = window(), last = window();
  const windows = [origin, peer, last, peer];
  const ports: LegalTermsProcessPorts = {
    profile, owner: () => state.owner, generation: () => state.generation, windows: () => windows,
    alreadySaved: expected => store.read().acceptedVersion === expected,
    persist(value, check) {
      state.publish = check;
      state.before?.();
      check();
      store.writePatch({ acceptedVersion: value });
      state.writes++;
      state.committed?.();
      return true;
    },
    allowSessionOnly(error) {
      state.failed?.();
      return state.degrade && error instanceof Error && error.message.includes('unreadable');
    },
  };
  const terms = createLegalTermsProcess(ports);
  const initial = { privacyConsentAccepted: true, analyticsEnabled: false, analyticsEnabledCustomized: true,
    allowed: false, legalTermsUpdateRequired: true };
  const writer = {
    profile, terms, analyticsSettingsPayload: () => ({ ...initial, privateField: 'hidden' }),
    async withPreferenceWriter<T>(fn: () => T) {
      await fs.promises.stat(profile);
      state.queued?.();
      return fn();
    },
    writeLspModeEnabled: vi.fn(), readLspModeSettings: () => ({ enabled: false }),
  };
  const bridge = createM7LocalSettingsSnapshot(writer, origin);
  const expected = { ...initial, legalTermsUpdateRequired: false };
  const deliver = () => { if (!state.authorized) throw new Error('unauthorized'); };
  async function accept() {
    const hold = state.hold;
    const check = () => {
      deliver();
      if (state.hold !== hold) throw new Error('held');
    };
    return bridge.withWriter(check, () => {
      const receipt = bridge.accept(check);
      deliver();
      const settings = bridge.settings();
      bridge.notify(settings, deliver);
      deliver();
      return { receipt, settings };
    });
  }
  function untouched() {
    expect(terms.acceptedThisSession).toBeNull();
    expect(state.writes).toBe(0);
    for (const target of windows) expect(target.send).not.toHaveBeenCalled();
  }
  return { profile, file, state, origin, peer, last, writer, terms, ports, bridge, expected, accept, untouched };
}

it.each([null, 'member'])('accepts in the original process and persists once for %s', async owner => {
  const f = fixture(owner);
  expect(f.bridge.settings().legalTermsUpdateRequired).toBe(true);
  expect(await f.accept()).toEqual({ receipt: { owner, version, persisted: true }, settings: f.expected });
  expect(f.terms.acceptedThisSession).toBe(version);
  expect(JSON.parse(fs.readFileSync(f.file, 'utf8'))).toEqual({ acceptedVersion: version });
  expect(() => f.state.publish!()).toThrow();
  expect(createM7LocalSettingsSnapshot(f.writer, f.peer).settings()).toEqual(f.expected);
  expect((await f.accept()).receipt).toMatchObject({ persisted: true });
  expect(f.state.writes).toBe(1);
});

it.each([null, 'member'])('keeps unreadable bytes and accurately reports session only for %s', async owner => {
  const f = fixture(owner);
  fs.writeFileSync(f.file, '{broken');
  f.state.degrade = true;
  const result = await f.accept();
  expect(result).toEqual({ receipt: { owner, version, persisted: false }, settings: f.expected });
  expect(f.terms.acceptedThisSession).toBe(version);
  expect(f.peer.send).toHaveBeenCalledWith(ANALYTICS_SETTINGS_CHANGE_CHANNEL, f.expected);
  expect(fs.readFileSync(f.file, 'utf8')).toBe('{broken');
  const restarted = createM7LocalSettingsSnapshot({ ...f.writer, terms: createLegalTermsProcess(f.ports) }, f.peer);
  expect(restarted.settings().legalTermsUpdateRequired).toBe(true);
});

it('does not silently downgrade a disk failure without permission', async () => {
  const f = fixture();
  fs.writeFileSync(f.file, '{broken');
  await expect(f.accept()).rejects.toThrow(/unreadable/);
  f.untouched();
});

it('rechecks write admission before allowing fallback', async () => {
  const f = fixture(null);
  fs.writeFileSync(f.file, '{broken');
  f.state.degrade = true;
  f.state.failed = () => f.state.hold++;
  await expect(f.accept()).rejects.toThrow();
  f.untouched();
});

for (const stage of ['queued', 'before'] as const) {
  it.each(['hold','access','document','retire','profile','account','generation'])('rejects ' + stage + ' %s without a marker', async fault => {
    const f = fixture();
    f.state[stage] = () => {
      if (fault === 'hold') f.state.hold++;
      if (fault === 'access') f.state.authorized = false;
      if (fault === 'document') f.origin.document = {};
      if (fault === 'retire') f.origin.alive = false;
      if (fault === 'profile') f.writer.profile += '-new';
      if (fault === 'account') f.state.owner = 'other';
      if (fault === 'generation') f.state.generation++;
    };
    await expect(f.accept()).rejects.toThrow();
    f.untouched();
    expect(fs.existsSync(f.file)).toBe(false);
  });
}

it('delivers fresh private copies once per document after a committed hold', async () => {
  const f = fixture();
  f.state.committed = () => f.state.hold++;
  f.origin.send.mockImplementation((_channel, payload) => { payload.allowed = true; });
  expect((await f.accept()).settings).toEqual(f.expected);
  for (const target of [f.peer, f.last]) {
    expect(target.send).toHaveBeenCalledOnce();
    expect(target.send).toHaveBeenCalledWith(ANALYTICS_SETTINGS_CHANGE_CHANNEL, f.expected);
  }
  expect(f.origin.send).toHaveBeenCalledOnce();
});

it.each(['retired','disconnected','replaced','profile','owner','generation'])('isolates a %s recipient', async fault => {
  const f = fixture();
  f.origin.send.mockImplementation(() => {
    if (fault === 'retired') f.peer.alive = false;
    if (fault === 'disconnected') f.peer.send.mockImplementation(() => { throw new Error('closed'); });
    if (fault === 'replaced') f.peer.document = {};
    if (fault === 'profile') f.peer.profile += '-new';
    if (fault === 'owner') f.peer.owner = 'other';
    if (fault === 'generation') f.peer.generation++;
  });
  expect((await f.accept()).settings).toEqual(f.expected);
  expect(f.peer.send).toHaveBeenCalledTimes(fault === 'disconnected' ? 1 : 0);
  expect(f.last.send).toHaveBeenCalledWith(ANALYTICS_SETTINGS_CHANGE_CHANNEL, f.expected);
});

it.each(['document','profile','access'])('stops the broadcast on origin %s change', async fault => {
  const f = fixture();
  f.origin.send.mockImplementation(() => {
    if (fault === 'document') f.origin.document = {};
    if (fault === 'profile') f.writer.profile += '-new';
    if (fault === 'access') f.state.authorized = false;
  });
  await expect(f.accept()).rejects.toThrow();
  expect(f.peer.send).not.toHaveBeenCalled();
  expect(f.last.send).not.toHaveBeenCalled();
  expect(f.state.writes).toBe(1);
});

it('does not broadcast if the original window retires at publication', async () => {
  const f = fixture();
  f.state.committed = () => { f.origin.alive = false; };
  await expect(f.accept()).rejects.toThrow();
  expect(f.state.writes).toBe(1);
  expect(f.origin.send).not.toHaveBeenCalled();
  expect(f.peer.send).not.toHaveBeenCalled();
});

it('does not accept an unchecked persistence receipt', async () => {
  const f = fixture();
  f.ports.persist = () => true;
  await expect(f.accept()).rejects.toThrow();
  f.untouched();
});

it('does not downgrade a revoked publication even if the disk policy is permissive', async () => {
  const f = fixture();
  f.ports.allowSessionOnly = () => true;
  f.ports.persist = (_version, check) => {
    f.state.authorized = false;
    try { check(); } finally { f.state.authorized = true; }
    return true;
  };
  await expect(f.accept()).rejects.toThrow();
  f.untouched();
});
