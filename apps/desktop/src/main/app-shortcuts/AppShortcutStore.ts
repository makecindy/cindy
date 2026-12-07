import fs from 'node:fs';
import path from 'node:path';

import { createLogger } from '../logger.js';
import { HostSettingsError } from '../host-settings/operations.js';
import { inspectSettingsJson, isSettingsRecord } from '../maker-host/inspect-settings-json.js';
import {
  appShortcutCombosEqual,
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

/**
 * setOverride 的失败原因 —— store 保持纯业务返回, IPC 层负责映射到
 * throwIpcError, 单测无需 electron。
 */
export type AppShortcutOverrideRejection =
  | 'unknown-id'
  | 'not-rebindable'
  | 'platform-unavailable'
  | 'invalid-combo'
  | 'not-bindable'
  | 'system-reserved'
  | 'menu-inexpressible'
  | 'global-unusable'
  | 'global-unavailable'
  | 'conflict';

export interface AppShortcutStoreOptions {
  /** override 落盘文件绝对路径 (生产: userData/app-shortcuts.v1.json)。 */
  getFilePath: () => string;
  /** process.platform 注入, 便于单测按平台断言。 */
  platform: string;
  linuxX11?: boolean;
  /** overrides 变化时通知 (广播到 renderer + main 内部菜单重建)。 */
  onChanged?: (overrides: AppShortcutOverrides) => void;
}

/**
 * 应用级快捷键用户 override 存储。
 *
 * 存储红线 (docs/dev-rules/configuration-and-overrides.md): 文件里永远只有用户显式
 * 改过的 id → combo, 默认值绝不落盘。生效值 = registry 默认 (随版本演进) +
 * override 合并; 恢复默认 = 删除 override key。load 时 normalize 会丢弃未知
 * id / 非法 combo, 版本升级删除某 id 后存量文件自动自愈。
 */
export class AppShortcutStore {
  private overrides: AppShortcutOverrides | null = null;
  private readonly changeListeners = new Set<(overrides: AppShortcutOverrides) => void>();
  private reserveShowShortcut?: (combo: AppShortcutCombo) => false | (() => void);
  private voiceCombo: AppShortcutCombo | null = null;

  constructor(private readonly options: AppShortcutStoreOptions) {}

  /** Reserve a new show-window key before saving it. The returned function undoes the reservation on write failure. */
  setShowShortcutReservation(reserve: typeof this.reserveShowShortcut): void {
    this.reserveShowShortcut = reserve;
  }

  setVoiceShortcut(combo: AppShortcutCombo | null): boolean {
    if (this.voiceCombo === combo || (this.voiceCombo && combo && appShortcutCombosEqual(this.voiceCombo, combo))) return false;
    this.voiceCombo = combo;
    return true;
  }

  private hostFile() {
    return createOverrideSettingsFile<Record<string, unknown>>({
      filePath: this.options.getFilePath, defaults: {}, normalize: raw => ({ ...raw as Record<string, unknown> }),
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
    // Publish before releasing the file lock so a later edit can't be overwritten by a stale snapshot.
    file.onChanged(() => {
      this.overrides = normalizeAppShortcutOverrides(file.read().overrides, this.options.platform);
      const snapshot = { ...this.overrides };
      try { this.options.onChanged?.(snapshot); } catch { applicationFailed = true; }
      for (const listener of this.changeListeners) { try { listener(snapshot); } catch { applicationFailed = true; } }
    });
    const result = await file.commitAtomic(state => {
      const previous = (state.value.overrides ?? {}) as AppShortcutOverrides;
      const current = { ...previous };
      for (const id of editableIds) delete current[id];
      Object.assign(current, overrides);
      for (const [id, combo] of Object.entries(overrides)) {
        if (!isAppShortcutId(id) || !editableIds.includes(id)) throw new Error('Shortcut unavailable');
        const reason = this.validateOverride(id, combo, current);
        if (reason) throw new Error(`Shortcut ${reason}`);
      }
      return {
        ...(Object.keys(current).length ? { set: { version: 1, overrides: current } } : { clear: ['version', 'overrides'] }),
        prepareWrite: () => {
          const undo = this.reserveChangedShowShortcut(previous, current);
          if (undo === false) throw new HostSettingsError('APP_SHORTCUT_UNAVAILABLE');
          return undo;
        },
      };
    }, options);
    return { ...result, applicationFailed };
  }

  /** main 内部订阅 (如菜单重建); 返回取消订阅函数。 */
  subscribe(listener: (overrides: AppShortcutOverrides) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /** Fresh disk evidence without updating runtime cache or registering shortcuts. */
  inspect() {
    return inspectSettingsJson(this.options.getFilePath(), (raw) => {
      if (raw.version !== undefined && raw.version !== 1) throw new Error('unknown version');
      if (raw.overrides !== undefined && !isSettingsRecord(raw.overrides)) throw new Error('invalid overrides');
      return normalizeAppShortcutOverrides(raw.overrides, this.options.platform);
    }, 64 * 1024);
  }

  getOverrides(): AppShortcutOverrides {
    return { ...this.load() };
  }

  /** main 消费端 (菜单 accelerator / before-input-event) 实时取某 id 的生效组合。 */
  getEffectiveCombos(id: AppShortcutId): AppShortcutCombo[] {
    if (!isAppShortcutAvailableOnPlatform(id, this.options.platform, this.options.linuxX11)) return [];
    // Same result as the settings page: deleted bindings, overrides, and keys
    // that yield to other bindings (e.g. the Linux X11 region screenshot key).
    return this.getEffectiveMap().get(id) ?? [];
  }

  getEffectiveMap(
    yieldToCombos: readonly AppShortcutCombo[] = this.voiceCombo ? [this.voiceCombo] : [],
    overrides = this.load(),
  ): Map<AppShortcutId, AppShortcutCombo[]> {
    return getEffectiveAppShortcuts(overrides, this.options.platform, yieldToCombos, this.options.linuxX11);
  }

  private reserveChangedShowShortcut(previous: AppShortcutOverrides, next: AppShortcutOverrides) {
    if (!this.reserveShowShortcut) return;
    const old = previous['show-main-window'];
    const candidate = next['show-main-window'];
    if (old === candidate || (old && candidate && appShortcutCombosEqual(old, candidate))) return;
    // Resolving the next snapshot also covers reset and lets an existing user binding keep its key.
    const effective = this.getEffectiveMap(undefined, next).get('show-main-window')?.[0];
    if (!effective) return;
    if (this.voiceCombo && appShortcutCombosEqual(this.voiceCombo, effective)) return false;
    return this.reserveShowShortcut(effective);
  }

  /**
   * 校验并写入单个 override; 失败返回 rejection 原因, 成功返回 null。
   * combo 传 null = 删除绑定 (该快捷键禁用), 跳过组合键校验。
   */
  setOverride(id: unknown, combo: unknown): AppShortcutOverrideRejection | null {
    const reason = this.validateOverride(id, combo, this.load());
    if (reason) return reason;
    const normalized = combo === null ? null : normalizeAppShortcutCombo(combo)!;
    return this.replaceOverrides({ ...this.load(), [id as AppShortcutId]: normalized });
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
    // darwin 上菜单专属 id 的组合必须能表达为 Electron accelerator, 否则
    // 菜单无 accelerator 且没有任何按键 fallback —— 绑定形同虚设。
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
    // 跨 id 冲突兜底 (renderer 已前置校验, 这里防多窗口并发 / 直调 IPC):
    // 与重叠 scope 域内其它 id 的生效组合撞键则拒绝。
    if (findAppShortcutConflict(id, normalized, current, this.options.platform, this.options.linuxX11)) {
      return 'conflict';
    }
    return null;
  }

  /** 恢复单项默认 = 删除该 id 的 override。id 未知时静默无操作 (幂等)。 */
  clearOverride(id: unknown): AppShortcutOverrideRejection | null {
    if (!isAppShortcutId(id)) return null;
    const current = this.load();
    if (!(id in current)) return null;
    const next = { ...current };
    delete next[id];
    return this.replaceOverrides(next);
  }

  /** 恢复全部默认 = 清空 overrides。 */
  resetAll(): AppShortcutOverrideRejection | null {
    const current = this.load();
    if (Object.keys(current).length === 0) return null;
    return this.replaceOverrides({});
  }

  /**
   * New-computer setup (docs/product-rules/new-device-setup-migration.md):
   * per-shortcut override handle, validated through this store's own platform & conflict rules.
   */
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
        try { this.options.onChanged?.(snapshot); } catch { /* menu refresh must not fail a saved write */ }
        for (const listener of this.changeListeners) {
          try { listener(snapshot); } catch { /* listener failure must not fail a saved write */ }
        }
        return true;
      },
    };
  }

  private load(): AppShortcutOverrides {
    if (this.overrides) return this.overrides;
    const filePath = this.options.getFilePath();
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      const parsed = JSON.parse(raw) as unknown;
      const overridesRaw =
        parsed && typeof parsed === 'object'
          ? (parsed as { overrides?: unknown }).overrides
          : undefined;
      this.overrides = normalizeAppShortcutOverrides(overridesRaw, this.options.platform);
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

  private replaceOverrides(next: AppShortcutOverrides): AppShortcutOverrideRejection | null {
    // Commit the candidate only after the atomic file replacement succeeds.
    const rollbackReservation = this.reserveChangedShowShortcut(this.load(), next);
    if (rollbackReservation === false) return 'global-unavailable';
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
    const tmp = `${filePath}.tmp`;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(
        tmp,
        JSON.stringify({ version: 1, overrides }, null, 2),
        'utf-8',
      );
      fs.renameSync(tmp, filePath);
    } catch (error) {
      log.warn('app shortcut overrides write failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      try {
        fs.unlinkSync(tmp);
      } catch {
        // Best effort cleanup; preserve the original write error.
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
