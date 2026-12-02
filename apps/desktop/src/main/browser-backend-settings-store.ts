import { validateOptionalSettingsFields } from './maker-host/settings-inspection.js';
import { inspectSettingsJson } from './maker-host/inspect-settings-json.js';
/**
 * browser-backend-settings-store — controls which backend the MCP `browser`
 * tool drives (Phase 5).
 *
 * File: <userData>/browser-backend-settings.json
 *
 * Defaults: `kind: 'external'` — the standalone managed Chrome. Rationale for
 * making the *external* browser the default rather than the in-app webview:
 * browser automation spends its time on arbitrary untrusted pages, so engine
 * patch freshness matters more here than anywhere else in the app. Chrome
 * Stable self-updates within days of a Chromium 0-day; the in-app webview runs
 * on the Chromium bundled with our Electron, which only moves when we ship a
 * client update. The external backend still isolates the agent from the user's
 * everyday browsing: same Chrome binary, but a dedicated `Cindy` profile with
 * its own user-data-dir (see mcp-integrations/browser.ts).
 *
 * Accepted trade-offs of this default (do not "fix" one without re-reading the
 * other): the managed Chrome exposes a loopback CDP port, and its process
 * teardown is best-effort (win32 process-tree cleanup is unverified — see the
 * NOTE in mcp-integrations/browser.ts `disposeBrowserRuntime`). Users who want
 * the tighter in-app isolation (no CDP port, session-dir-confined uploads)
 * switch to `'rsb-webview'` in Settings →「自动操作」.
 *
 * DEFAULT HISTORY — this value has flipped twice; the override semantics below
 * are what keep that from thrashing users:
 *   - Phase 1: `'external'` was the only backend.
 *   - Phase 5: default became `'rsb-webview'` when the in-app browser shipped.
 *   - Now: back to `'external'` for the patch-freshness reason above.
 * Per docs/dev-rules/configuration-and-overrides.md §3, the flip is driven by
 * *override state*, never by guessing intent from the stored value:
 *   - new users → `'external'`;
 *   - existing users with a recorded `kind` override → keep it. Under the
 *     Phase-5 default that is *only* the users who picked `'external'`, and
 *     `'external'` is what they now get anyway — so no observable change;
 *   - **everyone currently on `'rsb-webview'` → moves to `'external'`.** This
 *     includes users who deliberately picked the sidebar browser, not just
 *     users who never touched the toggle. Do not read this as an override being
 *     ignored: no override exists to honor. Two mechanisms collapse
 *     "deliberately chose the then-default" into "never customized":
 *       (a) `override-settings-file.writePatch` DELETES a key whose new value
 *           equals the current default (the old writer did not pass
 *           `preserveDefaults`), and an empty override map unlinks the file —
 *           so toggling external→rsb-webview under the old default erased the
 *           file it had just written;
 *       (b) the old `setActiveBrowserBackendKind` short-circuited on same-kind,
 *           so re-clicking the already-active backend never wrote at all.
 *     `isCustomized` is `Object.keys(overrides).length > 0`, hence false for
 *     all of them.
 * Consequence worth stating plainly: a user who chose the sidebar browser *for
 * its tighter isolation* (no loopback CDP port, uploads confined to the session
 * dir) is silently moved onto the backend that has neither. Protecting that
 * user requires customization independent of value-equality. Explicit choices
 * now preserve the kind override even at the default; reset clears it. §3
 * forbids reconstructing erased intent, so we do not infer it retroactively.
 * No migration step is needed either way: `createOverrideSettingsFile` persists
 * only the override, so "has an override" is directly observable. Note the two
 * backends do NOT share login state — a user moved to `'external'` by this
 * default change starts from that profile's own cookies, and whatever they
 * logged into inside the sidebar browser stays in the webview partition.
 *
 * Stored as a single field so future knobs (e.g. snapshot format preference)
 * can join the same file under override-settings-file semantics (rule 20:
 * system default vs. user override is preserved, "reset" clears the override
 * rather than overwriting with a frozen snapshot).
 */

