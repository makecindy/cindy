import fs from 'node:fs';
import path from 'node:path';

import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { createLogger } from '../logger.js';
import { inspectSettingsJson, isSettingsRecord } from '../maker-host/inspect-settings-json.js';
import {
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

export type AppShortcutOverrideRejection =
  | 'unknown-id'
  | 'not-rebindable'
  | 'platform-unavailable'
  | 'invalid-combo'
  | 'not-bindable'
  | 'system-reserved'
  | 'menu-inexpressible'
  | 'global-unusable'
  | 'conflict';

export interface AppShortcutStoreOptions {
  getFilePath: () => string;
  platform: string;
  linuxX11?: boolean;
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
  private overrides: AppShortcutOverrides | null = null;
  private stamp: string | null = null;
  private readonly changeListeners = new Set<(overrides: AppShortcutOverrides) => void>();

  constructor(private readonly options: AppShortcutStoreOptions) {}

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
    const result = await this.hostFile().commitAtomic((state, stored) => {
      const current = { ...((state.value.overrides ?? {}) as AppShortcutOverrides) };
      for (const id of editableIds) delete current[id];
      Object.assign(current, overrides);
      for (const [id, combo] of Object.entries(overrides)) {
        if (!isAppShortcutId(id) || !editableIds.includes(id)) throw new Error('Shortcut unavailable');
        const reason = this.validateOverride(id, combo, current);
        if (reason) throw new Error(`Shortcut ${reason}`);
      }
      const hasLegacyKeys = Object.keys(stored).some(isAppShortcutId);
      return Object.keys(current).length || hasLegacyKeys
        ? { set: { version: 1, overrides: current } }
        : { clear: ['version', 'overrides'] };
    }, options);
    this.overrides = normalizeAppShortcutOverrides(result.value.overrides, this.options.platform);
    const snapshot = { ...this.overrides };
    let applicationFailed = false;
    try { this.options.onChanged?.(snapshot); } catch { applicationFailed = true; }
    for (const listener of this.changeListeners) { try { listener(snapshot); } catch { applicationFailed = true; } }
    return { ...result, applicationFailed };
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
      this.overrides = null;
      return edit();
    });
  }

  getEffectiveCombos(id: AppShortcutId): AppShortcutCombo[] {
    if (!isAppShortcutAvailableOnPlatform(id, this.options.platform, this.options.linuxX11)) return [];
    return this.getEffectiveMap().get(id) ?? [];
  }

  getEffectiveMap(yieldToCombos?: readonly AppShortcutCombo[]): Map<AppShortcutId, AppShortcutCombo[]> {
    return getEffectiveAppShortcuts(this.load(), this.options.platform, yieldToCombos, this.options.linuxX11);
  }

  setOverride(id: unknown, combo: unknown): AppShortcutOverrideRejection | null {
    const reason = this.validateOverride(id, combo, this.load());
    if (reason) return reason;
    this.replaceOverrides({ ...this.load(), [id as AppShortcutId]: combo === null ? null : normalizeAppShortcutCombo(combo)! });
    return null;
  }

  private validateOverride(id: unknown, combo: unknown, current: AppShortcutOverrides): AppShortcutOverrideRejection | null {
    if (!isAppShortcutId(id)) return 'unknown-id';
    const def = getAppShortcutDefinition(id);
    if (!def.rebindable) return 'not-rebindable';
    if (!isAppShortcutAvailableOnPlatform(id, this.options.platform, this.options.linuxX11)) return 'platform-unavailable';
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
    if (findAppShortcutConflict(id, normalized, current, this.options.platform, this.options.linuxX11)) {
      return 'conflict';
    }
    return null;
  }

  clearOverride(id: unknown): void {
    if (!isAppShortcutId(id)) return;
    const current = this.load();
    if (!(id in current)) return;
    const next = { ...current };
    delete next[id];
    this.replaceOverrides(next);
  }

  resetAll(): void {
    const current = this.load();
    if (Object.keys(current).length === 0) return;
    this.replaceOverrides({});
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
      applyPatch: async (select) => {
        let writtenOverrides: AppShortcutOverrides | null = null;
        await this.hostFile().updateAtomic((state) => {
          const current = normalizeAppShortcutOverrides(state.value.overrides, this.options.platform);
          const customizedHere: Record<string, unknown> = {};
          for (const [id, combo] of Object.entries(current)) {
            if (combo !== undefined) customizedHere[id] = combo === null ? null : { ...combo };
          }
          const requested = select(customizedHere);
          const next: AppShortcutOverrides = { ...current };
          let changed = false;
          for (const [id, rawCombo] of Object.entries(requested)) {
            if (Object.prototype.hasOwnProperty.call(current, id)) continue;
            if (this.validateOverride(id, rawCombo, next) !== null) continue;
            next[id as AppShortcutId] = rawCombo === null ? null : normalizeAppShortcutCombo(rawCombo)!;
            changed = true;
          }
          if (!changed) return null;
          writtenOverrides = next;
          return { version: 1, overrides: next };
        }, { preserveDefaults: true });
        if (!writtenOverrides) return false;
        this.overrides = writtenOverrides;
        const snapshot = { ...(writtenOverrides as AppShortcutOverrides) };
        try { this.options.onChanged?.(snapshot); } catch { }
        for (const listener of this.changeListeners) {
          try { listener(snapshot); } catch { }
        }
        return true;
      },
    };
  }

  private load(): AppShortcutOverrides {
    if (this.overrides) return this.overrides;
    const filePath = this.options.getFilePath();
    this.stamp = fileStamp(filePath);
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown;
      this.overrides = normalizeAppShortcutOverrides(appShortcutOverridesOf(parsed), this.options.platform);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn('app shortcut overrides read failed, using defaults', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      this.overrides = {};
    }
    return this.overrides;
  }

  private replaceOverrides(next: AppShortcutOverrides): void {
    this.save(next);
    this.overrides = next;
    const snapshot = { ...next };
    this.options.onChanged?.(snapshot);
    this.changeListeners.forEach((listener) => listener(snapshot));
  }

  private save(overrides: AppShortcutOverrides): void {
    const filePath = this.options.getFilePath();
    const tmp = `${filePath}.tmp`;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(
        tmp,
        JSON.stringify({ version: 1, overrides }, null, 2),
        'utf-8',
      );
      fs.renameSync(tmp, filePath);
      this.stamp = fileStamp(filePath);
    } catch (error) {
      log.warn('app shortcut overrides write failed', {
        error: error instanceof Error ? error.message : String(error),
      });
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
