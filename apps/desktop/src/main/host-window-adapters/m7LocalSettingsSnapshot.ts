import { ANALYTICS_SETTINGS_CHANGE_CHANNEL, type AnalyticsSettingsPayload } from '../../shared/analyticsSettings.js';
import type { DeveloperServerSnapshot } from '../stage5LocalPreferencesCore.js';

type Check = () => void;

export interface LocalSettingsWriter {
  profile: string;
  withPreferenceWriter<T>(apply: () => T): Promise<T>;
  acceptCurrentLegalTerms(check: Check): void;
  analyticsSettingsPayload(): AnalyticsSettingsPayload;
  writeLspModeEnabled(enabled: boolean, check: Check): void;
  readLspModeSettings(): { enabled: boolean };
  developerServer?(): Promise<DeveloperServerSnapshot>;
}

export interface SettingsWindow {
  document: object;
  assertCurrent(): void;
  send(channel: typeof ANALYTICS_SETTINGS_CHANGE_CHANNEL, settings: AnalyticsSettingsPayload): void;
}

export function createM7LocalSettingsSnapshot(writer: LocalSettingsWriter, window: SettingsWindow) {
  const { profile } = writer;
  const { document } = window;
  function current() {
    window.assertCurrent();
    if (window.document !== document || writer.profile !== profile) throw new Error('Settings window retired');
  }
  return {
    profile, document,
    current,
    withWriter<T>(check: Check, apply: () => T) {
      current();
      check();
      return writer.withPreferenceWriter(() => {
        current();
        check();
        return apply();
      });
    },
    accept(check: Check) {
      const before = () => { current(); check(); };
      before();
      writer.acceptCurrentLegalTerms(before);
    },
    settings() {
      current();
      const { privacyConsentAccepted, analyticsEnabled, analyticsEnabledCustomized, allowed, legalTermsUpdateRequired } =
        writer.analyticsSettingsPayload();
      current();
      return { privacyConsentAccepted, analyticsEnabled, analyticsEnabledCustomized, allowed, legalTermsUpdateRequired };
    },
    notify(settings: AnalyticsSettingsPayload, deliver: Check) {
      current();
      deliver();
      window.send(ANALYTICS_SETTINGS_CHANGE_CHANNEL, { ...settings });
    },
    writeLsp(enabled: boolean, check: Check, deliver: Check) {
      const before = () => { current(); check(); };
      before();
      writer.writeLspModeEnabled(enabled, before);
      current();
      deliver();
      if (writer.readLspModeSettings().enabled !== enabled) throw new Error('LSP setting was not committed');
    },
    async developerServer() {
      current();
      if (!writer.developerServer) throw new Error('[UNSUPPORTED_CAPABILITY] Local server bridge unavailable');
      const snapshot = await writer.developerServer();
      current();
      return snapshot;
    },
  };
}

export type LocalSettingsSnapshot = ReturnType<typeof createM7LocalSettingsSnapshot>;
