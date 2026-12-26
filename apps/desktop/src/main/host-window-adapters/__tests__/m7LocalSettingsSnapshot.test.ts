import { describe, expect, it, vi } from 'vitest';
import { createM7LocalSettingsSnapshot, type LocalSettingsWriter } from '../m7LocalSettingsSnapshot.js';
import { ANALYTICS_SETTINGS_CHANGE_CHANNEL } from '../../../shared/analyticsSettings.js';

function setup() {
  const settings = { privacyConsentAccepted: true, analyticsEnabled: false, analyticsEnabledCustomized: true,
    allowed: false, legalTermsUpdateRequired: false };
  const writer: LocalSettingsWriter = {
    profile: 'profile-a', withPreferenceWriter: async fn => fn(), acceptCurrentLegalTerms: vi.fn(),
    analyticsSettingsPayload: () => ({ ...settings, internal: true }),
    writeLspModeEnabled: vi.fn(), readLspModeSettings: () => ({ enabled: false }),
  };
  const window = { document: {}, assertCurrent: vi.fn(), send: vi.fn() };
  return { settings, writer, window, bridge: createM7LocalSettingsSnapshot(writer, window) };
}

describe('local settings window', () => {
  it('projects exactly the settings UI payload and notifies the captured document with a copy', () => {
    const f = setup();
    const payload = f.bridge.settings();
    expect(payload).toEqual(f.settings);
    f.bridge.notify(payload, vi.fn());
    expect(f.window.send).toHaveBeenCalledWith(ANALYTICS_SETTINGS_CHANGE_CHANNEL, f.settings);
    expect(f.window.send.mock.calls[0][1]).not.toBe(payload);
  });

  it.each(['document', 'profile'])('rejects the old snapshot when %s changes', change => {
    const f = setup();
    if (change === 'document') f.window.document = {};
    else f.writer.profile = 'profile-b';
    expect(() => f.bridge.accept(vi.fn())).toThrow();
    expect(() => f.bridge.notify(f.settings, vi.fn())).toThrow();
    expect(() => f.bridge.writeLsp(true, vi.fn(), vi.fn())).toThrow();
    expect(f.writer.acceptCurrentLegalTerms).not.toHaveBeenCalled();
    expect(f.writer.writeLspModeEnabled).not.toHaveBeenCalled();
    expect(f.window.send).not.toHaveBeenCalled();
  });

  it('fails closed on a missing developer bridge and mismatched writer cache', async () => {
    const f = setup();
    await expect(f.bridge.developerServer()).rejects.toThrow('UNSUPPORTED_CAPABILITY');
    expect(() => f.bridge.writeLsp(true, vi.fn(), vi.fn())).toThrow('not committed');
  });
});
