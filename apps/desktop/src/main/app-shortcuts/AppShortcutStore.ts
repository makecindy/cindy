import fs from 'node:fs';
import path from 'node:path';

import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { createLogger } from '../logger.js';
import { HostSettingsError } from '../host-settings/operations.js';
import { ShortcutReservationError } from './ShortcutReservationError.js';
import { inspectSettingsJson, isSettingsRecord, readSettingsRecord, settingsErrorCode, checkSettingsBeforeSave } from '../maker-host/inspect-settings-json.js';
import {
  appShortcutCombosEqual,
  appShortcutOverridesOf,
  comboToElectronAccelerator,
  findAppShortcutConflict,
  getAppShortcutDefinition,
  getEffectiveAppShortcuts,
  isAppShortcutAvailableOnPlatform,
  isAppShortcutComboBindable,
  isAppShortcutId,
  isGlobalAppShortcutComboUsable,
  normalizeAppShortcutCombo,
  normalizeAppShortcutOverrides,
  type AppShortcutCombo,
  type AppShortcutId,
  type AppShortcutOverrides,
} from '../../shared/appShortcuts.js';
import { isSystemReservedShortcut } from '../../shared/keyboardReserved.js';
import {
  createOverrideSettingsFile,
  type OverrideSettingsCommitOptions,
  type PortableOverrideSettings,
} from '../maker-host/override-settings-file.js';

const log = createLogger('app-shortcuts:store');

export const APP_SHORTCUTS_FILE_NAME = 'app-shortcuts.v1.json';

type UnavailableShortcut = { unavailable: AppShortcutCombo };
type GlobalShortcutReservation = (previous: AppShortcutOverrides, next: AppShortcutOverrides) =>
  UnavailableShortcut | (() => void) | undefined;

export type AppShortcutOverrideRejection =
  | 'unknown-id'
  | 'not-rebindable'
  | 'platform-unavailable'
  | 'invalid-combo'
  | 'not-bindable'
  | 'system-reserved'
  | 'menu-inexpressible'
  | 'global-unusable'
  | UnavailableShortcut
  | 'conflict';

export interface AppShortcutStoreOptions {
  getFilePath: () => string;
  getVoiceShortcut?: () => AppShortcutCombo | null;
  platform: string;
  linuxX11?: boolean;
  osRelease?: string;
  onChanged?: (overrides: AppShortcutOverrides) => void;
}

function fileStamp(file: string): string | null {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return null;
  }
}

export class AppShortcutStore {
  private source?: ReturnType<typeof readSettingsRecord>;
  private overrides: AppShortcutOverrides | null = null;
  private stamp: string | null = null;
  private readonly changeListeners = new Set<(overrides: AppShortcutOverrides) => void>();
  private reserveGlobalShortcuts?: GlobalShortcutReservation;
  private voiceCombo: AppShortcutCombo | null = null;

  constructor(private readonly options: AppShortcutStoreOptions) {}

  setGlobalShortcutReservation(reserve: GlobalShortcutReservation | undefined): void {
    this.reserveGlobalShortcuts = reserve;
  }

  setVoiceShortcut(combo: AppShortcutCombo | null): boolean {
    if (this.voiceCombo === combo || (this.voiceCombo && combo && appShortcutCombosEqual(this.voiceCombo, combo))) return false;
    this.voiceCombo = combo;
    return true;
  }

  private hostFile() {
    return createOverrideSettingsFile<Record<string, unknown>>({
      filePath: this.options.getFilePath, defaults: {}, normalize: raw => {
        const record = { ...raw as Record<string, unknown> };
        if (appShortcutOverridesOf(record) !== record || !Object.keys(record).length) return record;
        return { version: 1, overrides: normalizeAppShortcutOverrides(record, this.options.platform) };
      },
      validateOverrides: raw => {
        if (raw.version !== undefined && raw.version !== 1) throw new Error('Invalid shortcut version');
        if (raw.overrides !== undefined && !isSettingsRecord(raw.overrides)) throw new Error('Invalid shortcuts');
        const overrides = (raw.overrides ?? {}) as Record<string, unknown>;
        for (const [id, combo] of Object.entries(overrides)) {
          if (!isAppShortcutId(id) || combo !== null && !normalizeAppShortcutCombo(combo)) throw new Error('Invalid shortcut');
        }
      }, preserveUnreadableFile: true, maxBytes: 64 * 1024, log, label: 'app-shortcuts',
    });
  }

