import { setPaneCollapsed, walkPanes, type PanelKind } from '../../shared/layoutTree';
import { PARTNER_RSB_COLLAPSED_KEY, RSB_COLLAPSED_KEY_PREFIX } from '@/lib/sessionLayoutPrefs';
import { registerBuiltinPanels } from '../panels/builtinPanels';
import { getPanelKind, type CollapseMemory } from '../panels/registry';

export interface CollapseCtx {
  sessionId?: string | null;
  partnerScope?: boolean;
}

const LEGACY_SIDEBAR_COLLAPSED_KEY = 'sidebar-collapsed';

function scopeOf(kind: PanelKind): CollapseMemory {
  registerBuiltinPanels();
  return getPanelKind(kind)?.collapseMemory ?? 'none';
}

function sessionStorageKeyFor(kind: PanelKind, ctx: CollapseCtx): string | null {
  const sessionId = ctx.sessionId ?? null;
  if (!sessionId) return null;
  if (kind === 'right-tabs') return `${RSB_COLLAPSED_KEY_PREFIX}${sessionId}`;
  return `panel-collapsed:${kind}:${sessionId}`;
}

function readGlobalFromTree(kind: PanelKind, fallback: boolean): boolean {
  try {
    const layout = window.electronAPI.layout.getStateSync().layout;
    const pane = walkPanes(layout).find((p) => p.panelKind === kind);
    return pane?.collapsed ?? fallback;
  } catch {
    return fallback;
  }
}

function readGlobalRecordFromTree(kind: PanelKind): boolean | null {
  try {
    const layout = window.electronAPI.layout.getStateSync().layout;
    const pane = walkPanes(layout).find((p) => p.panelKind === kind);
    return typeof pane?.collapsed === 'boolean' ? pane.collapsed : null;
  } catch {
    return null;
  }
}

function writeGlobalToTree(kind: PanelKind, collapsed: boolean): void {
  try {
    const layout = window.electronAPI.layout.getStateSync().layout;
    const pane = walkPanes(layout).find((p) => p.panelKind === kind);
    if (!pane) return;
    const op = setPaneCollapsed(layout, pane.id, collapsed);
    if (!op.applied) return;
    void window.electronAPI.layout.set(op.layout).catch(() => undefined);
  } catch {
  }
}

function readSessionPreference(kind: PanelKind, ctx: CollapseCtx, key: string): string | null {
  return localStorage.getItem(key) ?? (kind === 'right-tabs' && ctx.partnerScope
    ? localStorage.getItem(PARTNER_RSB_COLLAPSED_KEY)
    : null);
}

export function readPanelCollapsed(kind: PanelKind, ctx: CollapseCtx, fallback: boolean): boolean {
  const scope = scopeOf(kind);
  if (scope === 'global') return readGlobalFromTree(kind, fallback);
  if (scope === 'per-session') {
    const key = sessionStorageKeyFor(kind, ctx);
    if (!key) return fallback;
    try {
      const raw = readSessionPreference(kind, ctx, key);
      return raw === null ? fallback : raw !== 'false';
    } catch {
      return fallback;
    }
  }
  return fallback;
}

export function readPanelCollapsedRecord(kind: PanelKind, ctx: CollapseCtx): boolean | null {
  const scope = scopeOf(kind);
  if (scope === 'global') return readGlobalRecordFromTree(kind);
  if (scope === 'per-session') {
    const key = sessionStorageKeyFor(kind, ctx);
    if (!key) return null;
    try {
      const raw = readSessionPreference(kind, ctx, key);
      return raw === null ? null : raw !== 'false';
    } catch {
      return null;
    }
  }
  return null;
}

let nextSessionWriteRevision = 0;
const sessionWriteRevisions = new Map<string, number>();

export function writePanelCollapsed(kind: PanelKind, ctx: CollapseCtx, collapsed: boolean): number | undefined {
  const scope = scopeOf(kind);
  if (scope === 'global') {
    writeGlobalToTree(kind, collapsed);
    return;
  }
  if (scope === 'per-session') {
    const key = sessionStorageKeyFor(kind, ctx);
    if (!key) return;
    try {
      localStorage.setItem(key, String(collapsed));
      const revision = ++nextSessionWriteRevision;
      sessionWriteRevisions.set(key, revision);
      return revision;
    } catch {
    }
  }
}

export function clearPanelCollapsedRecord(
  kind: PanelKind,
  ctx: CollapseCtx,
  expected: boolean,
  revision: number,
): void {
  if (scopeOf(kind) !== 'per-session') return;
  const key = sessionStorageKeyFor(kind, ctx);
  if (!key) return;
  try {
    if (sessionWriteRevisions.get(key) !== revision) return;
    if (localStorage.getItem(key) === String(expected)) {
      localStorage.removeItem(key);
      sessionWriteRevisions.delete(key);
    }
  } catch {
  }
}

let legacySidebarMigration: boolean | null | undefined;
export function migrateLegacySidebarCollapsed(): boolean | null {
  if (legacySidebarMigration !== undefined) return legacySidebarMigration;
  let migrated: boolean | null = null;
  try {
    const raw = localStorage.getItem(LEGACY_SIDEBAR_COLLAPSED_KEY);
    if (raw !== null) {
      migrated = raw === 'true';
      localStorage.removeItem(LEGACY_SIDEBAR_COLLAPSED_KEY);
    }
  } catch {
  }
  legacySidebarMigration = migrated;
  if (migrated !== null) writePanelCollapsed('session-list', {}, migrated);
  return migrated;
}

export function __resetCollapsePrefsForTests(): void {
  legacySidebarMigration = undefined;
}