import path from 'node:path';

import { desktopMakerLogger } from './maker-host/logger-adapter.js';
import {
  createOverrideSettingsFile,
  type OverrideSettingsState,
} from './maker-host/override-settings-file.js';
import type { BackendKind } from './mcp-integrations/browser-backend/index.js';


export interface BrowserBackendSettings {
  kind: BackendKind;
  /**
   * Consent to copy the user's Chromium-family logins into a Cindy-managed
   * snapshot profile (`Cindy-real`). Default off. Turning this back off deletes
   * the snapshot; the isolated `Cindy` profile is left alone.
   */
  useRealProfile: boolean;
  /**
   * Close tabs opened by a task when that task's turn ends. Default off:
   * enabling it is an explicit consent to reclaim the task's browser tabs.
   */
  autoCloseTaskTabs: boolean;
}
export function createBrowserBackendSettingsStore(getUserDataDir: () => string) {
const app = { getPath: (_: string) => getUserDataDir() };


const log = desktopMakerLogger.child('browser-backend-settings-store');

const DEFAULTS: BrowserBackendSettings = {
  kind: 'external',
  useRealProfile: false,
  autoCloseTaskTabs: false,
};

const VALID_KINDS: readonly BackendKind[] = ['external', 'rsb-webview', 'user-browser'];

function settingsFilePath(): string {
  return path.join(app.getPath('userData'), 'browser-backend-settings.json');
}

function normalize(raw: unknown): BrowserBackendSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  const kind =
    typeof r.kind === 'string' && (VALID_KINDS as string[]).includes(r.kind)
      ? (r.kind as BackendKind)
      : DEFAULTS.kind;
  const useRealProfile = r.useRealProfile === true;
  const autoCloseTaskTabs = r.autoCloseTaskTabs === true;
  return { kind, useRealProfile, autoCloseTaskTabs };
}

const store = createOverrideSettingsFile<BrowserBackendSettings>({
  validateOverrides: raw => validateOptionalSettingsFields(raw, { kind: value => VALID_KINDS.includes(value as BackendKind), useRealProfile: value => typeof value === 'boolean', autoCloseTaskTabs: value => typeof value === 'boolean' }),
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'browser-backend',
});

function inspectBrowserBackendSettings(root: string) {
  return inspectSettingsJson(path.join(root, 'browser-backend-settings.json'), raw => {
    validateOptionalSettingsFields(raw, { kind: value => VALID_KINDS.includes(value as BackendKind), useRealProfile: value => typeof value === 'boolean', autoCloseTaskTabs: value => typeof value === 'boolean' });
    return normalize(raw);
  });
}

function readBrowserBackendSettings(): BrowserBackendSettings {
  return store.read();
}

function getHostBrowserBackendStore() { return store; }

function readBrowserBackendSettingsState(): OverrideSettingsState<BrowserBackendSettings> {
  return store.readState();
}

function writeBrowserBackendKind(kind: BackendKind): void {
  store.writePatch({ kind }, { preserveDefaults: true });
  log.info('browser-backend kind written', { kind });
}

function writeBrowserUseRealProfile(useRealProfile: boolean): void {
  store.writePatch({ useRealProfile });
  log.info('browser-backend useRealProfile written', { useRealProfile });
}

function writeBrowserAutoCloseTaskTabs(autoCloseTaskTabs: boolean): void {
  store.writePatch({ autoCloseTaskTabs });
  log.info('browser-backend autoCloseTaskTabs written', { autoCloseTaskTabs });
}

/** Reset = clear user override, fall back to current system default. */
function resetBrowserBackendSettings(): BrowserBackendSettings {
  return store.reset();
}

const __testing = { normalize, DEFAULTS };
return { readBrowserBackendSettings, readBrowserBackendSettingsState, writeBrowserBackendKind, writeBrowserUseRealProfile, writeBrowserAutoCloseTaskTabs, resetBrowserBackendSettings, __testing, inspectBrowserBackendSettings, getHostBrowserBackendStore };
}