  inspectHost() { return this.hostFile().inspect(); }

  async commitHost(overrides: AppShortcutOverrides, editableIds: readonly AppShortcutId[], options: OverrideSettingsCommitOptions) {
    const file = this.hostFile();
    let applicationFailed = false;
    file.onChanged(() => { applicationFailed = this.applyPublishedOverrides(file.read().overrides); });
    const receipt = await file.commitAtomic(state => {
      const previous = (state.value.overrides ?? {}) as AppShortcutOverrides;
      const next = { ...previous };
      for (const id of editableIds) delete next[id];
      Object.assign(next, overrides);
      for (const [id, combo] of Object.entries(overrides)) {
        if (!isAppShortcutId(id) || !editableIds.includes(id)) throw new Error('Shortcut unavailable');
        const reason = this.validateOverride(id, combo, next);
        if (reason) throw new Error(`Shortcut ${reason}`);
      }
      if (this.restoredDefaultConflicts(next, editableIds).length) throw new Error('Shortcut conflict');
      return {
        set: { version: 1, overrides: next },
        prepareWrite: () => this.reserveForPublication(previous, next),
      };
    }, options);
    return { ...receipt, applicationFailed };
  }

  private applyPublishedOverrides(stored: unknown): boolean {
    this.stamp = fileStamp(this.options.getFilePath());
    this.overrides = normalizeAppShortcutOverrides(stored, this.options.platform);
    const snapshot = { ...this.overrides };
    let applicationFailed = false;
    try { this.options.onChanged?.(snapshot); } catch { applicationFailed = true; }
    for (const listener of this.changeListeners) { try { listener(snapshot); } catch { applicationFailed = true; } }
    return applicationFailed;
  }

