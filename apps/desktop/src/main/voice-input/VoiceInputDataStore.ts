import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_MATERIALIZE_LIMITS,
  addManualEntry,
  coalesceDictionaryLearningActions,
  deleteTerms,
  dictionaryTermKey,
  isSpeakerGateStrictness,
  materializeDictionary,
  promoteTermToEntry,
  recordLearningEvent,
  renameTerm,
  replaceTermAliases,
  termKeyFromMaterializedId,
  type DictationDictionaryLearningAction,
  type MaterializedDictionary,
} from '@cindy/voice-input-core';

import { createLogger } from '../logger.js';
import { ownerScopedUserDataPath, getActiveAppSession, isAppSessionBoundaryPending, onAppSessionStable } from '../appSessionState.js';
import { requireNonNegativeInt, requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import { readAtomicFileSync } from '../utils/atomicWriteFile.js';
import { assertTrustedAppRendererEvent, isTrustedTopLevelCindyRendererEvent } from '../security/trustedAppRenderer.js';
import { voiceDictionarySyncStore } from './VoiceDictionarySyncStore.js';
import {
  MAX_VOICE_INPUT_DICTIONARY_ALIASES,
  MAX_VOICE_INPUT_DICTIONARY_ENTRIES,
  MAX_VOICE_INPUT_DICTIONARY_ENTRY_CHARS,
  compactVoiceInputHistoryIfNeeded,
  createVoiceInputHistoryEntry,
  getDefaultVoiceInputSettings,
  getDefaultVoiceInputShortcut,
  isLinuxX11GlobalVoiceSupported,
  normalizeVoiceInputDataSnapshot,
  normalizeVoiceInputHistory,
  normalizeVoiceInputSettings,
  type VoiceInputDataSnapshot,
  type VoiceInputDictionaryEntry,
  type VoiceInputHistoryEntry,
  type VoiceInputHistoryWriteReceipt,
  type VoiceInputNormalizationOptions,
  type VoiceInputSettings,
  type VoiceInputSyncErrorResult,
} from '../../shared/voiceInputData.js';

function getVoiceInputNormalizationOptions(
  platform: string = process.platform,
): VoiceInputNormalizationOptions | undefined {
  if (platform !== 'linux') return undefined;
  return { linuxX11Supported: isLinuxX11GlobalVoiceSupported(platform, process.env) };
}

function applyLinuxX11DefaultShortcutMigration(
  settings: VoiceInputSettings,
  alreadyMigrated: boolean,
  platform: string = process.platform,
  options: VoiceInputNormalizationOptions | undefined = getVoiceInputNormalizationOptions(platform),
): { settings: VoiceInputSettings; stamp: boolean } {
  if (platform !== 'linux' || !options?.linuxX11Supported) {
    return { settings, stamp: alreadyMigrated };
  }
  if (alreadyMigrated || settings.shortcut !== null) {
    return { settings, stamp: true };
  }
  const defaultShortcut = getDefaultVoiceInputShortcut(platform, options);
  if (!defaultShortcut) {
    return { settings, stamp: true };
  }
  return {
    settings: { ...settings, shortcut: defaultShortcut },
    stamp: true,
  };
}

import { inspectSettingsJson, isSettingsRecord } from '../maker-host/inspect-settings-json.js';
import { validateOptionalSettingsFields, isSettingBoolean } from '../maker-host/settings-inspection.js';
import { SUPPORTED_LOCALES } from '../../shared/locale.js';
import { normalizeVoiceInputShortcut } from '../../shared/voiceInputData.js';

export function inspectVoiceInputSettings(ownerRoot: string, platform = process.platform) {
  const inspection = inspectSettingsJson(path.join(ownerRoot, DATA_FILE_NAME), (raw) => {
    if (raw.settings !== undefined && !isSettingsRecord(raw.settings)) throw new Error('invalid settings');
    const settings = { ...(raw.settings ?? {}) } as Record<string, unknown>;
    for (const key of ['dictionaryEntries', 'dictionaryCandidates', 'suppressedAutomaticDictionaryTexts', 'customDictionary']) delete settings[key];
    validateOptionalSettingsFields(settings, {
      language: value => value === 'auto' || (typeof value === 'string' && (SUPPORTED_LOCALES as readonly string[]).includes(value)),
      microphoneDeviceId: value => value === null || typeof value === 'string',
      muteSystemAudio: isSettingBoolean, playInteractionSound: isSettingBoolean, playStartSound: isSettingBoolean,
      fastActivationEnabled: isSettingBoolean, refinementEnabled: isSettingBoolean,
      refinementInstructions: value => typeof value === 'string', autoDictionaryEnabled: isSettingBoolean,
      dictionarySyncEnabled: isSettingBoolean, dictionarySyncEnabledOverride: value => value === null || typeof value === 'boolean',
      shortcut: value => value === null || normalizeVoiceInputShortcut(value) !== null,
    });
    const normalizationOptions =
      platform === process.platform ? getVoiceInputNormalizationOptions(platform) : undefined;
    const normalized = normalizeVoiceInputSettings(
      settings,
      platform,
      undefined,
      normalizationOptions,
    );
    return applyLinuxX11DefaultShortcutMigration(
      normalized,
      raw.linuxX11DefaultShortcutMigrated === true,
      platform,
      normalizationOptions,
    ).settings;
  }, 8 * 1024 * 1024);
  if (inspection.status !== 'ready') return inspection;
  const persisted = isSettingsRecord(inspection.raw.settings) ? inspection.raw.settings : {};
  const keys = ['language', 'microphoneDeviceId', 'muteSystemAudio', 'playInteractionSound', 'playStartSound', 'fastActivationEnabled',
    'refinementEnabled', 'refinementInstructions', 'autoDictionaryEnabled', 'dictionarySyncEnabled', 'dictionarySyncEnabledOverride', 'shortcut'];
  const raw = Object.fromEntries(keys.filter(key => Object.hasOwn(persisted, key)).map(key => [key, persisted[key]]));
  return { ...inspection, raw };
}

const log = createLogger('voice-input:data-store');
const DATA_FILE_NAME = 'voice-input-data.v1.json';
let ipcRegistered = false;

type StoredVoiceInputData = VoiceInputDataSnapshot & {
  version: 1;
  legacyRendererStorageMigrated?: boolean;
  dictionarySyncInitialized?: boolean;
  linuxX11DefaultShortcutMigrated?: boolean;
};

type LegacyRendererDataPayload = {
  settingsRaw?: string | null;
  historyRaw?: string | null;
};

type DataChangedPayload = {
  settings: VoiceInputSettings;
  history: VoiceInputHistoryEntry[];
};

export class VoiceInputDataStore {
  private state: StoredVoiceInputData | null = null;
  private stateOwnerId: string | null = null;
  private hadReadFailure = false;
  private lastLoggedFailureKind: 'read-error' | 'corrupt-json' | 'corrupt-root' | null = null;
  private readonly shortcutListeners = new Set<() => void>();

  subscribeShortcut(listener: () => void): () => void {
    this.shortcutListeners.add(listener);
    return () => this.shortcutListeners.delete(listener);
  }

  getSnapshot(): VoiceInputDataSnapshot {
    return cloneSnapshot(this.load());
  }

  getSettings(): VoiceInputSettings {
    return this.getSnapshot().settings;
  }

  isDataAvailable(): boolean {
    this.load();
    return this.state !== null;
  }

  getLoadedShortcut(): VoiceInputSettings['shortcut'] {
    if (!this.state || this.stateOwnerId !== getActiveAppSession().dataOwnerId) return null;
    return this.getShortcut();
  }

  getShortcut(): VoiceInputSettings['shortcut'] {
    const shortcut = this.load().settings.shortcut;
    return shortcut ? { ...shortcut, modifiers: { ...shortcut.modifiers } } : null;
  }

  getHistory(limit?: number): VoiceInputHistoryEntry[] {
    const history = this.load().history;
    return cloneHistory(typeof limit === 'number' ? history.slice(0, Math.max(0, limit)) : history);
  }

  getHistoryForRefinement(): VoiceInputHistoryEntry[] {
    const current = this.load(false);
    const compacted = compactVoiceInputHistoryIfNeeded(current.history);
    if (this.state !== null && compacted !== current.history) {
      this.replaceState({
        ...current,
        history: compacted,
      });
    }
    return cloneHistory(compacted);
  }

  private readonly settingsListeners = new Set<(before: VoiceInputSettings, after: VoiceInputSettings) => void>();

  onSettingsUpdated(listener: (before: VoiceInputSettings, after: VoiceInputSettings) => void): () => void {
    this.settingsListeners.add(listener);
    return () => this.settingsListeners.delete(listener);
  }

  observeShortcut(listener: (shortcut: VoiceInputSettings['shortcut']) => void): () => void {
    const refreshOwner = () => listener(this.load().settings.shortcut);
    refreshOwner();
    const unsubscribeShortcut = this.subscribeShortcut(refreshOwner);
    const unsubscribeOwner = onAppSessionStable(refreshOwner);
    return () => { unsubscribeShortcut(); unsubscribeOwner(); };
  }

  updateSettings(patch: unknown): VoiceInputSettings {
    const current = this.load(true);
    const syncEnabledBefore = current.settings.dictionarySyncEnabled;
    const normalizationOptions = getVoiceInputNormalizationOptions();
    const nextSettings = normalizeVoiceInputSettings({
      ...current.settings,
      ...translateSpeakerFilterStrictnessPatch(translateComposerLongPressPatch(stripDictionaryFields(patch))),
    }, process.platform, undefined, normalizationOptions);
    this.replaceState({
      ...current,
      ...(normalizationOptions?.linuxX11Supported ? { linuxX11DefaultShortcutMigrated: true } : {}),
      settings: nextSettings,
    });
    if (syncEnabledBefore !== nextSettings.dictionarySyncEnabled) {
      notifyDictionaryChanged({ immediate: true });
    }
    this.notifySettingsUpdated(current.settings, nextSettings);
    return cloneSettings(nextSettings);
  }

  private notifySettingsUpdated(before: VoiceInputSettings, after: VoiceInputSettings): void {
    for (const listener of this.settingsListeners) {
      try {
        listener(before, after);
      } catch {
      }
    }
  }

  deleteDictionaryEntries(entryIds: string[]): VoiceInputSettings {
    const state = voiceDictionarySyncStore.getState();
    const termKeys = entryIds
      .map((entryId) => termKeyFromMaterializedId(state, entryId))
      .filter((key): key is string => Boolean(key));
    if (termKeys.length === 0) return cloneSettings(this.load().settings);
    return this.applyDictionaryMutation((current, clock) =>
      deleteTerms(current, clock, { termKeys, nowMs: Date.now() }),
    );
  }

  addManualDictionaryEntry(text: string): VoiceInputSettings {
    return this.applyDictionaryMutation((current, clock) =>
      addManualEntry(current, clock, { text, nowMs: Date.now() }),
    );
  }

  importManualDictionaryEntries(
    entries: Array<string | { text: string; aliases?: string[] }>,
  ): VoiceInputSettings {
    const existingEntries = this.load(true).settings.dictionaryEntries;
    const existingKeys = new Set(existingEntries.map((entry) => dictionaryTermKey(entry.text)));
    let remainingBudget = Math.max(0, MAX_VOICE_INPUT_DICTIONARY_ENTRIES - existingEntries.length);
    const normalizedItems: Array<{ text: string; aliases: string[] }> = [];
    for (const rawItem of entries) {
      const text = typeof rawItem === 'string' ? rawItem : rawItem.text;
      const aliases = typeof rawItem === 'string' ? [] : (rawItem.aliases ?? []);
      const key = dictionaryTermKey(text);
      if (!key) continue;
      if (!existingKeys.has(key)) {
        if (remainingBudget <= 0) continue;
        existingKeys.add(key);
        remainingBudget -= 1;
      } else if (aliases.length === 0) {
        continue;
      }
      normalizedItems.push({ text, aliases });
    }
    if (normalizedItems.length === 0) return cloneSettings(this.load().settings);
    return this.applyDictionaryMutation((current, clock) => {
      let state = current;
      let nextClock = clock;
      let changed = false;
      const nowMs = Date.now();
      for (const item of normalizedItems) {
        const added = addManualEntry(state, nextClock, { text: item.text, nowMs });
        state = added.state;
        nextClock = added.clock;
        changed = changed || added.changed;
        if (item.aliases.length > 0) {
          const termKey = dictionaryTermKey(item.text);
          const materialized = materializeDictionary(state, {
            ...DEFAULT_MATERIALIZE_LIMITS,
            maxAliases: Number.MAX_SAFE_INTEGER,
          }).entries.find((entry) => dictionaryTermKey(entry.text) === termKey);
          const mergedAliases = [
            ...(materialized?.aliases.map((alias) => alias.text) ?? []),
            ...item.aliases,
          ];
          const aliased = replaceTermAliases(state, nextClock, {
            termKey,
            primaryText: materialized?.text ?? item.text,
            aliases: mergedAliases,
            nowMs,
          });
          state = aliased.state;
          nextClock = aliased.clock;
          changed = changed || aliased.changed;
        }
      }
      return { state, clock: nextClock, changed };
    });
  }

  promoteDictionaryCandidate(text: string): VoiceInputSettings {
    const termKey = dictionaryTermKey(text);
    if (!termKey) return cloneSettings(this.load().settings);
    return this.applyDictionaryMutation((current, clock) =>
      promoteTermToEntry(current, clock, { termKey, nowMs: Date.now(), markManual: true }),
    );
  }

  deleteDictionaryCandidate(text: string): VoiceInputSettings {
    const termKey = dictionaryTermKey(text);
    if (!termKey) return cloneSettings(this.load().settings);
    return this.applyDictionaryMutation((current, clock) =>
      deleteTerms(current, clock, { termKeys: [termKey], nowMs: Date.now(), suppressAutomatic: true }),
    );
  }

  renameDictionaryEntry(entryId: string, nextText: string): VoiceInputSettings {
    const termKey = termKeyFromMaterializedId(voiceDictionarySyncStore.getState(), entryId);
    if (!termKey) return cloneSettings(this.load().settings);
    return this.applyDictionaryMutation((current, clock) =>
      renameTerm(current, clock, { termKey, nextText, nowMs: Date.now() }),
    );
  }

  editDictionaryEntry(entryId: string, nextText: string, aliases: string[]): VoiceInputSettings {
    const state = voiceDictionarySyncStore.getState();
    const termKey = termKeyFromMaterializedId(state, entryId);
    if (!termKey) return cloneSettings(this.load().settings);
    const targetKey = dictionaryTermKey(nextText);
    const visibleEntry = materializeDictionary(state).entries.find((entry) => entry.id === entryId);
    const allEntry = materializeDictionary(state, {
      ...DEFAULT_MATERIALIZE_LIMITS,
      maxAliases: Number.MAX_SAFE_INTEGER,
    }).entries.find((entry) => entry.id === entryId);
    const editableAliasKeys = new Set(
      visibleEntry?.aliases.map((alias) => dictionaryTermKey(alias.text)) ?? [],
    );
    const submittedAliasKeys = new Set(aliases.map((alias) => dictionaryTermKey(alias)));
    const visibleAliasesUnchanged =
      submittedAliasKeys.size === editableAliasKeys.size &&
      [...submittedAliasKeys].every((aliasKey) => editableAliasKeys.has(aliasKey));
    const hiddenAliases = visibleAliasesUnchanged
      ? allEntry?.aliases
          .filter((alias) => !editableAliasKeys.has(dictionaryTermKey(alias.text)))
          .map((alias) => alias.text) ?? []
      : [];
    const nextAliases = [...aliases, ...hiddenAliases].filter(
      (alias) => dictionaryTermKey(alias) !== targetKey,
    );
    return this.applyDictionaryMutation((current, clock) => {
      const nowMs = Date.now();
      const aliasesEdited = replaceTermAliases(current, clock, {
        termKey,
        primaryText: nextText,
        aliases: nextAliases,
        nowMs,
      });
      const renamed = renameTerm(aliasesEdited.state, aliasesEdited.clock, {
        termKey,
        nextText,
        nowMs,
      });
      return {
        state: renamed.state,
        clock: renamed.clock,
        changed: aliasesEdited.changed || renamed.changed,
      };
    });
  }

  recordDictionaryLearningActions(actions: DictationDictionaryLearningAction[]): {
    settings: VoiceInputSettings;
    newAutomaticEntries: Array<Pick<VoiceInputDictionaryEntry, 'id' | 'text'>>;
  } {
    const current = this.load(true);
    if (!current.settings.refinementEnabled || !current.settings.autoDictionaryEnabled) {
      return { settings: cloneSettings(current.settings), newAutomaticEntries: [] };
    }
    const previousEntryKeys = new Set(
      current.settings.dictionaryEntries
        .filter((entry) => entry.source === 'automatic')
        .map((entry) => dictionaryTermKey(entry.text)),
    );

    const nextSettings = this.applyDictionaryMutation((state, clock) => {
      let nextState = state;
      let nextClock = clock;
      let changed = false;
      const nowMs = Date.now();
      for (const action of coalesceDictionaryLearningActions(actions)) {
        if (action.confidence === 'low') continue;
        const aliases = action.aliases ?? [];
        const result = recordLearningEvent(nextState, nextClock, {
          text: action.term,
          aliases,
          stage: action.action === 'add_candidate' ? 'candidate' : 'entry',
          nowMs,
        });
        nextState = result.state;
        nextClock = result.clock;
        changed = changed || result.changed;
      }
      return { state: nextState, clock: nextClock, changed };
    });

    const newAutomaticEntries = nextSettings.dictionaryEntries
      .filter((entry) => entry.source === 'automatic')
      .filter((entry) => !previousEntryKeys.has(dictionaryTermKey(entry.text)))
      .map((entry) => ({ id: entry.id, text: entry.text }));
    return { settings: cloneSettings(nextSettings), newAutomaticEntries };
  }

  mergeRemoteDictionaryState(remote: unknown): boolean {
    this.assertDataFileReadableForWrite();
    const rollbackPoint = voiceDictionarySyncStore.snapshotForRollback();
    try {
      const materialized = voiceDictionarySyncStore.mergeRemote(remote);
      if (!materialized) return false;
      this.commitMaterializedDictionary(materialized);
    } catch (error) {
      voiceDictionarySyncStore.rollbackTo(rollbackPoint);
      throw error;
    }
    return true;
  }

  private applyDictionaryMutation(
    apply: Parameters<typeof voiceDictionarySyncStore.mutate>[0],
  ): VoiceInputSettings {
    if (voiceDictionarySyncStore.isIncompatible()) {
      throw new VoiceInputDataStoreWriteError(
        new Error('dictionary sync state was written by a newer client; upgrade to edit the dictionary'),
      );
    }
    this.assertDataFileReadableForWrite();
    const rollbackPoint = voiceDictionarySyncStore.snapshotForRollback();
    try {
      const materialized = voiceDictionarySyncStore.mutate(apply);
      if (!materialized) return cloneSettings(this.load().settings);
      return cloneSettings(this.commitMaterializedDictionary(materialized));
    } catch (error) {
      voiceDictionarySyncStore.rollbackTo(rollbackPoint);
      throw error;
    }
  }

  private commitMaterializedDictionary(materialized: MaterializedDictionary): VoiceInputSettings {
    const current = this.load(true);
    const nextSettings = normalizeVoiceInputSettings(
      { ...current.settings, ...projectMaterializedDictionary(materialized) },
      process.platform,
      undefined,
      getVoiceInputNormalizationOptions(),
    );
    voiceDictionarySyncStore.markMaterialized(materialized);
    this.replaceState({ ...current, dictionarySyncInitialized: true, settings: nextSettings });
    notifyDictionaryChanged();
    return nextSettings;
  }

  recordHistory(text: string): string | null {
    const normalizedText = text.trim();
    if (!normalizedText) return null;
    const current = this.load(true);
    const duplicate = current.history.find((entry) => entry.text === normalizedText);
    if (duplicate) return duplicate.id;
    const entry = createVoiceInputHistoryEntry(normalizedText);
    if (!entry) return null;
    const history = compactVoiceInputHistoryIfNeeded([entry, ...current.history]);
    this.replaceState({
      ...current,
      history,
    });
    return entry.id;
  }

  updateHistoryEntry(id: string, text: string, rawText?: string): void {
    const normalizedText = text.trim();
    if (!id || !normalizedText) return;
    const current = this.load(true);
    const entry = current.history.find((candidate) => candidate.id === id);
    if (!entry) return;
    const normalizedRaw = typeof rawText === 'string' && rawText.trim()
      ? rawText.trim()
      : undefined;
    const preservedRawText = entry.rawText ?? normalizedRaw ?? entry.text;
    const nextEntry: VoiceInputHistoryEntry = {
      id: entry.id,
      text: normalizedText,
      ...(preservedRawText && preservedRawText !== normalizedText ? { rawText: preservedRawText } : {}),
      createdAt: entry.createdAt,
    };
    this.replaceState({
      ...current,
      history: normalizeVoiceInputHistory([
        nextEntry,
        ...current.history.filter((candidate) => candidate.id !== id),
      ]),
    });
  }

  deleteHistoryEntry(id: string): void {
    const current = this.load(true);
    const history = current.history.filter((entry) => entry.id !== id);
    if (history.length === current.history.length) return;
    this.replaceState({
      ...current,
      history,
    });
  }

  migrateLegacyRendererStorage(payload: LegacyRendererDataPayload | undefined): VoiceInputDataSnapshot {
    const current = this.load(true);
    if (current.legacyRendererStorageMigrated) return this.getSnapshot();
    let settings = current.settings;
    let history = current.history;
    let importedLegacySettings = false;

    if (payload?.settingsRaw) {
      try {
        settings = normalizeVoiceInputSettings(
          JSON.parse(payload.settingsRaw),
          process.platform,
          undefined,
          getVoiceInputNormalizationOptions(),
        );
        importedLegacySettings = true;
      } catch (error) {
        log.warn('legacy renderer voice-input settings migration failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (payload?.historyRaw) {
      try {
        history = normalizeVoiceInputHistory(JSON.parse(payload.historyRaw));
      } catch (error) {
        log.warn('legacy renderer voice-input history migration failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const shortcutMigration = applyLinuxX11DefaultShortcutMigration(
      settings,
      importedLegacySettings ? false : Boolean(current.linuxX11DefaultShortcutMigrated),
    );
    const migrated = this.reconcileMigratedDictionary(shortcutMigration.settings);

    this.replaceState({
      ...current,
      legacyRendererStorageMigrated: true,
      ...(shortcutMigration.stamp ? { linuxX11DefaultShortcutMigrated: true } : {}),
      settings: migrated,
      history: compactVoiceInputHistoryIfNeeded(history),
    });
    this.notifySettingsUpdated(current.settings, migrated);
    return this.getSnapshot();
  }

  private hasSyncedDictionary(): boolean {
    try {
      if (voiceDictionarySyncStore.isIncompatible()) return true;
      return voiceDictionarySyncStore.materialize().entries.length > 0;
    } catch {
      return true;
    }
  }

  private projectDictionaryWithoutReconcile(state: StoredVoiceInputData): StoredVoiceInputData {
    try {
      if (voiceDictionarySyncStore.isIncompatible()) return state;
      const materialized = voiceDictionarySyncStore.materialize();
      return {
        ...state,
        settings: normalizeVoiceInputSettings(
          { ...state.settings, ...projectMaterializedDictionary(materialized) },
          process.platform,
          undefined,
          getVoiceInputNormalizationOptions(),
        ),
      };
    } catch (error) {
      log.warn('dictionary projection failed while the data file was unreadable', {
        error: error instanceof Error ? error.message : String(error),
      });
      return state;
    }
  }

  private reconcileMigratedDictionary(settings: VoiceInputSettings): VoiceInputSettings {
    if (voiceDictionarySyncStore.isIncompatible()) return settings;
    try {
      voiceDictionarySyncStore.reconcile({
        entries: settings.dictionaryEntries.map((entry) => ({
          text: entry.text,
          source: entry.source,
          frequency: entry.frequency,
          aliases: entry.aliases.map((alias) => ({ text: alias.text, count: alias.count })),
        })),
        suppressedTexts: settings.suppressedAutomaticDictionaryTexts,
        candidates: settings.dictionaryCandidates.map((candidate) => ({
          text: candidate.text,
          evidenceCount: candidate.evidenceCount,
          aliases: candidate.aliases.map((alias) => ({ text: alias.text, count: alias.count })),
        })),
      }, { syncEnabled: settings.dictionarySyncEnabled });
      const materialized = voiceDictionarySyncStore.materialize();
      voiceDictionarySyncStore.markMaterialized(materialized);
      return normalizeVoiceInputSettings(
        { ...settings, ...projectMaterializedDictionary(materialized) },
        process.platform,
        undefined,
        getVoiceInputNormalizationOptions(),
      );
    } catch (error) {
      log.warn('legacy renderer dictionary reconcile failed, keeping migrated settings as-is', {
        error: error instanceof Error ? error.message : String(error),
      });
      return settings;
    }
  }

  private warnReadFailureOnce(
    kind: 'read-error' | 'corrupt-json' | 'corrupt-root',
    message: string,
    meta?: Record<string, unknown>,
  ): void {
    if (this.lastLoggedFailureKind === kind) return;
    this.lastLoggedFailureKind = kind;
    if (meta) {
      log.warn(message, meta);
    } else {
      log.warn(message);
    }
  }

  private findMatchingCorruptBackup(filePath: string, corruptBytes: Buffer): string | null {
    const dir = path.dirname(filePath);
    const prefix = `${path.basename(filePath)}.corrupt-`;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.startsWith(prefix) || name.endsWith('.tmp') || name.endsWith('.bak')) continue;
        const candidate = path.join(dir, name);
        try {
          if (fs.readFileSync(candidate).equals(corruptBytes)) return candidate;
        } catch {
          continue;
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  private notifyRecoveredFromReadFailure(state: StoredVoiceInputData): void {
    this.hadReadFailure = false;
    this.shortcutListeners.forEach((listener) => listener());
    broadcastVoiceInputDataChanged({
      settings: state.settings,
      history: state.history,
    });
    if (state.settings.dictionarySyncEnabled) notifyDictionaryChanged({ immediate: true });
  }

  private recoverCorruptFileForWrite(
    filePath: string,
    normalizationOptions: VoiceInputNormalizationOptions | undefined,
  ): StoredVoiceInputData {
    const bakPath = `${filePath}.bak`;
    const primaryExists = fs.existsSync(filePath);
    const bakExists = fs.existsSync(bakPath);
    if (!primaryExists && !bakExists) {
      throw new VoiceInputDataStoreWriteError(
        new Error('corrupt voice input data file missing before backup'),
      );
    }
    const sourcePath = primaryExists ? filePath : bakPath;
    let aside: string;
    try {
      const corruptBytes = fs.readFileSync(sourcePath);
      const existingBackup = this.findMatchingCorruptBackup(filePath, corruptBytes);
      if (existingBackup) {
        aside = existingBackup;
      } else {
        const baseAside = `${filePath}.corrupt-${Date.now()}`;
        aside = fs.existsSync(baseAside)
          ? `${baseAside}-${crypto.randomUUID().slice(0, 8)}`
          : baseAside;
        const tmpAside = `${aside}.tmp`;
        try {
          fs.writeFileSync(tmpAside, corruptBytes, { flush: true });
          fs.renameSync(tmpAside, aside);
        } catch (copyError) {
          try {
            fs.rmSync(tmpAside, { force: true });
          } catch (cleanupError) {
            log.warn('voice input corrupt backup temp file cleanup failed', {
              code: (cleanupError as NodeJS.ErrnoException)?.code ?? 'UNKNOWN',
            });
          }
          throw copyError;
        }
      }
    } catch (error) {
      log.warn('voice input corrupt file backup failed, refusing to overwrite', {
        code: (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN',
      });
      throw new VoiceInputDataStoreWriteError(error);
    }
    const rebuilt = this.projectDictionaryWithoutReconcile({
      version: 1,
      settings: createConservativeFallbackSettings(normalizationOptions),
      history: [],
    });
    this.save(rebuilt);
    if (bakExists) {
      try {
        if (primaryExists) {
          const asideBak = `${aside}.bak`;
          if (!fs.existsSync(asideBak)) {
            fs.renameSync(bakPath, asideBak);
          } else {
            fs.rmSync(bakPath, { force: true });
          }
        } else {
          fs.rmSync(bakPath, { force: true });
        }
      } catch (bakError) {
        log.warn('voice input corrupt .bak cleanup failed after rebuild', {
          code: (bakError as NodeJS.ErrnoException)?.code ?? 'UNKNOWN',
        });
      }
    }
    log.warn('voice input data file was corrupt; backed up and rebuilt', {
      backupFile: path.basename(aside),
    });
    this.state = rebuilt;
    this.lastLoggedFailureKind = null;
    this.hadReadFailure = true;
    return this.state;
  }

  private syncOwnerCacheState(): void {
    const ownerId = getActiveAppSession().dataOwnerId;
    if (this.stateOwnerId !== ownerId) {
      this.state = null;
      this.hadReadFailure = false;
      this.lastLoggedFailureKind = null;
    }
    this.stateOwnerId = ownerId;
  }

  private assertDataFileReadableForWrite(): void {
    this.syncOwnerCacheState();
    if (this.state) return;
    const filePath = getDataFilePath();
    let raw: string | null;
    try {
      raw = readAtomicFileSync(filePath, { repair: false });
    } catch (error) {
      this.hadReadFailure = true;
      this.warnReadFailureOnce('read-error', 'voice input data read failed, refusing to overwrite', {
        code: (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN',
      });
      throw new VoiceInputDataStoreWriteError(error);
    }
    if (raw === null) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      this.hadReadFailure = true;
      this.warnReadFailureOnce('corrupt-json', 'voice input data file is corrupt (invalid JSON)');
      this.recoverCorruptFileForWrite(filePath, getVoiceInputNormalizationOptions());
      return;
    }
    if (!isSettingsRecord(parsed)) {
      this.hadReadFailure = true;
      this.warnReadFailureOnce('corrupt-root', 'voice input data file is corrupt (root must be an object)');
      this.recoverCorruptFileForWrite(filePath, getVoiceInputNormalizationOptions());
    }
  }

  private load(forWrite = false): StoredVoiceInputData {
    this.syncOwnerCacheState();
    if (this.state) {
      if (!forWrite && this.hadReadFailure) {
        this.notifyRecoveredFromReadFailure(this.state);
      }
      return this.state;
    }
    const filePath = getDataFilePath();
    const normalizationOptions = getVoiceInputNormalizationOptions();
    const conservativeFallback = (): StoredVoiceInputData =>
      this.projectDictionaryWithoutReconcile({
        version: 1,
        settings: createConservativeFallbackSettings(normalizationOptions),
        history: [],
      });

    let raw: string | null;
    try {
      raw = readAtomicFileSync(filePath, { repair: false });
    } catch (error) {
      this.hadReadFailure = true;
      this.warnReadFailureOnce('read-error', 'voice input data read failed, refusing to overwrite', {
        code: (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN',
      });
      if (forWrite) throw new VoiceInputDataStoreWriteError(error);
      return conservativeFallback();
    }

    if (raw === null) {
      const initial: StoredVoiceInputData = {
        version: 1,
        settings: getDefaultVoiceInputSettings(
          process.platform,
          undefined,
          normalizationOptions,
        ),
        history: [],
      };
      this.state = this.hasSyncedDictionary()
        ? this.projectDictionaryWithoutReconcile(initial)
        : this.hydrateDictionaryFromSyncState(initial);
      this.lastLoggedFailureKind = null;
      if (this.hadReadFailure && !forWrite) {
        this.notifyRecoveredFromReadFailure(this.state);
      }
      return this.state;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      this.hadReadFailure = true;
      this.warnReadFailureOnce('corrupt-json', 'voice input data file is corrupt (invalid JSON)');
      if (forWrite) {
        return this.recoverCorruptFileForWrite(filePath, normalizationOptions);
      }
      return conservativeFallback();
    }

    if (!isSettingsRecord(parsed)) {
      this.hadReadFailure = true;
      this.warnReadFailureOnce('corrupt-root', 'voice input data file is corrupt (root must be an object)');
      if (forWrite) {
        return this.recoverCorruptFileForWrite(filePath, normalizationOptions);
      }
      return conservativeFallback();
    }

    const snapshot = normalizeVoiceInputDataSnapshot(
      parsed,
      process.platform,
      normalizationOptions,
    );
    const stampedOnDisk = parsed.dictionarySyncInitialized === true;
    const x11ShortcutMigratedOnDisk = parsed.linuxX11DefaultShortcutMigrated === true;
    const shortcutMigration = applyLinuxX11DefaultShortcutMigration(
      snapshot.settings,
      x11ShortcutMigratedOnDisk,
      process.platform,
      normalizationOptions,
    );
    const loaded: StoredVoiceInputData = {
      version: 1,
      legacyRendererStorageMigrated: parsed.legacyRendererStorageMigrated === true,
      dictionarySyncInitialized: stampedOnDisk,
      ...(shortcutMigration.stamp ? { linuxX11DefaultShortcutMigrated: true } : {}),
      ...snapshot,
      settings: shortcutMigration.settings,
    };
    const hydrated = this.hydrateDictionaryFromSyncState(loaded);
    this.state = hydrated;
    this.lastLoggedFailureKind = null;
    const needsSyncStampSave = Boolean(hydrated.dictionarySyncInitialized && !stampedOnDisk);
    const needsX11ShortcutStampSave = Boolean(
      hydrated.linuxX11DefaultShortcutMigrated && !x11ShortcutMigratedOnDisk,
    );
    if (needsSyncStampSave || needsX11ShortcutStampSave) {
      try {
        this.save(hydrated);
      } catch (saveError) {
        log.warn(
          needsSyncStampSave
            ? 'voice input dictionary sync stamp persist failed, keeping loaded state'
            : 'linux x11 default shortcut migration persist failed, keeping in-memory state',
          {
            error: saveError instanceof Error ? saveError.message : String(saveError),
          },
        );
      }
    }
    if (this.hadReadFailure && !forWrite) {
      this.notifyRecoveredFromReadFailure(this.state);
    }
    return this.state;
  }

  private hydrateDictionaryFromSyncState(state: StoredVoiceInputData): StoredVoiceInputData {
    try {
      if (voiceDictionarySyncStore.isIncompatible()) {
        log.warn('dictionary sync state was written by a newer client, running without sync');
        return state;
      }
      const hasProjectedDictionary =
        state.settings.dictionaryEntries.length > 0 ||
        state.settings.dictionaryCandidates.length > 0 ||
        state.settings.suppressedAutomaticDictionaryTexts.length > 0;
      if (hasProjectedDictionary && state.dictionarySyncInitialized) {
        voiceDictionarySyncStore.noteProjectionHasDictionary();
      }
      voiceDictionarySyncStore.reconcile({
        entries: state.settings.dictionaryEntries.map((entry) => ({
          text: entry.text,
          source: entry.source,
          frequency: entry.frequency,
          aliases: entry.aliases.map((alias) => ({ text: alias.text, count: alias.count })),
        })),
        suppressedTexts: state.settings.suppressedAutomaticDictionaryTexts,
        candidates: state.settings.dictionaryCandidates.map((candidate) => ({
          text: candidate.text,
          evidenceCount: candidate.evidenceCount,
          aliases: candidate.aliases.map((alias) => ({ text: alias.text, count: alias.count })),
        })),
      }, { syncEnabled: state.settings.dictionarySyncEnabled });
      voiceDictionarySyncStore.collectGarbage();
      if (voiceDictionarySyncStore.hasPendingRecovery()) return state;
      const materialized = voiceDictionarySyncStore.materialize();
      voiceDictionarySyncStore.markMaterialized(materialized);
      return {
        ...state,
        dictionarySyncInitialized: true,
        settings: normalizeVoiceInputSettings(
          { ...state.settings, ...projectMaterializedDictionary(materialized) },
          process.platform,
          undefined,
          getVoiceInputNormalizationOptions(),
        ),
      };
    } catch (error) {
      log.warn('dictionary sync hydration failed, falling back to on-disk dictionary', {
        error: error instanceof Error ? error.message : String(error),
      });
      return state;
    }
  }

  private replaceState(next: StoredVoiceInputData): void {
    const normalizedState: StoredVoiceInputData = {
      version: 1,
      legacyRendererStorageMigrated: next.legacyRendererStorageMigrated,
      dictionarySyncInitialized: next.dictionarySyncInitialized,
      ...(next.linuxX11DefaultShortcutMigrated ? { linuxX11DefaultShortcutMigrated: true } : {}),
      settings: normalizeVoiceInputSettings(
        next.settings,
        process.platform,
        undefined,
        getVoiceInputNormalizationOptions(),
      ),
      history: compactVoiceInputHistoryIfNeeded(normalizeVoiceInputHistory(next.history)),
    };
    this.save(normalizedState);
    const recoveredFromReadFailure = this.hadReadFailure;
    const shortcutChanged = JSON.stringify(this.state?.settings.shortcut) !== JSON.stringify(normalizedState.settings.shortcut);
    this.state = normalizedState;
    this.hadReadFailure = false;
    this.lastLoggedFailureKind = null;
    if (shortcutChanged || recoveredFromReadFailure) {
      this.shortcutListeners.forEach((listener) => listener());
    }
    broadcastVoiceInputDataChanged({
      settings: normalizedState.settings,
      history: normalizedState.history,
    });
    if (recoveredFromReadFailure && normalizedState.settings.dictionarySyncEnabled) {
      notifyDictionaryChanged({ immediate: true });
    }
  }

  private save(state: StoredVoiceInputData): void {
    const filePath = getDataFilePath();
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(projectVoiceInputDataForPersist(state), null, 2), 'utf-8');
      fs.renameSync(tmp, filePath);
    } catch (error) {
      log.warn('voice input data write failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw new VoiceInputDataStoreWriteError(error);
    }
  }
}

export class VoiceInputDataStoreWriteError extends Error {
  constructor(cause: unknown) {
    super(`voice input data write failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'VoiceInputDataStoreWriteError';
  }
}

export const voiceInputDataStore = new VoiceInputDataStore();

const dictionaryChangedListeners = new Set<DictionaryChangedListener>();

export type DictionaryChangedListener = (options?: { immediate?: boolean }) => void;

export function onVoiceInputDictionaryChanged(listener: DictionaryChangedListener): () => void {
  dictionaryChangedListeners.add(listener);
  return () => dictionaryChangedListeners.delete(listener);
}

const MAX_DICTIONARY_LEARNING_ACTIONS = 32;

function sanitizeDictionaryEntryIds(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const ids: string[] = [];
  for (const candidate of input) {
    if (typeof candidate !== 'string' || !candidate) continue;
    ids.push(candidate);
    if (ids.length >= MAX_VOICE_INPUT_DICTIONARY_ENTRIES) break;
  }
  return ids;
}

function sanitizeLearningAliases(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const aliases: string[] = [];
  for (const candidate of raw) {
    if (typeof candidate !== 'string') continue;
    const alias = candidate.trim();
    if (!alias || alias.length > MAX_VOICE_INPUT_DICTIONARY_ENTRY_CHARS) continue;
    aliases.push(alias);
    if (aliases.length >= MAX_VOICE_INPUT_DICTIONARY_ALIASES) break;
  }
  return aliases;
}

export function sanitizeDictionaryLearningActions(input: unknown): DictationDictionaryLearningAction[] {
  if (!Array.isArray(input)) return [];
  const actions: DictationDictionaryLearningAction[] = [];
  for (const candidate of input) {
    if (!candidate || typeof candidate !== 'object') continue;
    const action = candidate as Partial<DictationDictionaryLearningAction>;
    if (typeof action.action !== 'string' || typeof action.term !== 'string') continue;
    const term = action.term.trim();
    if (!term || term.length > MAX_VOICE_INPUT_DICTIONARY_ENTRY_CHARS) continue;
    actions.push({
      ...(action as DictationDictionaryLearningAction),
      term,
      aliases: sanitizeLearningAliases(action.aliases),
    });
    if (actions.length >= MAX_DICTIONARY_LEARNING_ACTIONS) break;
  }
  return actions;
}

export function registerVoiceInputDataStoreIpc(isOverlaySender: (sender: WebContents) => boolean): void {
  if (ipcRegistered) return;
  ipcRegistered = true;

  ipcMain.on('voice-input:data:get', (event) => {
    event.returnValue = voiceInputDataStore.getSnapshot();
  });

  ipcMain.on('voice-input:data:migrate-legacy', (event, payload: LegacyRendererDataPayload | undefined) => {
    try {
      event.returnValue = voiceInputDataStore.migrateLegacyRendererStorage(payload);
    } catch (error) {
      event.returnValue = voiceInputDataStoreIpcErrorResult(error);
    }
  });

  ipcMain.handle('voice-input:settings:update', (_event, patch: unknown): VoiceInputSettings => {
    try {
      return voiceInputDataStore.updateSettings(patch);
    } catch (error) {
      throwVoiceInputDataStoreIpcError(error);
    }
  });

  ipcMain.handle('voice-input:dictionary:delete-entries', (event, entryIds: unknown): VoiceInputSettings => {
    try {
      assertTrustedAppRendererEvent(event);
      return voiceInputDataStore.deleteDictionaryEntries(sanitizeDictionaryEntryIds(entryIds));
    } catch (error) {
      throwVoiceInputDataStoreIpcError(error);
    }
  });

  ipcMain.handle('voice-input:dictionary:add-entry', (event, text: unknown): VoiceInputSettings => {
    try {
      assertTrustedAppRendererEvent(event);
      return voiceInputDataStore.addManualDictionaryEntry(typeof text === 'string' ? text : '');
    } catch (error) {
      throwVoiceInputDataStoreIpcError(error);
    }
  });

  ipcMain.handle('voice-input:dictionary:import-entries', (event, texts: unknown): VoiceInputSettings => {
    try {
      assertTrustedAppRendererEvent(event);
      const list = Array.isArray(texts)
        ? texts
            .filter((item): item is string => typeof item === 'string')
            .map((item) => item.slice(0, MAX_VOICE_INPUT_DICTIONARY_ENTRY_CHARS))
            .slice(0, MAX_VOICE_INPUT_DICTIONARY_ENTRIES)
        : [];
      return voiceInputDataStore.importManualDictionaryEntries(list);
    } catch (error) {
      throwVoiceInputDataStoreIpcError(error);
    }
  });

  ipcMain.handle('voice-input:dictionary:promote-candidate', (event, text: unknown): VoiceInputSettings => {
    try {
      assertTrustedAppRendererEvent(event);
      const value = typeof text === 'string' ? text.slice(0, MAX_VOICE_INPUT_DICTIONARY_ENTRY_CHARS) : '';
      return voiceInputDataStore.promoteDictionaryCandidate(value);
    } catch (error) {
      throwVoiceInputDataStoreIpcError(error);
    }
  });

  ipcMain.handle('voice-input:dictionary:delete-candidate', (event, text: unknown): VoiceInputSettings => {
    try {
      assertTrustedAppRendererEvent(event);
      const value = typeof text === 'string' ? text.slice(0, MAX_VOICE_INPUT_DICTIONARY_ENTRY_CHARS) : '';
      return voiceInputDataStore.deleteDictionaryCandidate(value);
    } catch (error) {
      throwVoiceInputDataStoreIpcError(error);
    }
  });

  ipcMain.handle(
    'voice-input:dictionary:rename-entry',
    (event, payload: { entryId?: unknown; text?: unknown }): VoiceInputSettings => {
      try {
        assertTrustedAppRendererEvent(event);
        const entryId = typeof payload?.entryId === 'string' ? payload.entryId : '';
        const text = typeof payload?.text === 'string' ? payload.text : '';
        if (!entryId) return voiceInputDataStore.getSettings();
        return voiceInputDataStore.renameDictionaryEntry(entryId, text);
      } catch (error) {
        throwVoiceInputDataStoreIpcError(error);
      }
    },
  );

  ipcMain.handle(
    'voice-input:dictionary:edit-entry',
    (
      event,
      payload: { entryId?: unknown; text?: unknown; aliases?: unknown },
    ): VoiceInputSettings => {
      try {
        assertTrustedAppRendererEvent(event);
        const entryId = typeof payload?.entryId === 'string' ? payload.entryId : '';
        const text =
          typeof payload?.text === 'string'
            ? payload.text.slice(0, MAX_VOICE_INPUT_DICTIONARY_ENTRY_CHARS)
            : '';
        const aliases = Array.isArray(payload?.aliases)
          ? payload.aliases
              .filter((item): item is string => typeof item === 'string')
              .map((item) => item.slice(0, MAX_VOICE_INPUT_DICTIONARY_ENTRY_CHARS))
              .slice(0, MAX_VOICE_INPUT_DICTIONARY_ALIASES)
          : [];
        if (!entryId) return voiceInputDataStore.getSettings();
        return voiceInputDataStore.editDictionaryEntry(entryId, text, aliases);
      } catch (error) {
        throwVoiceInputDataStoreIpcError(error);
      }
    },
  );

  ipcMain.handle('voice-input:dictionary-learning:record-actions', (event, actions: unknown) => {
    try {
      assertTrustedAppRendererEvent(event);
      return voiceInputDataStore.recordDictionaryLearningActions(
        sanitizeDictionaryLearningActions(actions),
      );
    } catch (error) {
      throwVoiceInputDataStoreIpcError(error);
    }
  });

  ipcMain.on('voice-input:history:get', (event, limit?: number) => {
    event.returnValue = voiceInputDataStore.getHistory(limit);
  });

  ipcMain.on('voice-input:history:get-for-refinement', (event) => {
    try {
      event.returnValue = voiceInputDataStore.getHistoryForRefinement();
    } catch (error) {
      event.returnValue = voiceInputDataStoreIpcErrorResult(error);
    }
  });

  ipcMain.on('voice-input:history:record', (event, text: string) => {
    try {
      event.returnValue = voiceInputDataStore.recordHistory(text);
    } catch (error) {
      event.returnValue = voiceInputDataStoreIpcErrorResult(error);
    }
  });

  ipcMain.on('voice-input:history:update', (event, payload: { id?: string; text?: string; rawText?: string }) => {
    try {
      if (typeof payload?.id === 'string' && typeof payload.text === 'string') {
        voiceInputDataStore.updateHistoryEntry(
          payload.id,
          payload.text,
          typeof payload.rawText === 'string' ? payload.rawText : undefined,
        );
      }
      event.returnValue = true;
    } catch (error) {
      event.returnValue = voiceInputDataStoreIpcErrorResult(error);
    }
  });

  ipcMain.on('voice-input:history:delete', (event, id: string) => {
    try {
      if (typeof id === 'string') {
        voiceInputDataStore.deleteHistoryEntry(id);
      }
      event.returnValue = true;
    } catch (error) {
      event.returnValue = voiceInputDataStoreIpcErrorResult(error);
    }
  });

  function requireOverlayHistoryOwner(event: IpcMainInvokeEvent): number {
    if (!isOverlaySender(event.sender) || !isTrustedTopLevelCindyRendererEvent(event)
      || isAppSessionBoundaryPending()) {
      throwIpcError('PERMISSION_DENIED', 'Voice history writes require the trusted voice overlay and an active account scope');
    }
    return getActiveAppSession().generation;
  }

  ipcMain.handle('voice-input:history:record-async', (event, text: unknown): VoiceInputHistoryWriteReceipt | null => {
    const ownerGeneration = requireOverlayHistoryOwner(event);
    if (typeof text !== 'string') throwIpcError('INVALID_PARAMS', 'text must be a string');
    try {
      const id = voiceInputDataStore.recordHistory(text);
      return id ? { id, ownerGeneration } : null;
    } catch (error) {
      throwVoiceInputDataStoreIpcError(error);
    }
  });

  ipcMain.handle('voice-input:history:update-async', (event, input: unknown): void => {
    const ownerGeneration = requireOverlayHistoryOwner(event);
    const { id, ownerGeneration: recordedGeneration, text, rawText } = requireObject(input);
    if (requireNonNegativeInt(recordedGeneration, 'ownerGeneration') !== ownerGeneration) {
      throwIpcError('PERMISSION_DENIED', 'Voice history owner changed before refinement');
    }
    const entryId = requireString(id, 'id');
    const refinedText = requireString(text, 'text');
    if (rawText !== undefined && typeof rawText !== 'string') {
      throwIpcError('INVALID_PARAMS', 'rawText must be a string');
    }
    try {
      voiceInputDataStore.updateHistoryEntry(entryId, refinedText, rawText);
    } catch (error) {
      throwVoiceInputDataStoreIpcError(error);
    }
  });
}

function throwVoiceInputDataStoreIpcError(error: unknown): never {
  if (error instanceof VoiceInputDataStoreWriteError) {
    throwIpcError('INTERNAL', error.message);
  }
  throw error;
}

function voiceInputDataStoreIpcErrorResult(error: unknown): VoiceInputSyncErrorResult {
  if (error instanceof VoiceInputDataStoreWriteError) {
    return { ok: false, code: 'INTERNAL', message: error.message };
  }
  throw error;
}

function createConservativeFallbackSettings(
  normalizationOptions: VoiceInputNormalizationOptions | undefined,
): VoiceInputSettings {
  return {
    ...getDefaultVoiceInputSettings(process.platform, undefined, normalizationOptions),
    refinementEnabled: false,
    autoDictionaryEnabled: false,
    dictionarySyncEnabled: false,
    dictionarySyncEnabledOverride: false,
    offlineAsrEnabled: true,
    offlineAsrAlwaysLocal: true,
  };
}

function getDataFilePath(): string {
  const ownerId = getActiveAppSession().dataOwnerId;
  return ownerId ? ownerScopedUserDataPath(DATA_FILE_NAME) : path.join(app.getPath('userData'), DATA_FILE_NAME);
}

function broadcastVoiceInputDataChanged(payload: DataChangedPayload): void {
  const snapshot = cloneSnapshot(payload);
  BrowserWindow.getAllWindows().forEach((window) => {
    if (window.isDestroyed()) return;
    window.webContents.send('voice-input:data-changed', snapshot);
  });
}

function cloneSnapshot(snapshot: VoiceInputDataSnapshot): VoiceInputDataSnapshot {
  return {
    settings: cloneSettings(snapshot.settings),
    history: cloneHistory(snapshot.history),
  };
}

function cloneSettings(settings: VoiceInputSettings): VoiceInputSettings {
  return JSON.parse(JSON.stringify(settings)) as VoiceInputSettings;
}

function projectVoiceInputDataForPersist(state: StoredVoiceInputData): unknown {
  const settings: Record<string, unknown> = { ...state.settings };
  delete settings.composerLongPressEnabled;
  delete settings.dictionarySyncEnabled;
  delete settings.speakerFilterStrictness;
  return { ...state, settings };
}

function cloneHistory(history: VoiceInputHistoryEntry[]): VoiceInputHistoryEntry[] {
  return JSON.parse(JSON.stringify(history)) as VoiceInputHistoryEntry[];
}

function notifyDictionaryChanged(options?: { immediate?: boolean }): void {
  dictionaryChangedListeners.forEach((listener) => {
    try {
      listener(options);
    } catch {
    }
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function projectMaterializedDictionary(
  materialized: MaterializedDictionary,
): Pick<
  VoiceInputSettings,
  'dictionaryEntries' | 'dictionaryCandidates' | 'suppressedAutomaticDictionaryTexts'
> {
  return {
    dictionaryEntries: materialized.entries.map((entry) => ({
      id: entry.id,
      text: entry.text,
      source: entry.source,
      frequency: entry.frequency,
      aliases: entry.aliases.map((alias) => ({ ...alias })),
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    })),
    dictionaryCandidates: materialized.candidates.map((candidate) => ({
      text: candidate.text,
      evidenceCount: candidate.evidenceCount,
      aliases: candidate.aliases.map((alias) => ({ ...alias })),
      createdAt: candidate.createdAt,
      updatedAt: candidate.updatedAt,
    })),
    suppressedAutomaticDictionaryTexts: [...materialized.suppressedTexts],
  };
}

function stripDictionaryFields(patch: unknown): Record<string, unknown> {
  if (!isRecord(patch)) return {};
  const next = { ...patch };
  delete next.dictionaryEntries;
  delete next.dictionaryCandidates;
  delete next.suppressedAutomaticDictionaryTexts;
  if (typeof next.dictionarySyncEnabled === 'boolean') {
    next.dictionarySyncEnabledOverride = next.dictionarySyncEnabled;
    delete next.dictionarySyncEnabled;
  } else if (next.dictionarySyncEnabled === null) {
    next.dictionarySyncEnabledOverride = null;
    delete next.dictionarySyncEnabled;
  }
  return next;
}

function translateSpeakerFilterStrictnessPatch(patch: Record<string, unknown>): Record<string, unknown> {
  if (!('speakerFilterStrictness' in patch)) return patch;
  const next = { ...patch };
  const value = next.speakerFilterStrictness;
  delete next.speakerFilterStrictness;
  if (isSpeakerGateStrictness(value)) {
    next.speakerFilterStrictnessOverride = value;
  } else if (value === null) {
    next.speakerFilterStrictnessOverride = null;
  }
  return next;
}

function translateComposerLongPressPatch(patch: Record<string, unknown>): Record<string, unknown> {
  if (!('composerLongPressEnabled' in patch)) return patch;
  const next = { ...patch };
  const value = next.composerLongPressEnabled;
  delete next.composerLongPressEnabled;
  if (typeof value === 'boolean') {
    next.composerLongPressEnabledOverride = value;
  } else if (value === null) {
    next.composerLongPressEnabledOverride = null;
  }
  return next;
}
