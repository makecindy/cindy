/**
 * Native confirmation and OS handoff for third-party custom URL schemes on Desktop.
 *
 * Security invariants:
 * - Re-validates every URL with `parseCustomExternalUrl` before prompting or opening.
 * - Unallowlisted schemes always show a native modal confirmation dialog with
 *   Cancel as default/cancel (fail closed), displaying the scheme and full target URL.
 * - `Always Allow <scheme>://` persists the normalized scheme to the main-process store.
 * - Never falls back to silent success when `shell.openExternal` rejects.
 */

import { BrowserWindow, dialog, shell } from 'electron';
import { parseCustomExternalUrl } from '@cindy/maker-shared/custom-url-scheme';
import { t } from './i18n.desktop.js';
import {
  addAllowedCustomUrlScheme,
  isCustomUrlSchemeAllowed,
} from './custom-url-schemes-settings-store.js';

export type CustomExternalUrlOpenStatus = 'opened' | 'cancelled' | 'blocked' | 'failed';

export interface CustomExternalUrlOpenResult {
  ok: boolean;
  status: CustomExternalUrlOpenStatus;
  scheme?: string;
}

export interface OpenCustomExternalUrlDeps {
  parentWindow?: BrowserWindow | null;
  isAllowed?: (scheme: string) => boolean;
  allowScheme?: (scheme: string) => void;
  openExternal?: (url: string) => Promise<void>;
  showMessageBox?: (
    parent: BrowserWindow | null,
    options: Electron.MessageBoxOptions,
  ) => Promise<Electron.MessageBoxReturnValue>;
  translate?: (key: string, params?: Record<string, string>) => string;
}

function defaultTranslate(key: string, params?: Record<string, string>): string {
  const raw = t(key);
  if (!params) return raw;
  return raw.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => params[name] ?? '');
}

async function defaultShowMessageBox(
  parent: BrowserWindow | null,
  options: Electron.MessageBoxOptions,
): Promise<Electron.MessageBoxReturnValue> {
  if (parent && !parent.isDestroyed()) {
    return dialog.showMessageBox(parent, options);
  }
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && !focused.isDestroyed()) {
    return dialog.showMessageBox(focused, options);
  }
  return dialog.showMessageBox(options);
}

/**
 * Open a validated third-party custom URL scheme via OS handler, prompting the
 * user via native dialog on first use unless the scheme is already allowlisted.
 */
export async function openCustomExternalUrl(
  url: string,
  deps: OpenCustomExternalUrlDeps = {},
): Promise<CustomExternalUrlOpenResult> {
  const parsed = parseCustomExternalUrl(url);
  if (!parsed) {
    return { ok: false, status: 'blocked' };
  }

  const isAllowed = deps.isAllowed ?? isCustomUrlSchemeAllowed;
  const allowScheme = deps.allowScheme ?? ((scheme: string) => { addAllowedCustomUrlScheme(scheme); });
  const openExternal = deps.openExternal ?? ((target: string) => shell.openExternal(target));
  const showMessageBox = deps.showMessageBox ?? defaultShowMessageBox;
  const translate = deps.translate ?? defaultTranslate;

  if (!isAllowed(parsed.scheme)) {
    const schemeDisplay = `${parsed.scheme}://`;
    const { response } = await showMessageBox(deps.parentWindow ?? null, {
      type: 'question',
      title: translate('customUrlScheme.confirmTitle'),
      message: translate('customUrlScheme.confirmMessage', { scheme: schemeDisplay }),
      detail: translate('customUrlScheme.confirmDetail', { url: parsed.href }),
      buttons: [
        translate('customUrlScheme.cancel'),
        translate('customUrlScheme.openOnce'),
        translate('customUrlScheme.alwaysAllow', { scheme: schemeDisplay }),
      ],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });

    if (response !== 1 && response !== 2) {
      return { ok: false, status: 'cancelled', scheme: parsed.scheme };
    }
    if (response === 2) {
      allowScheme(parsed.scheme);
    }
  }

  try {
    await openExternal(parsed.href);
    return { ok: true, status: 'opened', scheme: parsed.scheme };
  } catch {
    return { ok: false, status: 'failed', scheme: parsed.scheme };
  }
}

/**
 * Unified external link opener for MCP App `ui/open-link`:
 * - `http:` / `https:` opens directly via `shell.openExternal`.
 * - Valid third-party custom URL schemes go through `openCustomExternalUrl`,
 *   throwing explicit `MCP_APP_*` error codes on cancel/block/failure so the
 *   calling MCP App never sees silent success.
 */
export async function openMcpAppExternalLink(
  url: string,
  deps: OpenCustomExternalUrlDeps = {},
): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('MCP_APP_INVALID_LINK');
  }

  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (parsed.username || parsed.password) {
      throw new Error('MCP_APP_INVALID_LINK');
    }
    const openExternal = deps.openExternal ?? ((target: string) => shell.openExternal(target));
    await openExternal(parsed.href);
    return;
  }

  const result = await openCustomExternalUrl(url, deps);
  if (result.ok) return;
  if (result.status === 'cancelled') throw new Error('MCP_APP_LINK_CANCELLED');
  if (result.status === 'blocked') throw new Error('MCP_APP_INVALID_LINK');
  throw new Error('MCP_APP_OPEN_LINK_FAILED');
}