  subscribe(listener: (overrides: AppShortcutOverrides) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  inspect() {
    return inspectSettingsJson(this.options.getFilePath(), (raw) => {
      if (raw.version !== undefined && raw.version !== 1) throw new Error('unknown version');
      if (raw.overrides !== undefined && !isSettingsRecord(raw.overrides)) throw new Error('invalid overrides');
      return normalizeAppShortcutOverrides(appShortcutOverridesOf(raw), this.options.platform);
    }, 64 * 1024);
  }

  getOverrides(): AppShortcutOverrides {
    if (fileStamp(this.options.getFilePath()) !== this.stamp) this.overrides = null;
    return { ...this.load() };
  }

  async editLocked<T>(edit: () => T): Promise<T> {
    const file = this.options.getFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    return withCrossProcessLock(`${file}.lock`, { label: 'app-shortcuts-settings', waitMs: 12_000 }, async (lock) => {
      if (!lock.held) throw new Error('app-shortcuts settings are busy in another process');
      if (this.options.getFilePath() !== file) throw new Error('Shortcut settings location changed');
      this.overrides = null;
      return edit();
    });
  }

  getEffectiveCombos(id: AppShortcutId): AppShortcutCombo[] {
    if (!isAppShortcutAvailableOnPlatform(id, this.options.platform, this.options.linuxX11, this.options.osRelease)) return [];
    return this.getEffectiveMap().get(id) ?? [];
  }

  getEffectiveMap(
    yieldToCombos: readonly AppShortcutCombo[] = this.voiceCombo ? [this.voiceCombo] : [],
    overrides = this.load(),
  ): Map<AppShortcutId, AppShortcutCombo[]> {
    return getEffectiveAppShortcuts(overrides, this.options.platform, yieldToCombos, this.options.linuxX11, this.options.osRelease);
  }

  private prepareGlobalShortcuts(previous: AppShortcutOverrides, next: AppShortcutOverrides) {
    const voice = this.currentVoiceShortcut();
    if (voice) {
      for (const [id, candidate] of Object.entries(next)) {
        if (!candidate || !appShortcutCombosEqual(candidate, voice)) continue;
        const old = normalizeAppShortcutCombo(previous[id as AppShortcutId]);
        if (!old || !appShortcutCombosEqual(old, candidate)) return { unavailable: candidate };
      }
    }
    return this.reserveGlobalShortcuts?.(previous, next);
  }

  private currentVoiceShortcut(): AppShortcutCombo | null {
    return this.options.getVoiceShortcut ? this.options.getVoiceShortcut() : this.voiceCombo;
  }

  private reserveForPublication(previous: AppShortcutOverrides, next: AppShortcutOverrides) {
    const undo = this.prepareGlobalShortcuts(previous, next);
    if (typeof undo === 'object') throw new HostSettingsError('APP_SHORTCUT_UNAVAILABLE');
    return undo;
  }

  setOverride(id: unknown, combo: unknown): AppShortcutOverrideRejection | null {
    const current = this.load('write');
    const reason = this.validateOverride(id, combo, current);
    if (reason) return reason;
    const normalized = combo === null ? null : normalizeAppShortcutCombo(combo)!;
    const previous = current[id as AppShortcutId];
    if (previous === normalized || (previous && normalized && appShortcutCombosEqual(previous, normalized))) return null;
    return this.replaceOverrides({ ...current, [id as AppShortcutId]: normalized });
  }

  private validateOverride(id: unknown, combo: unknown, current: AppShortcutOverrides): AppShortcutOverrideRejection | null {
    if (!isAppShortcutId(id)) return 'unknown-id';
    const def = getAppShortcutDefinition(id);
    if (!def.rebindable) return 'not-rebindable';
    if (!isAppShortcutAvailableOnPlatform(id, this.options.platform, this.options.linuxX11, this.options.osRelease)) return 'platform-unavailable';
    if (combo === null) {
      return null;
    }
    const normalized = normalizeAppShortcutCombo(combo);
    if (!normalized) return 'invalid-combo';
    if (!isAppShortcutComboBindable(normalized)) return 'not-bindable';
    if (isSystemReservedShortcut(normalized, platformFamily(this.options.platform))) {
      return 'system-reserved';
    }
    if (
      def.menuBacked &&
      this.options.platform === 'darwin' &&
      comboToElectronAccelerator(normalized, 'darwin') === null
    ) {
      return 'menu-inexpressible';
    }
    if (def.scope === 'global' && !isGlobalAppShortcutComboUsable(normalized, this.options.platform)) {
      return 'global-unusable';
    }
    if (findAppShortcutConflict(id, normalized, current, this.options.platform, this.options.linuxX11, this.options.osRelease)) {
      return 'conflict';
    }
    return null;
  }

  clearOverride(id: unknown): AppShortcutOverrideRejection | null {
    if (!isAppShortcutId(id)) return null;
    const current = this.load('write');
    if (!(id in current)) return null;
    const next = { ...current };
    delete next[id];
    if (this.restoredDefaultConflicts(next, [id]).length) throw new Error('Shortcut conflict');
    return this.replaceOverrides(next);
  }

  private restoredDefaultConflicts(overrides: AppShortcutOverrides, ids: readonly AppShortcutId[]): AppShortcutId[] {
    const effective = getEffectiveAppShortcuts(overrides, this.options.platform, [], true);
    return ids.filter(id => !Object.hasOwn(overrides, id) && (effective.get(id) ?? []).some(combo =>
      findAppShortcutConflict(id, combo, overrides, this.options.platform, true) !== null,
    ));
  }

  resetAll(): AppShortcutOverrideRejection | null {
    const current = this.load('write');
    const next = { ...current };
    const resetIds: AppShortcutId[] = [];
    for (const id of Object.keys(current)) {
      if (!isAppShortcutId(id) || !isAppShortcutAvailableOnPlatform(id, this.options.platform, this.options.linuxX11, this.options.osRelease)) continue;
      delete next[id];
      resetIds.push(id);
    }
    for (;;) {
      const conflicts = this.restoredDefaultConflicts(next, resetIds);
      if (!conflicts.length) break;
      for (const id of conflicts) next[id] = current[id];
    }
    if (resetIds.some(id => !Object.hasOwn(next, id))) return this.replaceOverrides(next);
    return null;
  }

  portableSettings(): PortableOverrideSettings {
    return {
      readCustomized: () => {
        const out: Record<string, unknown> = {};
        for (const [id, combo] of Object.entries(this.getOverrides())) {
          if (isAppShortcutId(id) && combo !== undefined) {
            out[id] = combo === null ? null : { ...combo };
          }
        }
        return out;
      },
      applyPatch: async (select, assertWritable, publishLocked, reportWritten) => {
        const accepted: string[] = [];
        let unavailable = false;
        const file = this.hostFile();
        file.onChanged(() => { this.applyPublishedOverrides(file.read().overrides); });
        await file.updateAtomic((state) => {
          const current = normalizeAppShortcutOverrides(state.value.overrides, this.options.platform);
          const customizedHere: Record<string, unknown> = {};
          for (const [id, combo] of Object.entries(current)) {
            if (combo !== undefined) customizedHere[id] = combo === null ? null : { ...combo };
          }
          const requested = select(customizedHere);
          const next: AppShortcutOverrides = { ...current };
          const voice = this.currentVoiceShortcut();
          for (const [id, rawCombo] of Object.entries(requested)) {
            if (Object.prototype.hasOwnProperty.call(current, id)) continue;
            if (!isAppShortcutId(id) || this.validateOverride(id, rawCombo, next) !== null) continue;
            const combo = normalizeAppShortcutCombo(rawCombo);
            if (combo && voice && appShortcutCombosEqual(combo, voice) && getAppShortcutDefinition(id).scope !== 'global') continue;
            next[id] = combo;
            accepted.push(id);
          }
          if (!accepted.length) return null;
          return { version: 1, overrides: next };
        }, {
          preserveDefaults: true,
          assertWritable,
          publishLocked: publishLocked && (async commit => {
            let failure: { error: unknown } | undefined;
            await publishLocked(() => {
              try {
                commit();
              } catch (error) {
                failure = { error };
                return;
              }
              if (!unavailable) reportWritten?.(accepted);
            });
            if (failure) throw failure.error;
          }),
          prepareWrite: (state, patch) => {
            const reservation = this.prepareGlobalShortcuts(
              normalizeAppShortcutOverrides(state.value.overrides, this.options.platform),
              normalizeAppShortcutOverrides(patch.overrides, this.options.platform),
            );
            if (typeof reservation !== 'object') return reservation;
            unavailable = true;
            return false;
          },
        });
        if (unavailable) throw new ShortcutReservationError();
        if (!publishLocked) reportWritten?.(accepted);
        return accepted.length > 0;
      },
    };
  }

  private load(mode: 'read' | 'write' = 'read'): AppShortcutOverrides {
    if (this.overrides && mode === 'read') return this.overrides;
    this.overrides = null;
    this.source = undefined;
    const filePath = this.options.getFilePath();
    this.stamp = fileStamp(filePath);
    try {
      this.source = readSettingsRecord(filePath, raw => {
        const entries = appShortcutOverridesOf(raw);
        return entries === undefined || (isSettingsRecord(entries) && Object.entries(entries).every(
          ([id, combo]) => !isAppShortcutId(id) || combo === null || normalizeAppShortcutCombo(combo),
        ));
      });
      this.overrides = normalizeAppShortcutOverrides(appShortcutOverridesOf(this.source.value), this.options.platform);
    } catch (error) {
      if (settingsErrorCode(error) !== 'ENOENT') {
        log.warn('app shortcut overrides unavailable', { code: settingsErrorCode(error) });
        if (mode === 'write') throw new Error('Cannot read shortcut settings');
        return {};
      }
      this.overrides = {};
    }
    return this.overrides;
  }

  private replaceOverrides(next: AppShortcutOverrides): AppShortcutOverrideRejection | null {

    const rollbackReservation = this.prepareGlobalShortcuts(this.load(), next);
    if (typeof rollbackReservation === 'object') return rollbackReservation;
    try {
      this.save(next);
    } catch (error) {
      rollbackReservation?.();
      throw error;
    }
    this.overrides = next;
    const snapshot = { ...next };
    this.options.onChanged?.(snapshot);
    this.changeListeners.forEach((listener) => listener(snapshot));
    return null;
  }

  private save(overrides: AppShortcutOverrides): void {
    const filePath = this.options.getFilePath();
    const tmp = `${filePath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(
        tmp,
        JSON.stringify({ version: 1, overrides }, null, 2),
        'utf-8',
      );
      checkSettingsBeforeSave(filePath, this.source);
      fs.renameSync(tmp, filePath);
      this.stamp = fileStamp(filePath);
    } catch (error) {
      log.warn('app shortcut overrides write failed', { code: settingsErrorCode(error) });
      try {
        fs.unlinkSync(tmp);
      } catch {
      }
      throw error;
    }
  }
}

function platformFamily(platform: string): 'mac' | 'windows' | 'other' {
  if (platform === 'darwin') return 'mac';
  if (platform === 'win32') return 'windows';
  return 'other';
}
