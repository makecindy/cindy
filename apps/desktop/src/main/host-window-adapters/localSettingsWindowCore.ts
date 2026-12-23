import { LEGAL_TERMS_VERSION } from '../../shared/legalTermsVersion.js';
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

export interface RegisteredSettingsWindow extends SettingsWindow {
  profile: string;
  owner: string | null;
  generation: number;
}

export interface LegalTermsProcessPorts {
  profile: string;
  owner(): string | null;
  generation(): number;
  windows(): readonly RegisteredSettingsWindow[];
  alreadySaved(version: string): boolean;
  persist(version: string, beforePublish: Check): true;
  allowSessionOnly(error: unknown): boolean;
}

export function createLegalTermsProcess(ports: LegalTermsProcessPorts) {
  const { profile } = ports;
  let acceptedThisSession: string | null = null;
  return {
    profile, ports,
    get acceptedThisSession() { return acceptedThisSession; },
    accept(check: Check) {
      const owner = ports.owner();
      const generation = ports.generation();
      let revoked = false;
      const before = () => {
        try {
          check();
          if (ports.profile !== profile || ports.owner() !== owner || ports.generation() !== generation)
            throw new Error('Legal terms scope changed');
        } catch (error) { revoked = true; throw error; }
      };
      before();
      let persisted = ports.alreadySaved(LEGAL_TERMS_VERSION) === true;
      before();
      if (!persisted) {
        let open = true, checked = false;
        try {
          persisted = ports.persist(LEGAL_TERMS_VERSION, () => {
            if (!open || revoked) throw new Error('Legal terms writer expired');
            before();
            checked = true;
          });
          if (revoked || !checked || persisted !== true) {
            revoked = true;
            throw new Error('Missing legal terms receipt');
          }
        } catch (error) {
          open = false;
          if (revoked) throw error;
          before();
          if (ports.allowSessionOnly(error) !== true) throw error;
          before();
        } finally { open = false; }
      }
      acceptedThisSession = LEGAL_TERMS_VERSION;
      return { owner, version: acceptedThisSession, persisted };
    },
  };
}

type ProcessWriter = Omit<LocalSettingsWriter, 'acceptCurrentLegalTerms'> & {
  terms: ReturnType<typeof createLegalTermsProcess>;
};

function project(value: AnalyticsSettingsPayload, accepted: boolean) {
  const { privacyConsentAccepted, analyticsEnabled, analyticsEnabledCustomized, allowed, legalTermsUpdateRequired } = value;
  return { privacyConsentAccepted, analyticsEnabled, analyticsEnabledCustomized, allowed,
    legalTermsUpdateRequired: !accepted && legalTermsUpdateRequired };
}

type AnalyticsWriter = Pick<LocalSettingsWriter, 'profile' | 'withPreferenceWriter' | 'analyticsSettingsPayload'> &
  (Pick<LocalSettingsWriter, 'acceptCurrentLegalTerms'> | Pick<ProcessWriter, 'terms'>);

export function createAnalyticsSettingsSnapshot(writer: AnalyticsWriter, window: SettingsWindow) {
  const { profile } = writer;
  const { document } = window;
  const terms = 'terms' in writer ? writer.terms : undefined;
  const ports = terms?.ports;
  const owner = ports?.owner();
  const generation = ports?.generation();
  const accepted = () => terms?.acceptedThisSession === LEGAL_TERMS_VERSION;
  const sameScope = (target: SettingsWindow) => 'profile' in target && target.profile === profile &&
    'owner' in target && target.owner === owner && 'generation' in target && target.generation === generation;
  function current() {
    window.assertCurrent();
    if (!document || window.document !== document || writer.profile !== profile) throw new Error('Settings window retired');
    if (ports && (!sameScope(window) || !('terms' in writer) || writer.terms !== terms || terms?.ports !== ports ||
        terms.profile !== profile || ports.profile !== profile || !Number.isSafeInteger(generation) ||
        ports.owner() !== owner || ports.generation() !== generation)) throw new Error('Settings owner changed');
  }
  return {
    profile, document,
    ownsTerms(process: ReturnType<typeof createLegalTermsProcess>) {
      return !!terms && terms === process && 'terms' in writer && writer.terms === terms;
    },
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
      const before = () => { check(); current(); };
      before();
      if ('terms' in writer) return writer.terms.accept(before);
      writer.acceptCurrentLegalTerms(before);
    },
    settings() {
      current();
      const settings = project(writer.analyticsSettingsPayload(), accepted());
      current();
      return settings;
    },
    notify(settings: AnalyticsSettingsPayload, deliver: Check) {
      const guard = () => { deliver(); current(); };
      guard();
      const targets = new Map<object, SettingsWindow>([[document, window]]);
      for (const target of ports?.windows() ?? []) {
        if (sameScope(target) && target.document && !targets.has(target.document)) targets.set(target.document, target);
      }
      for (const [original, target] of targets) {
        guard();
        try {
          target.assertCurrent();
        } catch { continue; }
        guard();
        if (target.document !== original) continue;
        if (target !== window && !sameScope(target)) continue;
        try { target.send(ANALYTICS_SETTINGS_CHANGE_CHANNEL, project(settings, accepted())); }
        catch { guard(); }
      }
      guard();
    },
  };
}

export type AnalyticsSettingsSnapshot = ReturnType<typeof createAnalyticsSettingsSnapshot>;

export function createM7LocalSettingsSnapshot(writer: LocalSettingsWriter | ProcessWriter, window: SettingsWindow) {
  const analytics = createAnalyticsSettingsSnapshot(writer, window);
  const { current } = analytics;
  return {
    ...analytics,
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
